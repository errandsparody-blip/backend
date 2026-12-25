/**
 * NewsletterService — captures marketplace newsletter sign-ups ("Never miss a
 * new drop"). Idempotent: re-subscribing the same address is a no-op (the
 * case-insensitive unique index + ON CONFLICT DO NOTHING). Raw SQL so it works
 * even when the generated Prisma client predates the subscribers table.
 */
import { Injectable, Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";

import { PrismaService } from "../../common/prisma.service";

@Injectable()
export class NewsletterService {
  private readonly logger = new Logger(NewsletterService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Record a subscriber. Always resolves (never leaks whether it was new). */
  async subscribe(email: string, source = "marketplace_footer"): Promise<{ ok: true }> {
    const clean = email.trim().toLowerCase();
    try {
      await this.prisma.$executeRaw(Prisma.sql`
        INSERT INTO marketplace_subscribers (email, source)
        VALUES (${clean}, ${source})
        ON CONFLICT (lower(email)) DO NOTHING
      `);
      this.logger.log({ source }, "marketplace.newsletter.subscribed");
    } catch (err) {
      // Never surface storage hiccups to the visitor — capture is best-effort.
      this.logger.warn({ err: `${err}` }, "marketplace.newsletter.subscribe_failed");
    }
    return { ok: true };
  }
}
