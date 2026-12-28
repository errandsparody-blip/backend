import { IntegrationTrackingSyncService } from "./integration-tracking-sync.service";

function make(row: Record<string, unknown> | null) {
  const prisma = { $queryRaw: jest.fn().mockResolvedValue(row ? [row] : []) };
  const svc = new IntegrationTrackingSyncService(prisma as never);
  return { svc, prisma };
}

describe("IntegrationTrackingSyncService.pushForOrder", () => {
  const label = { trackingNumber: "1Z-TEST", carrier: "UPS" };
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    (global as unknown as { fetch: jest.Mock }).fetch = fetchMock;
  });

  it("POSTs tracking to the vendor webhook for an integration order", async () => {
    const { svc } = make({
      order_number: 1382,
      external_reference: "STORE-1001",
      status: "LABEL_PURCHASED",
      carrier_service: "UPS Ground",
      vendor_id: "v1",
      webhook_url: "https://store.example.com/hook",
      items: [{ productCode: "TSH-BLK-M", quantity: 2 }],
    });
    await svc.pushForOrder("o1", label);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://store.example.com/hook");
    const body = JSON.parse((init as { body: string }).body);
    expect(body).toMatchObject({
      event: "order.shipped",
      externalReference: "STORE-1001",
      trackingNumber: "1Z-TEST",
      carrier: "UPS",
      carrierService: "UPS Ground",
    });
    expect(body.lines).toEqual([{ sku: "TSH-BLK-M", quantity: 2 }]);
  });

  it("does nothing when the vendor has no webhook URL", async () => {
    const { svc } = make({
      order_number: 1,
      external_reference: "STORE-1",
      status: "LABEL_PURCHASED",
      carrier_service: null,
      vendor_id: "v1",
      webhook_url: null,
      items: [],
    });
    await svc.pushForOrder("o1", label);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing for a non-integration order (no externalReference)", async () => {
    const { svc } = make({
      order_number: 1,
      external_reference: null,
      status: "LABEL_PURCHASED",
      carrier_service: null,
      vendor_id: "v1",
      webhook_url: "https://store.example.com/hook",
      items: [],
    });
    await svc.pushForOrder("o1", label);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never throws when the webhook call fails", async () => {
    fetchMock.mockRejectedValue(new Error("network"));
    const { svc } = make({
      order_number: 1,
      external_reference: "STORE-1",
      status: "LABEL_PURCHASED",
      carrier_service: null,
      vendor_id: "v1",
      webhook_url: "https://store.example.com/hook",
      items: [],
    });
    await expect(svc.pushForOrder("o1", label)).resolves.toBeUndefined();
  });
});
