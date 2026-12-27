/**
 * ShippoService — shipping rate / label / tracking adapter.
 *
 * Implementation Plan §6.6.2. Replaces the earlier EasyPost integration.
 *
 * Behaviour split by environment:
 *
 *   - SHIPPO_API_KEY set        → real REST client against api.goshippo.com
 *   - SHIPPO_API_KEY unset      → deterministic stub (synthetic rates +
 *                                 fake tracking numbers). Local dev only;
 *                                 blocked in production by the config
 *                                 superRefine.
 *
 * Why a self-built client rather than the `shippo` npm package?
 *   - Native fetch + AbortController gives us a tight 8s timeout that the
 *     SDK doesn't expose cleanly.
 *   - One fewer 3rd-party in the supply chain — Snyk surface area shrinks.
 *   - The REST shape is stable across minor versions of the API.
 *
 * Why Shippo over EasyPost: simpler test-token flow (no business
 * verification required for sandbox), straightforward dashboard, and the
 * REST surface area is friendlier for the operations we need (rates →
 * transactions → tracking).
 *
 * Security non-negotiables (CLAUDE.md):
 *   - API key never appears in logs (we log destination metadata only).
 *   - Webhook secret first-pass check happens at the controller (path-
 *     query token, constant-time compare). Defense-in-depth via
 *     callback verification (`getTracker`) is the controller's job.
 *   - 4xx errors do NOT retry (could double-charge); 5xx errors retry
 *     twice with bounded jitter.
 *   - Outbound timeouts bounded at 8s by default.
 *   - PII (addresses) sent to Shippo over TLS, never logged here.
 */

import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";

import { parseUsAddress, toStateAbbr } from "../../../common/address-parse";
import { loadConfig } from "../../../common/config";

// =============================================================================
// Public types — kept identical to the previous EasyPost adapter so callers
// (OrderService, AdminOrderService, ReturnService) don't need re-wiring.
// All money is integer cents at this boundary.
// =============================================================================

export interface RateRequestParcel {
  weightOz: number;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
  /**
   * Shippo parcel-template id. When set,
   * Shippo returns flat-rate / one-rate / simple-rate pricing for that
   * container instead of weight-based pricing. Values come from
   * CarrierPackagingRegistryService or from a library preset's
   * shippo_template column. Undefined = plain weight-based parcel
   * (existing behaviour).
   */
  template?: string | undefined;
}

export interface RateRequest {
  fromAddress: { state: string; postalCode: string; country: string };
  toAddress: {
    /** Recipient name printed on the label. Falls back to a placeholder if absent. */
    recipientName?: string | undefined;
    line1: string;
    line2?: string | undefined;
    city: string;
    state: string;
    postalCode: string;
    country: string;
    /**
     * Recipient phone. REQUIRED by UPS/FedEx and every Canada
     * shipment — Shippo returns a shipment `message` (and later
     * refuses the transaction) when it's missing. We collect it on the
     * order (`Order.recipientPhone`) so it should almost always be
     * present; kept optional on the type so the legacy quote path and
     * tests don't have to thread it through.
     */
    phone?: string | undefined;
    /** Recipient email — used by carriers for delivery-exception notices. */
    email?: string | undefined;
  };
  parcel: RateRequestParcel;
  /**
   * USD per 1 CAD (Super-Admin-set FX rate). Applied to any Canadian-carrier
   * rate (Shippo quotes CAD) so the USD wallet is charged the true USD cost.
   * Defaults to 1 (no conversion) when omitted — US shipments are unaffected.
   */
  usdPerCad?: number;
  /** Total declared value in cents — informs insurance / customs. */
  declaredValueCents: number;
  insuranceRequested: boolean;
  /**
   * Signature-on-delivery add-on. STANDARD = signature confirmation;
   * ADULT = adult (21+) signature. Set at shipment creation so the rate
   * reflects the surcharge AND the purchased label inherits it. Omit for
   * no signature requirement.
   */
  signatureConfirmation?: "STANDARD" | "ADULT" | undefined;
  /**
   * Alcohol shipment. Sets Shippo `extra.alcohol` so carriers that
   * surcharge (and require licensed handling for) alcohol price it into
   * the rate and carry it onto the label. `recipientType` distinguishes a
   * licensed reseller from a direct-to-consumer shipment.
   */
  alcohol?: { recipientType: "consumer" | "licensee" } | undefined;
  /**
   * Dry ice. Sets Shippo `extra.dry_ice` with the net dry-ice weight so
   * the carrier applies its hazmat/dry-ice surcharge.
   */
  dryIce?: { weightOz: number } | undefined;
  /**
   * Lithium batteries flag. Passed through to Shippo's `extra` for carriers
   * that accept it; note that not every carrier prices lithium via the
   * rating API (some handle it as a manual hazmat surcharge).
   */
  lithiumBatteries?: boolean | undefined;
  /**
   * Customs declaration — REQUIRED by Shippo for any international
   * shipment (toAddress.country !== "US"). Built from the order lines
   * (per-item description, quantity, unit value, HS code, origin). Omit
   * for domestic shipments.
   */
  customs?: CustomsDeclaration | undefined;
  /**
   * USA + Canada (migration 0082) — override the ship-from ("sender") address
   * for this shipment with an admin's Shippo sender profile. When omitted the
   * env warehouse address is used, exactly as before. Set at rate time so the
   * purchased label inherits it.
   */
  senderOverride?: SenderOverride | undefined;
}

/** A full ship-from address (admin sender profile). */
export interface SenderOverride {
  name: string;
  street1: string;
  street2?: string | undefined;
  city: string;
  state: string;
  zip: string;
  country: string;
  phone: string;
  email: string;
}

/** One line on an international customs declaration. */
export interface CustomsItem {
  /** Human description printed on the CN22/CN23 (e.g. the product name). */
  description: string;
  quantity: number;
  /** Per-unit net weight in ounces. */
  netWeightOz: number;
  /** Per-unit declared value in cents. */
  valueCents: number;
  /** Harmonised System tariff code, when the product carries one. */
  hsCode?: string | undefined;
  /** ISO-2 country the item was made in. */
  originCountry: string;
}

/** International customs declaration passed to Shippo at shipment time. */
export interface CustomsDeclaration {
  contentsType: "MERCHANDISE" | "GIFT" | "DOCUMENTS" | "SAMPLE" | "RETURN_MERCHANDISE" | "OTHER";
  items: CustomsItem[];
  /** Name certifying the declaration (our warehouse/ops signer). */
  signer: string;
  /** DDU = duties billed to recipient (default); DDP = billed to sender. */
  incoterm?: "DDU" | "DDP" | undefined;
}

