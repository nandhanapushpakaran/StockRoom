import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { installAuthLookupMocks, tenantHeaders } from "./auth-test-helpers";

const hasDatabase = Boolean(process.env.DATABASE_URL);

// In-memory fallback so GitHub Actions CI passes even without DATABASE_URL
interface MockItem {
  id: string;
  companyId: string;
  skuCode: string;
  styleCode: string;
  colour: string;
  size: string;
  isSet: boolean;
  setRatio: unknown;
  createdAt: Date;
}

interface MockHold {
  id: string;
  companyId: string;
  item: string;
  site: string;
  holdType: string;
  quantity: number;
  status: string;
  reference: string;
  actor: string;
  createdAt: Date;
  resolvedAt: Date | null;
}

interface MockMovement {
  id: string;
  companyId: string;
  item: string;
  site: string;
  quantity: number;
  movementType: string;
  reference: string | null;
  actor: string;
  createdAt: Date;
}

const mockItems: MockItem[] = [];
const mockHolds: MockHold[] = [];
const mockMovements: MockMovement[] = [];
const runId = Date.now();
const companyA = `comp-kashvi-${runId}`;
const companyB = `comp-rival-${runId}`;
const userA = `tenant-user-a-${runId}`;
const userB = `tenant-user-b-${runId}`;
let headersA: Record<string, string>;
let headersB: Record<string, string>;
let authMocks: ReturnType<typeof installAuthLookupMocks> | undefined;

if (!hasDatabase) {
  vi.spyOn(prisma, "$transaction").mockImplementation((async (fn: (tx: typeof prisma) => unknown) => {
    return fn(prisma);
  }) as never);

  vi.spyOn(prisma.item, "findUnique").mockImplementation((async ({ where }: any) => {
    const key = where?.companyId_skuCode;
    if (!key) return null;
    return mockItems.find((i) => i.companyId === key.companyId && i.skuCode === key.skuCode) ?? null;
  }) as never);

  vi.spyOn(prisma.item, "create").mockImplementation((async ({ data }: any) => {
    const rec: MockItem = {
      id: `item-${mockItems.length + 1}`,
      companyId: data.companyId,
      skuCode: data.skuCode,
      styleCode: data.styleCode,
      colour: data.colour,
      size: data.size,
      isSet: Boolean(data.isSet),
      setRatio: data.setRatio ?? null,
      createdAt: new Date(),
    };
    mockItems.push(rec);
    return rec;
  }) as never);

  vi.spyOn(prisma.item, "findMany").mockImplementation((async ({ where }: any) => {
    return mockItems.filter(
      (i) =>
        i.companyId === where.companyId &&
        (!where.styleCode || i.styleCode === where.styleCode) &&
        (!where.skuCode || i.skuCode === where.skuCode)
    );
  }) as never);

  vi.spyOn(prisma.movement, "create").mockImplementation((async ({ data }: any) => {
    const rec: MockMovement = {
      id: `mov-${mockMovements.length + 1}`,
      companyId: data.companyId ?? "default-company",
      item: data.item,
      site: data.site,
      quantity: data.quantity,
      movementType: data.movementType ?? "ADJUSTMENT",
      reference: data.reference ?? null,
      actor: data.actor,
      createdAt: new Date(),
    };
    mockMovements.push(rec);
    return rec;
  }) as never);

  vi.spyOn(prisma.movement, "findMany").mockImplementation((async ({ where }: any) => {
    return mockMovements.filter(
      (m) =>
        (!where?.companyId || m.companyId === where.companyId) &&
        (!where?.item || m.item === where.item) &&
        (!where?.site || m.site === where.site)
    );
  }) as never);

  vi.spyOn(prisma.movement, "aggregate").mockImplementation((async ({ where }: any) => {
    const sum = mockMovements
      .filter(
        (m) =>
          (!where?.companyId || m.companyId === where.companyId) &&
          (!where?.item || m.item === where.item) &&
          (!where?.site || m.site === where.site)
      )
      .reduce((acc, m) => acc + m.quantity, 0);
    return { _sum: { quantity: sum } };
  }) as never);

  vi.spyOn(prisma.hold, "create").mockImplementation((async ({ data }: any) => {
    const rec: MockHold = {
      id: `hold-${mockHolds.length + 1}`,
      companyId: data.companyId,
      item: data.item,
      site: data.site,
      holdType: data.holdType,
      quantity: data.quantity,
      status: data.status ?? "ACTIVE",
      reference: data.reference,
      actor: data.actor,
      createdAt: new Date(),
      resolvedAt: null,
    };
    mockHolds.push(rec);
    return rec;
  }) as never);

  vi.spyOn(prisma.hold, "findFirst").mockImplementation((async ({ where }: any) => {
    return mockHolds.find((h) => h.id === where.id && h.companyId === where.companyId) ?? null;
  }) as never);

  vi.spyOn(prisma.hold, "update").mockImplementation((async ({ where, data }: any) => {
    const target = mockHolds.find((h) => h.id === where.id)!;
    target.status = data.status;
    target.resolvedAt = data.resolvedAt;
    return target;
  }) as never);
}

