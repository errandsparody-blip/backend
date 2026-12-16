/**
 * Super-admin marketplace config (Phase 2 follow-up) — storefront sales-tax
 * rates by ship-to state. Empty = tax disabled.
 *
 *   GET /v1/admin/marketplace/tax-rates
 *   PUT /v1/admin/marketplace/tax-rates   { rates: { "TX": 825, ... } }  (bps)
 */
import { Body, Controller, Get, HttpCode, HttpStatus, Put } from "@nestjs/common";
import { Role } from "@prisma/client";
import { z } from "zod";

import { CurrentUser } from "../../common/decorators/current-user.decorator";
import { Roles } from "../../common/decorators/roles.decorator";
import type { AuthenticatedUser } from "../../common/guards/jwt-auth.guard";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";

import { ShippingMarkupService } from "./shipping-markup.service";
import { StorefrontTaxService } from "./storefront-tax.service";

const taxRatesSchema = z.object({
  rates: z.record(z.string(), z.number().int().min(0).max(10_000)),
});
type TaxRatesInput = z.infer<typeof taxRatesSchema>;

// Per-country shipping markup. pctBps in basis points (≤200%), flatCents ≤ $10k.
const countryMarkupSchema = z.object({
  pctBps: z.number().int().min(0).max(20_000),
  flatCents: z.number().int().min(0).max(1_000_000),
});
const shippingMarkupSchema = z.object({
  US: countryMarkupSchema,
  CA: countryMarkupSchema,
});
type ShippingMarkupInput = z.infer<typeof shippingMarkupSchema>;

@Controller({ path: "admin/marketplace", version: "1" })
@Roles(Role.SUPER_ADMIN)
export class AdminMarketplaceConfigController {
  constructor(
    private readonly tax: StorefrontTaxService,
    private readonly shippingMarkup: ShippingMarkupService,
  ) {}

  @Get("tax-rates")
  getTaxRates() {
    return this.tax.getRates();
  }

  @Put("tax-rates")
  @HttpCode(HttpStatus.OK)
  setTaxRates(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodValidationPipe(taxRatesSchema)) body: TaxRatesInput,
  ) {
    return this.tax.setRates(user.sub, body.rates);
  }

  @Get("shipping-markup")
  getShippingMarkup() {
    return this.shippingMarkup.getMarkup();
  }

  @Put("shipping-markup")
  @HttpCode(HttpStatus.OK)
  setShippingMarkup(
    @CurrentUser() user: AuthenticatedUser,
    @Body(new ZodValidationPipe(shippingMarkupSchema)) body: ShippingMarkupInput,
  ) {
    return this.shippingMarkup.setMarkup(user.sub, body);
  }
}