export interface ShippingRate {
  /** Provider rate id — used to purchase a label. */
  rateId: string;
  /**
   * Provider shipment id this rate belongs to. Usually the base shipment,
   * but flat-rate options come from their own per-container shipments, so
   * each rate carries its own id for the later label purchase.
   */
  shipmentId: string;
  carrier: string;
  service: string;
  estimatedDeliveryDays: number;
  /** Cost in USD cents. Canadian-carrier rates (quoted in CAD by Shippo) are
   *  converted to USD here so the vendor's USD wallet is charged correctly. */
  costCents: number;
  /** The carrier's original quote currency (e.g. "USD" or "CAD"), for display. */
  currency?: string;
}

/**
 * USPS Priority Mail Flat Rate containers. Flat rate is only offered when
 * the parcel demonstrably fits one of these AND weighs ≤ 70 lb — otherwise
 * the goods aren't flat-rate eligible and we show weight-based rates only.
 *
 * `interiorIn` is the usable interior (sorted ascending at compare time so
 * the parcel may be rotated). The envelope is modelled as a shallow box.
 * Tokens are Shippo's USPS flat-rate parcel templates.
 */
interface FlatRateContainer {
  template: string;
  /** Buyer-facing box name, e.g. "Medium Box". */
  label: string;
  interiorIn: [number, number, number];
}
const FLAT_RATE_MAX_WEIGHT_OZ = 70 * 16; // USPS flat-rate cap: 70 lb.
const FLAT_RATE_CONTAINERS: ReadonlyArray<FlatRateContainer> = [
  { template: "USPS_FlatRateEnvelope", label: "Envelope", interiorIn: [12.5, 9.5, 0.75] },
  { template: "USPS_SmallFlatRateBox", label: "Small Box", interiorIn: [8.625, 5.375, 1.625] },
  { template: "USPS_MediumFlatRateBox1", label: "Medium Box", interiorIn: [11, 8.5, 5.5] },
  { template: "USPS_LargeFlatRateBox", label: "Large Box", interiorIn: [12, 12, 5.5] },
];

/**
 * Which flat-rate containers a parcel qualifies for. A parcel qualifies only
 * when (a) all three dimensions are known/measured, (b) total weight is at or
 * under the 70 lb cap, and (c) it physically fits the container with rotation
 * allowed. Unknown dimensions return `[]` — we never offer a flat-rate box we
 * can't prove the goods fit into.
 */
export function eligibleFlatRateContainers(parcel: {
  weightOz: number;
  lengthIn: number;
  widthIn: number;
  heightIn: number;
}): ReadonlyArray<FlatRateContainer> {
  const dims = [parcel.lengthIn, parcel.widthIn, parcel.heightIn];
  if (dims.some((d) => !(d > 0))) return []; // dimensions unknown → can't prove fit
  if (parcel.weightOz > FLAT_RATE_MAX_WEIGHT_OZ) return [];
  const sortedParcel = [...dims].sort((a, b) => a - b);
  return FLAT_RATE_CONTAINERS.filter((c) => {
    const sortedBox = [...c.interiorIn].sort((a, b) => a - b);
    return sortedParcel.every((d, i) => d <= sortedBox[i]!);
  });
}

export interface RateResponse {
  /** Provider shipment id — held on the Order so we can purchase later. */
  shipmentId: string;
  rates: ShippingRate[];
}

export interface PurchaseLabelRequest {
  shipmentId: string;
  rateId: string;
  insuranceCents?: number;
  /** USD per 1 CAD — converts the purchased label's CAD cost to USD cents. */
  usdPerCad?: number;
}

export interface LabelResponse {
  trackingNumber: string;
  labelUrl: string;
  carrier: string;
  service: string;
  costCents: number;
}

/**
 * Verified tracker payload returned by `getTracker`. The webhook controller
 * uses this as the authoritative source of truth — never trusting the
 * incoming webhook body's claimed status.
 */
export interface TrackerSnapshot {
  carrier: string;
  trackingNumber: string;
  /** Canonical Shippo status, lowercased: "pre_transit" / "transit" / "delivered" / "returned" / "failure" / "unknown". */
  status: string;
  statusDetail: string | null;
  /** ISO 8601 string from the carrier, or null if not provided. */
  statusDate: string | null;
}

// ---------------------------------------------------------------------------
// Address validation
// ---------------------------------------------------------------------------

export interface AddressValidationRequest {
  line1: string;
  line2?: string | undefined;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

export interface AddressValidationOutcome {
  /**
   * "valid" — USPS/carrier database confirmed deliverable.
   * "needs_verification" — plausible but Shippo wants the vendor to confirm
   *                        (e.g. PO box, rural route, ambiguous unit).
   * "invalid" — USPS does not recognise this address.
   */
  outcome: "valid" | "needs_verification" | "invalid";
  /** Free-form provider note for the audit log + UI. */
  detail: string | null;
  /**
   * USPS-canonical form of the address (e.g. fixed casing, ZIP+4 added).
   * Returned even when outcome is "needs_verification" so the UI can show
   * a "Did you mean…?" prompt.
   */
  corrected: AddressValidationRequest | null;
  /** Shippo's address object id — useful for support tickets. */
  providerRef: string | null;
}

/** Structured address fields parsed from a single free-text string. */
export interface ParsedAddress {
  line1: string;
  line2: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
  phone: string | null;
}

// =============================================================================
// Shippo REST response shapes — narrow types covering only the fields we
// consume. Shippo adds new fields over time; keeping the surface small means
// new fields never break our code.
// =============================================================================

interface ShRate {
  object_id: string;
  provider: string;
  servicelevel?: { name?: string; token?: string };
  amount: string; // USD string, e.g. "8.40"
  currency?: string;
  estimated_days?: number | null;
}

interface ShShipment {
  object_id: string;
  rates?: ShRate[];
  messages?: Array<{ source?: string; code?: string; text?: string }>;
}

interface ShTransaction {
  object_id: string;
  /** "SUCCESS" | "QUEUED" | "ERROR" | "WAITING". */
  status: string;
  tracking_number?: string | null;
  label_url?: string | null;
  rate?: string | null; // rate object id (we resolve carrier/service from selected_rate when available)
  selected_rate?: ShRate | null;
  carrier?: string | null;
  servicelevel?: { name?: string } | null;
  messages?: Array<{ source?: string; code?: string; text?: string }>;
}

interface ShTrackingStatus {
  status?: string;
  status_details?: string | null;
  status_date?: string | null;
}

interface ShTrack {
  carrier?: string;
  tracking_number?: string;
  tracking_status?: ShTrackingStatus | null;
}

interface ShAddressValidationMessage {
  source?: string;
  code?: string;
  type?: string;
  text?: string;
}

interface ShAddressValidationResults {
  is_valid?: boolean;
  messages?: ShAddressValidationMessage[];
}

interface ShAddress {
  object_id?: string;
  /** "VALID" | "INVALID" | "UNKNOWN" — Shippo's canonical status. */
  object_state?: string;
  is_complete?: boolean;
  validation_results?: ShAddressValidationResults | null;
  /** USPS-canonical address (returned in the same response when valid). */
  name?: string | null;
  street1?: string;
  street2?: string | null;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
}

/** Raw response from Shippo's v2 address parser (GET /v2/addresses/parse). */
interface ShParsedAddress {
  address_line_1?: string;
  address_line_2?: string;
  city_locality?: string;
  state_province?: string;
  postal_code?: string;
  country_code?: string;
  phone?: string;
  email?: string;
}

// =============================================================================

@Injectable()
export class ShippoService {
  private readonly log = new Logger(ShippoService.name);
  private readonly cfg = loadConfig();
  private readonly baseUrl = "https://api.goshippo.com";
  /**
   * Pin the API version so Shippo can roll out breaking changes without
   * silently changing our payload shape. 2018-02-08 is their long-lived
   * stable major; bump deliberately when we've validated the new fields.
   */
  private readonly apiVersion = "2018-02-08";

