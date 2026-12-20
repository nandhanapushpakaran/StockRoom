import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";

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
  vi.spyOn(prisma, "$transaction").mockImplementation((async (fn: (tx: typeof prisma) => unknown) => {
    return fn(prisma);
  }) as never);

  vi.spyOn(prisma.movement, "create").mockImplementation((async ({ data }: { data: Omit<MockMovement, "id" | "createdAt" | "companyId"> & { companyId?: string } }) => {
    const record: MockMovement = {
      id: `mock-${mockStore.length + 1}`,
      companyId: data.companyId ?? "default-company",
      item: data.item,
      site: data.site,
      quantity: data.quantity,
      actor: data.actor,
      createdAt: new Date(),
    };
    mockStore.push(record);
    return record;
  }) as never);

  vi.spyOn(prisma.movement, "aggregate").mockImplementation((async ({ where }: { where: { item: string; site: string } }) => {
    const sum = mockStore
      .filter((m) => m.item === where.item && m.site === where.site)
      .reduce((acc, m) => acc + m.quantity, 0);
    return { _sum: { quantity: sum } };
  }) as never);

  vi.spyOn(prisma.movement, "findMany").mockImplementation((async ({ where }: { where?: { item?: string; site?: string } }) => {
    return mockStore
      .filter((m) => (!where?.item || m.item === where.item) && (!where?.site || m.site === where.site))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }) as never);
}

const app = createApp();
const testItem = `TEST-ITEM-${Date.now()}`;
const testSite = "SITE-A";

describe("Stock Movement Ledger API (/api/v1/movements)", () => {
  beforeAll(async () => {
    if (hasDatabase) {
      await prisma.movement.deleteMany({ where: { item: testItem } });
    }
  });

  beforeEach(() => {
    if (!hasDatabase) {
      mockStore.length = 0;
    }
  });

  afterAll(async () => {
    if (hasDatabase) {
      await prisma.movement.deleteMany({ where: { item: testItem } });
      await prisma.$disconnect();
    }
  });

  it("appends movements and sums stock-on-hand accurately", async () => {
    const res1 = await request(app).post("/api/v1/movements").send({
      item: testItem,
      site: testSite,
      quantity: 50,
      actor: "kuldeep",
    });
    expect(res1.status).toBe(201);
    expect(res1.body.quantity).toBe(50);

    const res2 = await request(app).post("/api/v1/movements").send({
      item: testItem,
      site: testSite,
      quantity: -15,
      actor: "kuldeep",
    });
    expect(res2.status).toBe(201);

    const stockRes = await request(app)
      .get("/api/v1/movements/stock")
      .query({ item: testItem, site: testSite });

    expect(stockRes.status).toBe(200);
    expect(stockRes.body).toEqual({
      item: testItem,
      site: testSite,
      stockOnHand: 35,
    });
  });

  it("rejects invalid movement payloads with 400", async () => {
    const res = await request(app).post("/api/v1/movements").send({
      item: testItem,
      site: testSite,
      quantity: 0,
      actor: "kuldeep",
    });
    expect(res.status).toBe(400);
  });

  it("blocks PUT, PATCH, and DELETE requests with 405 Method Not Allowed", async () => {
    const putRes = await request(app).put("/api/v1/movements/123").send({ quantity: 999 });
    const patchRes = await request(app).patch("/api/v1/movements/123").send({ quantity: 999 });
    const delRes = await request(app).delete("/api/v1/movements/123");

    expect(putRes.status).toBe(405);
    expect(patchRes.status).toBe(405);
    expect(delRes.status).toBe(405);
  });
});
