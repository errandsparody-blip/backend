import { Module } from "@nestjs/common";
import { ScheduleModule } from "@nestjs/schedule";

import { AuditModule } from "../audit/audit.module";
import { IntegrationModule } from "../integration/integration.module";
import { NotificationModule } from "../notifications/notification.module";
import { StorefrontModule } from "../storefront/storefront.module";
import { WalletModule } from "../wallet/wallet.module";

import { HeldOrderSweepJob } from "./held-order-sweep.job";
import { LowStockSweepJob } from "./low-stock-sweep.job";
import { ReassessmentJob } from "./reassessment.job";
import { LedgerReconciliationJob } from "./reconcile.job";
import { StorageBillingJob } from "./storage-billing.job";
import { StorefrontAbandonedSweepJob } from "./storefront-abandoned-sweep.job";
import { StorefrontPayoutReleaseJob } from "./storefront-payout-release.job";
import { StorefrontPayoutRetryJob } from "./storefront-payout-retry.job";

@Module({
  imports: [
    ScheduleModule.forRoot(),
    AuditModule,
    WalletModule,
    IntegrationModule,
    StorefrontModule,
    NotificationModule,
  ],
  providers: [
    LedgerReconciliationJob,
    StorageBillingJob,
    ReassessmentJob,
    HeldOrderSweepJob,
    LowStockSweepJob,
    StorefrontAbandonedSweepJob,
    StorefrontPayoutRetryJob,
    StorefrontPayoutReleaseJob,
  ],
})
export class JobsModule {}
