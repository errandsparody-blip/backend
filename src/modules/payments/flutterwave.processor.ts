/**
 * FlutterwaveProcessor — storefront payments via Flutterwave (replaces the
 * earlier Paystack rail). Flutterwave is used instead of Paystack because a
 * single Flutterwave account covers 30+ African countries, so one integration
 * pays vendors into their own local bank across countries — no per-country
 * account juggling.
 *
 * Onboarding: the vendor's payout destination is a Flutterwave SUBACCOUNT
 * created from their bank details (bank code + account number + country).
 *
 * Charge: a Standard payment (`POST /v3/payments`) with a `subaccounts` split.
 * We use a per-transaction `flat` commission so USA Errands keeps
 * `platformFeeCents` (shipping + fulfillment + tax) and the vendor's subaccount
 * receives the remainder (the product amount). Flutterwave amounts are in the
 * MAJOR currency unit (e.g. dollars/naira), NOT minor units — we convert from
 * the interface's integer cents on the way in and back on the way out.
 *
 * The secret key + fetch implementation are constructor-injectable so unit
 * tests run without network or real keys.
 */
import { Injectable, Logger, Optional } from "@nestjs/common";
import { timingSafeEqual } from "crypto";

import { loadConfig } from "../../common/config";

import {
  PaymentProcessor,
  type CheckoutResult,
  type CreateCheckoutArgs,
  type ParsedPaymentEvent,
  type PayoutAccountSnapshot,
  type PlatformCheckoutArgs,
  type ProcessorKey,
  type TransferResult,
  type VendorTransferArgs,
} from "./payment-processor.interface";

type FetchFn = typeof fetch;

const FLW_BASE = "https://api.flutterwave.com/v3";

export interface CreateSubaccountArgs {
  businessName: string;
  /** Required by Flutterwave for subaccount creation. */
  businessEmail: string;
  /** Flutterwave bank code (from listBanks). */
  accountBank: string;
  accountNumber: string;
  /** ISO country code of the bank account, e.g. "NG", "GH", "KE". */
  country: string;
  businessMobile?: string;
  /**
   * Country-specific extras Flutterwave requires for some banks:
   *   US → { swiftCode, routingNumber }
   *   GH/UG/RW/TZ → { bank_branch }
   */
  meta?: Record<string, string>;
}

@Injectable()
export class FlutterwaveProcessor extends PaymentProcessor {
  readonly key: ProcessorKey = "FLUTTERWAVE";
  private readonly logger = new Logger(FlutterwaveProcessor.name);
  private readonly secretKey: string;
  /** Dashboard-configured secret hash Flutterwave echoes in the verif-hash header. */
  private readonly secretHash: string;
  private readonly fetchFn: FetchFn;

  constructor(
    @Optional() secretKey?: string,
    @Optional() secretHash?: string,
    @Optional() fetchFn?: FetchFn,
  ) {
    super();
    // Trim the credentials. A key pasted into the hosting env with a trailing
    // newline or stray whitespace is "present" (length > 0) but produces a
    // malformed Authorization header, so Flutterwave serves an HTML error page
    // and every call fails with a JSON-parse error. Trimming defends against
    // that common cause of a "configured but won't authenticate" key.
    this.secretKey = (secretKey ?? process.env.FLUTTERWAVE_SECRET_KEY ?? "").trim();
    this.secretHash = (secretHash ?? process.env.FLUTTERWAVE_SECRET_HASH ?? "").trim();
    this.fetchFn = fetchFn ?? globalThis.fetch;
  }

  isConfigured(): boolean {
    return this.secretKey.length > 0;
  }

