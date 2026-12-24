/**
 * Public Shopify webhook receiver.
 *
 *   POST /v1/integration/shopify/:token
 *
 * The vendor pastes this URL (token included) into their Shopify store's
 * Settings → Notifications → Webhooks, event "Order payment". Auth is the
 * unguessable per-vendor token in the path — no human session, so the route is
 * @Public(). We answer 200 for any recognised token (even when the order is held
 * or unusable) so Shopify keeps delivering; only an unknown token gets 401.
 */

import { Body, Controller, HttpCode, HttpStatus, Param, Post, UnauthorizedException } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";

import { Public } from "../../common/decorators/public.decorator";

import { ShopifyWebhookService } from "./shopify-webhook.service";

@Controller({ path: "integration/shopify", version: "1" })
@Public()
export class ShopifyWebhookController {
  constructor(private readonly shopify: ShopifyWebhookService) {}

  @Post(":token")
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  async receive(@Param("token") token: string, @Body() body: unknown): Promise<{ status: string }> {
    const vendorId = await this.shopify.vendorIdForToken(token);
    if (!vendorId) {
      throw new UnauthorizedException({
        message: "Unknown Shopify webhook token.",
        code: "shopify_token_invalid",
      });
    }
    const status = await this.shopify.handle(vendorId, body);
    return { status };
  }
}
