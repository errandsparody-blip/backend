/**
 * ShippingMarkupService — super-admin markup on marketplace & storefront
 * shipping fees (client Dec-2 task #C).
 *
 * The carrier rate we get back from Shippo is our cost. On top of it the
 * business can add a per-country markup: a percentage uplift and/or a flat
 * add-on, set separately for USA and Canada. Applied to every buyer-facing
 * shipping option at quote time, so what the shopper pays already includes the
 * markup. OFF by default (0% + $0 ⇒ no change), so the feature is inert until a
 * super admin sets a value.
 *
 * Stored in the generic `configuration` key/value store (no migration) under
 * `storefront_shipping_markup`, shaped:
 *   { "US": { pctBps: 1500, flatCents: 200 }, "CA": { pctBps: 2000, flatCents: 500 } }
 * pctBps is basis points (1500 = 15%). Markup = round(cost * pctBps/10000) + flatCents.
 */
import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";

import { loadConfig } from "../../common/config";
import { PrismaService } from "../../common/prisma.service";

const SHIPPING_MARKUP_KEY = "storefront_shipping_markup";
const SHIP_FROM_KEY = "storefront_ship_from";

export type MarkupCountry = "US" | "CA";

export interface CountryMarkup {
  pctBps: number;
  flatCents: number;
}

export type ShippingMarkupMap = Record<MarkupCountry, CountryMarkup>;

/** Warehouse ship-from a live rate is quoted from, per stock country. Shippo
 *  only needs state + postal + country for a rate quote. */
export interface ShipFromAddress {
  state: string;
  postalCode: string;
  country: MarkupCountry;
}
export type ShipFromMap = Record<MarkupCountry, ShipFromAddress>;

const ZERO: CountryMarkup = { pctBps: 0, flatCents: 0 };

function normaliseCountry(country?: string | null): MarkupCountry {
  return (country ?? "US").toUpperCase() === "CA" ? "CA" : "US";
}