  /** True when SHIPPO_API_KEY is set. Used by diagnostics / tests. */
  isLive(): boolean {
    return Boolean(this.cfg.SHIPPO_API_KEY);
  }

  /**
   * The sender ("ship from") address exactly as we send it to Shippo on
   * every shipment. This is the SINGLE SOURCE for the from-address: both
   * the shipment payload builder and the admin diagnostics readout call
   * this, so what an operator sees in the UI is byte-for-byte what prints
   * on the label.
   *
   * IMPORTANT: Shippo prints the phone from THIS payload (`address_from.phone`),
   * not from the saved address in the Shippo dashboard. The value comes from
   * the `WAREHOUSE_FROM_PHONE` environment variable — update it there (not in
   * the Shippo dashboard) to change the number on the label. We don't send a
   * separate `address_return`, so Shippo uses this same address (and phone)
   * as the return address too.
   */
  getShipFromAddress(override?: SenderOverride): {
    name: string;
    street1: string;
    street2: string;
    city: string;
    state: string;
    zip: string;
    country: string;
    phone: string;
    email: string;
  } {
    // USA + Canada (0082): an admin sender profile, when supplied, replaces the
    // env warehouse address verbatim. Without one, behaviour is unchanged.
    if (override) {
      return {
        name: override.name,
        street1: override.street1,
        street2: override.street2 ?? "",
        city: override.city,
        state: override.state,
        zip: override.zip,
        country: (override.country ?? "US").toUpperCase(),
        phone: override.phone,
        email: override.email,
      };
    }
    return {
      name: this.cfg.WAREHOUSE_FROM_NAME,
      street1: this.cfg.WAREHOUSE_FROM_STREET1,
      street2: this.cfg.WAREHOUSE_FROM_STREET2 ?? "",
      city: this.cfg.WAREHOUSE_FROM_CITY,
      state: this.cfg.WAREHOUSE_FROM_STATE,
      zip: this.cfg.WAREHOUSE_FROM_ZIP,
      country: "US",
      phone: this.cfg.WAREHOUSE_FROM_PHONE,
      // USPS rejects label purchase without sender email. See config.ts.
      email: this.cfg.WAREHOUSE_FROM_EMAIL,
    };
  }

  // ===========================================================================
  // Rates
  // ===========================================================================

  async getRates(req: RateRequest): Promise<RateResponse> {
    this.validateRateRequest(req);
    return this.isLive() ? this.getRatesLive(req) : this.getRatesStub(req);
  }

