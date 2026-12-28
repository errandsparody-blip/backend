/**
 * OrderPackService — unit surface tests.
 *
 * These tests exercise the input-validation guard in `recordPack` and
 * `selectRate` — the parts of the pipeline that fire BEFORE any DB
 * work. The transactional state-machine paths (SELECT FOR UPDATE,
 * wallet debit composition) are covered by the integration test suite;
 * mocking raw SQL execution here would only re-encode the SQL strings.
 *
 * What this file DOES cover:
 *   * `recordPack` rejects non-positive or non-finite dimensions.
 *   * `recordPack` rejects a non-integer weightOz.
 *   * `recordPack` rejects notes longer than 500 chars.
 *   * `selectRate` rejects a missing or empty rateProviderRef.
 *   * Tenant-isolation-adjacent guarantee: an unknown orderId returns
 *     404 (NotFoundException), never leaks existence to the caller.
 */

import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import { Test, type TestingModule } from "@nestjs/testing";

import { PrismaService } from "../../common/prisma.service";
import { CarrierPackagingRegistryService } from "../../common/services/carrier-packaging-registry";
import { PackagingLibraryService } from "../../common/services/packaging-library.service";
import { AuditService } from "../audit/audit.service";
import { ShippoService } from "../integrations/shippo/shippo.service";
import { NotificationService } from "../notifications/notification.service";
import { StorefrontShipmentSyncService } from "../storefront/storefront-shipment-sync.service";
import { IntegrationTrackingSyncService } from "../integration/integration-tracking-sync.service";
import { SenderProfileService } from "../admin/sender-profile.service";
import { WalletService } from "../wallet/wallet.service";

import { OrderPackService } from "./order-pack.service";

class FakePrisma {
  order = {
    findFirst: jest.fn(async () => null),
  };
  // Consolidation guard reads consolidated_into_order_id via raw SQL; default to
  // "not a sibling" so the existing pre-flight tests exercise their own guards.
  $queryRaw = jest.fn(async () => []);
}

