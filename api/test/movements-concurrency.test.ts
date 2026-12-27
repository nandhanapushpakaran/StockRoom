import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import * as socketModule from "../src/socket";
import { installAuthLookupMocks, tenantHeaders } from "./auth-test-helpers";

const hasDatabase = Boolean(process.env.DATABASE_URL);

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
    data: Pick<MockMovement, "companyId" | "item" | "site" | "quantity" | "actor"> & {
      movementType?: string;
      reference?: string | null;
    };
  }) => {
    const record: MockMovement = {
      id: `mock-${mockStore.length + 1}`,
      companyId: data.companyId,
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
    where: { companyId: string; item: string; site: string };
  }) => {
    const sum = mockStore
      .filter(
        (m) =>
          m.companyId === where.companyId &&
          m.item === where.item &&
          m.site === where.site,
      )
      .reduce((acc, m) => acc + m.quantity, 0);
    return { _sum: { quantity: sum } };
  }) as never);

  vi.spyOn(prisma.movement, "findMany").mockImplementation((async ({
    where,
  }: {
    where: { companyId: string; item?: string; site?: string };
  }) => {
    return mockStore
      .filter(
        (m) =>
          m.companyId === where.companyId &&
          (!where.item || m.item === where.item) &&
          (!where.site || m.site === where.site),
      )
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }) as never);
}

const app = createApp();
const runId = `${Date.now()}-${process.pid}`;
const testItem = `CONCURRENT-ITEM-${runId}`;
const testSite = "SITE-CONCURRENCY";
const companyA = `comp-conc-a-${runId}`;
const companyB = `comp-conc-b-${runId}`;
const userA = `conc-user-a-${runId}`;
const userB = `conc-user-b-${runId}`;
const sharedItem = `SHARED-SKU-${runId}`;
const sharedSite = "SITE-SHARED";
const companyAOnlyItem = `ONLY-A-SKU-${runId}`;
const companyBOnlyItem = `ONLY-B-SKU-${runId}`;

let headersA: Record<string, string>;
let headersB: Record<string, string>;

async function cleanupMovements() {
  if (!hasDatabase) return;
  await prisma.movement.deleteMany({
    where: { companyId: { in: [companyA, companyB] } },
  });
}

