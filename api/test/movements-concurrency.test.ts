import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { hasDatabase } = vi.hoisted(() => {
  const unsafePattern = /(^|[^a-z0-9])(prod|production|stage|staging)([^a-z0-9]|$)/i;
  const rawTestDbUrl = process.env.TEST_DATABASE_URL?.trim();

  if (!rawTestDbUrl) {
    return { hasDatabase: false };
  }

  if (process.env.NODE_ENV !== "test") {
    throw new Error(
      `Refusing to run database concurrency tests outside NODE_ENV=test (got: ${String(process.env.NODE_ENV)})`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawTestDbUrl);
  } catch {
    throw new Error("TEST_DATABASE_URL is not a valid URL");
  }

  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error(
      `TEST_DATABASE_URL must use postgres:// or postgresql:// (got: ${parsed.protocol})`
    );
  }

  const target = `${parsed.hostname}${parsed.pathname}${parsed.search}`;
  if (unsafePattern.test(target)) {
    throw new Error(
      `Refusing to run concurrency tests against a staging/production database (${parsed.hostname}${parsed.pathname})`
    );
  }

  process.env.DATABASE_URL = rawTestDbUrl;
  return { hasDatabase: true };
});

import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import * as socketHelper from "../src/lib/socket";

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

const mockStore: MockMovement[] = [];

