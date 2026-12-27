import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { installAuthLookupMocks, tenantHeaders } from "./auth-test-helpers";

const hasDatabase = Boolean(process.env.DATABASE_URL);

interface MockMovement {
  id: string;
  companyId: string;
  item: string;
  site: string;
  quantity: number;
  actor: string;
  createdAt: Date;
}

const mockStore: MockMovement[] = [];

if (!hasDatabase) {
  vi.spyOn(prisma.movement, "create").mockImplementation((async ({ data }: {
    data: Pick<MockMovement, "companyId" | "item" | "site" | "quantity" | "actor">
  }) => {
    const record: MockMovement = {
      id: `mock-${mockStore.length + 1}`,
      companyId: data.companyId,
      item: data.item,
      site: data.site,
      quantity: data.quantity,
      actor: data.actor,
      createdAt: new Date(),
    };
    mockStore.push(record);
    return record;
  }) as never);

  vi.spyOn(prisma.movement, "aggregate").mockImplementation((async ({ where }: {
    where: { companyId: string; item: string; site: string }
  }) => {
    const sum = mockStore
      .filter((m) => m.companyId === where.companyId && m.item === where.item && m.site === where.site)
      .reduce((acc, m) => acc + m.quantity, 0);
    return { _sum: { quantity: sum } };
  }) as never);

  vi.spyOn(prisma.movement, "findMany").mockImplementation((async ({ where }: {
    where: { companyId: string; item?: string; site?: string }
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
const testItem = `TEST-ITEM-${runId}`;
const testSite = "SITE-A";
const companyA = `movement-company-a-${runId}`;
const companyB = `movement-company-b-${runId}`;
const userA = `movement-user-a-${runId}`;
const userB = `movement-user-b-${runId}`;
let headersA: Record<string, string>;
let headersB: Record<string, string>;
let authMocks: ReturnType<typeof installAuthLookupMocks> | undefined;

describe("Stock Movement Ledger API (/api/v1/movements)", () => {
  beforeAll(async () => {
    if (hasDatabase) {
      await prisma.company.createMany({
        data: [
          { id: companyA, name: "Movement Test Company A", code: `MOV-A-${runId}`, activatedAt: new Date() },
          { id: companyB, name: "Movement Test Company B", code: `MOV-B-${runId}`, activatedAt: new Date() },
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
      await prisma.movement.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
    } else {
      authMocks = installAuthLookupMocks();
      authMocks.setUser(userA);
      authMocks.setUser(userB);
      authMocks.setMembership(userA, companyA, "OWNER");
      authMocks.setMembership(userB, companyB, "OWNER");
    }
    headersA = await tenantHeaders(userA, companyA, { "x-actor": "tenant-actor-a" });
    headersB = await tenantHeaders(userB, companyB, { "x-actor": "tenant-actor-b" });
  });

  beforeEach(() => {
    if (!hasDatabase) {
      mockStore.length = 0;
    }
  });

  afterAll(async () => {
    if (hasDatabase) {
      await prisma.movement.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
      await prisma.companyMembership.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
      await prisma.user.deleteMany({ where: { id: { in: [userA, userB] } } });
      await prisma.company.deleteMany({ where: { id: { in: [companyA, companyB] } } });
      await prisma.$disconnect();
    }
  });

  it("requires tenant context for POST and both GET endpoints", async () => {
    const postRes = await request(app).post("/api/v1/movements").send({
      item: testItem,
      site: testSite,
      quantity: 1,
    });
    const listRes = await request(app).get("/api/v1/movements");
    const stockRes = await request(app)
      .get("/api/v1/movements/stock")
      .query({ item: testItem, site: testSite });

    expect(postRes.status).toBe(401);
    expect(listRes.status).toBe(401);
    expect(stockRes.status).toBe(401);
  });

  it("appends movements and sums stock-on-hand accurately", async () => {
    const res1 = await request(app).post("/api/v1/movements").set(headersA).send({
      item: testItem,
      site: testSite,
      quantity: 50,
      actor: "kuldeep",
    });
    expect(res1.status).toBe(201);
    expect(res1.body.quantity).toBe(50);

    const res2 = await request(app).post("/api/v1/movements").set(headersA).send({
      item: testItem,
      site: testSite,
      quantity: -15,
      actor: "kuldeep",
    });
    expect(res2.status).toBe(201);

    const stockRes = await request(app)
      .get("/api/v1/movements/stock")
      .set(headersA)
      .query({ item: testItem, site: testSite });

    expect(stockRes.status).toBe(200);
    expect(stockRes.body).toEqual({
      item: testItem,
      site: testSite,
      stockOnHand: 35,
    });
  });

  it("uses the tenant actor instead of a caller-supplied actor", async () => {
    const res = await request(app).post("/api/v1/movements").set(headersA).send({
      item: testItem,
      site: testSite,
      quantity: 1,
      actor: "forged-body-actor",
    });

    expect(res.status).toBe(201);
    expect(res.body.companyId).toBe(companyA);
    expect(res.body.actor).toBe(userA);
  });

  it("scopes movement history and stock totals to the selected company", async () => {
    const isolatedItem = `ISOLATION-ITEM-${runId}`;
    const resA = await request(app).post("/api/v1/movements").set(headersA).send({
      item: isolatedItem,
      site: testSite,
      quantity: 7,
    });
    const resB = await request(app).post("/api/v1/movements").set(headersB).send({
      item: isolatedItem,
      site: testSite,
      quantity: 12,
    });

    expect(resA.status).toBe(201);
    expect(resB.status).toBe(201);

    const historyA = await request(app)
      .get("/api/v1/movements")
      .set(headersA)
      .query({ item: isolatedItem, site: testSite });
    const stockA = await request(app)
      .get("/api/v1/movements/stock")
      .set(headersA)
      .query({ item: isolatedItem, site: testSite });

    expect(historyA.body.movements).toHaveLength(1);
    expect(historyA.body.movements[0].companyId).toBe(companyA);
    expect(stockA.body.stockOnHand).toBe(7);
  });

  it("rejects invalid movement payloads with 400", async () => {
    const res = await request(app).post("/api/v1/movements").set(headersA).send({
      item: testItem,
      site: testSite,
      quantity: 0,
    });
    expect(res.status).toBe(400);
  });

  it("blocks PUT, PATCH, and DELETE requests with 405 Method Not Allowed", async () => {
    const putRes = await request(app).put("/api/v1/movements/123").set(headersA).send({ quantity: 999 });
    const patchRes = await request(app).patch("/api/v1/movements/123").set(headersA).send({ quantity: 999 });
    const delRes = await request(app).delete("/api/v1/movements/123").set(headersA);

    expect(putRes.status).toBe(405);
    expect(patchRes.status).toBe(405);
    expect(delRes.status).toBe(405);
  });
});
