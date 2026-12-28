/**
 * IntegrationTrackingSyncService — push tracking back to the vendor's platform.
 *
 * When an integration-sourced order (one created from an external store via the
 * API / WooCommerce / Shopify webhooks, identified by its externalReference)
 * gets its shipping label, we POST the tracking details to the vendor's
 * configured tracking webhook URL. This is platform-agnostic: any store — or the
 * vendor's middleware (Zapier/Make/custom) — that can receive a webhook can
 * write the tracking back onto the matching order.
 *
 * Best-effort: a failed or slow webhook must never break a completed label
 * purchase, so every call is wrapped and logged, with a short timeout.
 */
import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";

import { PrismaService } from "../../common/prisma.service";

const WEBHOOK_TIMEOUT_MS = 8_000;

@Injectable()
export class IntegrationTrackingSyncService {
  private readonly logger = new Logger(IntegrationTrackingSyncService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * POST tracking for a just-shipped order to its vendor's tracking webhook.
   * No-op when the order isn't integration-sourced, has no tracking, or the
   * vendor hasn't configured a webhook URL.
   */
  async pushForOrder(
    orderId: string,
    label: { trackingNumber: string; carrier: string | null },
  ): Promise<void> {
    const rows = await this.prisma.$queryRaw<
      Array<{
        order_number: number;
        external_reference: string | null;
        status: string;
        carrier_service: string | null;
        vendor_id: string;
        webhook_url: string | null;
        items: Array<{ productCode?: string; sku?: string; quantity?: number }> | null;
      }>
    >(Prisma.sql`
      SELECT o.order_number, o.external_reference, o.status, o.carrier_service,
             o.vendor_id, v.tracking_webhook_url AS webhook_url,
             COALESCE(
               (SELECT json_agg(json_build_object('productCode', ol.product_code, 'quantity', ol.quantity))
                  FROM order_lines ol WHERE ol.order_id = o.id),
               '[]'::json
             ) AS items
      FROM orders o
      JOIN vendors v ON v.id = o.vendor_id
      WHERE o.id = ${orderId}::uuid
      LIMIT 1
    `);
    const o = rows[0];
    // Only integration-sourced orders (those carry an externalReference) with a
    // configured webhook get a push.
    if (!o || !o.external_reference || !o.webhook_url) return;

    const payload = {
      event: "order.shipped",
      externalReference: o.external_reference,
      orderNumber: o.order_number,
      status: o.status,
      trackingNumber: label.trackingNumber,
      carrier: label.carrier,
      carrierService: o.carrier_service,
      lines: (o.items ?? []).map((l) => ({ sku: l.productCode ?? l.sku, quantity: l.quantity })),
      shippedAt: new Date().toISOString(),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const res = await fetch(o.webhook_url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "USAErrands-Webhook/1",
          "X-USAErrands-Event": "order.shipped",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        this.logger.warn(
          { orderId, status: res.status, externalReference: o.external_reference },
          "integration.tracking_webhook.non_2xx",
        );
      } else {
        this.logger.log(
          { orderId, externalReference: o.external_reference },
          "integration.tracking_webhook.sent",
        );
      }
    } catch (err) {
      this.logger.warn({ err: `${err}`, orderId }, "integration.tracking_webhook.failed");
    } finally {
      clearTimeout(timer);
    }
  }
}
