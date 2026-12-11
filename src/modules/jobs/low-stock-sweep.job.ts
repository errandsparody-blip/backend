/**
 * Low / out-of-stock vendor alert sweep (client Dec task #3).
 *
 * Once a week, finds each vendor's products whose available stock has fallen to
 * or below the low-stock threshold (or hit zero) and emails them a digest so
 * they can send a PSN to restock before orders start holding.
 *
 * Dedup: a per-SKU `low_stock_notified_at` flag (migration 0087) means each dip
 * alerts once. When a SKU is restocked above the threshold the flag is cleared,
 * so the next dip re-alerts. Threshold is a global config value
 * (`low_stock_threshold`, default 5 units); zero is always "out of stock".
 *
 * Raw SQL throughout — the generated Prisma client in some environments is
 * stale for the 0087 column.
 */

import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { Prisma } from "@prisma/client";

import { PrismaService } from "../../common/prisma.service";
import { lowStockTemplate } from "../email/email-templates";
import { NotificationService } from "../notifications/notification.service";

const DEFAULT_THRESHOLD = 5;

interface LowRow {
  sku_id: string;
  vendor_id: string;
  business_name: string;
  name: string;
  quantity_available: number;
  country: string | null;
}

@Injectable()
export class LowStockSweepJob {
  private readonly logger = new Logger(LowStockSweepJob.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
  ) {}

  /** Once a week — Mondays at 13:00 UTC (client asked for a weekly notice, not daily). */
  @Cron("0 13 * * 1", { name: "low-stock-sweep", timeZone: "UTC" })
  async run(): Promise<void> {
    const threshold = await this.threshold();

    // Re-arm SKUs restocked back above the threshold so a future dip alerts again.
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE skus SET low_stock_notified_at = NULL
      WHERE low_stock_notified_at IS NOT NULL
        AND quantity_available > ${threshold}
    `);

    // Active SKUs at/below the threshold that haven't been alerted this dip.
    const rows = await this.prisma.$queryRaw<LowRow[]>(Prisma.sql`
      SELECT s.id AS sku_id, s.vendor_id, v.business_name, p.name,
             s.quantity_available, s.country::text AS country
      FROM skus s
      JOIN products p ON p.id = s.product_id
      JOIN vendors v ON v.id = s.vendor_id
      WHERE s.status = 'ACTIVE'
        AND s.quantity_available <= ${threshold}
        AND s.low_stock_notified_at IS NULL
      ORDER BY s.vendor_id, s.quantity_available ASC
    `);
    if (rows.length === 0) return;

    // Group by vendor so each gets a single digest.
    const byVendor = new Map<
      string,
      { businessName: string; items: Array<{ name: string; available: number; country: string | null; out: boolean }>; skuIds: string[] }
    >();
    for (const r of rows) {
      const available = Number(r.quantity_available);
      let g = byVendor.get(r.vendor_id);
      if (!g) {
        g = { businessName: r.business_name, items: [], skuIds: [] };
        byVendor.set(r.vendor_id, g);
      }
      g.items.push({ name: r.name, available, country: r.country, out: available <= 0 });
      g.skuIds.push(r.sku_id);
    }

    let notifiedVendors = 0;
    for (const [vendorId, g] of byVendor) {
      try {
        const tpl = lowStockTemplate({ businessName: g.businessName, items: g.items });
        const outCount = g.items.filter((i) => i.out).length;
        await this.notifications.emit({
          vendorId,
          type: "inventory.low_stock",
          severity: "WARNING",
          title: outCount > 0 ? "Products out of stock" : "Products running low",
          body: g.items
            .map((i) => `${i.name}: ${i.out ? "out of stock" : `${i.available} left`}`)
            .join(" · ")
            .slice(0, 300),
          href: "/inventory",
          email: { subject: tpl.subject, html: tpl.html, text: tpl.text },
        });
        // Mark these SKUs as alerted so we don't re-send until a restock + new dip.
        await this.prisma.$executeRaw(Prisma.sql`
          UPDATE skus SET low_stock_notified_at = now()
          WHERE id IN (${Prisma.join(g.skuIds.map((id) => Prisma.sql`${id}::uuid`))})
        `);
        notifiedVendors++;
      } catch (err) {
        this.logger.warn({ err, vendorId }, "Low-stock alert failed for vendor.");
      }
    }
    if (notifiedVendors > 0) {
      this.logger.log(
        { vendors: notifiedVendors, skus: rows.length, threshold },
        "Low-stock sweep sent alerts.",
      );
    }
  }

  private async threshold(): Promise<number> {
    try {
      const c = await this.prisma.configuration.findUnique({
        where: { key: "low_stock_threshold" },
      });
      const v = (c?.value as { threshold?: unknown } | null)?.threshold;
      if (typeof v === "number" && v >= 0) return Math.round(v);
    } catch {
      /* fall through to default */
    }
    return DEFAULT_THRESHOLD;
  }
}
