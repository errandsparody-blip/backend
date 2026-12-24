/**
 * ShopifyWebhookService — direct Shopify → USA Errands ingestion.
 *
 * Mirrors the WooCommerce connector. A vendor pastes a per-vendor webhook URL
 * (carrying an unguessable token) into Shopify → Settings → Notifications →
 * Webhooks, event "Order payment". Shopify then POSTs its native order object
 * straight to us — no app, no middleman. This service resolves the vendor from
 * the URL token, maps Shopify's order shape into our platform-neutral
 * integration schema, and hands it to the same IntegrationOrderService.ingest()
 * the API uses, so stock reservation, holds and idempotency behave identically.
 *
 * Design choices (same as WooCommerce):
 *  - Only PAID orders are ingested (Shopify `financial_status` = `paid`); any
 *    other status is ACKed and skipped so unpaid/abandoned carts don't pull in.
 *  - We ALWAYS answer 200 for a valid token, even when the order is held or the
 *    payload is unusable — otherwise Shopify retries/erodes the webhook. Problems
 *    are logged, never bounced back.
 */

import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";

import { integrationOrderSchema } from "../../common/schemas/integration.schema";
import { PrismaService } from "../../common/prisma.service";

import { IntegrationOrderService } from "./integration-order.service";

/** Loose shape of the fields we read from a Shopify order webhook body. */
interface ShopifyAddress {
  first_name?: string;
  last_name?: string;
  name?: string;
  address1?: string;
  address2?: string;
  city?: string;
  province?: string;
  province_code?: string;
  zip?: string;
  country?: string;
  country_code?: string;
  phone?: string;
}
interface ShopifyOrder {
  id?: number | string;
  name?: string; // "#1001"
  order_number?: number | string;
  financial_status?: string;
  email?: string;
  phone?: string;
  shipping_address?: ShopifyAddress;
  billing_address?: ShopifyAddress;
  line_items?: Array<{
    name?: string;
    title?: string;
    sku?: string;
    product_id?: number | string;
    quantity?: number;
  }>;
}

@Injectable()
export class ShopifyWebhookService {
  private readonly logger = new Logger(ShopifyWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: IntegrationOrderService,
  ) {}

  /** Resolve a vendor id from the URL webhook token, or null if unknown. */
  async vendorIdForToken(token: string): Promise<string | null> {
    if (!token || token.length < 16 || token.length > 128) return null;
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM vendors WHERE shopify_webhook_token = ${token} LIMIT 1
    `);
    return rows[0]?.id ?? null;
  }

  /**
   * Handle one Shopify webhook delivery for a resolved vendor. Returns a short
   * status string for logging; the controller always answers 200.
   */
  async handle(vendorId: string, body: unknown): Promise<string> {
    const order = (body ?? {}) as ShopifyOrder;

    const lineItems = Array.isArray(order.line_items) ? order.line_items : [];
    if (order.id == null || lineItems.length === 0) {
      return "ignored_ping_or_empty";
    }

    // Only ingest PAID orders. Shopify's "Order payment" webhook fires on paid,
    // but guard anyway for stores that point the "Order creation" event here.
    const fin = String(order.financial_status ?? "").toLowerCase();
    if (fin && fin !== "paid") {
      return `skipped_status_${fin}`;
    }

    const ship = order.shipping_address ?? {};
    const bill = order.billing_address ?? {};
    const hasShip = !!(ship.address1 && String(ship.address1).trim());
    const addr = hasShip ? ship : bill;

    const name =
      (addr.name && addr.name.trim()) ||
      `${addr.first_name ?? bill.first_name ?? ""} ${addr.last_name ?? bill.last_name ?? ""}`.trim();

    const candidate = {
      // Shopify's numeric order id is the stable idempotency anchor (name/number
      // can repeat across stores). Prefix so it reads clearly in the admin.
      externalReference: `SHOP-${order.id}`,
      recipient: {
        name,
        phone: addr.phone ?? bill.phone ?? order.phone ?? undefined,
        email: order.email ?? undefined,
        line1: addr.address1 ?? "",
        line2: addr.address2 || undefined,
        city: addr.city ?? "",
        // Shopify gives province_code (e.g. "TX"/"ON"); fall back to province.
        state: addr.province_code ?? addr.province ?? "",
        postalCode: addr.zip ?? "",
        country: addr.country_code ?? addr.country ?? "US",
      },
      lines: lineItems.map((li) => ({
        sku: (li.sku && String(li.sku).trim()) || `SHOP-${li.product_id ?? "unknown"}`,
        quantity: typeof li.quantity === "number" && li.quantity > 0 ? li.quantity : 1,
        name: (li.name ?? li.title) ? String(li.name ?? li.title).slice(0, 200) : undefined,
      })),
      fulfillmentMode: "PLATFORM_SHIP" as const,
    };

    const parsed = integrationOrderSchema.safeParse(candidate);
    if (!parsed.success) {
      this.logger.warn(
        {
          vendorId,
          externalReference: candidate.externalReference,
          issue: parsed.error.issues[0]?.message,
        },
        "Shopify order could not be mapped to a valid order",
      );
      return "unmappable_payload";
    }

    await this.orders.ingest({ vendorId, apiKeyId: null, input: parsed.data });
    return "ingested";
  }
}
