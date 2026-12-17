/**
 * Storefront shipping presentation.
 *
 * Buyers must NOT see carriers or a long rate list. We collapse the live Shippo
 * rates into at most two named speeds — "Standard (3–5 days)" and
 * "Express (1–3 days)" — each with a price. The carrier/service token is kept
 * server-side (persisted on the order for the warehouse) and never returned to
 * the buyer. Pure function so it's fully unit-tested without Shippo.
 */
import type { ShippingRate } from "../integrations/shippo/shippo.service";

export type ShippingSpeed = "STANDARD" | "EXPRESS";

export interface BuyerShippingOption {
  speed: ShippingSpeed;
  label: string;
  /** Fixed, buyer-friendly delivery window copy (no carrier, no dates). */
  deliveryWindow: string;
  costCents: number;
  /** Internal only — the chosen service, persisted for the warehouse. Not shown. */
  serviceToken: string;
  estimatedDeliveryDays: number;
}

const isUps = (r: ShippingRate): boolean => /ups/i.test(r.carrier);
/** UPS Ground — the client's chosen Standard service. */
const isUpsGround = (r: ShippingRate): boolean => isUps(r) && /ground/i.test(r.service);
/** UPS 2nd Day Air or UPS 3 Day Select — the client's chosen Express services. */
const isUpsExpress = (r: ShippingRate): boolean =>
  isUps(r) &&
  (/2nd\s*day\s*air|second\s*day\s*air/i.test(r.service) || /3\s*day\s*select/i.test(r.service));

/**
 * Collapse raw carrier rates into ≤2 buyer options.
 *
 * Client Dec-2 spec: Standard (3–5 days) is quoted from UPS Ground; Express
 * (1–3 days) from UPS 2nd Day Air or UPS 3 Day Select (whichever is cheaper).
 * When those exact UPS services aren't in the live rates (e.g. a Canadian
 * origin, or UPS didn't quote), we fall back to the cheapest rate for Standard
 * and the fastest strictly-faster rate for Express, so checkout never breaks.
 */
export function bucketRates(rates: ShippingRate[]): BuyerShippingOption[] {
  if (rates.length === 0) return [];

  const cheaper = (a: ShippingRate, b: ShippingRate) => (a.costCents <= b.costCents ? a : b);
  const byPrice = [...rates].sort((a, b) => a.costCents - b.costCents);
  const bySpeed = [...rates].sort(
    (a, b) => a.estimatedDeliveryDays - b.estimatedDeliveryDays || a.costCents - b.costCents,
  );

  // Standard: prefer UPS Ground; fall back to the cheapest rate.
  const standardRate = rates.filter(isUpsGround).sort((a, b) => a.costCents - b.costCents)[0] ?? byPrice[0]!;

  // Express: prefer UPS 2nd Day Air / 3 Day Select (cheapest of them); fall back
  // to the fastest rate, shown only when it's distinct + strictly faster.
  const upsExpress = rates.filter(isUpsExpress).reduce<ShippingRate | null>(
    (best, r) => (best ? cheaper(best, r) : r),
    null,
  );
  const fastest = bySpeed[0]!;

  const options: BuyerShippingOption[] = [
    {
      speed: "STANDARD",
      label: "Standard",
      deliveryWindow: "3–5 business days",
      costCents: standardRate.costCents,
      serviceToken: standardRate.service,
      estimatedDeliveryDays: standardRate.estimatedDeliveryDays,
    },
  ];

  const expressRate =
    upsExpress ??
    (fastest.service !== standardRate.service &&
    fastest.estimatedDeliveryDays < standardRate.estimatedDeliveryDays
      ? fastest
      : null);

  // Never show Express at/above Standard's price as if it's an upsell.
  if (expressRate && expressRate.service !== standardRate.service) {
    options.push({
      speed: "EXPRESS",
      label: "Express",
      deliveryWindow: "1–3 business days",
      costCents: expressRate.costCents,
      serviceToken: expressRate.service,
      estimatedDeliveryDays: expressRate.estimatedDeliveryDays,
    });
  }

  return options;
}