describe("Stock Movement Ledger Concurrency (/api/v1/movements)", () => {
  beforeAll(async () => {
    if (hasDatabase) {
      await prisma.company.createMany({
        data: [
          { id: companyA, name: "Concurrency Test Company A", code: `CONC-A-${runId}`, activatedAt: new Date() },
          { id: companyB, name: "Concurrency Test Company B", code: `CONC-B-${runId}`, activatedAt: new Date() },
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
      await cleanupMovements();
    } else {
      const authMocks = installAuthLookupMocks();
      authMocks.setUser(userA);
      authMocks.setUser(userB);
      authMocks.setMembership(userA, companyA, "OWNER");
      authMocks.setMembership(userB, companyB, "OWNER");
    }
    headersA = await tenantHeaders(userA, companyA);
    headersB = await tenantHeaders(userB, companyB);
  });

  beforeEach(() => {
    if (!hasDatabase) {
      mockStore.length = 0;
    }
  });

  afterAll(async () => {
    if (hasDatabase) {
      try {
        await cleanupMovements();
        await prisma.companyMembership.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
        await prisma.user.deleteMany({ where: { id: { in: [userA, userB] } } });
        await prisma.company.deleteMany({ where: { id: { in: [companyA, companyB] } } });
      } finally {
        await prisma.$disconnect();
      }
    }
  });

  it("handles 50 parallel movement requests and matches the exact sum", async () => {
    const publishSpy = vi.spyOn(socketModule, "safePublishStockUpdated");

    try {
      const quantities = Array.from({ length: 50 }, (_, idx) =>
        idx % 3 === 0 ? -((idx % 5) + 1) : (idx % 7) + 1,
      );
      const expectedSum = quantities.reduce((acc, q) => acc + q, 0);

      const responses = await Promise.all(
        quantities.map((quantity) =>
          request(app).post("/api/v1/movements").set(headersA).send({
            item: testItem,
            site: testSite,
            quantity,
          }),
        ),
      );

      for (const res of responses) {
        expect(res.status).toBe(201);
        expect(res.body.companyId).toBe(companyA);
        expect(res.body.actor).toBe(userA);
      }

      const stockRes = await request(app)
        .get("/api/v1/movements/stock")
        .set(headersA)
        .query({ item: testItem, site: testSite });

      expect(stockRes.status).toBe(200);
      expect(stockRes.body).toEqual({
        item: testItem,
        site: testSite,
        stockOnHand: expectedSum,
      });

      const listRes = await request(app)
        .get("/api/v1/movements")
        .set(headersA)
        .query({ item: testItem, site: testSite });

      expect(listRes.status).toBe(200);
      expect(listRes.body.movements).toHaveLength(50);
      const listSum = listRes.body.movements.reduce(
        (acc: number, m: { quantity: number }) => acc + m.quantity,
        0,
      );
      expect(listSum).toBe(expectedSum);

      expect(publishSpy).toHaveBeenCalledTimes(50);
      for (const call of publishSpy.mock.calls) {
        expect(call[1]).toBe(companyA);
        expect(call[2]).toBe(testItem);
        expect(call[3]).toBe(testSite);
      }
    } finally {
      publishSpy.mockRestore();
      await cleanupMovements();
    }
  }, 30_000);

  it("isolates concurrent tenant movements for Company A and Company B on the same SKU", async () => {
    const publishSpy = vi.spyOn(socketModule, "safePublishStockUpdated");

    try {
      const quantitiesA = Array.from({ length: 25 }, (_, idx) => (idx % 4 === 0 ? -2 : 5 + (idx % 3)));
      const quantitiesB = Array.from({ length: 25 }, (_, idx) => (idx % 5 === 0 ? -3 : 10 + (idx % 4)));
      const expectedSumA = quantitiesA.reduce((acc, q) => acc + q, 0);
      const expectedSumB = quantitiesB.reduce((acc, q) => acc + q, 0);

      const requestsA = quantitiesA.map((quantity) =>
        request(app)
          .post("/api/v1/tenant/stock/movements")
          .set(headersA)
          .send({
            // Attempted body spoofing must be ignored in favor of authenticated tenant
            companyId: companyB,
            item: sharedItem,
            site: sharedSite,
            quantity,
            movementType: "ADJUSTMENT",
          }),
      );

      const requestsB = quantitiesB.map((quantity) =>
        request(app)
          .post("/api/v1/tenant/stock/movements")
          .set(headersB)
          .send({
            companyId: companyA,
            item: sharedItem,
            site: sharedSite,
            quantity,
            movementType: "ADJUSTMENT",
          }),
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
        .set(headersA)
        .send({ item: companyAOnlyItem, site: sharedSite, quantity: 17, movementType: "RECEIPT" });
      const privB = await request(app)
        .post("/api/v1/tenant/stock/movements")
        .set(headersB)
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
        .set(headersA);
      expect(stockA.status).toBe(200);
      expect(stockA.body).toEqual({
        companyId: companyA,
        data: [{ item: sharedItem, site: sharedSite, stockOnHand: expectedSumA }],
      });

      const aReadsB = await request(app)
        .get("/api/v1/tenant/stock")
        .query({ item: companyBOnlyItem, site: sharedSite })
        .set(headersA);
      expect(aReadsB.status).toBe(200);
      expect(aReadsB.body.data).toEqual([]);

      // Verify Company B sees only its own stock on shared SKU and cannot read Company A's private SKU
      const stockB = await request(app)
        .get("/api/v1/tenant/stock")
        .query({ item: sharedItem, site: sharedSite })
        .set(headersB);
      expect(stockB.status).toBe(200);
      expect(stockB.body).toEqual({
        companyId: companyB,
        data: [{ item: sharedItem, site: sharedSite, stockOnHand: expectedSumB }],
      });

      const bReadsA = await request(app)
        .get("/api/v1/tenant/stock")
        .query({ item: companyAOnlyItem, site: sharedSite })
        .set(headersB);
      expect(bReadsA.status).toBe(200);
      expect(bReadsA.body.data).toEqual([]);

      // Verify published socket notifications stayed scoped per tenant
      const callsA = publishSpy.mock.calls.filter((c) => c[1] === companyA && c[2] === sharedItem);
      const callsB = publishSpy.mock.calls.filter((c) => c[1] === companyB && c[2] === sharedItem);
      expect(callsA).toHaveLength(25);
      expect(callsB).toHaveLength(25);
    } finally {
      publishSpy.mockRestore();
      await cleanupMovements();
    }
  }, 30_000);
});