  private async getRatesLive(req: RateRequest): Promise<RateResponse> {
    // Shippo accepts weight in oz with up to 4-decimal precision; we round
    // to 0.1 so logging matches what carriers see on the label.
    const weightOz = Math.round(req.parcel.weightOz * 10) / 10;

    // Shippo's REST API requires positive dimensions. Our products allow
    // null dimensions (weight-only listings), which the parcel aggregator
    // emits as zeros. Substitute a 1-inch minimum so the carrier can still
    // produce rates from weight; the resulting envelope is "smallest
    // possible," which is the right semantic for a flat-pack / soft-good
    // listing without measured dimensions.
    const lengthIn = req.parcel.lengthIn > 0 ? req.parcel.lengthIn : 1;
    const widthIn = req.parcel.widthIn > 0 ? req.parcel.widthIn : 1;
    const heightIn = req.parcel.heightIn > 0 ? req.parcel.heightIn : 1;

    // Shippo creates the to_address + from_address inline as part of the
    // shipment payload. We pass them as objects rather than ID refs to
    // avoid the extra round-trip needed to pre-create address records.
    // Held in locals so the flat-rate shipments below can reuse them.
    //
    // Origin resolution (client Dec-2026: Canada stock was quoting from the US
    // warehouse, so CA and US rates were identical). getShipFromAddress only
    // knows the env (US) warehouse plus any explicit admin sender override — it
    // has no notion of the item's stock country. The storefront already computes
    // the correct per-country ship-from (shipFromFor(stockCountry)) and passes it
    // as req.fromAddress, so when there's no explicit senderOverride we overlay
    // that address's province / postal / country onto the base sender. For US
    // stock this is a no-op (it equals the env warehouse); for CA stock it flips
    // the origin to the Canadian warehouse so Shippo prices a Canadian shipment.
    const baseFrom = this.getShipFromAddress(req.senderOverride);
    const addressFrom =
      !req.senderOverride && req.fromAddress.postalCode
        ? {
            ...baseFrom,
            state: req.fromAddress.state || baseFrom.state,
            zip: req.fromAddress.postalCode || baseFrom.zip,
            country: (req.fromAddress.country || baseFrom.country).toUpperCase(),
          }
        : baseFrom;
    const addressTo: Record<string, string> = {
      // Recipient name as printed on the label. Trim and fall back to a
      // placeholder only if the caller genuinely has no name on file —
      // an empty string here would make USPS reject the label.
      name: req.toAddress.recipientName?.trim() || "Recipient",
      street1: req.toAddress.line1,
      street2: req.toAddress.line2 ?? "",
      city: req.toAddress.city,
      state: req.toAddress.state,
      zip: req.toAddress.postalCode,
      country: req.toAddress.country,
    };
    // Phone / email — only send when we actually have them. An empty
    // string is worse than an absent key: some carriers validate the
    // FORMAT of a present-but-blank phone and reject the shipment. UPS,
    // FedEx and every Canada shipment REQUIRE a recipient phone, which
    // is the single most common cause of "Shippo says the phone number
    // is wrong" even when the vendor entered one — historically we
    // never forwarded it.
    const toPhone = req.toAddress.phone?.trim();
    if (toPhone) addressTo.phone = toPhone;
    const toEmail = req.toAddress.email?.trim();
    if (toEmail) addressTo.email = toEmail;
    // carrier template. When set, Shippo
    // returns flat-rate / one-rate / simple-rate pricing for that
    // container. Shippo accepts either a `template` id OR raw dims;
    // when both are sent, the template's canonical dims take priority
    // and the passed dims are informational. We send both so the
    // dashboard's transactions view shows the physical parcel size.
    const parcel: Record<string, string> = {
      length: lengthIn.toString(),
      width: widthIn.toString(),
      height: heightIn.toString(),
      distance_unit: "in",
      weight: weightOz.toString(),
      mass_unit: "oz",
    };
    if (req.parcel.template) {
      parcel.template = req.parcel.template;
    }
    const body: Record<string, unknown> = {
      address_from: addressFrom,
      address_to: addressTo,
      parcels: [parcel],
      async: false,
    };
    // Signature-on-delivery is a shipment-level extra so it's priced into
    // the rates AND carried onto whatever label the operator later buys.
    const extra = this.buildShipmentExtra(req);
    if (extra) body.extra = extra;
    // International shipments require a customs declaration. Shippo accepts
    // it inline on the shipment payload.
    const customs = this.buildCustomsDeclaration(req);
    if (customs) body.customs_declaration = customs;

    const ship = await this.request<ShShipment>("POST", "/shipments/", body);
    if (!ship.rates || ship.rates.length === 0) {
      const reasons = (ship.messages ?? [])
        .filter((m) => m.text)
        .map((m) => `${m.source ?? "?"}: ${m.text ?? ""}`)
        .slice(0, 4)
        .join(" / ");
      throw new BadRequestException({
        code: "shippo_no_rates",
        message: `No shipping rates returned${reasons ? ` — ${reasons}` : ""}.`,
      });
    }

    const usdPerCad = req.usdPerCad ?? 1;
    const rates: ShippingRate[] = ship.rates.map((r) => ({
      rateId: r.object_id,
      shipmentId: ship.object_id,
      carrier: r.provider,
      service: r.servicelevel?.name ?? r.servicelevel?.token ?? "Standard",
      estimatedDeliveryDays: this.normalizeDeliveryDays(r.estimated_days),
      // USD cents (CAD rates converted via the Super-Admin FX rate).
      costCents: this.amountToUsdCents(r.amount, r.currency, usdPerCad),
      currency: (r.currency ?? "USD").toUpperCase(),
    }));

    // Flat-rate options live in their own per-container shipments (a Shippo
    // shipment prices exactly one parcel). Fetch them in parallel and merge.
    // Failures here must never sink the base quote — flat rate is additive.
    const flatRates = await this.getFlatRateOptions(req, addressFrom, addressTo);

    this.log.debug({
      msg: "getRates",
      shipmentId: ship.object_id,
      toState: req.toAddress.state,
      toZipPrefix: req.toAddress.postalCode.slice(0, 3),
      count: rates.length,
      flatRateCount: flatRates.length,
    });

    // Diagnostic (info level so it shows in production): which carriers did
    // Shippo actually return for this account/parcel? If this lists only one
    // carrier, the gap is the Shippo account (carrier accounts enabled on the
    // key), not our code — we return every rate Shippo gives us. Also surfaces
    // any Shippo `messages` explaining why a carrier was skipped.
    this.log.log({
      msg: "getRates.carriers",
      to: `${req.toAddress.city}, ${req.toAddress.state} ${req.toAddress.country}`,
      parcel: `${req.parcel.lengthIn}x${req.parcel.widthIn}x${req.parcel.heightIn} ${req.parcel.weightOz}oz`,
      carriers: [...new Set(rates.map((r) => r.carrier))],
      serviceCount: rates.length,
      shippoMessages: (ship.messages ?? [])
        .map((m) => `${m.source ?? "?"}: ${m.text ?? ""}`)
        .slice(0, 6),
    });

    return { shipmentId: ship.object_id, rates: [...rates, ...flatRates] };
  }

  /**
   * Returns USPS Priority Mail Flat Rate options for every container the
   * parcel fits, or `[]` when none qualify (unknown dims, over 70 lb, or
   * nothing fits). Each container is a separate Shippo shipment using its
   * flat-rate template; we keep only the genuinely flat-rate service levels
   * so we don't duplicate the weight-based rates from the base shipment.
   */
  private async getFlatRateOptions(
    req: RateRequest,
    addressFrom: Record<string, string>,
    addressTo: Record<string, string>,
  ): Promise<ShippingRate[]> {
    // USPS domestic flat-rate only. International uses its own flat-rate
    // services with customs, which we don't model here — skip so we don't
    // surface a domestic flat rate for a Canada shipment.
    if ((req.toAddress.country ?? "US").toUpperCase() !== "US") return [];

    const eligible = eligibleFlatRateContainers(req.parcel);
    if (eligible.length === 0) return [];

    const extra = this.buildShipmentExtra(req);
    const weightOz = Math.max(1, Math.round(req.parcel.weightOz));
    const perContainer = await Promise.all(
      eligible.map(async (c) => {
        try {
          const flatBody: Record<string, unknown> = {
            address_from: addressFrom,
            address_to: addressTo,
            // A flat-rate template replaces explicit dimensions — USPS prices
            // by the box, not by size, as long as weight stays under the cap.
            parcels: [{ template: c.template, weight: weightOz.toString(), mass_unit: "oz" }],
            async: false,
          };
          if (extra) flatBody.extra = extra;
          const ship = await this.request<ShShipment>("POST", "/shipments/", flatBody);
          // Shippo prices a flat-rate box under the standard "Priority Mail"
          // service (token `usps_priority`) — the service NAME does not say
          // "flat rate", so we must match the service, not a label. Keep only
          // Priority Mail (the flat-rate-bearing service) to avoid duplicating
          // the weight-based rates the base shipment already returned, then
          // relabel with the box name so the buyer sees which container it is.
          return (ship.rates ?? [])
            .filter((r) => {
              const token = (r.servicelevel?.token ?? "").toLowerCase();
              const name = (r.servicelevel?.name ?? "").toLowerCase();
              return (
                token === "usps_priority" ||
                name === "priority mail" ||
                name.includes("flat rate")
              );
            })
            .map<ShippingRate>((r) => ({
              rateId: r.object_id,
              shipmentId: ship.object_id,
              carrier: r.provider,
              service: `Priority Mail Flat Rate · ${c.label}`,
              estimatedDeliveryDays: this.normalizeDeliveryDays(r.estimated_days),
              costCents: this.amountToUsdCents(r.amount, r.currency, req.usdPerCad ?? 1),
              currency: (r.currency ?? "USD").toUpperCase(),
            }));
        } catch (err) {
          this.log.warn({ msg: "flat-rate lookup failed", template: c.template, err: `${err}` });
          return [];
        }
      }),
    );
    return perContainer.flat();
  }

