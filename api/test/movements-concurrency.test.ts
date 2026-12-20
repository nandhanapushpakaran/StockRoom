import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import * as socketHelper from "../src/lib/socket";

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

  vi.spyOn(prisma.movement, "aggregate").mockImplementation((async ({ where }: { where: { companyId?: string; item: string; site: string } }) => {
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

  vi.spyOn(prisma.movement, "findMany").mockImplementation((async ({ where }: { where?: { item?: string; site?: string } }) => {
    return mockStore
      .filter((m) => (!where?.item || m.item === where.item) && (!where?.site || m.site === where.site))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }) as never);
}

const app = createApp();
const testItem = `CONCURRENT-ITEM-${Date.now()}`;
const testSite = "SITE-CONCURRENCY";

describe("Stock Movement Ledger Concurrency (/api/v1/movements)", () => {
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

  it("handles 50 parallel movement requests and matches the exact sum", async () => {
    const emitSpy = vi.spyOn(socketHelper, "emitStockUpdated");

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

    emitSpy.mockRestore();
  }, 30_000);
});