if (!hasDatabase) {
  vi.spyOn(prisma, "$transaction").mockImplementation((async (fn: (tx: typeof prisma) => unknown) => {
    return fn(prisma);
  }) as never);

  vi.spyOn(prisma.movement, "create").mockImplementation((async ({
    data,
  }: {
    data: Omit<MockMovement, "id" | "createdAt" | "companyId" | "movementType" | "reference"> & {
      companyId?: string;
      movementType?: string;
      reference?: string | null;
    };
  }) => {
    const record: MockMovement = {
      id: `mock-${mockStore.length + 1}`,
      companyId: data.companyId ?? "default-company",
      item: data.item,
      site: data.site,
      quantity: data.quantity,
      movementType: data.movementType ?? "ADJUSTMENT",
      reference: data.reference ?? null,
      actor: data.actor,
      createdAt: new Date(),
    };
    mockStore.push(record);
    return record;
  }) as never);

  vi.spyOn(prisma.movement, "aggregate").mockImplementation((async ({
    where,
  }: {
    where: { companyId?: string; item: string; site: string };
  }) => {
    const sum = mockStore
      .filter(
        (m) =>
          (!where.companyId || m.companyId === where.companyId) &&
          m.item === where.item &&
          m.site === where.site
      )
      .reduce((acc, m) => acc + m.quantity, 0);
    return { _sum: { quantity: sum } };
  }) as never);

  vi.spyOn(prisma.movement, "findMany").mockImplementation((async ({
    where,
  }: {
    where?: { companyId?: string; item?: string; site?: string };
  }) => {
    return mockStore
      .filter(
        (m) =>
          (!where?.companyId || m.companyId === where.companyId) &&
          (!where?.item || m.item === where.item) &&
          (!where?.site || m.site === where.site)
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }) as never);
}

const app = createApp();
const runId = Date.now();
const testItem = `CONCURRENT-ITEM-${runId}`;
const testSite = "SITE-CONCURRENCY";
const companyA = `comp-conc-a-${runId}`;
const companyB = `comp-conc-b-${runId}`;
const sharedItem = `SHARED-SKU-${runId}`;
const sharedSite = "SITE-SHARED";
const companyAOnlyItem = `ONLY-A-SKU-${runId}`;
const companyBOnlyItem = `ONLY-B-SKU-${runId}`;

async function cleanupTestMovements(where: { item?: string; companyIds?: string[] }) {
  if (!hasDatabase) {
    return;
  }
  if (where.item) {
    await prisma.movement.deleteMany({ where: { item: where.item } });
  }
  if (where.companyIds?.length) {
    await prisma.movement.deleteMany({ where: { companyId: { in: where.companyIds } } });
  }
}

describe("Stock Movement Ledger Concurrency (/api/v1/movements)", () => {
  beforeAll(async () => {
    if (hasDatabase) {
      await cleanupTestMovements({ item: testItem, companyIds: [companyA, companyB] });
    } else {
      console.warn(
        "TEST_DATABASE_URL is not set; running movements-concurrency.test.ts against in-memory Prisma mocks."
      );
    }
  });

  beforeEach(() => {
    if (!hasDatabase) {
      mockStore.length = 0;
    }
  });

  afterAll(async () => {
    try {
      await cleanupTestMovements({ item: testItem, companyIds: [companyA, companyB] });
    } finally {
      if (hasDatabase) {
        await prisma.$disconnect();
      }
    }
  });

  it("handles 50 parallel movement requests and matches the exact sum", async () => {
    const emitSpy = vi.spyOn(socketHelper, "emitStockUpdated");

    try {
      const quantities = Array.from({ length: 50 }, (_, idx) =>
        idx % 3 === 0 ? -((idx % 5) + 1) : (idx % 7) + 1
      );
      const expectedSum = quantities.reduce((acc, q) => acc + q, 0);

      const responses = await Promise.all(
        quantities.map((quantity, idx) =>
          request(app).post("/api/v1/movements").send({
            item: testItem,
            site: testSite,
            quantity,
            actor: `worker-${idx + 1}`,
          })
        )
      );

      for (const res of responses) {
        expect(res.status).toBe(201);
      }

      const stockRes = await request(app)
        .get("/api/v1/movements/stock")
        .query({ item: testItem, site: testSite });

      expect(stockRes.status).toBe(200);
      expect(stockRes.body).toEqual({
        item: testItem,
        site: testSite,
        stockOnHand: expectedSum,
      });

      const listRes = await request(app)
        .get("/api/v1/movements")
        .query({ item: testItem, site: testSite });

      expect(listRes.status).toBe(200);
      expect(listRes.body.movements).toHaveLength(50);
      const listSum = listRes.body.movements.reduce(
        (acc: number, m: { quantity: number }) => acc + m.quantity,
        0
      );
      expect(listSum).toBe(expectedSum);

      expect(emitSpy).toHaveBeenCalledTimes(50);
      for (const call of emitSpy.mock.calls) {
        expect(call[0]).toMatchObject({
          companyId: "default-company",
          item: testItem,
          site: testSite,
        });
        expect(typeof call[0].newStock).toBe("number");
      }
    } finally {
      emitSpy.mockRestore();
      await cleanupTestMovements({ item: testItem });
    }
  }, 30_000);

  it("isolates concurrent tenant movements for Company A and Company B on the same SKU", async () => {
    const emitSpy = vi.spyOn(socketHelper, "emitStockUpdated");

    try {
      const quantitiesA = Array.from({ length: 25 }, (_, idx) => (idx % 4 === 0 ? -2 : 5 + (idx % 3)));
      const quantitiesB = Array.from({ length: 25 }, (_, idx) => (idx % 5 === 0 ? -3 : 10 + (idx % 4)));
      const expectedSumA = quantitiesA.reduce((acc, q) => acc + q, 0);
      const expectedSumB = quantitiesB.reduce((acc, q) => acc + q, 0);

      const requestsA = quantitiesA.map((quantity, idx) =>
        request(app)
          .post("/api/v1/tenant/stock/movements")
          .set("x-company-id", companyA)
          .set("x-actor", `user-a-${idx + 1}`)
          .send({
            // Attempted body spoofing must be ignored in favor of authenticated tenant
            companyId: companyB,
            item: sharedItem,
            site: sharedSite,
            quantity,
            movementType: "ADJUSTMENT",
          })
      );

      const requestsB = quantitiesB.map((quantity, idx) =>
        request(app)
          .post("/api/v1/tenant/stock/movements")
          .set("Authorization", `Bearer company:${companyB}:user-b-${idx + 1}`)
          .send({
            companyId: companyA,
            item: sharedItem,
            site: sharedSite,
            quantity,
            movementType: "ADJUSTMENT",
          })
      );

      const responses = await Promise.all([...requestsA, ...requestsB]);
      for (let i = 0; i < responses.length; i++) {
        expect(responses[i].status).toBe(201);
        const expectedCompany = i < requestsA.length ? companyA : companyB;
        expect(responses[i].body.companyId).toBe(expectedCompany);
      }

      // Create private items for each company to assert cross-tenant reads return empty
      const privA = await request(app)
        .post("/api/v1/tenant/stock/movements")
        .set("x-company-id", companyA)
        .send({ item: companyAOnlyItem, site: sharedSite, quantity: 17, movementType: "RECEIPT" });
      const privB = await request(app)
        .post("/api/v1/tenant/stock/movements")
        .set("x-company-id", companyB)
        .send({ item: companyBOnlyItem, site: sharedSite, quantity: 29, movementType: "RECEIPT" });
      expect(privA.status).toBe(201);
      expect(privB.status).toBe(201);

      // Verify unauthenticated access is rejected
      const unauthRes = await request(app)
        .get("/api/v1/tenant/stock")
        .query({ item: sharedItem, site: sharedSite });
      expect(unauthRes.status).toBe(401);

      // Verify Company A sees only its own stock on shared SKU and cannot read Company B's private SKU
      const stockA = await request(app)
        .get("/api/v1/tenant/stock")
        .query({ item: sharedItem, site: sharedSite })
        .set("x-company-id", companyA);
      expect(stockA.status).toBe(200);
      expect(stockA.body).toEqual({
        companyId: companyA,
        data: [{ item: sharedItem, site: sharedSite, stockOnHand: expectedSumA }],
      });

      const aReadsB = await request(app)
        .get("/api/v1/tenant/stock")
        .query({ item: companyBOnlyItem, site: sharedSite })
        .set("x-company-id", companyA);
      expect(aReadsB.status).toBe(200);
      expect(aReadsB.body.data).toEqual([]);

      // Verify Company B sees only its own stock on shared SKU and cannot read Company A's private SKU
      const stockB = await request(app)
        .get("/api/v1/tenant/stock")
        .query({ item: sharedItem, site: sharedSite })
        .set("x-company-id", companyB);
      expect(stockB.status).toBe(200);
      expect(stockB.body).toEqual({
        companyId: companyB,
        data: [{ item: sharedItem, site: sharedSite, stockOnHand: expectedSumB }],
      });

      const bReadsA = await request(app)
        .get("/api/v1/tenant/stock")
        .query({ item: companyAOnlyItem, site: sharedSite })
        .set("x-company-id", companyB);
      expect(bReadsA.status).toBe(200);
      expect(bReadsA.body.data).toEqual([]);

      // Verify emitted socket events stayed scoped per tenant
      const callsA = emitSpy.mock.calls.filter(
        (c) => c[0].companyId === companyA && c[0].item === sharedItem
      );
      const callsB = emitSpy.mock.calls.filter(
        (c) => c[0].companyId === companyB && c[0].item === sharedItem
      );
      expect(callsA).toHaveLength(25);
      expect(callsB).toHaveLength(25);
    } finally {
      emitSpy.mockRestore();
      await cleanupTestMovements({ companyIds: [companyA, companyB] });
    }
  }, 30_000);
});
