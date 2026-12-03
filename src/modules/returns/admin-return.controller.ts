/**
 * Admin return endpoints. Implementation Plan §6.7.
 *
 *   GET    /v1/admin/returns                 — operator queue
 *   POST   /v1/admin/returns/:id/receive     — mark inbound received
 *   POST   /v1/admin/returns/:id/inspect     — set disposition + refund
 */

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from "@nestjs/common";
import { Role } from "@prisma/client";

import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { RequiresPage } from "../../common/decorators/requires-page.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import type { AuthenticatedUser } from "../../common/guards/jwt-auth.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import { AdminScopeService } from "../../common/services/admin-scope.service";

// ADMIN role reference.
const ROLE_ADMIN = "ADMIN" as Role;
import {
  finalizeReturnSchema,
  inspectReturnSchema,
  listReturnsSchema,
  presignReturnUploadSchema,
  receiveReturnSchema,
  type FinalizeReturnInput,
  type InspectReturnInput,
  type ListReturnsInput,
  type PresignReturnUploadInput,
  type ReceiveReturnInput,
} from "../../common/schemas/return.schema";
import { R2Service } from "../integrations/r2/r2.service";

import { ReturnService } from "./return.service";

@Controller({ path: "admin/returns", version: "1" })
// ADMIN added. Default is write; GET overrides to
// read. `inspect` triggers refunds to the vendor wallet, but stays
// grantable to ADMIN via config since it doesn't move money OUT of
// the platform — only back to the vendor. SUPER_ADMIN can revoke
// admin.returns.write if they want to lock this down.
@Roles(Role.WAREHOUSE_OPERATOR, Role.FINANCE_ADMIN, Role.SUPER_ADMIN, ROLE_ADMIN)
@RequiresPage("admin.returns.write")
export class AdminReturnController {
  constructor(
    private readonly returns: ReturnService,
    private readonly r2: R2Service,
    // USA + Canada (0078): operational-admin scope for the returns list.
    private readonly adminScope: AdminScopeService,
  ) {}

  @Get()
  @RequiresPage("admin.returns.read")
  async list(
    @CurrentUser() user: AuthenticatedUser,
    @Query(new ZodValidationPipe(listReturnsSchema)) q: ListReturnsInput,
  ) {
    const scope = await this.adminScope.resolve(user);
    return this.returns.adminList(q, scope.restricted ? scope : null);
  }

  /**
   * Returns v2 — the configurable processing fee (cents), so the admin
   * finalize preview shows the exact charge instead of a hard-coded
   * default.
   */
  @Get("config")
  @RequiresPage("admin.returns.read")
  async config() {
    return { processingFeeCents: await this.returns.getProcessingFeeCents() };
  }

  /**
   * Held-for-pickup tally (client Dec task #5): returned units set aside for the
   * vendor to collect later, per product — NOT in sellable inventory. Declared
   * before the `:id` param route so the literal path wins.
   */
  @Get("held-for-pickup")
  @RequiresPage("admin.returns.read")
  async heldForPickup(@CurrentUser() user: AuthenticatedUser) {
    const scope = await this.adminScope.resolve(user);
    return this.returns.heldForPickupSummary(scope.restricted ? scope : undefined);
  }

  /** Mark all outstanding held-for-pickup units of a SKU as collected by the vendor. */
  @Post("held-for-pickup/:skuId/collected")
  @HttpCode(HttpStatus.OK)
  async markHeldPickedUp(
    @CurrentUser() user: AuthenticatedUser,
    @Param("skuId") skuId: string,
  ) {
    const scope = await this.adminScope.resolve(user);
    const cleared = await this.returns.markHeldPickedUp(
      user.sub,
      skuId,
      scope.restricted ? scope : undefined,
    );
    return { cleared };
  }

  // Declared AFTER the literal "config" route so /admin/returns/config
  // resolves to the config handler, not this param route.
  @Get(":id")
  @RequiresPage("admin.returns.read")
  get(@Param("id", new ParseUUIDPipe()) id: string) {
    return this.returns.adminGet(id);
  }

  @Post(":id/receive")
  @HttpCode(HttpStatus.OK)
  receive(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(receiveReturnSchema)) body: ReceiveReturnInput,
  ) {
    return this.returns.adminReceive(user.sub, id, body);
  }

  /**
   * Returns v2 — record condition + share photos of the received items,
   * then move to INSPECTED and ask the vendor for handling instructions.
   * No disposition or money here.
   */
  @Post(":id/inspect")
  @HttpCode(HttpStatus.OK)
  inspect(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(inspectReturnSchema)) body: InspectReturnInput,
  ) {
    return this.returns.adminInspect(user.sub, id, body);
  }

  /**
   * Returns v2 — apply the vendor's disposition (restock/dispose/donate),
   * charge the flat processing fee + any handling cost, and close the
   * return. Requires vendor instructions unless a legal/safety disposal
   * override reason is provided.
   */
  @Post(":id/finalize")
  @HttpCode(HttpStatus.OK)
  finalize(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(finalizeReturnSchema)) body: FinalizeReturnInput,
  ) {
    return this.returns.finalize(user.sub, id, body);
  }

  /**
   * Presign a PUT so the operator can upload a photo of the received
   * items at inspection time (policy: "take and share pictures"). Keys
   * are scoped under admin/returns/<id>.
   */
  @Post(":id/uploads")
  @HttpCode(HttpStatus.OK)
  presignUpload(
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(presignReturnUploadSchema)) body: PresignReturnUploadInput,
  ) {
    const key = this.r2.generateKey(`admin/returns/${id}/received`, body.filename);
    return this.r2.presignPut({
      key,
      contentType: body.contentType,
      contentLengthBytes: body.contentLengthBytes,
    });
  }
}