  private async call<T>(path: string, method: "GET" | "POST", body?: unknown): Promise<T> {
    if (!this.isConfigured()) throw new Error("Flutterwave is not configured.");
    const res = await this.fetchFn(`${FLW_BASE}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/json",
        // Send an explicit User-Agent + Accept. Flutterwave's edge (Cloudflare)
        // can serve an HTML bot-challenge to server-to-server requests that omit
        // a User-Agent, which then fails JSON parsing and breaks every call.
        "User-Agent": "USAErrands/1.0 (+https://myusaerrands.com)",
        Accept: "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Read the body as text first so a non-JSON response (an HTML error page
    // from an invalid key, a WAF/Cloudflare block, or an API outage) produces a
    // clear, actionable error instead of a cryptic "Unexpected token '<'" JSON
    // parse failure that bubbles up as a 500 with no clue to the cause.
    const raw = await res.text();
    let json: { status?: string; message?: string; data?: T } | null = null;
    try {
      json = JSON.parse(raw) as { status?: string; message?: string; data?: T };
    } catch {
      json = null;
    }
    if (!json) {
      throw new Error(
        `Flutterwave ${method} ${path} returned a non-JSON response (HTTP ${res.status}). ` +
          `This usually means the secret key is invalid/expired or the API is unreachable. ` +
          `Check the Flutterwave key in the hosting environment.`,
      );
    }
    if (!res.ok || json.status !== "success") {
      throw new Error(`Flutterwave ${method} ${path} failed: ${json.message ?? res.status}`);
    }
    return json.data as T;
  }

  /** Create a payout subaccount from the vendor's bank details. */
  async createSubaccount(args: CreateSubaccountArgs): Promise<{ externalAccountId: string }> {
    try {
      const data = await this.call<{ subaccount_id: string }>("/subaccounts", "POST", {
        account_bank: args.accountBank,
        account_number: args.accountNumber,
        business_name: args.businessName,
        business_email: args.businessEmail,
        business_mobile: args.businessMobile ?? "",
        country: args.country,
        // Defaults; the real split is set per-transaction as a flat commission in
        // createCheckout, so the platform keeps exactly shipping + fulfillment + tax.
        split_type: "percentage",
        split_value: 0,
        ...(args.meta ? { meta: args.meta } : {}),
      });
      return { externalAccountId: data.subaccount_id };
    } catch (err) {
      // Idempotent connect: Flutterwave rejects a duplicate bank+account with
      // "A subaccount with the account number and bank already exists". That's not
      // a failure for us — the payout destination is already there, so look it up
      // and reuse its id instead of surfacing an error to the vendor.
      if (err instanceof Error && /already exists/i.test(err.message)) {
        const existing = await this.findSubaccountByAccountNumber(args.accountNumber);
        if (existing) return { externalAccountId: existing };
      }
      throw err;
    }
  }

  /** Find an existing subaccount's id by its settlement account number. */
  private async findSubaccountByAccountNumber(accountNumber: string): Promise<string | null> {
    const data = await this.call<
      Array<{ subaccount_id?: string; account_number?: string }>
    >(`/subaccounts?account_number=${encodeURIComponent(accountNumber)}`, "GET");
    const list = Array.isArray(data) ? data : [];
    const match =
      list.find((s) => s.account_number === accountNumber) ?? list[0];
    return match?.subaccount_id ?? null;
  }

  /** List settlement banks (name + code) for a country's bank picker. */
  async listBanks(country = "NG"): Promise<Array<{ name: string; code: string }>> {
    const data = await this.call<Array<{ id: number; code: string; name: string }>>(
      `/banks/${encodeURIComponent(country.toUpperCase())}`,
      "GET",
    );
    return (data ?? []).map((b) => ({ name: b.name, code: b.code }));
  }

  /**
   * Read-only connection check used by the admin diagnostics button. Confirms
   * the secret key is present, whether it's a LIVE or TEST key, whether it
   * actually authenticates against Flutterwave (a cheap GET /banks call), and
   * whether the webhook secret hash is set (without it, our webhook handler
   * rejects every delivery, so live payments would never confirm). Never moves
   * money.
   */
  async healthCheck(): Promise<{
    keyPresent: boolean;
    keyMode: "LIVE" | "TEST" | "UNKNOWN";
    keyAuthenticates: boolean;
    webhookHashSet: boolean;
    detail: string | null;
  }> {
    const keyPresent = this.secretKey.length > 0;
    const keyMode: "LIVE" | "TEST" | "UNKNOWN" = !keyPresent
      ? "UNKNOWN"
      : /test/i.test(this.secretKey)
        ? "TEST"
        : "LIVE";
    const webhookHashSet = this.secretHash.length > 0;
    let keyAuthenticates = false;
    let detail: string | null = null;
    if (!keyPresent) {
      detail = "No Flutterwave secret key is configured.";
    } else {
      try {
        await this.listBanks("NG");
        keyAuthenticates = true;
      } catch (err) {
        detail = err instanceof Error ? err.message : "Key did not authenticate.";
      }
    }
    return { keyPresent, keyMode, keyAuthenticates, webhookHashSet, detail };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async getAccountStatus(externalAccountId: string): Promise<PayoutAccountSnapshot> {
    // Flutterwave subaccounts have no Stripe-style KYC gate: once created with a
    // valid bank account they can immediately receive split settlements and never
    // change state. There's nothing to poll, so we report ACTIVE without a network
    // round-trip (the GET /subaccounts/:id endpoint is also finicky about id form).
    return {
      externalAccountId,
      status: "ACTIVE",
      detailsSubmitted: true,
      chargesEnabled: true,
      payoutsEnabled: true,
    };
  }

  /**
   * Branding block for the hosted checkout page. `title` + `logo` +
   * `description` are what render the USA Errands identity at the top of the
   * Flutterwave page. NOTE: the business name Flutterwave shows next to the
   * amount is also governed by the Flutterwave DASHBOARD account/business
   * profile — in test mode that defaults to the account holder's personal
   * name, so the dashboard business name must also be set to "USA Errands".
   */
  private checkoutCustomizations(): {
    title: string;
    description: string;
    logo?: string;
  } {
    let logo: string | undefined;
    try {
      // Current brand mark (same file the live site header uses). The old
      // myusafulllogo.png is stale — do not point at it (client Dec-2).
      logo = `${loadConfig().WEB_PUBLIC_URL.replace(/\/+$/, "")}/usa-errands-logo.png`;
    } catch {
      logo = undefined;
    }
    return {
      title: "USA Errands",
      description: "USA Errands order payment",
      ...(logo ? { logo } : {}),
    };
  }

  /** Buyer (payer) block. Passing the real buyer name stops Flutterwave from
   *  falling back to a stale name remembered against the payer's email. */
  private buildCustomer(email: string, name?: string): Record<string, string> {
    return { email, ...(name && name.trim() ? { name: name.trim() } : {}) };
  }

  async createCheckout(args: CreateCheckoutArgs): Promise<CheckoutResult> {
    // Unique per attempt so retries don't collide; the SF order reference travels
    // in meta for lookup on the webhook.
    const txRef = `${args.reference}-${Date.now().toString(36)}`;
    const data = await this.call<{ link: string }>("/payments", "POST", {
      tx_ref: txRef,
      amount: args.amountCents / 100, // major unit
      currency: args.currency,
      redirect_url: args.successUrl,
      customer: this.buildCustomer(args.buyerEmail, args.buyerName),
      customizations: this.checkoutCustomizations(),
      subaccounts: [
        {
          id: args.vendorExternalAccountId,
          // "flat" ⇒ the platform keeps this flat commission, the subaccount gets
          // the rest. platformFeeCents is shipping + fulfillment + tax.
          transaction_charge_type: "flat",
          transaction_charge: args.platformFeeCents / 100,
        },
      ],
      meta: { reference: args.reference, ...(args.metadata ?? {}) },
    });
    // Flutterwave identifies the payment by tx_ref until the webhook delivers the
    // numeric transaction id; persist tx_ref as the payment ref.
    return { checkoutUrl: data.link, paymentRef: txRef };
  }

  // ---------------------------------------------------------------------------
  // Unified cart payment (collect-then-payout) — Flutterwave overrides.
  //
  // createPlatformCheckout: one Standard charge with NO `subaccounts` split, so
  // the funds land on the PLATFORM balance (vs createCheckout, which splits
  // directly to a vendor subaccount). Vendor payout (transferToVendor) is NOT
  // implemented here yet: Flutterwave pays out via the Transfers API to a bank
  // account, which needs the vendor's bank code + account number — we currently
  // store only the subaccount id. Until that's stored (see design doc), the base
  // class's throwing default applies, so the flow fails loudly rather than
  // mis-routing money. (For an all-Flutterwave cart the native multi-subaccount
  // split on a single charge is the better long-term path.)
  // ---------------------------------------------------------------------------

  override supportsPlatformCollection(): boolean {
    return this.isConfigured();
  }

  override async createPlatformCheckout(args: PlatformCheckoutArgs): Promise<CheckoutResult> {
    const txRef = `${args.reference}-${Date.now().toString(36)}`;
    const data = await this.call<{ link: string }>("/payments", "POST", {
      tx_ref: txRef,
      amount: args.amountCents / 100, // major unit
      currency: args.currency,
      redirect_url: args.successUrl,
      customer: this.buildCustomer(args.buyerEmail, args.buyerName),
      customizations: this.checkoutCustomizations(),
      // No `subaccounts`: the whole amount settles to the platform, to be
      // distributed to vendors after the webhook confirms.
      meta: { reference: args.reference, cart: "1", ...(args.metadata ?? {}) },
    });
    return { checkoutUrl: data.link, paymentRef: txRef };
  }

  /**
   * Pay a vendor via the Transfers API. Needs the vendor's bank code + account
   * number (a subaccount only receives split settlements at charge time), so the
   * caller passes the stored bank details. `reference` is unique per sub-order so
   * Flutterwave dedupes a retry (idempotent payout).
   */
  override async transferToVendor(args: VendorTransferArgs): Promise<TransferResult> {
    if (!args.bankCode || !args.accountNumber) {
      throw new Error(
        "Flutterwave payout requires the vendor's bank code + account number.",
      );
    }
    const data = await this.call<{ id: number | string }>("/transfers", "POST", {
      account_bank: args.bankCode,
      account_number: args.accountNumber,
      amount: args.amountCents / 100, // major unit
      currency: args.currency,
      debit_currency: args.currency,
      reference: `payout_${args.reference}`,
      narration: `USA Errands payout ${args.reference}`,
      ...(args.recipientName ? { beneficiary_name: args.recipientName } : {}),
    });
    return { transferId: String(data.id) };
  }
  // Note: reverseTransfer is intentionally NOT overridden — Flutterwave transfers
  // can't be programmatically reversed once processed; a refund reverses the
  // platform charge instead (see StorefrontOrderService.refund).

  async refund(args: {
    paymentRef: string;
    amountCents?: number;
    reason?: string;
  }): Promise<{ refundId: string }> {
    // paymentRef is the tx_ref; resolve it to Flutterwave's numeric transaction id.
    const tx = await this.call<{ id: number | string }>(
      `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(args.paymentRef)}`,
      "GET",
    );
    const data = await this.call<{ id?: number | string }>(
      `/transactions/${encodeURIComponent(String(tx.id))}/refund`,
      "POST",
      args.amountCents != null ? { amount: args.amountCents / 100 } : {},
    );
    return { refundId: String(data.id ?? tx.id) };
  }

  verifyAndParseWebhook(rawBody: Buffer | string, signature: string): ParsedPaymentEvent {
    // Flutterwave doesn't HMAC the body; it echoes the dashboard-configured secret
    // hash in the `verif-hash` header. Compare in constant time.
    const expected = Buffer.from(this.secretHash);
    const got = Buffer.from(signature ?? "");
    if (
      this.secretHash.length === 0 ||
      expected.length !== got.length ||
      !timingSafeEqual(expected, got)
    ) {
      throw new Error("Invalid Flutterwave webhook signature.");
    }

    const raw = typeof rawBody === "string" ? rawBody : rawBody.toString("utf8");
    const event = JSON.parse(raw) as {
      event?: string;
      data?: {
        id?: number | string;
        status?: string;
        amount?: number;
        app_fee?: number;
        amount_settled?: number;
        currency?: string;
        meta?: { reference?: string };
      };
    };
    if (event.event === "charge.completed" && event.data?.status === "successful") {
      return {
        type: "paid",
        reference: event.data.meta?.reference ?? null,
        paymentRef: event.data.id != null ? String(event.data.id) : null,
        amountCents: typeof event.data.amount === "number" ? Math.round(event.data.amount * 100) : null,
        currency: event.data.currency ?? null,
        processorFeeCents: this.totalDeductionCents(event.data),
      };
    }
    return { type: "other", reference: null, paymentRef: null, amountCents: null, currency: null };
  }

  /**
   * Flutterwave's TOTAL deduction from the charge, in cents — the processing
   * fee AND the VAT together, so both are split across the cart's vendors (the
   * client's VAT decision: vendors bear their share, nothing is absorbed).
   *
   * Computed as (amount charged − amount settled) when Flutterwave reports the
   * settled figure — that difference is everything they took (fee + VAT + any
   * other), and both numbers are in our USD settlement currency, so there's no
   * cross-currency mixing. Falls back to `app_fee` when `amount_settled` is
   * absent. Returns null when neither is available.
   */
  private totalDeductionCents(data: {
    amount?: number;
    app_fee?: number;
    amount_settled?: number;
  }): number | null {
    if (typeof data.amount === "number" && typeof data.amount_settled === "number") {
      return Math.max(0, Math.round((data.amount - data.amount_settled) * 100));
    }
    return typeof data.app_fee === "number" ? Math.round(data.app_fee * 100) : null;
  }

  /**
   * Verify a transaction server-to-server (return/redirect confirmation path).
   * Prefer the numeric transaction id (from the redirect's `transaction_id`);
   * fall back to the `tx_ref`. Returns the same normalised shape as the webhook
   * parser so the caller can reuse markPaidFromEvent. `this.call` throws on a
   * non-success response, so a not-found/failed transaction surfaces as an error
   * the caller catches (treated as "not confirmed").
   */
  override async verifyTransaction(args: {
    transactionId?: string | null;
    txRef?: string | null;
  }): Promise<ParsedPaymentEvent> {
    type VerifyData = {
      id?: number | string;
      status?: string;
      amount?: number;
      app_fee?: number;
      amount_settled?: number;
      currency?: string;
      tx_ref?: string;
      meta?: { reference?: string };
    };
    let data: VerifyData | null = null;
    if (args.transactionId) {
      data = await this.call<VerifyData>(
        `/transactions/${encodeURIComponent(String(args.transactionId))}/verify`,
        "GET",
      );
    } else if (args.txRef) {
      data = await this.call<VerifyData>(
        `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(args.txRef)}`,
        "GET",
      );
    }
    if (data && data.status === "successful") {
      return {
        type: "paid",
        reference: data.meta?.reference ?? this.referenceFromTxRef(data.tx_ref ?? args.txRef ?? null),
        paymentRef: data.id != null ? String(data.id) : null,
        amountCents: typeof data.amount === "number" ? Math.round(data.amount * 100) : null,
        currency: data.currency ?? null,
        processorFeeCents: this.totalDeductionCents(data),
      };
    }
    return { type: "other", reference: null, paymentRef: null, amountCents: null, currency: null };
  }

  /** tx_ref is "<orderReference>-<suffix>" — strip the trailing suffix. */
  private referenceFromTxRef(txRef: string | null): string | null {
    if (!txRef) return null;
    return txRef.replace(/-[a-z0-9]+$/i, "");
  }
}