  // ---------------------------------------------------------------------------

  /**
   * Builds Shippo's shipment-level `extra` object from the requested
   * add-ons, or `undefined` when none apply. Signature confirmation must
   * live here (not on the transaction) so it's both priced into the rates
   * and carried onto the purchased label. Insurance is added at purchase
   * time (see purchaseLabelLive) to avoid double-charging.
   */
  private buildShipmentExtra(req: RateRequest): Record<string, unknown> | undefined {
    const extra: Record<string, unknown> = {};
    if (req.signatureConfirmation) {
      // Shippo signature_confirmation tokens: STANDARD | ADULT | ...
      extra.signature_confirmation = req.signatureConfirmation;
    }
    if (req.alcohol) {
      extra.alcohol = { contains_alcohol: true, recipient_type: req.alcohol.recipientType };
    }
    if (req.dryIce) {
      // Shippo dry_ice weight is in the shipment's mass unit; we send lb.
      extra.dry_ice = {
        contains_dry_ice: true,
        weight: (Math.max(0.1, req.dryIce.weightOz) / 16).toFixed(2),
        weight_unit: "lb",
      };
    }
    if (req.lithiumBatteries) {
      // Best-effort pass-through; carriers that don't rate lithium via the
      // API simply ignore it.
      extra.lithium_batteries = true;
    }
    return Object.keys(extra).length > 0 ? extra : undefined;
  }

  /**
   * Builds Shippo's inline `customs_declaration` for international
   * shipments, or `undefined` for domestic. Each item carries a
   * description, quantity, per-unit net weight/value and origin so the
   * carrier can generate the CN22/CN23. Duties default to DDU (billed to
   * the recipient) unless the caller specifies otherwise.
   */
  private buildCustomsDeclaration(req: RateRequest): Record<string, unknown> | undefined {
    const customs = req.customs;
    if (!customs || customs.items.length === 0) return undefined;
    return {
      certify: true,
      certify_signer: customs.signer,
      contents_type: customs.contentsType,
      non_delivery_option: "RETURN",
      incoterm: customs.incoterm ?? "DDU",
      items: customs.items.map((it) => ({
        description: it.description,
        quantity: it.quantity,
        net_weight: (Math.max(0.1, it.netWeightOz) / 16).toFixed(4), // oz → lb
        mass_unit: "lb",
        value_amount: (it.valueCents / 100).toFixed(2),
        value_currency: "USD",
        origin_country: it.originCountry,
        ...(it.hsCode ? { tariff_number: it.hsCode } : {}),
      })),
    };
  }

