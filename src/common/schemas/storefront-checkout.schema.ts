/**
 * Public storefront checkout schemas.
 */
import { z } from "zod";

// Phone is optional at checkout. Treat an empty/whitespace string the same as
// "not provided" so a blank field doesn't trip the min-length check — otherwise
// the buyer sees a confusing "phone must be 7 characters" error on a field the
// form labels "(optional)".
const optionalPhone = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().trim().min(7).max(30).optional(),
);

// Phone is mandatory at checkout (client Dec-2): carriers use it for delivery
// exceptions, and support needs a way to reach the buyer.
const requiredPhone = z
  .string({ required_error: "Phone number is required." })
  .trim()
  .min(7, "Enter a valid phone number.")
  .max(30);

export const storefrontShipAddressSchema = z.object({
  recipientName: z.string().trim().min(1, "Required.").max(120),
  line1: z.string().trim().min(1, "Required.").max(120),
  line2: z.string().trim().max(120).optional(),
  city: z.string().trim().min(1, "Required.").max(80),
  state: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "2-letter state."),
  postalCode: z.string().trim().min(3).max(12),
  country: z.string().trim().toUpperCase().length(2).default("US"),
  phone: optionalPhone,
});
export type StorefrontShipAddress = z.infer<typeof storefrontShipAddressSchema>;

const itemsSchema = z
  .array(
    z.object({
      productId: z.string().uuid(),
      quantity: z.number().int().positive().max(999),
    }),
  )
  .min(1, "Add at least one item.")
  .max(50);

// Which warehouse country the cart shops from. A cart may contain ONLY items
// stored in this country — US-stored and CA-stored goods can't share a cart
// (they ship from different warehouses). Default US keeps older clients working.
export const stockCountrySchema = z.enum(["US", "CA"]).default("US");
export type StockCountry = z.infer<typeof stockCountrySchema>;

export const quoteSchema = z.object({
  items: itemsSchema,
  shipAddress: storefrontShipAddressSchema,
  stockCountry: stockCountrySchema,
});
export type QuoteInput = z.infer<typeof quoteSchema>;

export const checkoutSchema = z.object({
  items: itemsSchema,
  shipAddress: storefrontShipAddressSchema,
  buyerEmail: z.string().trim().toLowerCase().email("Enter a valid email.").max(254),
  buyerName: z.string().trim().min(1).max(120).optional(),
  buyerPhone: requiredPhone,
  shippingSpeed: z.enum(["STANDARD", "EXPRESS"]),
  processor: z.enum(["STRIPE", "FLUTTERWAVE"]),
  discountCode: z.string().trim().min(1).max(40).optional(),
  stockCountry: stockCountrySchema,
});
export type CheckoutInput = z.infer<typeof checkoutSchema>;

// Cross-vendor cart: shared buyer + address, one group per store.
// The whole cart is ONE physical delivery from the USA Errands warehouse, so the
// buyer picks a single delivery speed and is charged shipping ONCE for the cart
// (shipping + fulfillment go to USA Errands; each vendor still receives only
// their own product amount). Per-group: which items, which payment rail, and an
// optional vendor discount that applies to that vendor's goods only.
const crossVendorGroupSchema = z.object({
  slug: z.string().trim().min(1).max(60),
  items: itemsSchema,
  processor: z.enum(["STRIPE", "FLUTTERWAVE"]),
  discountCode: z.string().trim().min(1).max(40).optional(),
});

export const crossVendorQuoteSchema = z.object({
  shipAddress: storefrontShipAddressSchema,
  groups: z
    .array(z.object({ slug: z.string().trim().min(1).max(60), items: itemsSchema }))
    .min(1, "Your cart is empty.")
    .max(20),
  stockCountry: stockCountrySchema,
});
export type CrossVendorQuoteInput = z.infer<typeof crossVendorQuoteSchema>;

// Return/redirect confirmation: verify the transaction with the processor and
// mark the order paid, so a delayed/undelivered webhook doesn't leave a paid
// order stuck as pending. At least one identifier is required.
export const confirmPaymentSchema = z
  .object({
    processor: z.enum(["STRIPE", "FLUTTERWAVE"]).default("FLUTTERWAVE"),
    transactionId: z.string().trim().min(1).max(64).optional(),
    txRef: z.string().trim().min(1).max(120).optional(),
  })
  .refine((v) => Boolean(v.transactionId || v.txRef), {
    message: "Provide a transactionId or txRef.",
    path: ["txRef"],
  });
export type ConfirmPaymentInput = z.infer<typeof confirmPaymentSchema>;

export const crossVendorCheckoutSchema = z.object({
  shipAddress: storefrontShipAddressSchema,
  buyerEmail: z.string().trim().toLowerCase().email("Enter a valid email.").max(254),
  buyerName: z.string().trim().min(1).max(120).optional(),
  buyerPhone: requiredPhone,
  // One delivery speed for the whole cart — one shipment, one shipping charge.
  shippingSpeed: z.enum(["STANDARD", "EXPRESS"]),
  groups: z.array(crossVendorGroupSchema).min(1, "Your cart is empty.").max(20),
  stockCountry: stockCountrySchema,
});
export type CrossVendorCheckoutInput = z.infer<typeof crossVendorCheckoutSchema>;

// Resume an unpaid order: look it up by its reference (SF-xxxxx or CART-<id>) +
// the buyer's email, and mint a fresh hosted-checkout link.
export const resumePaymentSchema = z.object({
  reference: z.string().trim().min(3, "Enter your order number.").max(60),
  email: z.string().trim().toLowerCase().email("Enter a valid email.").max(254),
});
export type ResumePaymentInput = z.infer<typeof resumePaymentSchema>;