describe("OrderPackService — pre-flight validation", () => {
  let svc: OrderPackService;
  let prisma: FakePrisma;

  const ORDER_ID = "11111111-1111-1111-1111-111111111111";
  const ACTOR_ID = "22222222-2222-2222-2222-222222222222";
  const RATE_REF = "rate_abc";

  beforeEach(async () => {
    prisma = new FakePrisma();
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const wallet = {
      debit: jest.fn(),
      get: jest.fn().mockResolvedValue({ balanceCents: 0 }),
    };
    const shippo = { getRates: jest.fn() };
    // new dep. These tests never exercise the
    // packaging branch (packagingOptionId is always absent in the
    // fixtures), so a no-op mock is sufficient.
    const packagingLibrary = {
      getById: jest.fn().mockResolvedValue(null),
      listActive: jest.fn().mockResolvedValue([]),
    };
    // carrier template registry. These tests don't pass a
    // shippoTemplate on any input, so isKnown never fires; provide a
    // conservative default (returns false) so a future test that
    // forgets to override it fails safely rather than silently.
    const carrierRegistry = {
      list: jest.fn().mockReturnValue([]),
      getByTemplate: jest.fn().mockReturnValue(undefined),
      isKnown: jest.fn().mockReturnValue(false),
    };
    // VENDOR_CARRIER hand-off notification dep. These pre-flight tests
    // never reach the notification path (they 404 or reject before any
    // hand-off), so a no-op mock suffices.
    const notifications = { emit: jest.fn().mockResolvedValue(undefined) };
    // Storefront ship-sync dep. Pre-flight tests never reach the
    // label-purchase path, so a no-op mock suffices.
    const storefrontShipmentSync = {
      syncFromFulfillmentOrder: jest.fn().mockResolvedValue(undefined),
    };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        OrderPackService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: audit },
        { provide: WalletService, useValue: wallet },
        { provide: ShippoService, useValue: shippo },
        { provide: PackagingLibraryService, useValue: packagingLibrary },
        { provide: CarrierPackagingRegistryService, useValue: carrierRegistry },
        { provide: NotificationService, useValue: notifications },
        {
          provide: StorefrontShipmentSyncService,
          useValue: storefrontShipmentSync,
        },
        // Integration tracking push (no integration orders in these tests → no-op).
        {
          provide: IntegrationTrackingSyncService,
          useValue: { pushForOrder: jest.fn().mockResolvedValue(undefined) },
        },
        // Sender-profile resolver (0082). No profiles in these tests → the
        // env warehouse address is used, unchanged.
        {
          provide: SenderProfileService,
          useValue: { resolveForOrder: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();
    svc = moduleRef.get(OrderPackService);
  });

  it("recordPack: rejects a zero-length dimension", async () => {
    await expect(
      svc.recordPack(ORDER_ID, ACTOR_ID, {
        lengthIn: 0,
        widthIn: 5,
        heightIn: 5,
        weightOz: 8,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("recordPack: rejects a non-finite dimension", async () => {
    await expect(
      svc.recordPack(ORDER_ID, ACTOR_ID, {
        lengthIn: Number.POSITIVE_INFINITY,
        widthIn: 5,
        heightIn: 5,
        weightOz: 8,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("recordPack: rejects fractional weightOz", async () => {
    await expect(
      svc.recordPack(ORDER_ID, ACTOR_ID, {
        lengthIn: 5,
        widthIn: 5,
        heightIn: 5,
        weightOz: 1.5,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("recordPack: rejects notes longer than 500 chars", async () => {
    await expect(
      svc.recordPack(ORDER_ID, ACTOR_ID, {
        lengthIn: 5,
        widthIn: 5,
        heightIn: 5,
        weightOz: 8,
        notes: "x".repeat(501),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("recordPack: unknown order returns 404 (never confirms existence)", async () => {
    // Valid dims so we get past the guard, then the pre-flight
    // findFirst returns null (our fake) and the service must 404.
    await expect(
      svc.recordPack(ORDER_ID, ACTOR_ID, {
        lengthIn: 5,
        widthIn: 5,
        heightIn: 5,
        weightOz: 8,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.order.findFirst).toHaveBeenCalledTimes(1);
  });

  it("selectRate: rejects an empty rate ref", async () => {
    await expect(svc.selectRate(ORDER_ID, ACTOR_ID, "")).rejects.toBeInstanceOf(
      BadRequestException,
    );
    // The empty-string guard fires BEFORE the DB read.
    expect(prisma.order.findFirst).not.toHaveBeenCalled();
  });

  it("selectRate: unknown order returns 404", async () => {
    await expect(
      svc.selectRate(ORDER_ID, ACTOR_ID, RATE_REF),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it("fetchRates: refuses a VENDOR_CARRIER order (no platform label to rate)", async () => {
    // Vendor-carrier orders bring their own label — they must never be
    // routed into the platform rate/label path. The guard fires on the
    // pre-flight read, before any transaction.
    prisma.order.findFirst.mockResolvedValueOnce({
      id: ORDER_ID,
      status: "PACKING_COMPLETED",
      workflowVersion: 2,
      fulfillmentMode: "VENDOR_CARRIER",
    } as never);
    await expect(svc.fetchRates(ORDER_ID, ACTOR_ID)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it("fetchRates: refuses a consolidated sibling (ships under the primary's one label)", async () => {
    prisma.order.findFirst.mockResolvedValueOnce({
      id: ORDER_ID,
      status: "PACKING_COMPLETED",
      workflowVersion: 2,
    } as never);
    // consolidated_into_order_id lookup returns a row → this is a sibling.
    prisma.$queryRaw.mockResolvedValueOnce([{ id: ORDER_ID }] as never);
    await expect(svc.fetchRates(ORDER_ID, ACTOR_ID)).rejects.toMatchObject({
      response: { code: "order_consolidated_sibling" },
    });
  });

  it("sendToPackQueue: unknown order returns 404 (never confirms existence)", async () => {
    // Pre-flight findFirst returns null (our fake) so the service must
    // 404 before entering the transaction — same existence-hiding
    // contract as recordPack.
    await expect(
      svc.sendToPackQueue(ORDER_ID, ACTOR_ID),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.order.findFirst).toHaveBeenCalledTimes(1);
  });
});