  private getRatesStub(req: RateRequest): Promise<RateResponse> {
    const lbs = req.parcel.weightOz / 16;
    const dimWeight = (req.parcel.lengthIn * req.parcel.widthIn * req.parcel.heightIn) / 139;
    const billingWeight = Math.max(lbs, dimWeight);

    const baseUSPS = Math.ceil(750 + billingWeight * 95);
    const baseUPS = Math.ceil(900 + billingWeight * 130);
    const baseFedEx = Math.ceil(950 + billingWeight * 145);

    const shipmentId = `shp_stub_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const rates: ShippingRate[] = [
      {
        rateId: `rate_stub_usps_priority_${shipmentId}`,
        shipmentId,
        carrier: "USPS",
        service: "Priority Mail",
        estimatedDeliveryDays: 3,
        costCents: baseUSPS,
        currency: "USD",
      },
      {
        rateId: `rate_stub_ups_ground_${shipmentId}`,
        shipmentId,
        carrier: "UPS",
        service: "Ground",
        estimatedDeliveryDays: 4,
        costCents: baseUPS,
        currency: "USD",
      },
      {
        rateId: `rate_stub_fedex_home_${shipmentId}`,
        shipmentId,
        carrier: "FedEx",
        service: "Home Delivery",
        estimatedDeliveryDays: 5,
        costCents: baseFedEx,
        currency: "USD",
      },
    ];

    // Mirror the live path: surface flat-rate options for every container the
    // parcel actually fits, so the dev/test quote view matches production.
    const FLAT_RATE_STUB_CENTS: Record<string, { service: string; cents: number }> = {
      USPS_FlatRateEnvelope: { service: "Priority Mail Flat Rate Envelope", cents: 1010 },
      USPS_SmallFlatRateBox: { service: "Priority Mail Flat Rate Small Box", cents: 1065 },
      USPS_MediumFlatRateBox1: { service: "Priority Mail Flat Rate Medium Box", cents: 1810 },
      USPS_LargeFlatRateBox: { service: "Priority Mail Flat Rate Large Box", cents: 2395 },
    };
    for (const c of eligibleFlatRateContainers(req.parcel)) {
      const meta = FLAT_RATE_STUB_CENTS[c.template];
      if (!meta) continue;
      rates.push({
        rateId: `rate_stub_${c.template.toLowerCase()}_${shipmentId}`,
        shipmentId,
        carrier: "USPS",
        service: meta.service,
        estimatedDeliveryDays: 3,
        costCents: meta.cents,
        currency: "USD",
      });
    }

    this.log.debug({
      msg: "getRates (stub)",
      toZipPrefix: req.toAddress.postalCode.slice(0, 3),
      billingWeight,
      count: rates.length,
    });
    return Promise.resolve({ shipmentId, rates });
  }

  // ===========================================================================
  // Purchase a label
  // ===========================================================================

  async purchaseLabel(req: PurchaseLabelRequest): Promise<LabelResponse> {
    if (!req.shipmentId || !req.rateId) {
      throw new BadRequestException({
        code: "shippo_invalid_purchase",
        message: "shipmentId and rateId are required to purchase a label.",
      });
    }
    return this.isLive() ? this.purchaseLabelLive(req) : this.purchaseLabelStub(req);
  }

  private async purchaseLabelLive(req: PurchaseLabelRequest): Promise<LabelResponse> {
    // Shippo's `transactions` endpoint takes the rate id and creates the
    // label synchronously when `async: false`. There's no shipment-level
    // idempotency the way EasyPost provided — we rely on our own webhook
    // dedup + the order's `ratePurchasedRef` to guarantee one charge.
    const body: Record<string, unknown> = {
      rate: req.rateId,
      label_file_type: "PDF",
      async: false,
    };
    // Shippo's insurance API takes an object with amount + currency. Only
    // include when the caller asked for it AND the amount is non-trivial.
    if (req.insuranceCents && req.insuranceCents > 0) {
      body.insurance = {
        amount: (req.insuranceCents / 100).toFixed(2),
        currency: "USD",
        provider: "FEDEX", // ignored when carrier mismatches; safe sentinel
      };
    }

    const tx = await this.request<ShTransaction>("POST", "/transactions/", body);
    if (tx.status !== "SUCCESS") {
      const reasons = (tx.messages ?? [])
        .filter((m) => m.text)
        .map((m) => `${m.source ?? "?"}: ${m.text ?? ""}`)
        .slice(0, 4)
        .join(" / ");
      this.log.error({
        msg: "purchaseLabel — non-SUCCESS status",
        status: tx.status,
        txId: tx.object_id,
      });
      throw new ServiceUnavailableException({
        code: "shippo_purchase_failed",
        message: reasons || `Label purchase failed (status: ${tx.status}).`,
      });
    }

    const tracking = tx.tracking_number;
    const labelUrl = tx.label_url;
    if (!tracking || !labelUrl) {
      this.log.error({
        msg: "purchaseLabel — incomplete response",
        txId: tx.object_id,
        hasTracking: Boolean(tracking),
        hasLabel: Boolean(labelUrl),
      });
      throw new ServiceUnavailableException({
        code: "shippo_purchase_incomplete",
        message: "Carrier purchase succeeded but tracking or label was missing.",
      });
    }

    // Shippo's `transactions` response in API v2018-02-08 returns `rate`
    // as a string ID, not an expanded object — so `selected_rate` and
    // top-level `carrier` are both undefined here. Without expanding, we'd
    // fall back to "Unknown" and the vendor's shipped-order email would
    // read "Unknown picked it up". Fetch the rate explicitly to get the
    // real carrier + service + amount.
    //
    // Best-effort: if the rate lookup fails (rate id rotated, transient
    // 5xx, etc.) we still return the label — better to ship with imperfect
    // carrier metadata than fail the whole transaction.
    let rateExpanded: ShRate | undefined;
    try {
      rateExpanded = await this.request<ShRate>(
        "GET",
        `/rates/${encodeURIComponent(req.rateId)}`,
      );
    } catch (err) {
      this.log.warn({
        msg: "purchaseLabel — rate expansion failed; falling back to transaction fields",
        rateId: req.rateId,
        err: (err as Error)?.message,
      });
    }

    return {
      trackingNumber: tracking,
      labelUrl,
      carrier:
        rateExpanded?.provider ??
        tx.selected_rate?.provider ??
        tx.carrier ??
        "Unknown",
      service:
        rateExpanded?.servicelevel?.name ??
        rateExpanded?.servicelevel?.token ??
        tx.selected_rate?.servicelevel?.name ??
        tx.servicelevel?.name ??
        "Standard",
      // USD cents — convert the purchased label's cost if the carrier quoted
      // CAD (Canada), using the Super-Admin FX rate, so recorded cost matches
      // what the USD wallet was charged.
      costCents: rateExpanded
        ? this.amountToUsdCents(rateExpanded.amount, rateExpanded.currency, req.usdPerCad ?? 1)
        : tx.selected_rate
          ? this.amountToUsdCents(tx.selected_rate.amount, tx.selected_rate.currency, req.usdPerCad ?? 1)
          : 0,
    };
  }

  private purchaseLabelStub(req: PurchaseLabelRequest): Promise<LabelResponse> {
    const tracking = `9400${Math.floor(Math.random() * 1e16)
      .toString()
      .padStart(16, "0")}`;
    return Promise.resolve({
      trackingNumber: tracking,
      labelUrl: `https://stub.shippo.local/labels/${req.shipmentId}.pdf`,
      carrier: req.rateId.includes("usps")
        ? "USPS"
        : req.rateId.includes("ups")
          ? "UPS"
          : "FedEx",
      service: "Stub Service",
      costCents: 0,
    });
  }

  // ===========================================================================
  // Tracker — used by the webhook handler for API callback verification.
  //
  // Shippo doesn't HMAC-sign webhooks. To defend against forged events we
  // make an authenticated GET against /tracks/{carrier}/{tracking_number}
  // and treat the API response as authoritative. Returns null if Shippo
  // doesn't know the tracker — in that case the controller drops the event.
  // ===========================================================================

  async getTracker(carrier: string, trackingNumber: string): Promise<TrackerSnapshot | null> {
    if (!this.isLive()) {
      // In stub mode we fully trust the (test-only) webhook payload — there's
      // no real API to call back against. Tests can override this method.
      return null;
    }
    if (!carrier || !trackingNumber) return null;

    try {
      const t = await this.request<ShTrack>(
        "GET",
        `/tracks/${encodeURIComponent(carrier)}/${encodeURIComponent(trackingNumber)}`,
      );
      const status = t.tracking_status?.status?.toLowerCase() ?? "unknown";
      return {
        carrier: t.carrier ?? carrier,
        trackingNumber: t.tracking_number ?? trackingNumber,
        status,
        statusDetail: t.tracking_status?.status_details ?? null,
        statusDate: t.tracking_status?.status_date ?? null,
      };
    } catch (err) {
      // A 404 means Shippo doesn't recognise the tracker — likely a forged
      // event. We surface this as `null` so the controller can drop the
      // event quietly without raising a 5xx (which would make Shippo retry).
      if (err instanceof BadRequestException) {
        const code = (err.getResponse() as { code?: string }).code;
        if (code === "shippo_not_found") return null;
      }
      throw err;
    }
  }

  // ===========================================================================
  // Address validation
  //
  // Shippo exposes `POST /addresses/` with `validate: true` — same USPS-CASS
  // certified database carriers use later. Catching invalid addresses HERE
  // prevents the worst failure mode in fulfillment: vendor pays, order is
  // ALLOCATED, label can't be purchased because USPS rejects the address.
  //
  // Three outcomes:
  //   - valid              — proceed to order creation.
  //   - needs_verification — UI surfaces a "Did you mean…?" prompt.
  //   - invalid            — block order creation with a structured error.
  // ===========================================================================

  async validateAddress(req: AddressValidationRequest): Promise<AddressValidationOutcome> {
    const country = req.country.trim().toUpperCase();

    // Address VALIDATION here is USPS-backed, which only covers US addresses.
    // For any other country (e.g. Canada) USPS has no record to match, so the
    // endpoint returns is_valid=false and we used to hard-reject every non-US
    // address — which parked every Canadian storefront order ON_HOLD with
    // "Address couldn't be verified," even though Shippo rates and buys labels
    // to Canada just fine. We DON'T validate non-US addresses here; we surface
    // them as needs_verification (non-blocking) and let the carrier validate
    // the address for real at label purchase. Which countries we ship to at all
    // is enforced upstream at intake (the recipient schema), not here.
    if (country !== "US") {
      // Still catch an obviously empty address regardless of country.
      if (!req.line1?.trim() || !req.city?.trim() || !req.postalCode?.trim()) {
        return {
          outcome: "invalid",
          detail: "Address is missing street, city, or postal code.",
          corrected: null,
          providerRef: null,
        };
      }
      return {
        outcome: "needs_verification",
        detail:
          "Address is outside the US and isn't USPS-verified; the carrier confirms it at label purchase.",
        corrected: null,
        providerRef: null,
      };
    }

    // US: full completeness check, then USPS validation.
    if (!req.line1?.trim() || !req.city?.trim() || !req.state?.trim() || !req.postalCode?.trim()) {
      return {
        outcome: "invalid",
        detail: "Address is missing street, city, state, or ZIP.",
        corrected: null,
        providerRef: null,
      };
    }
    return this.isLive() ? this.validateAddressLive(req) : this.validateAddressStub(req);
  }

  /**
   * Parse a single free-text address string into structured fields via
   * Shippo's v2 address parser (GET /v2/addresses/parse). Best results when
   * the input is comma-delimited in the order: line1, line2, city, state,
   * ZIP, country — but the parser tolerates loose input. Returns blank fields
   * for anything it can't extract so the caller can populate what it got and
   * let the user fill the rest.
   */
  async parseAddress(raw: string): Promise<ParsedAddress> {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new BadRequestException({
        code: "address_parse_empty",
        message: "Provide an address to parse.",
      });
    }

    // The deterministic local parser is the reliable path — it handles
    // the standard US layouts (incl. "City, ST ZIP" in one segment) with
    // no network dependency. Shippo has no dependable free-text parse
    // endpoint, so it's only an optional enhancement below.
    const local = parseUsAddress(trimmed);
    if (!this.isLive()) return local;

    // If live, try Shippo but only trust it when it actually extracted
    // the essentials; otherwise fall back to the local parse. Any error
    // (including a missing/renamed endpoint) also falls back — the
    // shortcut must never hard-fail the vendor's order form.
    try {
      const parsed = await this.request<ShParsedAddress>(
        "GET",
        `/v2/addresses/parse?address=${encodeURIComponent(trimmed)}`,
      );
      const rawState = (parsed.state_province ?? "").trim();
      const fromShippo: ParsedAddress = {
        line1: parsed.address_line_1?.trim() ?? "",
        line2: parsed.address_line_2?.trim() || null,
        city: parsed.city_locality?.trim() ?? "",
        // Normalise to a 2-letter code so it matches the state <select>
        // on the form. Shippo may return a full name ("Maryland") or a
        // code; both map to "MD". Unknown values fall back to uppercase.
        state: toStateAbbr(rawState) ?? rawState.toUpperCase(),
        postalCode: parsed.postal_code?.trim() ?? "",
        country: (parsed.country_code ?? "US").trim().toUpperCase() || "US",
        phone: parsed.phone?.trim() || null,
      };
      if (
        fromShippo.line1 &&
        fromShippo.city &&
        fromShippo.state &&
        fromShippo.postalCode
      ) {
        return fromShippo;
      }
      return local;
    } catch {
      return local;
    }
  }

  private async validateAddressLive(req: AddressValidationRequest): Promise<AddressValidationOutcome> {
    const body = {
      // Shippo's address endpoint requires a non-empty name to validate; we
      // pass a placeholder if the caller didn't supply one (the recipient
      // name is gathered separately on our side).
      name: "Recipient",
      street1: req.line1.trim(),
      street2: req.line2?.trim() ?? "",
      city: req.city.trim(),
      state: req.state.trim().toUpperCase(),
      zip: req.postalCode.trim().toUpperCase(),
      country: req.country.trim().toUpperCase(),
      validate: true,
    };

    let resp: ShAddress;
    try {
      resp = await this.request<ShAddress>("POST", "/addresses/", body);
    } catch (err) {
      // A 4xx from Shippo's address endpoint usually means malformed input
      // — surface that to the caller as `invalid` rather than letting the
      // BadRequestException escape and 4xx the vendor's whole order form.
      if (err instanceof BadRequestException) {
        const r = err.getResponse() as { message?: string };
        return {
          outcome: "invalid",
          detail: r.message ?? "Address rejected by validator.",
          corrected: null,
          providerRef: null,
        };
      }
      throw err;
    }

    const isValid = resp.validation_results?.is_valid === true;
    // Shippo's `messages` array carries the validation reasons. Hoist the
    // first text-bearing message for our UI; the full list is logged.
    const messageText = (resp.validation_results?.messages ?? [])
      .map((m) => m.text)
      .filter((t): t is string => Boolean(t))
      .slice(0, 4)
      .join(" / ");

    // The corrected/canonical form Shippo emits is in the same response.
    // We always return it — UI can show "did you mean…" or auto-apply.
    const corrected: AddressValidationRequest = {
      line1: resp.street1 ?? req.line1,
      line2: resp.street2 ?? req.line2,
      city: resp.city ?? req.city,
      state: (resp.state ?? req.state).toUpperCase(),
      postalCode: (resp.zip ?? req.postalCode).toUpperCase(),
      country: (resp.country ?? req.country).toUpperCase(),
    };

    if (!isValid) {
      return {
        outcome: "invalid",
        detail: messageText || "USPS does not recognise this address.",
        corrected,
        providerRef: resp.object_id ?? null,
      };
    }

    // Shippo flags some "VALID but warn me" cases by setting is_valid=true
    // alongside a non-empty messages array (typical for PO boxes, rural
    // routes, missing apartment numbers). Surface those as
    // needs_verification so the UI can prompt before the vendor pays.
    const hasWarnings = (resp.validation_results?.messages ?? []).length > 0;
    if (hasWarnings) {
      return {
        outcome: "needs_verification",
        detail: messageText || "Address is valid but requires confirmation.",
        corrected,
        providerRef: resp.object_id ?? null,
      };
    }

    return {
      outcome: "valid",
      detail: null,
      corrected,
      providerRef: resp.object_id ?? null,
    };
  }

  private validateAddressStub(req: AddressValidationRequest): Promise<AddressValidationOutcome> {
    // Dev stub — preserves enough heuristic checks that local tests don't
    // accidentally exercise the "invalid" path with valid-shaped input.
    // PO box detection runs here because some carriers refuse them and the
    // PRD calls it out as a soft-warn class.
    if (/\bP\.?\s*O\.?\s*BOX\b/i.test(req.line1)) {
      return Promise.resolve({
        outcome: "needs_verification",
        detail: "PO Box detected. Some services (e.g. UPS) refuse delivery.",
        corrected: {
          ...req,
          state: req.state.toUpperCase(),
          postalCode: req.postalCode.toUpperCase(),
        },
        providerRef: `stub-${Date.now()}`,
      });
    }
    return Promise.resolve({
      outcome: "valid",
      detail: null,
      corrected: {
        ...req,
        state: req.state.toUpperCase(),
        postalCode: req.postalCode.toUpperCase(),
      },
      providerRef: `stub-${Date.now()}`,
    });
  }

  // ===========================================================================
  // Webhook path-secret verification.
  //
  // Shippo doesn't HMAC-sign webhooks. The dashboard configuration puts our
  // secret on the URL as a query parameter; the controller pulls it out of
  // the request and asks us to compare. Constant-time so a forged secret
  // can't be discovered via side-channel timing.
  //
  // Behaviour matrix:
  //   - production              — secret REQUIRED at boot (config asserts).
  //   - dev/test, no secret set — accept the request (ergonomic), log a warn.
  //   - dev/test, secret set    — verify like prod (so tests can exercise it).
  // ===========================================================================

  verifyWebhookSecret(presented: string | undefined): boolean {
    const expected = this.cfg.SHIPPO_WEBHOOK_SECRET;
    if (!expected) {
      this.log.warn(
        "SHIPPO_WEBHOOK_SECRET not set — accepting webhook unverified (dev only)",
      );
      return true;
    }
    if (!presented || typeof presented !== "string") return false;
    const a = Buffer.from(presented);
    const b = Buffer.from(expected);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  // ===========================================================================
  // Internals
  // ===========================================================================

  /**
   * Common HTTP path. Shippo authenticates with a custom header scheme:
   *   Authorization: ShippoToken <token>
   * (NOT "Bearer", NOT Basic). The API version pin protects us from breaking
   * changes Shippo rolls out under newer versions.
   */
  private async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const apiKey = this.cfg.SHIPPO_API_KEY;
    if (!apiKey) {
      throw new ServiceUnavailableException({
        code: "shippo_not_configured",
        message: "Shippo integration is not configured.",
      });
    }

    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `ShippoToken ${apiKey}`,
      "Shippo-API-Version": this.apiVersion,
      Accept: "application/json",
      "User-Agent": "usa-errands-api/1.0 (+https://myusaerrands.com)",
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }

    const MAX_ATTEMPTS = 3;
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.cfg.SHIPPO_TIMEOUT_MS);
      try {
        const res = await fetch(url, { ...init, signal: controller.signal });
        const text = await res.text();
        const json = text ? this.safeParse(text) : {};

        if (res.ok) {
          return json as T;
        }

        // 404 — surfaced separately so getTracker can downgrade to null.
        if (res.status === 404) {
          throw new BadRequestException({
            code: "shippo_not_found",
            message: "Resource not found.",
          });
        }

        // Other 4xx: do not retry. Map to a structured error.
        if (res.status >= 400 && res.status < 500) {
          throw this.mapErrorResponse(res.status, json);
        }

        lastError = new Error(`Shippo ${method} ${path} → ${res.status} ${res.statusText}`);
      } catch (err) {
        if (err instanceof BadRequestException || err instanceof ServiceUnavailableException) {
          throw err;
        }
        lastError = err;
      } finally {
        clearTimeout(timer);
      }

      if (attempt < MAX_ATTEMPTS) {
        const backoffMs = attempt * 250 + Math.floor(Math.random() * 200);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }
    }

    this.log.error({ err: (lastError as Error)?.message, path }, "Shippo request failed");
    throw new ServiceUnavailableException({
      code: "shippo_unavailable",
      message: "Shipping provider is temporarily unavailable. Please try again.",
    });
  }

  private mapErrorResponse(status: number, body: unknown): BadRequestException {
    // Shippo returns error details under various shapes — `detail`, `message`,
    // or a top-level array. Probe in order.
    const b = body as Record<string, unknown> | undefined;
    const message =
      (b && typeof b["detail"] === "string" && (b["detail"] as string)) ||
      (b && typeof b["message"] === "string" && (b["message"] as string)) ||
      `Shippo rejected the request (HTTP ${status}).`;
    return new BadRequestException({ code: "shippo_bad_request", message });
  }

  private safeParse(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      return { detail: text.slice(0, 400) };
    }
  }

  private validateRateRequest(req: RateRequest): void {
    if (req.parcel.weightOz <= 0) {
      throw new BadRequestException({
        code: "shippo_invalid_weight",
        message: "Parcel weight must be positive.",
      });
    }
    // Dimensions are optional on the product side — vendors may not have
    // measured them yet. Reject only NEGATIVE values (clear data error);
    // zero/missing values are substituted with a 1-inch minimum below in
    // getRatesLive so Shippo can still rate from weight alone.
    if (req.parcel.lengthIn < 0 || req.parcel.widthIn < 0 || req.parcel.heightIn < 0) {
      throw new BadRequestException({
        code: "shippo_invalid_parcel",
        message: "Parcel dimensions cannot be negative.",
      });
    }
    // We ship FROM a US or Canada warehouse TO the US or Canada. Anything else
    // is not supported yet. (Canada added migration 0055 — customs declaration
    // is attached automatically for the international leg. CA-origin added so
    // Canadian stock can quote CA->CA domestic and CA->US international.)
    const supported = new Set(["US", "CA"]);
    const dest = (req.toAddress.country ?? "US").toUpperCase();
    const origin = (req.fromAddress.country ?? "US").toUpperCase();
    if (!supported.has(origin) || !supported.has(dest)) {
      throw new BadRequestException({
        code: "shippo_intl_unsupported",
        message: "We ship between the US and Canada only.",
      });
    }
  }

  /**
   * Shippo returns rates as USD strings like "8.40". Convert to integer
   * cents without float arithmetic — "8.41" can't be represented exactly as
   * a JS number.
   */
  /**
   * Convert a Shippo rate amount (a dollar string in the carrier's currency)
   * to USD cents. Vendor wallets are USD; Canadian carriers (Canada Post, UPS
   * Canada) quote in CAD, so a CAD amount is multiplied by the Super-Admin FX
   * rate (usdPerCad). USD (or any non-CAD) amounts pass through unchanged.
   */
  private amountToUsdCents(amount: string, currency: string | undefined, usdPerCad: number): number {
    const cents = this.dollarsToCents(amount);
    if ((currency ?? "USD").toUpperCase() === "CAD") {
      return Math.max(0, Math.round(cents * (usdPerCad > 0 ? usdPerCad : 1)));
    }
    return cents;
  }

  private dollarsToCents(dollars: string): number {
    const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(dollars.trim());
    if (!m) {
      throw new ServiceUnavailableException({
        code: "shippo_bad_rate",
        message: `Unparseable rate from Shippo: "${dollars}"`,
      });
    }
    const whole = parseInt(m[1] ?? "0", 10);
    const fracStr = (m[2] ?? "").padEnd(2, "0");
    const frac = parseInt(fracStr, 10);
    return whole * 100 + frac;
  }

  private normalizeDeliveryDays(value: number | null | undefined): number {
    // Carriers don't always return a delivery estimate. Fall back to 5
    // (USPS Ground average) rather than throwing.
    return Math.max(1, Math.min(14, value ?? 5));
  }
}