@Injectable()
export class ShippingMarkupService {
  private readonly logger = new Logger(ShippingMarkupService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Current markup map (both countries always present; missing ⇒ zero). */
  async getMarkup(): Promise<ShippingMarkupMap> {
    try {
      const row = await this.prisma.configuration.findUnique({
        where: { key: SHIPPING_MARKUP_KEY },
      });
      const raw = (row?.value ?? {}) as Partial<Record<string, Partial<CountryMarkup>>>;
      return {
        US: this.coerce(raw.US),
        CA: this.coerce(raw.CA),
      };
    } catch (err) {
      this.logger.error({ err: `${err}` }, "shipping_markup.load_failed");
      return { US: { ...ZERO }, CA: { ...ZERO } };
    }
  }

  /** Replace the markup map (super-admin). Values are clamped to sane bounds. */
  async setMarkup(actorId: string, map: ShippingMarkupMap): Promise<ShippingMarkupMap> {
    const clean: ShippingMarkupMap = {
      US: this.coerce(map.US),
      CA: this.coerce(map.CA),
    };
    // Prisma's JSON input type wants an index signature; our typed map doesn't
    // have one, so widen it to the Prisma JSON input shape for the write.
    const value = clean as unknown as Prisma.InputJsonValue;
    await this.prisma.configuration.upsert({
      where: { key: SHIPPING_MARKUP_KEY },
      create: {
        key: SHIPPING_MARKUP_KEY,
        value,
        description: "Per-country markup on marketplace/storefront shipping fees.",
        updatedBy: actorId,
      },
      update: { value, updatedBy: actorId },
    });
    return clean;
  }

  /**
   * Apply the destination country's markup to a carrier cost (in cents).
   * Pure given a pre-loaded map, so a caller that marks several options uses
   * one map load. Rounds the percentage part; never returns below the cost.
   */
  applyTo(costCents: number, country: string | null | undefined, map: ShippingMarkupMap): number {
    const m = map[normaliseCountry(country)];
    if (!m || (m.pctBps === 0 && m.flatCents === 0)) return costCents;
    const pctPart = Math.round((costCents * m.pctBps) / 10_000);
    return costCents + pctPart + m.flatCents;
  }

  private coerce(c?: Partial<CountryMarkup>): CountryMarkup {
    const pctBps = Math.min(Math.max(Math.round(Number(c?.pctBps ?? 0)), 0), 20_000); // ≤200%
    const flatCents = Math.min(Math.max(Math.round(Number(c?.flatCents ?? 0)), 0), 1_000_000); // ≤$10k
    return {
      pctBps: Number.isFinite(pctBps) ? pctBps : 0,
      flatCents: Number.isFinite(flatCents) ? flatCents : 0,
    };
  }

  // ---------------------------------------------------------------------------
  // Per-country ship-from (client Dec-2 bug): Canada-stock orders were quoting
  // live rates from the US warehouse, so Canada→Canada looked expensive/wrong.
  // The super admin sets a Canada ship-from here; the quote uses the stock
  // country's address. US defaults to the warehouse env when unset.
  // ---------------------------------------------------------------------------

  /** Ship-from address per stock country. US falls back to the warehouse env. */
  async getShipFrom(): Promise<ShipFromMap> {
    let envUs: ShipFromAddress = { state: "", postalCode: "", country: "US" };
    try {
      const cfg = loadConfig();
      envUs = { state: cfg.WAREHOUSE_FROM_STATE, postalCode: cfg.WAREHOUSE_FROM_ZIP, country: "US" };
    } catch {
      /* env not loaded (tests) — leave blank */
    }
    try {
      const row = await this.prisma.configuration.findUnique({ where: { key: SHIP_FROM_KEY } });
      const raw = (row?.value ?? {}) as Partial<Record<string, Partial<ShipFromAddress>>>;
      return {
        US: this.coerceAddr(raw.US, "US", envUs),
        CA: this.coerceAddr(raw.CA, "CA", { state: "", postalCode: "", country: "CA" }),
      };
    } catch (err) {
      this.logger.error({ err: `${err}` }, "ship_from.load_failed");
      return { US: envUs, CA: { state: "", postalCode: "", country: "CA" } };
    }
  }

  /** Save the per-country ship-from (super-admin). */
  async setShipFrom(actorId: string, map: Partial<ShipFromMap>): Promise<ShipFromMap> {
    const current = await this.getShipFrom();
    const clean: ShipFromMap = {
      US: this.coerceAddr(map.US, "US", current.US),
      CA: this.coerceAddr(map.CA, "CA", current.CA),
    };
    const value = clean as unknown as Prisma.InputJsonValue;
    await this.prisma.configuration.upsert({
      where: { key: SHIP_FROM_KEY },
      create: {
        key: SHIP_FROM_KEY,
        value,
        description: "Per-country warehouse ship-from for live shipping rates.",
        updatedBy: actorId,
      },
      update: { value, updatedBy: actorId },
    });
    return clean;
  }

  /**
   * The ship-from to quote FROM for a given stock country. Falls back to US when
   * the Canada address hasn't been configured yet (so checkout never breaks —
   * the rate is just quoted from the US warehouse until CA is set).
   */
  async shipFromFor(stockCountry: string | null | undefined): Promise<ShipFromAddress> {
    const map = await this.getShipFrom();
    const c = normaliseCountry(stockCountry);
    const picked = map[c];
    if (c === "CA" && (!picked.state || !picked.postalCode)) return map.US;
    return picked;
  }

  private coerceAddr(
    a: Partial<ShipFromAddress> | undefined,
    country: MarkupCountry,
    fallback: ShipFromAddress,
  ): ShipFromAddress {
    const state = (a?.state ?? "").toString().trim().toUpperCase();
    const postalCode = (a?.postalCode ?? "").toString().trim().toUpperCase();
    if (!state && !postalCode) return fallback;
    return { state, postalCode, country };
  }
}