const app = createApp();

beforeAll(async () => {
  if (hasDatabase) {
    await prisma.company.createMany({
      data: [
        {
          id: companyA,
          name: "Kashvi Apparel Retail",
          code: `KASHVI-${runId}`,
          activatedAt: new Date(),
        },
        {
          id: companyB,
          name: "Rival Fashion Pvt Ltd",
          code: `RIVAL-${runId}`,
          activatedAt: new Date(),
        },
      ],
    });
    await prisma.user.createMany({
      data: [
        { id: userA, email: `${userA}@example.com`, passwordHash: "unused-test-hash" },
        { id: userB, email: `${userB}@example.com`, passwordHash: "unused-test-hash" },
      ],
    });
    await prisma.companyMembership.createMany({
      data: [
        { userId: userA, companyId: companyA, role: "OWNER" },
        { userId: userB, companyId: companyB, role: "OWNER" },
      ],
    });
  } else {
    authMocks = installAuthLookupMocks();
    authMocks.setUser(userA);
    authMocks.setUser(userB);
    authMocks.setMembership(userA, companyA, "OWNER");
    authMocks.setMembership(userB, companyB, "OWNER");
  }
  headersA = await tenantHeaders(userA, companyA);
  headersB = await tenantHeaders(userB, companyB);
});

