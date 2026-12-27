import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { installAuthLookupMocks, tenantHeaders } from "./auth-test-helpers";

type Row = Record<string, any>;
const store: { counts: Row[]; movements: Row[] } = { counts: [], movements: [] };
let sequence = 0;

function matches(row: Row, where: Row = {}) {
  return Object.entries(where).every(([key, value]) => value === undefined || row[key] === value);
}

vi.spyOn(prisma.stockCount, "create").mockImplementation((async ({ data }: any) => {
  const record = {
    id: `count-${++sequence}`,
    status: "PENDING_APPROVAL",
    createdAt: new Date(),
    approvedAt: null,
    approvedBy: null,
    ...data,
  };
  store.counts.push(record);
  return { ...record };
}) as never);

vi.spyOn(prisma.stockCount, "findFirst").mockImplementation((async ({ where }: any) => {
  const record = store.counts.find((count) => matches(count, where));
  return record ? { ...record } : null;
}) as never);

vi.spyOn(prisma.stockCount, "findMany").mockImplementation((async ({ where }: any) => {
  return store.counts.filter((count) => matches(count, where)).map((count) => ({ ...count }));
}) as never);

vi.spyOn(prisma.stockCount, "updateMany").mockImplementation((async ({ where, data }: any) => {
  const records = store.counts.filter((count) => matches(count, where));
  records.forEach((count) => Object.assign(count, data));
  return { count: records.length };
}) as never);

vi.spyOn(prisma.movement, "aggregate").mockImplementation((async ({ where }: any) => {
  const sum = store.movements
    .filter((movement) => matches(movement, where))
    .reduce((total, movement) => total + movement.quantity, 0);
  return { _sum: { quantity: sum } };
}) as never);

vi.spyOn(prisma.movement, "create").mockImplementation((async ({ data }: any) => {
  const record = { id: `movement-${++sequence}`, createdAt: new Date(), ...data };
  store.movements.push(record);
  return { ...record };
}) as never);

vi.spyOn(prisma, "$executeRaw").mockImplementation((async () => 1) as never);

let transactionChain: Promise<unknown> = Promise.resolve();
vi.spyOn(prisma, "$transaction").mockImplementation(((fn: (tx: typeof prisma) => Promise<unknown>) => {
  const run = transactionChain.then(async () => {
    const snapshot = {
      counts: store.counts.map((count) => ({ ...count })),
      movements: store.movements.map((movement) => ({ ...movement })),
    };
    try {
      return await fn(prisma);
    } catch (err) {
      store.counts = snapshot.counts;
      store.movements = snapshot.movements;
      throw err;
    }
  });
  transactionChain = run.catch(() => undefined);
  return run;
}) as never);

const app = createApp();
const companyA = "count-company-a";
const companyB = "count-company-b";
const authMocks = installAuthLookupMocks();
let headersA: Record<string, string>;
let headersB: Record<string, string>;

beforeAll(async () => {
  authMocks.setUser("count-user-a");
  authMocks.setUser("count-user-b");
  authMocks.setMembership("count-user-a", companyA, "OWNER");
  authMocks.setMembership("count-user-b", companyB, "OWNER");
  headersA = await tenantHeaders("count-user-a", companyA, { "x-actor": "forged-header-actor" });
  headersB = await tenantHeaders("count-user-b", companyB);
});

beforeEach(() => {
  store.counts.length = 0;
  store.movements.length = 0;
  sequence = 0;
  transactionChain = Promise.resolve();
});

async function seedMovement(companyId: string, item: string, site: string, quantity: number) {
  store.movements.push({
    id: `seed-${++sequence}`,
    companyId,
    item,
    site,
    quantity,
    movementType: "RECEIPT",
    reference: null,
    actor: "seed",
    createdAt: new Date(),
  });
}

async function createCount(
  item: string,
  countedQuantity: number,
  headers = headersA,
  extra: Row = {},
) {
  return request(app)
    .post("/api/v1/counts")
    .set(headers)
    .send({ item, site: "SITE-A", countedQuantity, ...extra });
}

