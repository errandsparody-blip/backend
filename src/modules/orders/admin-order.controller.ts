/**
 * Admin / operator order endpoints. Implementation Plan §6.6.
 *
 * Routes:
 *   GET    /v1/admin/orders        — operator queue (default: ALLOCATED..PACKED)
 *   GET    /v1/admin/orders/:id    — full detail with timeline
 *   POST   /v1/admin/orders/:id/purchase-label
 *   POST   /v1/admin/orders/:id/pick
 *   POST   /v1/admin/orders/:id/pack
 *   POST   /v1/admin/orders/:id/ship
 *
 * Roles: WAREHOUSE_OPERATOR, FINANCE_ADMIN, SUPER_ADMIN.
 */

import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query } from "@nestjs/common";
import { Role } from "@prisma/client";
import { z } from "zod";

import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { RequiresPage } from "../../common/decorators/requires-page.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import type { AuthenticatedUser } from "../../common/guards/jwt-auth.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import {
  recipientAddressSchema,
  rejectCancellationSchema,
  type RejectCancellationInput,
} from "../../common/schemas/order.schema";

import { AdminScopeService } from "../../common/services/admin-scope.service";
import { IntegrationOrderService } from "../integration/integration-order.service";

import { AdminOrderService } from "./admin-order.service";

// ADMIN role reference.
const ROLE_ADMIN = "ADMIN" as Role;

const forceCancelSchema = z.object({
  // 5..280: short enough to surface in audit log UI, long enough for a real
  // explanation ("USPS rejected address; vendor confirmed typo, refunding").
  reason: z.string().trim().min(5, "Reason required.").max(280),
});
type ForceCancelInput = z.infer<typeof forceCancelSchema>;

// Edit-recipient body. Reuses the exact schema the vendor order form and
// CSV import validate against — same required phone, same country-aware
// state + postal checks — so an operator edit can't write a shape the
// original create flow would have rejected.
const updateRecipientSchema = recipientAddressSchema;
type UpdateRecipientInput = z.infer<typeof updateRecipientSchema>;

const listSchema = z.object({
  status: z
    .enum([
      "ON_HOLD",
      "ALLOCATED",
      "LABEL_PURCHASED",
      "PICKING",
      "PACKED",
      "SHIPPED",
      "IN_TRANSIT",
      "DELIVERED",
      "EXCEPTION",
      "CANCELLED",
      "RETURNED",
    ])
    .optional(),
  /**
   * Without this flag, the service falls back to "queue mode" (ALLOCATED
   * → PACKED) so the operator's default screen is the work in front of
   * them. Pass `view=all` to see every order regardless of status —
   * needed for "where's my shipped order?" lookups and audit trails.
   */
  view: z.enum(["queue", "all"]).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().positive().max(100).default(50),
  // USA + Canada: SUPER_ADMIN-only country focus (operational admins are
  // already country-scoped, so this is ignored for them).
  country: z.enum(["US", "CA"]).optional(),
  // Dec task #8 — search by order number (accepts "1332" or "#1332", and also
  // matches the vendor's external reference). Dec task #7 — filter by vendor.
  search: z.string().trim().max(120).optional(),
  vendorId: z.string().uuid().optional(),
});
type ListInput = z.infer<typeof listSchema>;

// Dashboard status-counts filter (Phase 6). Just a date window; country +
// vendor scoping is applied server-side from the admin's own scope.
const statusCountsSchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});
type StatusCountsInput = z.infer<typeof statusCountsSchema>;

@Controller({ path: "admin/orders", version: "1" })
// ADMIN added at class level. Default @RequiresPage
// is `admin.orders.write`; GETs override to `admin.orders.read` so a
// SUPER_ADMIN can grant read-only order queue access without also
// granting pick/pack/ship. `force-cancel` opts BACK OUT of ADMIN at
// the method level because it refunds real money — SUPER_ADMIN only.
@Roles(Role.WAREHOUSE_OPERATOR, Role.FINANCE_ADMIN, Role.SUPER_ADMIN, ROLE_ADMIN)
@RequiresPage("admin.orders.write")
export class AdminOrderController {
  constructor(
    private readonly orders: AdminOrderService,
    // resolving a storefront ON_HOLD order re-runs allocation
    // (re-maps SKUs, re-checks funds, reserves + debits) on the held row.
    private readonly integrationOrders: IntegrationOrderService,
    // USA + Canada (0078): resolves an operational admin's country + assigned
    // vendors so the queue shows only what they're allowed to see.
    private readonly adminScope: AdminScopeService,
  ) {}