describe("Week 3: Multi-Tenant Company Isolation & Kashvi BRD Rules", { timeout: 20000 }, () => {
  beforeEach(() => {
    if (!hasDatabase) {
      mockItems.length = 0;
      mockHolds.length = 0;
      mockMovements.length = 0;
    }
  });

  afterAll(async () => {
    if (hasDatabase) {
      await prisma.movement.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
      await prisma.hold.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
      await prisma.item.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
      await prisma.companyMembership.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
      await prisma.user.deleteMany({ where: { id: { in: [userA, userB] } } });
      await prisma.company.deleteMany({ where: { id: { in: [companyA, companyB] } } });
      await prisma.$disconnect();
    }
  });

  it("proves a user of Company A cannot read Company B's items or stock", async () => {
    // Create item & stock for Company A
    const itemARes = await request(app)
      .post("/api/v1/tenant/items")
      .set(headersA)
      .send({
        skuCode: "KURTI-RED-M",
        styleCode: "KURTI-01",
        colour: "RED",
        size: "M",
      });
    expect(itemARes.status).toBe(201);

    await request(app)
      .post("/api/v1/tenant/stock/movements")
      .set(headersA)
      .send({ item: "KURTI-RED-M", site: "STORE-1", quantity: 40, movementType: "RECEIPT" });

    // Create item & stock for Company B
    const itemBRes = await request(app)
      .post("/api/v1/tenant/items")
      .set(headersB)
      .send({
        skuCode: "SAREE-GOLD-FS",
        styleCode: "SAREE-99",
        colour: "GOLD",
        size: "FS",
      });
    expect(itemBRes.status).toBe(201);

    await request(app)
      .post("/api/v1/tenant/stock/movements")
      .set(headersB)
      .send({ item: "SAREE-GOLD-FS", site: "STORE-1", quantity: 100, movementType: "RECEIPT" });

    // Log in as Company A user and query stock & items
    const stockAsA = await request(app)
      .get("/api/v1/tenant/stock")
      .set(headersA);

    expect(stockAsA.status).toBe(200);
    expect(stockAsA.body.data).toHaveLength(1);
    expect(stockAsA.body.data[0].item).toBe("KURTI-RED-M");
    expect(stockAsA.body.data.some((row: { item: string }) => row.item === "SAREE-GOLD-FS")).toBe(false);

    // Direct lookup for Company B's item while logged in as Company A must return empty
    const crossItemLookup = await request(app)
      .get("/api/v1/tenant/stock")
      .query({ item: "SAREE-GOLD-FS" })
      .set(headersA);
    expect(crossItemLookup.status).toBe(200);
    expect(crossItemLookup.body.data).toEqual([]);
  });

  it("enforces BRD customer & tailor holds with available stock guards and release", async () => {
    const sku = `LEHENGA-BLU-L-${runId}`;

    await request(app)
      .post("/api/v1/tenant/stock/movements")
      .set(headersA)
      .send({ item: sku, site: "STORE-1", quantity: 10, movementType: "RECEIPT" });

    // Place TAILOR hold for 4 units -> available stock drops from 10 to 6
    const holdRes = await request(app)
      .post("/api/v1/tenant/holds")
      .set(headersA)
      .send({ item: sku, site: "STORE-1", holdType: "TAILOR", quantity: 4, reference: "TAILOR-ORD-12" });
    expect(holdRes.status).toBe(201);

    const afterHoldStock = await request(app)
      .get("/api/v1/tenant/stock")
      .query({ item: sku, site: "STORE-1" })
      .set(headersA);
    expect(afterHoldStock.body.data[0].stockOnHand).toBe(6);

    // Over-holding beyond available (6) must be rejected with 400
    const overHold = await request(app)
      .post("/api/v1/tenant/holds")
      .set(headersA)
      .send({ item: sku, site: "STORE-1", holdType: "CUSTOMER", quantity: 7 });
    expect(overHold.status).toBe(400);

    // Release hold -> available stock restores to 10
    const releaseRes = await request(app)
      .post(`/api/v1/tenant/holds/${holdRes.body.id}/resolve`)
      .set(headersA)
      .send({ action: "RELEASED" });
    expect(releaseRes.status).toBe(200);

    const restoredStock = await request(app)
      .get("/api/v1/tenant/stock")
      .query({ item: sku, site: "STORE-1" })
      .set(headersA);
    expect(restoredStock.body.data[0].stockOnHand).toBe(10);
  });

  it("unpacks fixed size-ratio sets into individual size SKUs via SET_UNPACK", async () => {
    const setSku = `SET-ANARKALI-PNK-${runId}`;

    const createSet = await request(app)
      .post("/api/v1/tenant/items")
      .set(headersA)
      .send({
        skuCode: setSku,
        styleCode: `ANARKALI-${runId}`,
        colour: "PNK",
        size: "SET",
        isSet: true,
        setRatio: { S: 1, M: 2, L: 1 },
      });
    expect(createSet.status).toBe(201);

    // Receive 3 intact sets at warehouse
    await request(app)
      .post("/api/v1/tenant/stock/movements")
      .set(headersA)
      .send({ item: setSku, site: "WAREHOUSE-1", quantity: 3, movementType: "RECEIPT" });

    // Unpack 2 sets -> -2 sets, +2 S, +4 M, +2 L
    const unpackRes = await request(app)
      .post("/api/v1/tenant/sets/unpack")
      .set(headersA)
      .send({ setSkuCode: setSku, site: "WAREHOUSE-1", setsToUnpack: 2 });

    expect(unpackRes.status).toBe(200);
    expect(unpackRes.body.unpackedSizes).toEqual(expect.arrayContaining([
      { skuCode: `ANARKALI-${runId}-PNK-S`, quantityAdded: 2 },
      { skuCode: `ANARKALI-${runId}-PNK-M`, quantityAdded: 4 },
      { skuCode: `ANARKALI-${runId}-PNK-L`, quantityAdded: 2 },
    ]));

    const stockAll = await request(app)
      .get("/api/v1/tenant/stock")
      .query({ site: "WAREHOUSE-1" })
      .set(headersA);

    const byItem = Object.fromEntries(stockAll.body.data.map((r: { item: string; stockOnHand: number }) => [r.item, r.stockOnHand]));
    expect(byItem[setSku]).toBe(1);
    expect(byItem[`ANARKALI-${runId}-PNK-S`]).toBe(2);
    expect(byItem[`ANARKALI-${runId}-PNK-M`]).toBe(4);
    expect(byItem[`ANARKALI-${runId}-PNK-L`]).toBe(2);
  });
});