describe("Stock count and approval API", () => {
  it("records a pending count without writing a movement and ignores client system quantity", async () => {
    await seedMovement(companyA, "SKU-1", "SITE-A", 10);

    const response = await createCount("SKU-1", 7, headersA, { systemQuantity: 999 });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      companyId: companyA,
      item: "SKU-1",
      site: "SITE-A",
      countedQuantity: 7,
      systemQuantity: 10,
      difference: -3,
      status: "PENDING_APPROVAL",
      actor: "count-user-a",
    });
    expect(store.movements).toHaveLength(1);
    expect(store.movements[0].movementType).toBe("RECEIPT");
  });

  it("approves once and writes exactly one adjustment with the signed difference", async () => {
    await seedMovement(companyA, "SKU-2", "SITE-A", 5);
    const created = await createCount("SKU-2", 8);

    const response = await request(app)
      .post(`/api/v1/counts/${created.body.id}/approve`)
      .set(headersA);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: "APPROVED", difference: 3, approvedBy: "count-user-a" });
    const adjustments = store.movements.filter((movement) => movement.movementType === "COUNT_ADJUSTMENT");
    expect(adjustments).toHaveLength(1);
    expect(adjustments[0]).toMatchObject({
      companyId: companyA,
      item: "SKU-2",
      site: "SITE-A",
      quantity: 3,
      reference: created.body.id,
      actor: "count-user-a",
    });
  });

  it("marks zero-difference counts and rejects approval without writing a movement", async () => {
    await seedMovement(companyA, "SKU-3", "SITE-A", 4);
    const created = await createCount("SKU-3", 4);

    expect(created.body.status).toBe("NO_DIFFERENCE");
    const response = await request(app)
      .post(`/api/v1/counts/${created.body.id}/approve`)
      .set(headersA);

    expect(response.status).toBe(409);
    expect(store.movements).toHaveLength(1);
  });

  it("prevents duplicate concurrent approval from creating duplicate adjustments", async () => {
    await seedMovement(companyA, "SKU-4", "SITE-A", 6);
    const created = await createCount("SKU-4", 9);
    const approve = () =>
      request(app).post(`/api/v1/counts/${created.body.id}/approve`).set(headersA);

    const results = await Promise.all([approve(), approve()]);

    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(store.movements.filter((movement) => movement.movementType === "COUNT_ADJUSTMENT")).toHaveLength(1);
  });

  it("scopes count listing and approval to the authenticated tenant", async () => {
    await seedMovement(companyB, "SKU-5", "SITE-A", 8);
    const countA = await createCount("SKU-5", 1);
    const countB = await createCount("SKU-5", 2, headersB);

    expect(countA.body.systemQuantity).toBe(0);
    expect(countB.body.systemQuantity).toBe(8);
    const list = await request(app).get("/api/v1/counts").set(headersA);
    expect(list.status).toBe(200);
    expect(list.body.data.map((count: Row) => count.id)).toEqual([countA.body.id]);

    const crossTenantApproval = await request(app)
      .post(`/api/v1/counts/${countB.body.id}/approve`)
      .set(headersA);
    expect(crossTenantApproval.status).toBe(404);
    expect(store.movements.filter((movement) => movement.movementType === "COUNT_ADJUSTMENT")).toHaveLength(0);
  });

  it("rejects invalid quantities and returns 404 for a missing count", async () => {
    expect((await createCount("SKU-6", -1)).status).toBe(400);
    expect((await createCount("SKU-6", 1.5)).status).toBe(400);
    expect((await createCount("SKU-6", "2" as never)).status).toBe(400);
    expect((await request(app).get("/api/v1/counts")).status).toBe(401);

    const missing = await request(app)
      .post("/api/v1/counts/missing-count/approve")
      .set(headersA);
    expect(missing.status).toBe(404);
  });

  it("rejects approval if ledger stock changed after the count", async () => {
    await seedMovement(companyA, "SKU-7", "SITE-A", 2);
    const created = await createCount("SKU-7", 5);
    await seedMovement(companyA, "SKU-7", "SITE-A", 1);

    const response = await request(app)
      .post(`/api/v1/counts/${created.body.id}/approve`)
      .set(headersA);

    expect(response.status).toBe(409);
    expect(store.movements).toHaveLength(2);
    expect(store.counts[0].status).toBe("PENDING_APPROVAL");
  });
});