  @Get()
  @RequiresPage("admin.orders.read")
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Query(new ZodValidationPipe(listSchema)) q: ListInput,
  ) {
    const scope = await this.adminScope.resolve(user);
    // Operational admins: their own vendor+country scope. Unrestricted roles
    // (SUPER_ADMIN): optional country focus from the ?country filter.
    const effectiveScope = scope.restricted
      ? scope
      : q.country
        ? { vendorIds: null, country: q.country }
        : null;
    return this.orders.list(q, effectiveScope);
  }

  /**
   * Per-status order tallies for the admin dashboard (Phase 6), scoped to the
   * operational admin's country + assigned vendors. Optional date window.
   */
  @Get("status-counts")
  @RequiresPage("admin.orders.read")
  async statusCounts(
    @CurrentUser() user: AuthenticatedUser,
    @Query(new ZodValidationPipe(statusCountsSchema)) q: StatusCountsInput,
  ) {
    const scope = await this.adminScope.resolve(user);
    return this.orders.statusCounts(q, scope.restricted ? scope : null);
  }

  /**
   * Claim an order for processing. Prevents two admins working the same order
   * at once and records who handled it (migration 0078). Idempotent for the
   * same user; 409 if another admin already holds it.
   */
  @Post(":id/claim")
  @HttpCode(HttpStatus.OK)
  claim(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", new ParseUUIDPipe()) id: string,
  ) {
    return this.orders.claimForProcessing(id, user.sub);
  }

  /**
   * Release a processing claim. The holder releases their own; a SUPER_ADMIN
   * can force-release someone else's (stuck claim).
   */
  @Post(":id/release-claim")
  @HttpCode(HttpStatus.OK)
  releaseClaim(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", new ParseUUIDPipe()) id: string,
  ) {
    return this.orders.releaseProcessing(id, user.sub, user.role === Role.SUPER_ADMIN);
  }

  // retry allocation on a held storefront order. Use after the
  // blocker is fixed (wallet topped up, SKU received, address corrected). Idempotent:
  // a non-held order is a no-op; a still-blocked order stays held with an updated reason.
  @Post(":id/release")
  @HttpCode(HttpStatus.OK)
  release(@CurrentUser() user: AuthenticatedUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.integrationOrders.releaseHeldOrder(id, user.sub);
  }

  @Get(":id")
  @RequiresPage("admin.orders.read")
  get(@Param("id", new ParseUUIDPipe()) id: string) {
    return this.orders.get(id);
  }

  /**
   * Edit the recipient / shipping address on an order that hasn't been
   * charged for shipping yet. Used from the rate picker when a carrier
   * refuses the shipment over the recipient details (missing phone is
   * the common one). On success the operator re-fetches rates and buys
   * the label. The service refuses the edit once the order is
   * SHIPPING_PAID or later.
   */
  @Patch(":id/recipient")
  @HttpCode(HttpStatus.OK)
  updateRecipient(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(updateRecipientSchema)) body: UpdateRecipientInput,
  ) {
    return this.orders.updateRecipient(id, user.sub, {
      recipientName: body.recipientName,
      recipientPhone: body.recipientPhone,
      recipientEmail: body.recipientEmail,
      shipAddressLine1: body.shipAddressLine1,
      shipAddressLine2: body.shipAddressLine2,
      shipCity: body.shipCity,
      shipState: body.shipState,
      shipPostalCode: body.shipPostalCode,
      shipCountry: body.shipCountry,
    });
  }

  @Post(":id/purchase-label")
  @HttpCode(HttpStatus.OK)
  purchaseLabel(@CurrentUser() user: AuthenticatedUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.orders.purchaseLabel(id, user.sub);
  }

  @Post(":id/pick")
  @HttpCode(HttpStatus.OK)
  pick(@CurrentUser() user: AuthenticatedUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.orders.pick(id, user.sub);
  }

  @Post(":id/pack")
  @HttpCode(HttpStatus.OK)
  pack(@CurrentUser() user: AuthenticatedUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.orders.pack(id, user.sub);
  }

  @Post(":id/ship")
  @HttpCode(HttpStatus.OK)
  ship(@CurrentUser() user: AuthenticatedUser, @Param("id", new ParseUUIDPipe()) id: string) {
    return this.orders.ship(id, user.sub);
  }

  /**
   * terminal hand-off for VENDOR_CARRIER orders.
   *
   * Replaces the `ship` action for orders the vendor brought their
   * own label for. There's no Shippo label to print, no carrier
   * reassessment to run — just the physical hand-off to the vendor's
   * chosen carrier. Status flow: PACKED → HANDED_OFF.
   *
   * The service-side guard refuses to advance PLATFORM_SHIP orders
   * through this endpoint; those still go through `ship`.
   */
  @Post(":id/handed-off")
  @HttpCode(HttpStatus.OK)
  handedOff(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", new ParseUUIDPipe()) id: string,
  ) {
    return this.orders.markHandedOff(id, user.sub);
  }

  /**
   * Force-cancel a stuck order. Releases inventory + refunds the wallet in
   * one transaction. Used when a label can't be purchased (e.g. invalid
   * recipient address at the carrier) and the order would otherwise sit
   * indefinitely in ALLOCATED / LABEL_PURCHASED state.
   *
   * The vendor's normal cancel flow handles DRAFT / SUBMITTED / ALLOCATED;
   * this admin endpoint additionally covers LABEL_PURCHASED. Anything past
   * that (PICKING and beyond) requires the return flow because real-world
   * activity has happened.
   */
  // force-cancel refunds the wallet in the same
  // transaction as the inventory release. Method-level @Roles
  // OVERRIDES the class-level list, dropping ADMIN + WAREHOUSE_OPERATOR
  // so this is only ever reachable by FINANCE_ADMIN or SUPER_ADMIN.
  // Deliberately has no @RequiresPage — no config toggle can grant
  // it to an ADMIN.
  @Roles(Role.FINANCE_ADMIN, Role.SUPER_ADMIN)
  @Post(":id/force-cancel")
  @HttpCode(HttpStatus.OK)
  forceCancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(forceCancelSchema)) body: ForceCancelInput,
  ) {
    return this.orders.forceCancel(id, user.sub, body.reason);
  }

  // reject a vendor's pending cancellation request. The
  // order keeps moving through fulfillment; the vendor is notified.
  // (Approving a request is just force-cancel above, which now also
  // resolves the pending request and refunds the full net spend.)
  @Roles(Role.FINANCE_ADMIN, Role.SUPER_ADMIN)
  @Post(":id/reject-cancel-request")
  @HttpCode(HttpStatus.OK)
  rejectCancelRequest(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(rejectCancellationSchema)) body: RejectCancellationInput,
  ) {
    return this.orders.rejectCancellation(id, user.sub, body.note);
  }
}
