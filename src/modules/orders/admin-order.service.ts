/**
 * AdminOrderService — operator-side fulfillment workflow.
 *
 *   ALLOCATED        → purchaseLabel()  → LABEL_PURCHASED  (carrier label bought)
 *   LABEL_PURCHASED  → pick()           → PICKING
 *   PICKING          → pack()           → PACKED
 *   PACKED           → ship()           → SHIPPED          (handed to carrier)
 *
 * The forward-only state machine is enforced THREE places:
 *   - here (status check + ConflictException on bad transition)
 *   - the OrderService.cancel logic (refuses to cancel after LABEL_PURCHASED)
 *   - the DB trigger `enforce_order_status_transition` (defence in depth)
 *
 * Every transition writes an append-only OrderEvent + an AuditLogEntry.
 *
 * Implementation Plan §6.6, §14.4.
 */

import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { Order, OrderStatus, PrismaClient } from "@prisma/client";

import { formatOrderRef } from "../../common/order-ref";
import { PrismaService } from "../../common/prisma.service";
import { CarrierPackagingRegistryService } from "../../common/services/carrier-packaging-registry";
import { AuditService } from "../audit/audit.service";
import { orderShippedTemplate } from "../email/email-templates";
import { ShippoService } from "../integrations/shippo/shippo.service";
import { NotificationService } from "../notifications/notification.service";
import { WalletService } from "../wallet/wallet.service";

type Tx = Omit<PrismaClient, "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends">;

export interface AdminOrderListInput {
  status?: OrderStatus;
  /**
   * "queue" (default): ALLOCATED → PACKED only — the operator's working
   * set.
   * "all": no status filter, show every order so post-shipment lookups
   * and history queries work.
   */
  view?: "queue" | "all";
  from?: Date | undefined;
  to?: Date | undefined;
  cursor?: string | undefined;
  limit: number;
  /** Dec task #8 — search by order number or external reference. */
  search?: string | undefined;
  /** Dec task #7 — filter to a single vendor. */
  vendorId?: string | undefined;
}

const ALLOWED_TRANSITIONS: Record<string, OrderStatus[]> = {
  purchaseLabel: ["ALLOCATED"],
  // VENDOR_CARRIER orders have no Shippo label to
  // buy, so picking can start directly from ALLOCATED for that branch.
  // The mode-specific guard inside markHandedOff() / pick() enforces
  // which orders are eligible; the union here only widens the
  // transition's starting set.
  pick: ["LABEL_PURCHASED", "ALLOCATED"],
  pack: ["PICKING"],
  // `ship` = "handed to the carrier". v1 orders reach here from PACKED; v2
  // orders pack BEFORE buying the label, so by the time the box leaves the
  // warehouse they sit at LABEL_PURCHASED (there is no PACKED state in v2).
  // Both are valid starting points — the body only decrements reserved for
  // lines not already shipped, so it's safe either way.
  ship: ["PACKED", "LABEL_PURCHASED"],
  // terminal hand-off for VENDOR_CARRIER orders.
  // Same starting state as `ship` (PACKED) but skips the
  // SKU-decrement / inventory-movement bookkeeping done inside
  // ship() since that flows through the carrier reassessment + label
  // refund cron, neither of which applies here.
  handedOff: ["PACKED"],
};

@Injectable()
export class AdminOrderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly shippo: ShippoService,
    private readonly notifications: NotificationService,
    private readonly wallet: WalletService,
    // resolves a Shippo carrier template's friendly label
    // for the admin order-detail projection (mirrors the vendor-side
    // projection in OrderService.getById). Without it the admin sees
    // "Custom (no preset)" for every packed order regardless of what
    // the warehouse actually selected.
    private readonly carrierRegistry: CarrierPackagingRegistryService,
  ) {}

  // ---------------------------------------------------------------------------
  // Force-cancel — admin escape hatch for stuck orders.
  //
  // The normal vendor-side cancel is tenant-scoped and limited to
  // DRAFT/SUBMITTED/ALLOCATED. Admins need a wider net for orders that get
  // stranded — most commonly: an order in ALLOCATED whose label can't be
  // purchased because the recipient's address is invalid at the carrier.
  // Until address validation catches everything pre-debit, admins need a
  // way to release inventory + refund the wallet in one click.
  //
  // What it does:
  //   - releases all line reservations back to inventory
  //   - refunds the full totalChargedCents to the vendor's wallet
  //   - sets status = CANCELLED with a clear `cancel_reason`
  //   - writes audit + order event entries tagged as ADMIN-originated
  //
  // What it refuses:
  //   - orders past LABEL_PURCHASED (label already bought = real carrier
  //     debit; needs the return flow, not cancel)
  //   - orders already CANCELLED / RETURNED / DELIVERED (idempotent no-op
  //     would be confusing; ConflictException makes the state explicit)
  // ---------------------------------------------------------------------------
  async forceCancel(
    id: string,
    actorId: string,
    reason: string,
  ): Promise<Order> {
    // Extended in migration 0074 so admins can approve a vendor's
    // cancellation request right up until the parcel ships — including the
    // pick/pack states and the v2 shipping-selection states. Anything
    // SHIPPED / HANDED_OFF / DELIVERED goes through the return flow.
    const FORCE_CANCELLABLE: OrderStatus[] = [
      "DRAFT",
      "SUBMITTED",
      "ALLOCATED",
      "LABEL_PURCHASED",
      "PICKING",
      "PACKED",
      // v2 statuses — cast because the committed Prisma client enum predates
      // migration 0041 (regenerated on deploy).
      "PENDING_PACKING" as OrderStatus,
      "PACKING_COMPLETED" as OrderStatus,
      "AWAITING_SHIPPING_SELECTION" as OrderStatus,
      "AWAITING_WALLET_FUNDING" as OrderStatus,
      "SHIPPING_PAID" as OrderStatus,
      // Held storefront/integration orders. These never allocated, so they
      // carry no OrderLines (the restock loop is a no-op) and $0 charged (no
      // refund). Cancelling is the operator's escape hatch for a hold that
      // can't resolve — e.g. a storefront SKU that will never map. The DB
      // trigger already permits ON_HOLD -> CANCELLED via its side-state
      // whitelist (migration 0075).
      "ON_HOLD" as OrderStatus,
    ];

    return this.prisma.$transaction(async (tx): Promise<{ updated: Order; before: { status: OrderStatus; totalChargedCents: number }; vendorId: string; orderNumber: number; refundCents: number }> => {
      // SELECT ... FOR UPDATE to prevent racing transitions.
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; vendor_id: string; status: OrderStatus; total_charged_cents: number }>
      >(
        Prisma.sql`
          SELECT id, vendor_id, status, total_charged_cents
          FROM orders
          WHERE id = ${id}::uuid
          FOR UPDATE
        `,
      );
      const locked = lockedRows[0];
      if (!locked) throw new NotFoundException();
      if (!FORCE_CANCELLABLE.includes(locked.status)) {
        throw new ConflictException({
          message: `Order in status ${locked.status} cannot be force-cancelled. Use the return flow for delivered orders.`,
          code: "order_force_cancel_blocked",
        });
      }

      const before = await tx.order.findUniqueOrThrow({
        where: { id },
        include: { lines: true },
      });

      // Release inventory reservations.
      for (const line of before.lines) {
        await tx.sku.update({
          where: { id: line.skuId },
          data: {
            quantityAvailable: { increment: line.quantity },
            quantityReserved: { decrement: line.quantity },
          },
        });
        await tx.inventoryMovement.create({
          data: {
            vendorId: before.vendorId,
            skuId: line.skuId,
            type: "RELEASE",
            deltaAvailable: line.quantity,
            deltaReserved: -line.quantity,
            referenceType: "order",
            referenceId: id,
            actorId,
            reason: `admin-force-cancel: ${reason}`,
          },
        });
        await tx.orderLine.update({
          where: { id: line.id },
          data: { allocationStatus: "CANCELLED" },
        });
      }

      // Refund the vendor's FULL spend on this order — fulfillment fee +
      // shipping/label — minus anything already credited back.
      //
      // We base the "charged" side on the order's own total_charged_cents
      // column (set to the fulfillment fee at submit and incremented by the
      // shipping cost at pack time), NOT on a sum of debit ledger rows. An
      // earlier tagging gap wrote some fulfillment-fee debits with a null
      // reference_id, so a ledger-by-reference sum silently missed them and
      // under-refunded by the fulfillment fee. The column is the reliable
      // record of what the vendor paid, for old and new orders alike.
      //
      // Prior credits tagged to this order (our own REVERSALs from a repeat
      // cancel, or an admin's manual credit) are netted out so we can never
      // double-refund.
      const creditRows = await tx.$queryRaw<Array<{ credited: number }>>(
        Prisma.sql`
          SELECT COALESCE(SUM(amount_cents), 0)::int AS credited
          FROM ledger_entries
          WHERE reference_type = 'order'
            AND reference_id = ${id}
            AND vendor_id = ${before.vendorId}::uuid
            AND amount_cents > 0
        `,
      );
      const alreadyCreditedCents = creditRows[0]?.credited ?? 0;
      const grossChargedCents = before.totalChargedCents ?? 0;
      const refundCents = Math.max(0, grossChargedCents - alreadyCreditedCents);
      if (refundCents > 0) {
        await this.wallet.credit(
          {
            vendorId: before.vendorId,
            amountCents: refundCents,
            type: "REVERSAL",
            description: `Admin cancel refund of order ${formatOrderRef(before.orderNumber)}: ${reason}`,
            referenceType: "order",
            referenceId: id,
            actorId,
          },
          tx as unknown as Parameters<typeof this.wallet.credit>[1],
        );
      }

      // If a vendor cancellation request was pending, mark it approved.
      const hadRequest =
        (before as unknown as { cancelRequestedAt?: Date | null }).cancelRequestedAt != null &&
        (before as unknown as { cancelRequestResolvedAt?: Date | null }).cancelRequestResolvedAt == null;

      const updated = await tx.order.update({
        where: { id },
        data: {
          status: "CANCELLED",
          // OTHER is the catch-all in the schema enum — the human explanation
          // goes in cancelNote verbatim (no internal prefix; the vendor sees
          // this on their order timeline). The `order.force_cancelled`
          // orderEvent below keeps the action grep-able for support.
          cancelReason: "OTHER",
          cancelNote: reason + (before.externalReference ? ` [ref: ${before.externalReference}]` : ""),
          cancelledAt: new Date(),
          // Free the external reference so the vendor can re-create the same
          // order without a duplicate-reference 409 (see order.service cancel).
          externalReference: null,
          // Resolve a pending vendor cancellation request as approved.
          ...(hadRequest
            ? {
                cancelRequestResolvedAt: new Date(),
                cancelRequestOutcome: "APPROVED",
              }
            : {}),
        } as unknown as Prisma.OrderUncheckedUpdateInput,
      });

      await tx.orderEvent.create({
        data: {
          orderId: id,
          type: "order.force_cancelled",
          description: `Force-cancelled by admin: ${reason}`,
          source: "ADMIN",
          actorId,
        },
      });

      // Make the wallet refund visible on the order timeline (admin + vendor).
      // Without this, the only trace of the refund is a REVERSAL line buried in
      // the wallet ledger, which makes "did the vendor actually get their money
      // back?" hard to answer from the order page.
      if (refundCents > 0) {
        await tx.orderEvent.create({
          data: {
            orderId: id,
            type: "order.refunded",
            description: `Refunded $${(refundCents / 100).toFixed(2)} to vendor wallet (fulfillment + label).`,
            source: "ADMIN",
            actorId,
          },
        });
      }

      return {
        updated,
        before: { status: before.status, totalChargedCents: before.totalChargedCents },
        vendorId: before.vendorId,
        orderNumber: before.orderNumber,
        refundCents,
      };
    }).then(async ({ updated, before, vendorId, orderNumber, refundCents }) => {
      // Audit log lives outside the transaction (its own service handles
      // its own persistence). Best-effort — failing the audit shouldn't
      // un-refund the vendor.
      await this.audit.log({
        actorId,
        action: "order.force_cancelled",
        resourceType: "order",
        resourceId: id,
        beforeState: { status: before.status, totalChargedCents: before.totalChargedCents },
        afterState: { status: "CANCELLED", reason, refundCents },
      }).catch(() => undefined);

      // Tell the vendor their order was cancelled + how much was refunded.
      await this.notifications
        .emit({
          vendorId,
          type: "order.cancelled",
          severity: "INFO",
          title: `Order #${orderNumber} cancelled`,
          body:
            refundCents > 0
              ? `Your order was cancelled and $${(refundCents / 100).toFixed(2)} was refunded to your wallet. The inventory has been restocked.`
              : `Your order was cancelled and the inventory has been restocked.`,
          href: `/orders/${id}`,
        })
        .catch(() => undefined);
      return updated;
    });
  }

  /**
   * Reject a vendor's pending cancellation request — the order keeps moving
   * through fulfillment. Records the decision + reason and notifies the
   * vendor. No money or inventory moves.
   */
  async rejectCancellation(id: string, actorId: string, note: string): Promise<Order> {
    const order = await this.prisma.order.findUnique({ where: { id } });
    if (!order) throw new NotFoundException();
    const o = order as unknown as {
      vendorId: string;
      orderNumber: number;
      cancelRequestedAt: Date | null;
      cancelRequestResolvedAt: Date | null;
    };
    if (o.cancelRequestedAt == null || o.cancelRequestResolvedAt != null) {
      throw new ConflictException({
        message: "There is no pending cancellation request on this order.",
        code: "no_pending_cancel_request",
      });
    }

    const updated = await this.prisma.order.update({
      where: { id },
      data: {
        cancelRequestResolvedAt: new Date(),
        cancelRequestOutcome: "REJECTED",
        cancelRequestNote: note,
      } as unknown as Prisma.OrderUncheckedUpdateInput,
    });

    await this.prisma.orderEvent.create({
      data: {
        orderId: id,
        type: "order.cancel_request_rejected",
        description: `Cancellation request rejected by admin: ${note}`,
        source: "ADMIN",
        actorId,
      },
    });

    await this.notifications
      .emit({
        vendorId: o.vendorId,
        type: "order.cancel_request_rejected",
        severity: "WARNING",
        title: `Cancellation declined — order #${o.orderNumber}`,
        body: `Your cancellation request was declined: ${note}`,
        href: `/orders/${id}`,
      })
      .catch(() => undefined);

    await this.audit
      .log({
        actorId,
        action: "order.cancel_request_rejected",
        resourceType: "order",
        resourceId: id,
        afterState: { note },
      })
      .catch(() => undefined);

    return updated;
  }

  // ---------------------------------------------------------------------------
  // Read — operator queue
  // ---------------------------------------------------------------------------

  async list(
    input: AdminOrderListInput,
    // USA + Canada (0078): operational-admin scope. Omitted / null for
    // SUPER_ADMIN and legacy admin roles → no restriction (behaviour unchanged).
    scope?: { vendorIds: string[] | null; country: "US" | "CA" | null } | null,
  ) {
    // Filter precedence:
    //   1. Explicit `status` → exact match (e.g. "show me all SHIPPED orders").
    //   2. `view=all`        → no filter, every order regardless of status.
    //   3. Default           → operator queue (ALLOCATED → PACKED).
    // A search (Dec task #8) looks across ALL statuses — the operator wants to
    // find an order by number wherever it is, not just within the work queue.
    const searchTerm = input.search?.trim();
    const where: Prisma.OrderWhereInput = input.status
      ? { status: input.status }
      : input.view === "all" || searchTerm
        ? {}
        : { status: { in: ["ALLOCATED", "LABEL_PURCHASED", "PICKING", "PACKED"] } };

    // Date-range filter on order creation time (mirrors the audit-log viewer).
    if (input.from || input.to) {
      where.createdAt = {
        ...(input.from ? { gte: input.from } : {}),
        ...(input.to ? { lte: input.to } : {}),
      };
    }

    // Operational-admin scoping. Restricts to the admin's assigned vendors and
    // their country (a Canada admin sees only CA-destination orders; a USA
    // admin sees everything non-CA). Unrestricted roles skip both.
    if (scope?.vendorIds) {
      where.vendorId = { in: scope.vendorIds };
    }
    if (scope?.country === "CA") {
      where.shipCountry = "CA";
    } else if (scope?.country === "US") {
      where.shipCountry = { not: "CA" };
    }

    // Dec task #7 — filter to a single vendor. Intersects with any operational
    // scope so an admin can't widen past their assigned vendors.
    if (input.vendorId) {
      const scoped = where.vendorId;
      if (scoped && typeof scoped === "object" && "in" in scoped && Array.isArray(scoped.in)) {
        where.vendorId = { in: scoped.in.includes(input.vendorId) ? [input.vendorId] : [] };
      } else {
        where.vendorId = input.vendorId;
      }
    }

    // Dec task #8 — search by order number ("1332" or "#1332") or the vendor's
    // external reference (the store's own order id).
    if (searchTerm) {
      const s = searchTerm.replace(/^#/, "").trim();
      const or: Prisma.OrderWhereInput[] = [
        { externalReference: { contains: s, mode: "insensitive" } },
      ];
      if (/^\d+$/.test(s)) {
        const n = Number.parseInt(s, 10);
        if (Number.isSafeInteger(n)) or.push({ orderNumber: n });
      }
      where.OR = or;
    }

    const orders = await this.prisma.order.findMany({
      where,
      include: {
        lines: true,
        vendor: { select: { id: true, businessName: true, country: true } },
      },
      take: input.limit + 1,
      orderBy: { createdAt: "desc" },
      ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
    });

    let nextCursor: string | null = null;
    if (orders.length > input.limit) {
      const next = orders.pop();
      nextCursor = next?.id ?? null;
    }

    // Attach a compact per-item summary to held rows so the operator sees, at a
    // glance, which product(s) a storefront order is waiting on — without
    // opening it. Batched into two queries total regardless of how many held
    // rows are on the page. Each item carries its available stock and a `short`
    // flag (available < needed, or unmapped), so short items can be highlighted.
    const heldItems = await this.heldItemsByOrder(
      orders as unknown as Array<{
        id: string;
        status: string;
        vendorId: string;
        shipCountry: string;
        sourcePayload?: unknown;
      }>,
    );
    const items = orders.map((o) => ({
      ...o,
      heldItems: heldItems.get(o.id) ?? [],
    }));

    return { items, nextCursor };
  }

  /**
   * Batch-summarize the line items of held (ON_HOLD) storefront orders from
   * their stored sourcePayload, annotating each with current available stock
   * for the order's destination country and a `short` flag. Two queries total:
   * one for products+SKUs, none per row. Best-effort — any gap degrades to the
   * storefront name with no stock number rather than throwing.
   */
  private async heldItemsByOrder(
    orders: Array<{ id: string; status: string; vendorId: string; shipCountry: string; sourcePayload?: unknown }>,
  ): Promise<
    Map<
      string,
      Array<{ name: string; quantity: number; available: number | null; mapped: boolean; short: boolean }>
    >
  > {
    const out = new Map<
      string,
      Array<{ name: string; quantity: number; available: number | null; mapped: boolean; short: boolean }>
    >();
    const held = orders.filter((o) => o.status === "ON_HOLD");
    if (held.length === 0) return out;

    const allCodes = new Set<string>();
    const perOrder: Array<{
      id: string;
      vendorId: string;
      country: "US" | "CA";
      lines: Array<{ sku: string; quantity: number; name: string | null }>;
    }> = [];
    for (const o of held) {
      const payload = (o.sourcePayload ?? null) as {
        lines?: Array<{ sku?: string; quantity?: number; name?: string }>;
      } | null;
      const raw = Array.isArray(payload?.lines) ? payload!.lines! : [];
      const lines = raw
        .map((l) => ({
          sku: String(l.sku ?? "").trim(),
          quantity: typeof l.quantity === "number" && l.quantity > 0 ? l.quantity : 0,
          name: typeof l.name === "string" && l.name.trim() ? l.name.trim() : null,
        }))
        .filter((l) => l.sku);
      if (lines.length === 0) continue;
      for (const l of lines) allCodes.add(l.sku);
      perOrder.push({
        id: o.id,
        vendorId: o.vendorId,
        country: (o.shipCountry || "US").toUpperCase() === "CA" ? "CA" : "US",
        lines,
      });
    }
    if (allCodes.size === 0) return out;

    const vendorIds = Array.from(new Set(perOrder.map((p) => p.vendorId)));
    const codeList = Array.from(allCodes);
    const products = (await this.prisma.product.findMany({
      where: {
        vendorId: { in: vendorIds },
        OR: [
          { code: { in: codeList } },
          ...([{ storeSku: { in: codeList } }] as unknown as Prisma.ProductWhereInput[]),
        ],
      } as unknown as Prisma.ProductWhereInput,
      select: {
        id: true,
        code: true,
        name: true,
        vendorId: true,
        storeSku: true,
        skus: {
          select: { quantityAvailable: true, status: true, country: true },
        },
      } as unknown as Prisma.ProductSelect,
    })) as unknown as Array<{
      code: string;
      name: string;
      vendorId: string;
      storeSku?: string | null;
      skus: Array<{ quantityAvailable: number; status: string; country?: string | null }>;
    }>;

    const byVendorKey = new Map<string, (typeof products)[number]>();
    for (const p of products) {
      byVendorKey.set(`${p.vendorId}::${p.code}`, p);
      if (p.storeSku) byVendorKey.set(`${p.vendorId}::${p.storeSku}`, p);
    }

    for (const po of perOrder) {
      const items = po.lines.map((l) => {
        const p = byVendorKey.get(`${po.vendorId}::${l.sku}`);
        if (!p) {
          return { name: l.name ?? l.sku, quantity: l.quantity, available: null, mapped: false, short: true };
        }
        const active = (p.skus ?? []).filter((s) => s.status === "ACTIVE");
        const match =
          active.find((s) => (s.country || "US").toUpperCase() === po.country) ?? active[0];
        const available = match ? match.quantityAvailable : 0;
        return {
          name: p.name ?? l.name ?? l.sku,
          quantity: l.quantity,
          available,
          mapped: true,
          short: available < l.quantity,
        };
      });
      out.set(po.id, items);
    }
    return out;
  }

  async get(id: string) {
    // Cast through `unknown` — the Prisma client in the sandbox may
    // not have `packagingOption` on the include yet (delegate not
    // regenerated for migration 0043 in every env). In CI the include
    // resolves; runtime Postgres returns the relation just fine.
    const includeArg = {
      lines: true,
      events: { orderBy: { occurredAt: "asc" } },
      vendor: { select: { id: true, businessName: true } },
      packagingOption: true,
    } as unknown as Parameters<typeof this.prisma.order.findUnique>[0]["include"];

    const order = await this.prisma.order.findUnique({
      where: { id },
      include: includeArg,
    });
    if (!order) throw new NotFoundException();

    // Enrich the raw Prisma row with two computed fields
    // the admin detail page requires but Prisma doesn't expose
    // directly:
    //
    //   1. `packagingLabel` — friendly name of the box the operator
    //      picked. Reads through, in order: the library preset's
    //      label (if a preset was chosen), the Shippo carrier
    //      template's registered label (Option A carrier picks), or
    //      null for pure ad-hoc/custom packaging. Mirrors the
    //      vendor-facing projection in OrderService.getById so the
    //      admin and vendor see the same string.
    //
    //   2. `workflowVersion` — surfaced as a top-level number so the
    //      admin frontend can branch the next-step panel on it (v2
    //      orders finish differently than the legacy v1 ladder). The
    //      Prisma cast is defensive against a sandbox client that
    //      predates migration 0041's column add; runtime Postgres
    //      always returns it (DB default = 1).
    const raw = order as unknown as {
      workflowVersion?: number;
      parcelTemplate?: string | null;
      packagingOption?: { label?: string | null } | null;
    };
    const packagingLabel =
      raw.packagingOption?.label ??
      (raw.parcelTemplate
        ? this.carrierRegistry.getByTemplate(raw.parcelTemplate)?.label ??
          null
        : null);
    const workflowVersion = raw.workflowVersion ?? 1;

    // vendor-selected label add-ons. Read via raw SQL so
    // the admin sees the true choice even when the sandbox Prisma client
    // predates the new columns (the `...order` spread would omit them).
    const addonRows = await this.prisma.$queryRaw<
      Array<{
        insurance_requested: boolean;
        signature_required: boolean;
        adult_signature_required: boolean;
        contains_alcohol: boolean;
        alcohol_recipient_type: string | null;
        contains_dry_ice: boolean;
        dry_ice_weight_oz: number | null;
        contains_lithium: boolean;
      }>
    >(Prisma.sql`
      SELECT insurance_requested, signature_required, adult_signature_required,
             contains_alcohol, alcohol_recipient_type, contains_dry_ice,
             dry_ice_weight_oz, contains_lithium
      FROM orders WHERE id = ${id}::uuid
    `);
    const addons = addonRows[0] ?? {
      insurance_requested: false,
      signature_required: false,
      adult_signature_required: false,
      contains_alcohol: false,
      alcohol_recipient_type: null,
      contains_dry_ice: false,
      dry_ice_weight_oz: null,
      contains_lithium: false,
    };

    // Held storefront orders carry NO OrderLines (allocation never ran), so
    // the normal Lines table renders empty and an operator can't see what the
    // order is even for. Reconstruct a read-only view of the lines from the
    // stored sourcePayload and resolve each storefront SKU against the
    // vendor's catalogue so we show the most useful identity we have:
    //   - mapped to one of our products  → our code + name + variant (the
    //     INSUFFICIENT_STOCK case, and UNMAPPED orders whose product now
    //     exists but hasn't restocked yet);
    //   - no matching product            → the storefront SKU + the name the
    //     store sent (the UNMAPPED_SKU case, before any product/PSN exists).
    // Empty for non-held orders — they use the real `lines` relation.
    const pendingLines = await this.buildPendingLines(order);

    // Attach each line's product image so the packer can eyeball the item while
    // scanning instead of walking back to inventory (client Dec task #1).
    const orderLines = (order as unknown as { lines?: Array<{ productId: string }> }).lines ?? [];
    const productIds = Array.from(new Set(orderLines.map((l) => l.productId).filter(Boolean)));
    const imageByProduct = new Map<string, string | null>();
    if (productIds.length > 0) {
      const prods = await this.prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, imageUrl: true },
      });
      for (const p of prods) imageByProduct.set(p.id, p.imageUrl ?? null);
    }
    const ownVendorName =
      (order as unknown as { vendor?: { businessName?: string | null } }).vendor?.businessName ??
      null;
    let linesWithImages = orderLines.map((l) => ({
      ...l,
      imageUrl: imageByProduct.get(l.productId) ?? null,
      vendorName: ownVendorName,
    }));

    // Consolidated primary: a multi-vendor cart ships as ONE parcel under this
    // order's single label, so the packer must see EVERY sibling leg's items on
    // the same pack view + packing slip (client Dec-2). Pull the linked siblings'
    // lines and append them, each tagged with its own vendor so the slip shows
    // who each item belongs to. Discovery uses raw SQL (the consolidation columns
    // may postdate the sandbox Prisma client); the line fetch is keyed by id.
    const sibIdRows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM orders WHERE consolidated_into_order_id = ${id}::uuid
    `);
    const siblingIds = sibIdRows.map((r) => r.id);
    if (siblingIds.length > 0) {
      const siblings = await this.prisma.order.findMany({
        where: { id: { in: siblingIds } },
        include: {
          lines: true,
          vendor: { select: { businessName: true } },
        },
      });
      const sibLines = siblings.flatMap((s) =>
        ((s as unknown as { lines?: Array<{ productId: string }> }).lines ?? []).map((l) => ({
          line: l,
          vendorName:
            (s as unknown as { vendor?: { businessName?: string | null } }).vendor?.businessName ??
            null,
        })),
      );
      const sibProductIds = Array.from(
        new Set(sibLines.map((x) => x.line.productId).filter(Boolean)),
      ).filter((pid) => !imageByProduct.has(pid));
      if (sibProductIds.length > 0) {
        const prods = await this.prisma.product.findMany({
          where: { id: { in: sibProductIds } },
          select: { id: true, imageUrl: true },
        });
        for (const p of prods) imageByProduct.set(p.id, p.imageUrl ?? null);
      }
      linesWithImages = [
        ...linesWithImages,
        ...sibLines.map((x) => ({
          ...(x.line as object),
          imageUrl: imageByProduct.get(x.line.productId) ?? null,
          vendorName: x.vendorName,
        })),
      ] as typeof linesWithImages;
    }

    return {
      ...order,
      lines: linesWithImages,
      // Number of distinct vendors packed into this one shipment (1 unless this
      // is a consolidated multi-vendor cart). Lets the slip show a vendor column.
      consolidatedVendorCount: new Set(
        linesWithImages.map((l) => (l as { vendorName?: string | null }).vendorName ?? ""),
      ).size,
      packagingLabel,
      workflowVersion,
      // Surface the hold reason explicitly (it's a column on the row, but we
      // name it here so the typed admin client can branch the held-order UI).
      holdReason:
        (order as unknown as { holdReason?: string | null }).holdReason ?? null,
      pendingLines,
      insuranceRequested: addons.insurance_requested,
      signatureRequired: addons.signature_required,
      adultSignatureRequired: addons.adult_signature_required,
      containsAlcohol: addons.contains_alcohol,
      alcoholRecipientType: addons.alcohol_recipient_type,
      containsDryIce: addons.contains_dry_ice,
      dryIceWeightOz: addons.dry_ice_weight_oz,
      containsLithium: addons.contains_lithium,
    };
  }

  /**
   * Reconstruct the line view of a held storefront order from its stored
   * sourcePayload. Returns [] for any order that isn't ON_HOLD or has no
   * payload (manual orders, already-released orders). Best-effort: a resolve
   * failure degrades to the storefront SKU rather than throwing.
   */
  private async buildPendingLines(order: {
    status: string;
    vendorId: string;
    sourcePayload?: unknown;
  }): Promise<
    Array<{
      storefrontSku: string;
      storefrontName: string | null;
      quantity: number;
      mapped: boolean;
      productCode: string | null;
      productName: string | null;
      variant: string | null;
    }>
  > {
    if (order.status !== "ON_HOLD") return [];
    const payload = (order as { sourcePayload?: unknown }).sourcePayload as
      | { lines?: Array<{ sku?: string; quantity?: number; name?: string }> }
      | null;
    const lines = payload?.lines;
    if (!Array.isArray(lines) || lines.length === 0) return [];

    const codes = Array.from(
      new Set(lines.map((l) => String(l.sku ?? "").trim()).filter(Boolean)),
    );
    // Match a storefront SKU on either our product `code` or the vendor's
    // mapped `storeSku` — the same two keys the ingestion allocator uses.
    const products = codes.length
      ? await this.prisma.product.findMany({
          where: {
            vendorId: order.vendorId,
            OR: [
              { code: { in: codes } },
              // storeSku cast — column exists at runtime (migration 0054);
              // the sandbox Prisma client type may predate it.
              ...(
                [{ storeSku: { in: codes } }] as unknown as Prisma.ProductWhereInput[]
              ),
            ],
          },
          select: { code: true, name: true, variant: true },
          // include storeSku via cast below
        })
      : [];

    const byKey = new Map<
      string,
      { code: string; name: string; variant: string }
    >();
    for (const p of products) {
      const prod = p as unknown as {
        code: string;
        name: string;
        variant: string;
        storeSku?: string | null;
      };
      byKey.set(prod.code, prod);
      if (prod.storeSku) byKey.set(prod.storeSku, prod);
    }

    return lines.map((l) => {
      const sku = String(l.sku ?? "").trim();
      const qty =
        typeof l.quantity === "number" && l.quantity > 0 ? l.quantity : 0;
      const match = byKey.get(sku);
      const name =
        typeof l.name === "string" && l.name.trim() ? l.name.trim() : null;
      return {
        storefrontSku: sku,
        storefrontName: name,
        quantity: qty,
        mapped: !!match,
        productCode: match?.code ?? null,
        productName: match?.name ?? null,
        variant: match?.variant ?? null,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Dashboard — status counts (migration 0078, Phase 6)
  //
  // Clickable per-status tallies for the admin order dashboard, scoped by the
  // operational admin's country + assigned vendors (unrestricted roles see
  // everything), with an optional date window. One grouped query.
  // ---------------------------------------------------------------------------

  async statusCounts(
    input: { from?: Date; to?: Date },
    scope?: { vendorIds: string[] | null; country: "US" | "CA" | null } | null,
  ): Promise<{ byStatus: Record<string, number>; total: number }> {
    const where: Prisma.OrderWhereInput = {};
    if (input.from || input.to) {
      where.createdAt = {
        ...(input.from ? { gte: input.from } : {}),
        ...(input.to ? { lte: input.to } : {}),
      };
    }
    if (scope?.vendorIds) where.vendorId = { in: scope.vendorIds };
    if (scope?.country === "CA") where.shipCountry = "CA";
    else if (scope?.country === "US") where.shipCountry = { not: "CA" };

    const groups = await this.prisma.order.groupBy({
      by: ["status"],
      where,
      _count: { _all: true },
    });
    const byStatus: Record<string, number> = {};
    let total = 0;
    for (const g of groups) {
      byStatus[g.status as string] = g._count._all;
      total += g._count._all;
    }
    return { byStatus, total };
  }

  // ---------------------------------------------------------------------------
  // Processing claim / lock (migration 0078)
  //
  // A soft, single-owner claim so two admins can't work the same order at once,
  // and so we record who processed it. An admin claims an order when they open
  // it to work; the claim is theirs until they release it (or finish). The
  // claim is advisory — the transition endpoints still run — but the UI uses it
  // to warn "someone else is on this order" and to attribute the work.
  // ---------------------------------------------------------------------------

  async claimForProcessing(
    orderId: string,
    userId: string,
  ): Promise<{ claimed: boolean; byUserId: string }> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ processing_user_id: string | null }>>(
        Prisma.sql`SELECT processing_user_id FROM orders WHERE id = ${orderId}::uuid FOR UPDATE`,
      );
      if (rows.length === 0) throw new NotFoundException();
      const current = rows[0]!.processing_user_id;
      if (current && current !== userId) {
        throw new ConflictException({
          message: "This order is already being processed by another admin.",
          code: "order_processing_locked",
          byUserId: current,
        });
      }
      await tx.$executeRaw(Prisma.sql`
        UPDATE orders
        SET processing_user_id = ${userId}::uuid, processing_claimed_at = CURRENT_TIMESTAMP
        WHERE id = ${orderId}::uuid
      `);
      return { claimed: true, byUserId: userId };
    });
  }

  /**
   * Release a claim. Only the current holder clears it here; a SUPER_ADMIN
   * override (force-release of someone else's claim) is gated at the controller
   * and passes `force`.
   */
  async releaseProcessing(
    orderId: string,
    userId: string,
    force = false,
  ): Promise<{ released: boolean }> {
    const res = await this.prisma.$executeRaw(
      force
        ? Prisma.sql`UPDATE orders SET processing_user_id = NULL, processing_claimed_at = NULL WHERE id = ${orderId}::uuid`
        : Prisma.sql`UPDATE orders SET processing_user_id = NULL, processing_claimed_at = NULL WHERE id = ${orderId}::uuid AND processing_user_id = ${userId}::uuid`,
    );
    return { released: Number(res) > 0 };
  }

  // ---------------------------------------------------------------------------
  // Edit recipient / shipping address (pre-label).
  //
  // Why: when a carrier refuses a shipment because of the recipient
  // details (most often a missing/blank phone, occasionally a bad
  // postal code) the order gets stuck in the rate picker — every retry
  // hits the same wall because there was no way to correct the data the
  // vendor entered. This lets an operator fix name / phone / email /
  // address / postal on the order, then re-fetch rates and buy.
  //
  // Guardrails:
  //   * Allowed ONLY before the shipping charge is committed. Once the
  //     wallet has been debited (SHIPPING_PAID) the Shippo shipment —
  //     and any label bought from it — is already bound to the old
  //     address, so editing here would silently print the wrong label.
  //     Those orders go back through "Send to pack queue" / force-cancel
  //     instead.
  //   * Cached rate options are dropped — they were priced against the
  //     old destination. The picker shows an empty list and the
  //     operator re-fetches (mirrors updatePackDetails / sendToPackQueue).
  //   * address_validation_status is reset to PENDING; the authoritative
  //     re-check is the next getRates() call against Shippo.
  //   * Every edit writes an OrderEvent + AuditLogEntry with before/after.
  // ---------------------------------------------------------------------------

  async updateRecipient(
    id: string,
    actorId: string,
    input: {
      recipientName: string;
      recipientPhone: string;
      recipientEmail?: string | undefined;
      shipAddressLine1: string;
      shipAddressLine2?: string | undefined;
      shipCity: string;
      shipState: string;
      shipPostalCode: string;
      shipCountry: string;
    },
  ): Promise<{
    id: string;
    status: OrderStatus;
    ratesCleared: boolean;
    recipientName: string;
    recipientPhone: string;
    recipientEmail: string | null;
    shipAddressLine1: string;
    shipAddressLine2: string | null;
    shipCity: string;
    shipState: string;
    shipPostalCode: string;
    shipCountry: string;
  }> {
    // Pre-flight: NotFound + snapshot the old values for the audit trail.
    const before = await this.prisma.order.findFirst({
      where: { id },
      select: {
        id: true,
        status: true,
        recipientName: true,
        recipientPhone: true,
        recipientEmail: true,
        shipAddressLine1: true,
        shipAddressLine2: true,
        shipCity: true,
        shipState: true,
        shipPostalCode: true,
        shipCountry: true,
      },
    });
    if (!before) throw new NotFoundException();

    // Everything strictly BEFORE the shipping wallet debit. Covers both
    // workflow versions: v1 sits in SUBMITTED/ALLOCATED/ON_HOLD before
    // the label buy; v2 sits in the pack/rate statuses before
    // SHIPPING_PAID. Compared as plain strings so a Prisma client that
    // predates a status enum value (sandbox drift) can't narrow the set.
    const EDITABLE = new Set<string>([
      "DRAFT",
      "SUBMITTED",
      "ON_HOLD",
      "ALLOCATED",
      "PENDING_PACKING",
      "PACKING_COMPLETED",
      "AWAITING_SHIPPING_SELECTION",
      "AWAITING_WALLET_FUNDING",
    ]);

    const email = input.recipientEmail?.trim() || null;
    const line2 = input.shipAddressLine2?.trim() || null;

    let ratesCleared = false;
    await this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; status: OrderStatus }>
      >(Prisma.sql`
        SELECT id, status FROM orders WHERE id = ${id}::uuid FOR UPDATE
      `);
      const locked = lockedRows[0];
      if (!locked) throw new NotFoundException();

      if (!EDITABLE.has(locked.status)) {
        throw new ConflictException({
          message: `Recipient details can't be edited once the order reaches ${locked.status}. The shipping charge and any label are already bound to the current address — send the order back to the pack queue or force-cancel it instead.`,
          code: "recipient_edit_locked",
        });
      }

      await tx.$executeRaw(Prisma.sql`
        UPDATE orders SET
          recipient_name          = ${input.recipientName},
          recipient_phone         = ${input.recipientPhone},
          recipient_email         = ${email},
          ship_address_line1      = ${input.shipAddressLine1},
          ship_address_line2      = ${line2},
          ship_city               = ${input.shipCity},
          ship_state              = ${input.shipState},
          ship_postal_code        = ${input.shipPostalCode},
          ship_country            = ${input.shipCountry},
          address_validation_status = 'PENDING',
          updated_at              = NOW()
        WHERE id = ${id}::uuid
      `);

      // Drop rate options priced against the old destination. Harmless
      // no-op for v1 (no rows) and for a v2 order still in PENDING_PACKING.
      const deleted = await tx.$executeRaw(Prisma.sql`
        DELETE FROM order_shipping_rate_options WHERE order_id = ${id}::uuid
      `);
      ratesCleared = deleted > 0;

      await tx.orderEvent.create({
        data: {
          orderId: id,
          type: "order.recipient_updated",
          description: `Recipient / shipping address edited by operator${
            ratesCleared ? " (cached rates cleared — re-fetch required)" : ""
          }.`,
          source: "ADMIN",
          actorId,
        },
      });
    });

    await this.audit
      .log({
        actorId,
        action: "order.recipient_updated",
        resourceType: "order",
        resourceId: id,
        beforeState: {
          recipientName: before.recipientName,
          recipientPhone: before.recipientPhone,
          recipientEmail: before.recipientEmail,
          shipAddressLine1: before.shipAddressLine1,
          shipAddressLine2: before.shipAddressLine2,
          shipCity: before.shipCity,
          shipState: before.shipState,
          shipPostalCode: before.shipPostalCode,
          shipCountry: before.shipCountry,
        } as unknown as Prisma.InputJsonValue,
        afterState: {
          recipientName: input.recipientName,
          recipientPhone: input.recipientPhone,
          recipientEmail: email,
          shipAddressLine1: input.shipAddressLine1,
          shipAddressLine2: line2,
          shipCity: input.shipCity,
          shipState: input.shipState,
          shipPostalCode: input.shipPostalCode,
          shipCountry: input.shipCountry,
        } as unknown as Prisma.InputJsonValue,
      })
      .catch(() => undefined);

    return {
      id,
      status: before.status,
      ratesCleared,
      recipientName: input.recipientName,
      recipientPhone: input.recipientPhone,
      recipientEmail: email,
      shipAddressLine1: input.shipAddressLine1,
      shipAddressLine2: line2,
      shipCity: input.shipCity,
      shipState: input.shipState,
      shipPostalCode: input.shipPostalCode,
      shipCountry: input.shipCountry,
    };
  }

  // ---------------------------------------------------------------------------
  // Transitions
  // ---------------------------------------------------------------------------

  async purchaseLabel(id: string, actorId: string) {
    return this.transition(id, actorId, "purchaseLabel", async (tx, order) => {
      // Buy the label from the carrier. The rateProviderRef + ratePurchasedRef
      // were saved at order create time so we have everything we need.
      if (!order.rateProviderRef || !order.ratePurchasedRef) {
        throw new ConflictException({
          message: "Order is missing rate references; cannot purchase label.",
          code: "order_label_missing_rate",
        });
      }
      const label = await this.shippo.purchaseLabel({
        shipmentId: order.rateProviderRef,
        rateId: order.ratePurchasedRef,
        insuranceCents: order.insuranceFeeCents,
      });

      // Defensive: the order already has `carrier` + `carrierService` set
      // from the chosen quote at create time. If the Shippo client falls
      // back to "Unknown" (transient rate-lookup failure post-purchase),
      // keep the pre-existing values rather than overwriting good data.
      const useLabelCarrier = label.carrier && label.carrier !== "Unknown";
      const effectiveCarrier = useLabelCarrier ? label.carrier : order.carrier;
      const effectiveCarrierService = useLabelCarrier
        ? `${label.carrier} ${label.service}`
        : order.carrierService;

      const updated = await tx.order.update({
        where: { id },
        data: {
          status: "LABEL_PURCHASED",
          ...(effectiveCarrier ? { carrier: effectiveCarrier } : {}),
          ...(effectiveCarrierService ? { carrierService: effectiveCarrierService } : {}),
          trackingNumber: label.trackingNumber,
          labelUrl: label.labelUrl,
          labelPurchasedAt: new Date(),
        },
      });

      await tx.orderEvent.create({
        data: {
          orderId: id,
          type: "carrier.label_purchased",
          description: `Label purchased: ${label.trackingNumber} (${effectiveCarrier ?? "carrier"})`,
          source: "ADMIN",
          actorId,
          metadata: { trackingNumber: label.trackingNumber, labelUrl: label.labelUrl },
        },
      });
      return updated;
    });
  }

  async pick(id: string, actorId: string) {
    return this.transition(id, actorId, "pick", async (tx, order) => {
      // the ALLOWED_TRANSITIONS union widened to accept
      // ALLOCATED on top of LABEL_PURCHASED so VENDOR_CARRIER orders can
      // start picking without a Shippo label. Block PLATFORM_SHIP orders
      // from skipping the label-buy step that way: they must reach
      // LABEL_PURCHASED first or the rest of the pipeline (carrier
      // reassessment, tracking webhook) has no rate to anchor on.
      const mode = (order as unknown as { fulfillmentMode?: string }).fulfillmentMode;
      if (mode === "PLATFORM_SHIP" && order.status === "ALLOCATED") {
        throw new ConflictException({
          message: "Buy the carrier label before picking starts on this order.",
          code: "order_label_required",
        });
      }
      const updated = await tx.order.update({
        where: { id },
        data: { status: "PICKING", pickingStartedAt: new Date() },
      });
      await tx.orderEvent.create({
        data: {
          orderId: id,
          type: "order.picking_started",
          description: "Picking started.",
          source: "ADMIN",
          actorId,
        },
      });
      return updated;
    });
  }

  async pack(id: string, actorId: string) {
    return this.transition(id, actorId, "pack", async (tx) => {
      const updated = await tx.order.update({
        where: { id },
        data: { status: "PACKED", packedAt: new Date() },
      });
      await tx.orderEvent.create({
        data: {
          orderId: id,
          type: "order.packed",
          description: "Order packed.",
          source: "ADMIN",
          actorId,
        },
      });
      return updated;
    });
  }

  async ship(id: string, actorId: string) {
    const updated = await this.transition(id, actorId, "ship", async (tx, order) => {
      // VENDOR_CARRIER orders own no Shippo label and
      // emit no tracking webhooks; advancing them through `ship` would
      // create a SHIPPED row the reassessment + delivered-webhook cron
      // can never close out. Force operators down the markHandedOff
      // path instead.
      const mode = (order as unknown as { fulfillmentMode?: string }).fulfillmentMode;
      if (mode === "VENDOR_CARRIER") {
        throw new ConflictException({
          message:
            "This order uses the vendor's own carrier — use the Mark handed off action, not Ship.",
          code: "order_wrong_fulfillment_mode",
        });
      }
      // Mark the order lines as SHIPPED + decrement reserved counts. Only
      // touch lines not already shipped — guards against a double-decrement
      // if the carrier webhook already released the stock before this click.
      const lines = await tx.orderLine.findMany({
        where: { orderId: id, allocationStatus: { not: "SHIPPED" } },
      });
      for (const line of lines) {
        await tx.sku.update({
          where: { id: line.skuId },
          data: { quantityReserved: { decrement: line.quantity } },
        });
        await tx.inventoryMovement.create({
          data: {
            vendorId: line.vendorId,
            skuId: line.skuId,
            type: "SHIP",
            deltaAvailable: 0,
            deltaReserved: -line.quantity,
            referenceType: "order",
            referenceId: id,
            actorId,
          },
        });
        await tx.orderLine.update({
          where: { id: line.id },
          data: { allocationStatus: "SHIPPED" },
        });
      }

      const o = await tx.order.update({
        where: { id },
        data: { status: "SHIPPED", shippedAt: new Date() },
      });
      await tx.orderEvent.create({
        data: {
          orderId: id,
          type: "order.shipped",
          description: "Handed to carrier.",
          source: "ADMIN",
          actorId,
        },
      });
      return o;
    });

    // Side-effect after the transaction commits — notification + email parity.
    // Failures here MUST NOT roll back the carrier hand-off above.
    if (updated.trackingNumber && updated.carrier) {
      // The portal-facing identifier is the platform-assigned, sequential
      // order number ("#1625"). external_reference is the vendor's own
      // bookkeeping id and is only surfaced as a secondary label.
      const ref = formatOrderRef(updated.orderNumber);
      const tpl = orderShippedTemplate({
        orderRef: ref,
        carrier: updated.carrier,
        trackingNumber: updated.trackingNumber,
        orderId: updated.id,
      });
      await this.notifications.emit({
        vendorId: updated.vendorId,
        type: "order.shipped",
        severity: "INFO",
        title: `Order ${ref} shipped`,
        body: `${updated.carrier} picked it up. Tracking: ${updated.trackingNumber}.`,
        href: `/orders/${updated.id}`,
        email: { subject: tpl.subject, html: tpl.html, text: tpl.text },
      });
    }
    return updated;
  }

  /**
   * terminal hand-off for VENDOR_CARRIER orders.
   *
   * Same starting state as `ship` (PACKED) but skips the Shippo /
   * tracking-webhook side of the pipeline. The vendor's chosen
   * carrier owns delivery and any tracking from this point on; the
   * platform just decrements `quantityReserved` (the parcel has
   * physically left the warehouse) and stamps `handed_off_at`.
   *
   * Refuses to advance PLATFORM_SHIP orders — those have a real
   * Shippo label and must go through `ship()` so the carrier
   * reassessment cron + delivered-webhook path stays intact.
   */
  async markHandedOff(id: string, actorId: string) {
    const updated = await this.transition(id, actorId, "handedOff", async (tx, order) => {
      // Mode guard. Cast the column out of the Order row through an
      // intermediate `unknown` because the generated Prisma client
      // doesn't surface fulfillmentMode until `prisma generate` runs
      // on the deploy machine (same pattern used by other migration-
      // 0037 spots in this file).
      const mode = (order as unknown as { fulfillmentMode?: string }).fulfillmentMode;
      if (mode !== "VENDOR_CARRIER") {
        throw new ConflictException({
          message:
            "This order ships on a USA Errands label — use the Ship action, not Mark handed off.",
          code: "order_wrong_fulfillment_mode",
        });
      }

      // Decrement reserved (the units have left the warehouse) and
      // flag each line as shipped. Same bookkeeping as ship() — the
      // wallet has already been debited at create time, so the only
      // thing left is inventory.
      const lines = await tx.orderLine.findMany({ where: { orderId: id } });
      for (const line of lines) {
        await tx.sku.update({
          where: { id: line.skuId },
          data: { quantityReserved: { decrement: line.quantity } },
        });
        await tx.inventoryMovement.create({
          data: {
            vendorId: line.vendorId,
            skuId: line.skuId,
            type: "SHIP",
            deltaAvailable: 0,
            deltaReserved: -line.quantity,
            referenceType: "order",
            referenceId: id,
            actorId,
          },
        });
        await tx.orderLine.update({
          where: { id: line.id },
          data: { allocationStatus: "SHIPPED" },
        });
      }

      const o = await tx.order.update({
        where: { id },
        // HANDED_OFF + handedOffAt are added in migration 0037; cast
        // through `unknown` until Prisma client regenerates.
        data: ({
          status: "HANDED_OFF",
          handedOffAt: new Date(),
        } as unknown) as Parameters<typeof tx.order.update>[0]["data"],
      });
      await tx.orderEvent.create({
        data: {
          orderId: id,
          type: "order.handed_off",
          description: "Handed to vendor's carrier.",
          source: "ADMIN",
          actorId,
        },
      });
      return o;
    });

    // Fire the same vendor notification as ship() but with copy that
    // makes clear this is the vendor-carrier path — there's no
    // platform-side tracking to surface in the body. Failures here do
    // NOT roll back the transaction above.
    const ref = formatOrderRef(updated.orderNumber);
    const carrierName =
      (updated as unknown as { vendorCarrierName?: string | null }).vendorCarrierName ??
      updated.carrier ??
      "your carrier";
    const tracking =
      (updated as unknown as { vendorTrackingNumber?: string | null }).vendorTrackingNumber ??
      updated.trackingNumber ??
      null;
    await this.notifications.emit({
      vendorId: updated.vendorId,
      type: "order.shipped",
      severity: "INFO",
      title: `Order ${ref} handed off`,
      body: tracking
        ? `Handed to ${carrierName}. Tracking: ${tracking}.`
        : `Handed to ${carrierName}.`,
      href: `/orders/${updated.id}`,
    }).catch(() => undefined);
    return updated;
  }

  // ---------------------------------------------------------------------------

  /** Wraps a transition: lock the order, validate state, run the body, audit. */
  private async transition<T>(
    id: string,
    actorId: string,
    name: keyof typeof ALLOWED_TRANSITIONS,
    body: (tx: Tx, order: Order) => Promise<T>,
  ): Promise<T> {
    const allowed = ALLOWED_TRANSITIONS[name]!;

    const result = await this.prisma.$transaction(async (tx) => {
      // Lock the row.
      const lockedRows = await tx.$queryRaw<Array<{ id: string; status: OrderStatus }>>(
        Prisma.sql`SELECT id, status FROM orders WHERE id = ${id}::uuid FOR UPDATE`,
      );
      const locked = lockedRows[0];
      if (!locked) throw new NotFoundException();
      if (!allowed.includes(locked.status)) {
        throw new ConflictException({
          message: `Order in ${locked.status} cannot be transitioned via ${name}. Allowed: ${allowed.join(", ")}.`,
          code: "order_invalid_transition",
        });
      }

      const order = await tx.order.findUniqueOrThrow({ where: { id } });
      return body(tx, order);
    });

    await this.audit.log({
      actorId,
      action: `order.admin.${name}`,
      resourceType: "order",
      resourceId: id,
    });

    return result;
  }
}
