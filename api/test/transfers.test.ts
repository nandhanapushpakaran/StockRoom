import * as crypto from "node:crypto";
import request from "supertest";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { checkTransition } from "../src/modules/transfers/transfer-status";
import { installAuthLookupMocks, tenantHeaders } from "./auth-test-helpers";

const hasDatabase = Boolean(process.env.DATABASE_URL);

// ---------------------------------------------------------------------------
// In-memory fallback (same convention as movements/tenant tests) so CI passes
// without DATABASE_URL. $transaction is serialised and rolls back on error,
// mirroring PostgreSQL transaction semantics for these tests.
// ---------------------------------------------------------------------------
type Row = Record<string, any>;
const store: { transfers: Row[]; movements: Row[] } = { transfers: [], movements: [] };
let seq = 0;

function matches(row: Row, where: Row = {}) {
  return Object.entries(where).every(([k, v]) => v === undefined || row[k] === v);
}

if (!hasDatabase) {
  vi.spyOn(prisma.transfer, "create").mockImplementation((async ({ data }: any) => {
    const rec = {
      id: `trf-${++seq}`,
      status: "DRAFT",
      createdAt: new Date(),
      dispatchedAt: null,
      receivedAt: null,
      ...data,
    };
    store.transfers.push(rec);
    return { ...rec };
  }) as never);

  vi.spyOn(prisma.transfer, "findFirst").mockImplementation((async ({ where }: any) => {
    const rec = store.transfers.find((t) => matches(t, where));
    return rec ? { ...rec } : null;
  }) as never);

  vi.spyOn(prisma.transfer, "findMany").mockImplementation((async ({ where }: any) => {
    return store.transfers.filter((t) => matches(t, where)).map((t) => ({ ...t }));
  }) as never);

  vi.spyOn(prisma.transfer, "updateMany").mockImplementation((async ({ where, data }: any) => {
    const rows = store.transfers.filter((t) => matches(t, where));
    rows.forEach((t) => Object.assign(t, data));
    return { count: rows.length };
  }) as never);

  vi.spyOn(prisma.movement, "create").mockImplementation((async ({ data }: any) => {
    const rec = { id: `mov-${++seq}`, createdAt: new Date(), reference: null, ...data };
    store.movements.push(rec);
    return { ...rec };
  }) as never);

  vi.spyOn(prisma.movement, "aggregate").mockImplementation((async ({ where }: any) => {
    const sum = store.movements.filter((m) => matches(m, where)).reduce((a, m) => a + m.quantity, 0);
    return { _sum: { quantity: sum } };
  }) as never);

  vi.spyOn(prisma.movement, "findMany").mockImplementation((async ({ where }: any = {}) => {
    return store.movements.filter((m) => matches(m, where)).map((m) => ({ ...m }));
  }) as never);

  vi.spyOn(prisma, "$executeRaw").mockImplementation((async () => 1) as never);

  let chain: Promise<unknown> = Promise.resolve();
  vi.spyOn(prisma, "$transaction").mockImplementation(((fn: (tx: typeof prisma) => Promise<unknown>) => {
    const run = chain.then(async () => {
      const snapshot = {
        transfers: store.transfers.map((t) => ({ ...t })),
        movements: store.movements.map((m) => ({ ...m })),
      };
      try {
        return await fn(prisma);
      } catch (err) {
        store.transfers = snapshot.transfers;
        store.movements = snapshot.movements;
        throw err;
      }
    });
    chain = run.catch(() => undefined);
    return run;
  }) as never);
}

const app = createApp();
const runId = Date.now();
const COMPANY = `company-trf-${runId}`;
const OTHER_COMPANY = `other-company-trf-${runId}`;
const USER = `transfer-user-${runId}`;
const OTHER_USER = `transfer-other-user-${runId}`;
let headers: Record<string, string>;
let otherHeaders: Record<string, string>;
let authMocks: ReturnType<typeof installAuthLookupMocks> | undefined;

beforeAll(async () => {
  if (hasDatabase) {
    await prisma.company.createMany({
      data: [
        { id: COMPANY, name: "Transfer Test Company", code: `TRF-${runId}`, activatedAt: new Date() },
        { id: OTHER_COMPANY, name: "Other Transfer Test Company", code: `OTRF-${runId}`, activatedAt: new Date() },
      ],
    });
    await prisma.user.createMany({
      data: [
        { id: USER, email: `${USER}@example.com`, passwordHash: "unused-test-hash" },
        { id: OTHER_USER, email: `${OTHER_USER}@example.com`, passwordHash: "unused-test-hash" },
      ],
    });
    await prisma.companyMembership.createMany({
      data: [
        { userId: USER, companyId: COMPANY, role: "OWNER" },
        { userId: OTHER_USER, companyId: OTHER_COMPANY, role: "OWNER" },
      ],
    });
  } else {
    authMocks = installAuthLookupMocks();
    authMocks.setUser(USER);
    authMocks.setUser(OTHER_USER);
    authMocks.setMembership(USER, COMPANY, "OWNER");
    authMocks.setMembership(OTHER_USER, OTHER_COMPANY, "OWNER");
  }
  headers = await tenantHeaders(USER, COMPANY, { "x-actor": "test-user" });
  otherHeaders = await tenantHeaders(OTHER_USER, OTHER_COMPANY);
});

afterAll(async () => {
  if (hasDatabase) {
    await prisma.movement.deleteMany({ where: { companyId: { in: [COMPANY, OTHER_COMPANY] } } });
    await prisma.transfer.deleteMany({ where: { companyId: { in: [COMPANY, OTHER_COMPANY] } } });
    await prisma.companyMembership.deleteMany({
      where: { companyId: { in: [COMPANY, OTHER_COMPANY] } },
    });
    await prisma.user.deleteMany({ where: { id: { in: [USER, OTHER_USER] } } });
    await prisma.company.deleteMany({ where: { id: { in: [COMPANY, OTHER_COMPANY] } } });
    await prisma.$disconnect();
  }
});

let itemSeq = 0;
function newItem() {
  return `TRF-ITEM-${runId}-${++itemSeq}`;
}

async function stock(item: string, site: string) {
  const res = await request(app).get("/api/v1/tenant/stock").set(headers).query({ item, site });
  const row = res.body.data.find((r: Row) => r.item === item && r.site === site);
  return row?.stockOnHand ?? 0;
}

async function seedStock(item: string, site: string, quantity: number) {
  const res = await request(app)
    .post("/api/v1/tenant/stock/movements")
    .set(headers)
    .send({ item, site, quantity, movementType: "ADJUSTMENT" });
  expect(res.status).toBe(201);
}

async function createTransfer(item: string, quantity = 10, fromSite = "SITE-A", toSite = "SITE-B") {
  return request(app).post("/api/v1/transfers").set(headers).send({ item, fromSite, toSite, quantity });
}

describe("Two-step stock transfers – creation", () => {
  it("requires tenant context", async () => {
    const res = await request(app).post("/api/v1/transfers").send({});
    expect(res.status).toBe(401);
  });

  it("creates a new transfer in DRAFT status", async () => {
    const item = newItem();
    const res = await createTransfer(item);
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("DRAFT");
    expect(res.body).toMatchObject({ item, fromSite: "SITE-A", toSite: "SITE-B", quantity: 10, companyId: COMPANY });
    expect(res.body.reference).toBeTruthy();

    const fetched = await request(app).get(`/api/v1/transfers/${res.body.id}`).set(headers);
    expect(fetched.status).toBe(200);
    expect(fetched.body.status).toBe("DRAFT");
  });

  it("rejects invalid input with 400", async () => {
    const item = newItem();
    expect((await createTransfer(item, 0)).status).toBe(400);
    expect((await createTransfer(item, -5)).status).toBe(400);
    expect((await createTransfer(item, 1.5)).status).toBe(400);
    expect((await createTransfer(item, 5, "SITE-A", "SITE-A")).status).toBe(400);
    expect((await createTransfer("", 5)).status).toBe(400);
  });

  it("returns 404 for an unknown transfer", async () => {
    const res = await request(app).get("/api/v1/transfers/does-not-exist").set(headers);
    expect(res.status).toBe(404);
  });

  it("a draft transfer does not affect stock", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 10);
    const res = await createTransfer(item, 10);
    expect(res.status).toBe(201);
    expect(await stock(item, "SITE-A")).toBe(10);
    expect(await stock(item, "SITE-B")).toBe(0);
    expect(await stock(item, "IN_TRANSIT")).toBe(0);
  });
});

describe("Two-step stock transfers – dispatch", () => {
  it("dispatch succeeds, reduces source stock and increases in-transit stock", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 10);
    const created = await createTransfer(item, 10);

    const res = await request(app).post(`/api/v1/transfers/${created.body.id}/dispatch`).set(headers);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("DISPATCHED");
    expect(res.body.dispatchedAt).toBeTruthy();

    expect(await stock(item, "SITE-A")).toBe(0);
    expect(await stock(item, "IN_TRANSIT")).toBe(10);
    expect(await stock(item, "SITE-B")).toBe(0);

    const fetched = await request(app).get(`/api/v1/transfers/${created.body.id}`).set(headers);
    expect(fetched.body.status).toBe("DISPATCHED");
  });

  it("insufficient stock prevents dispatch and leaves no partial changes", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 4);
    const created = await createTransfer(item, 10);

    const res = await request(app).post(`/api/v1/transfers/${created.body.id}/dispatch`).set(headers);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Insufficient stock/);

    expect(await stock(item, "SITE-A")).toBe(4);
    expect(await stock(item, "IN_TRANSIT")).toBe(0);
    const fetched = await request(app).get(`/api/v1/transfers/${created.body.id}`).set(headers);
    expect(fetched.body.status).toBe("DRAFT");
  });

  it("returns 404 when dispatching an unknown transfer", async () => {
    const res = await request(app).post("/api/v1/transfers/does-not-exist/dispatch").set(headers);
    expect(res.status).toBe(404);
  });

  it("dispatching an already dispatched transfer is rejected without new movements", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 20);
    const created = await createTransfer(item, 10);
    expect((await request(app).post(`/api/v1/transfers/${created.body.id}/dispatch`).set(headers)).status).toBe(200);

    const again = await request(app).post(`/api/v1/transfers/${created.body.id}/dispatch`).set(headers);
    expect(again.status).toBe(409);
    expect(await stock(item, "SITE-A")).toBe(10);
    expect(await stock(item, "IN_TRANSIT")).toBe(10);
  });
});

async function dispatched(item: string, quantity = 10) {
  await seedStock(item, "SITE-A", quantity);
  const created = await createTransfer(item, quantity);
  const res = await request(app).post(`/api/v1/transfers/${created.body.id}/dispatch`).set(headers);
  expect(res.status).toBe(200);
  return created.body.id as string;
}

describe("Two-step stock transfers – receipt", () => {
  it("AC1: receipt after dispatch moves stock from in-transit to destination by the same quantity", async () => {
    const item = newItem();
    const id = await dispatched(item, 10);
    const inTransitBefore = await stock(item, "IN_TRANSIT");
    const destBefore = await stock(item, "SITE-B");

    const res = await request(app).post(`/api/v1/transfers/${id}/receive`).set(headers);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("RECEIVED");
    expect(res.body.receivedAt).toBeTruthy();

    const inTransitAfter = await stock(item, "IN_TRANSIT");
    const destAfter = await stock(item, "SITE-B");
    expect(inTransitBefore - inTransitAfter).toBe(10);
    expect(destAfter - destBefore).toBe(10);
    expect(await stock(item, "SITE-A")).toBe(0);
    expect(inTransitAfter).toBe(0);
    expect(destAfter).toBe(10);
  });

  it("AC2: receiving a draft (never dispatched) transfer is rejected by the API", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 10);
    const created = await createTransfer(item, 10);

    const res = await request(app).post(`/api/v1/transfers/${created.body.id}/receive`).set(headers);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/must be DISPATCHED/);
    expect(await stock(item, "SITE-A")).toBe(10);
    expect(await stock(item, "SITE-B")).toBe(0);
    expect(await stock(item, "IN_TRANSIT")).toBe(0);
  });

  it("receiving an already received transfer is rejected without new movements", async () => {
    const item = newItem();
    const id = await dispatched(item, 10);
    expect((await request(app).post(`/api/v1/transfers/${id}/receive`).set(headers)).status).toBe(200);

    const again = await request(app).post(`/api/v1/transfers/${id}/receive`).set(headers);
    expect(again.status).toBe(409);
    expect(await stock(item, "SITE-B")).toBe(10);
    expect(await stock(item, "IN_TRANSIT")).toBe(0);
  });

  it("rejects a receipt quantity that exceeds the dispatched quantity", async () => {
    const item = newItem();
    const id = await dispatched(item, 10);
    const res = await request(app).post(`/api/v1/transfers/${id}/receive`).set(headers).send({ quantity: 11 });
    expect(res.status).toBe(400);
    expect(await stock(item, "IN_TRANSIT")).toBe(10);
    expect(await stock(item, "SITE-B")).toBe(0);
  });

  it("returns 404 when receiving an unknown transfer", async () => {
    const res = await request(app).post("/api/v1/transfers/does-not-exist/receive").set(headers);
    expect(res.status).toBe(404);
  });
});

describe("Two-step stock transfers – stock in transit", () => {
  async function inTransitView(item: string) {
    const res = await request(app).get("/api/v1/transfers/in-transit").set(headers);
    expect(res.status).toBe(200);
    return {
      body: res.body,
      balance: res.body.balances.find((b: Row) => b.item === item)?.inTransit ?? 0,
      transfer: res.body.transfers.find((t: Row) => t.item === item),
    };
  }

  it("AC3: in-transit stock is visible through the API only while dispatched", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 10);
    const created = await createTransfer(item, 10);

    let view = await inTransitView(item);
    expect(view.balance).toBe(0);
    expect(view.transfer).toBeUndefined();

    await request(app).post(`/api/v1/transfers/${created.body.id}/dispatch`).set(headers);
    view = await inTransitView(item);
    expect(view.balance).toBe(10);
    expect(view.transfer).toMatchObject({ id: created.body.id, status: "DISPATCHED", fromSite: "SITE-A", toSite: "SITE-B", quantity: 10 });
    expect(view.body.totalInTransit).toBeGreaterThanOrEqual(10);

    await request(app).post(`/api/v1/transfers/${created.body.id}/receive`).set(headers);
    view = await inTransitView(item);
    expect(view.balance).toBe(0);
    expect(view.transfer).toBeUndefined();
  });

  it("total quantity across source, in-transit and destination is conserved at every stage", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 10);
    const total = async () =>
      (await stock(item, "SITE-A")) + (await stock(item, "IN_TRANSIT")) + (await stock(item, "SITE-B"));

    const created = await createTransfer(item, 10);
    expect([await stock(item, "SITE-A"), await stock(item, "IN_TRANSIT"), await stock(item, "SITE-B")]).toEqual([10, 0, 0]);
    expect(await total()).toBe(10);

    await request(app).post(`/api/v1/transfers/${created.body.id}/dispatch`).set(headers);
    expect([await stock(item, "SITE-A"), await stock(item, "IN_TRANSIT"), await stock(item, "SITE-B")]).toEqual([0, 10, 0]);
    expect(await total()).toBe(10);

    await request(app).post(`/api/v1/transfers/${created.body.id}/receive`).set(headers);
    expect([await stock(item, "SITE-A"), await stock(item, "IN_TRANSIT"), await stock(item, "SITE-B")]).toEqual([0, 0, 10]);
    expect(await total()).toBe(10);
  });

  it("in-transit view is scoped to the requesting company", async () => {
    const item = newItem();
    const id = await dispatched(item, 10);
    expect(id).toBeTruthy();
    const other = await request(app)
      .get("/api/v1/transfers/in-transit")
      .set(otherHeaders);
    expect(other.status).toBe(200);
    expect(other.body.balances.find((b: Row) => b.item === item)).toBeUndefined();
    expect(other.body.transfers.find((t: Row) => t.item === item)).toBeUndefined();
  });
});

describe("Two-step stock transfers – state transition validation", () => {
  it("allows only DRAFT -> DISPATCHED -> RECEIVED", () => {
    expect(checkTransition("DRAFT", "DISPATCHED").ok).toBe(true);
    expect(checkTransition("DISPATCHED", "RECEIVED").ok).toBe(true);

    expect(checkTransition("DRAFT", "RECEIVED")).toMatchObject({ ok: false, status: 400 });
    expect(checkTransition("RECEIVED", "DISPATCHED")).toMatchObject({ ok: false, status: 409 });
    expect(checkTransition("RECEIVED", "RECEIVED")).toMatchObject({ ok: false, status: 409 });
    expect(checkTransition("DISPATCHED", "DISPATCHED")).toMatchObject({ ok: false, status: 409 });
    expect(checkTransition("DISPATCHED", "DRAFT")).toMatchObject({ ok: false, status: 400 });
    expect(checkTransition("RECEIVED", "DRAFT")).toMatchObject({ ok: false, status: 400 });
  });

  it("rejects dispatching a received transfer", async () => {
    const item = newItem();
    const id = await dispatched(item, 10);
    await request(app).post(`/api/v1/transfers/${id}/receive`).set(headers);
    const res = await request(app).post(`/api/v1/transfers/${id}/dispatch`).set(headers);
    expect(res.status).toBe(409);
    expect(await stock(item, "SITE-B")).toBe(10);
    expect(await stock(item, "IN_TRANSIT")).toBe(0);
  });

  it("rejects returning a dispatched or received transfer to DRAFT", async () => {
    const item = newItem();
    const id = await dispatched(item, 10);
    const patch = await request(app).patch(`/api/v1/transfers/${id}`).set(headers).send({ status: "DRAFT" });
    expect(patch.status).toBe(405);
    expect((await request(app).get(`/api/v1/transfers/${id}`).set(headers)).body.status).toBe("DISPATCHED");

    await request(app).post(`/api/v1/transfers/${id}/receive`).set(headers);
    const put = await request(app).put(`/api/v1/transfers/${id}`).set(headers).send({ status: "DRAFT" });
    expect(put.status).toBe(405);
    expect((await request(app).get(`/api/v1/transfers/${id}`).set(headers)).body.status).toBe("RECEIVED");
  });

  it("rejects IN_TRANSIT as a user-specified transfer location", async () => {
    const res = await createTransfer(newItem(), 5, "IN_TRANSIT", "SITE-B");
    expect(res.status).toBe(400);
  });

  it("concurrent dispatch requests produce exactly one set of movements", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 10);
    const created = await createTransfer(item, 10);
    const url = `/api/v1/transfers/${created.body.id}/dispatch`;

    const results = await Promise.all([1, 2, 3].map(() => request(app).post(url).set(headers)));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409]);
    expect(await stock(item, "SITE-A")).toBe(0);
    expect(await stock(item, "IN_TRANSIT")).toBe(10);
  });

  it("concurrent receipt requests produce exactly one set of movements", async () => {
    const item = newItem();
    const id = await dispatched(item, 10);
    const url = `/api/v1/transfers/${id}/receive`;

    const results = await Promise.all([1, 2, 3].map(() => request(app).post(url).set(headers)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect(await stock(item, "IN_TRANSIT")).toBe(0);
    expect(await stock(item, "SITE-B")).toBe(10);
  });

  it.skipIf(hasDatabase)("losing a status race rolls back the ledger rows already written (no partial changes)", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 10);
    const created = await createTransfer(item, 10);

    // Simulate another transaction changing the status between our read and our write.
    const spy = vi.mocked(prisma.transfer.updateMany);
    spy.mockImplementationOnce((async () => ({ count: 0 })) as never);

    const res = await request(app).post(`/api/v1/transfers/${created.body.id}/dispatch`).set(headers);
    expect(res.status).toBe(409);
    expect(await stock(item, "SITE-A")).toBe(10);
    expect(await stock(item, "IN_TRANSIT")).toBe(0);
    expect(store.movements.filter((m) => m.reference === created.body.reference)).toHaveLength(0);
    expect((await request(app).get(`/api/v1/transfers/${created.body.id}`).set(headers)).body.status).toBe("DRAFT");
  });
});

describe("Two-step stock transfers – end-to-end workflow", () => {
  it("full lifecycle writes balanced, append-only ledger entries referencing the transfer", async () => {
    const item = newItem();
    await seedStock(item, "SITE-A", 25);
    const created = await request(app)
      .post("/api/v1/transfers")
      .set(headers)
      .send({ item, fromSite: "SITE-A", toSite: "SITE-B", quantity: 10, reference: `E2E-${runId}` });
    expect(created.status).toBe(201);
    expect(created.body.reference).toBe(`E2E-${runId}`);

    const duplicateRef = await request(app)
      .post("/api/v1/transfers")
      .set(headers)
      .send({ item, fromSite: "SITE-A", toSite: "SITE-B", quantity: 1, reference: `E2E-${runId}` });
    expect(duplicateRef.status).toBe(409);

    expect((await request(app).post(`/api/v1/transfers/${created.body.id}/dispatch`).set(headers)).status).toBe(200);
    expect((await request(app).post(`/api/v1/transfers/${created.body.id}/receive`).set(headers)).status).toBe(200);

    expect(await stock(item, "SITE-A")).toBe(15);
    expect(await stock(item, "IN_TRANSIT")).toBe(0);
    expect(await stock(item, "SITE-B")).toBe(10);

    const ledger = await request(app)
      .get("/api/v1/movements")
      .set(headers)
      .query({ item });
    const transferRows = ledger.body.movements.filter((m: Row) => m.reference === `E2E-${runId}`);
    expect(transferRows).toHaveLength(4);
    expect(transferRows.reduce((s: number, m: Row) => s + m.quantity, 0)).toBe(0);
    expect(transferRows.filter((m: Row) => m.movementType === "TRANSFER_DISPATCH")).toHaveLength(2);
    expect(transferRows.filter((m: Row) => m.movementType === "TRANSFER_RECEIPT")).toHaveLength(2);

    const list = await request(app).get("/api/v1/transfers").set(headers);
    expect(list.status).toBe(200);
    expect(list.body.data.find((t: Row) => t.id === created.body.id)?.status).toBe("RECEIVED");
  });

  it("transfers are isolated per company", async () => {
    const item = newItem();
    const id = await dispatched(item, 10);
    const other = otherHeaders;
    expect((await request(app).get(`/api/v1/transfers/${id}`).set(other)).status).toBe(404);
    expect((await request(app).post(`/api/v1/transfers/${id}/receive`).set(other)).status).toBe(404);
    expect(await stock(item, "IN_TRANSIT")).toBe(10);
  });

  it.skipIf(hasDatabase)("a failure mid-receipt leaves no partial stock or status change", async () => {
    const item = newItem();
    const id = await dispatched(item, 10);

    // First ledger write succeeds, second fails unexpectedly.
    const spy = vi.mocked(prisma.movement.create);
    const original = spy.getMockImplementation()!;
    spy.mockImplementationOnce(original as never).mockImplementationOnce((async () => {
      throw new Error("simulated database failure");
    }) as never);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const res = await request(app).post(`/api/v1/transfers/${id}/receive`).set(headers);
    errSpy.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: "Internal Server Error" });

    expect(await stock(item, "IN_TRANSIT")).toBe(10);
    expect(await stock(item, "SITE-B")).toBe(0);
    expect((await request(app).get(`/api/v1/transfers/${id}`).set(headers)).body.status).toBe("DISPATCHED");

    // The transfer can still be received normally afterwards.
    expect((await request(app).post(`/api/v1/transfers/${id}/receive`).set(headers)).status).toBe(200);
    expect(await stock(item, "SITE-B")).toBe(10);
  });
});

describe.skipIf(hasDatabase)("Two-step stock transfers ÔÇô duplicate reference P2002 handling (mocked)", () => {
  it("returns 409 instead of 500 when concurrent create hits Prisma P2002", async () => {
    const item = newItem();
    const ref = `DUP-RACE-${runId}`;

    // Simulate two simultaneous requests both passing the pre-check findFirst.
    const findSpy = vi.mocked(prisma.transfer.findFirst);
    const createSpy = vi.mocked(prisma.transfer.create);
    const origCreate = createSpy.getMockImplementation()!;
    findSpy.mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    createSpy
      .mockImplementationOnce(origCreate as never)
      .mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed on the fields: (`companyId`,`reference`)", {
          code: "P2002",
          clientVersion: "6.19.3",
          meta: { target: ["companyId", "reference"] },
        }),
      );

    const results = await Promise.all([
      request(app).post("/api/v1/transfers").set(headers).send({ item, fromSite: "SITE-A", toSite: "SITE-B", quantity: 5, reference: ref }),
      request(app).post("/api/v1/transfers").set(headers).send({ item, fromSite: "SITE-A", toSite: "SITE-B", quantity: 5, reference: ref }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const conflict = results.find((r) => r.status === 409)!;
    expect(conflict.body.error).toContain(ref);
    expect(store.transfers.filter((t) => t.companyId === COMPANY && t.reference === ref)).toHaveLength(1);
  });

  it("does not treat unrelated P2002 constraints as duplicate transfer references", async () => {
    const ref = `UNRELATED-P2002-${runId}`;
    vi.mocked(prisma.transfer.findFirst).mockResolvedValueOnce(null);
    vi.mocked(prisma.transfer.create).mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "6.19.3",
        meta: { target: ["anotherField"] },
      }),
    );

    const res = await request(app)
      .post("/api/v1/transfers")
      .set(headers)
      .send({ item: newItem(), fromSite: "SITE-A", toSite: "SITE-B", quantity: 5, reference: ref });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal Server Error");
  });
});

describe.skipIf(!hasDatabase)("Two-step stock transfers ÔÇô PostgreSQL concurrency integration", () => {
  const pgCompany = crypto.randomUUID();
  const pgUser = crypto.randomUUID();
  let pgHeaders: Record<string, string>;

  beforeAll(async () => {
    await prisma.company.create({
      data: {
        id: pgCompany,
        name: "Transfer Concurrency Test Company",
        code: `TRF-PG-${pgCompany}`,
        activatedAt: new Date(),
      },
    });
    await prisma.user.create({
      data: {
        id: pgUser,
        email: `${pgUser}@example.com`,
        passwordHash: "unused-test-hash",
      },
    });
    await prisma.companyMembership.create({
      data: { userId: pgUser, companyId: pgCompany, role: "OWNER" },
    });
    pgHeaders = await tenantHeaders(pgUser, pgCompany, { "x-actor": "pg-conc-test" });
  });

  afterAll(async () => {
    await prisma.movement.deleteMany({ where: { companyId: pgCompany } });
    await prisma.transfer.deleteMany({ where: { companyId: pgCompany } });
    await prisma.companyMembership.deleteMany({ where: { companyId: pgCompany } });
    await prisma.user.deleteMany({ where: { id: pgUser } });
    await prisma.company.deleteMany({ where: { id: pgCompany } });
  });

  it("prevents negative source stock when two different transfers dispatch concurrently", async () => {
    const item = `PG-CONC-ITEM-${crypto.randomUUID()}`;

    const seeded = await request(app)
      .post("/api/v1/tenant/stock/movements")
      .set(pgHeaders)
      .send({ item, site: "SITE-A", quantity: 10, movementType: "ADJUSTMENT" });
    expect(seeded.status).toBe(201);

    const [t1, t2] = await Promise.all([
      request(app).post("/api/v1/transfers").set(pgHeaders).send({ item, fromSite: "SITE-A", toSite: "SITE-B", quantity: 7 }),
      request(app).post("/api/v1/transfers").set(pgHeaders).send({ item, fromSite: "SITE-A", toSite: "SITE-B", quantity: 7 }),
    ]);
    expect(t1.status).toBe(201);
    expect(t2.status).toBe(201);

    const [d1, d2] = await Promise.all([
      request(app).post(`/api/v1/transfers/${t1.body.id}/dispatch`).set(pgHeaders),
      request(app).post(`/api/v1/transfers/${t2.body.id}/dispatch`).set(pgHeaders),
    ]);

    const attempts = [
      { transfer: t1.body, res: d1 },
      { transfer: t2.body, res: d2 },
    ];
    expect(attempts.map((a) => a.res.status).sort()).toEqual([200, 400]);

    const winner = attempts.find((a) => a.res.status === 200)!;
    const loser = attempts.find((a) => a.res.status === 400)!;
    expect(loser.res.body.error).toBe("Insufficient stock at SITE-A: available 3, requested 7");

    const sourceAgg = await prisma.movement.aggregate({
      where: { companyId: pgCompany, item, site: "SITE-A" },
      _sum: { quantity: true },
    });
    const inTransitAgg = await prisma.movement.aggregate({
      where: { companyId: pgCompany, item, site: "IN_TRANSIT" },
      _sum: { quantity: true },
    });
    const destAgg = await prisma.movement.aggregate({
      where: { companyId: pgCompany, item, site: "SITE-B" },
      _sum: { quantity: true },
    });

    const sourceQty = sourceAgg._sum.quantity ?? 0;
    const inTransitQty = inTransitAgg._sum.quantity ?? 0;
    const destQty = destAgg._sum.quantity ?? 0;

    expect(sourceQty).toBe(3);
    expect(sourceQty).toBeGreaterThanOrEqual(0);
    expect(inTransitQty).toBe(7);
    expect(destQty).toBe(0);
    expect(sourceQty + inTransitQty + destQty).toBe(10);

    const allMovements = await prisma.movement.findMany({
      where: { companyId: pgCompany, item },
    });
    expect(allMovements).toHaveLength(3);

    const dispatchMovements = allMovements.filter((m) => m.movementType === "TRANSFER_DISPATCH");
    expect(dispatchMovements).toHaveLength(2);
    expect(dispatchMovements.every((m) => m.reference === winner.transfer.reference)).toBe(true);
    expect(dispatchMovements.filter((m) => m.site === "SITE-A" && m.quantity === -7)).toHaveLength(1);
    expect(dispatchMovements.filter((m) => m.site === "IN_TRANSIT" && m.quantity === 7)).toHaveLength(1);

    const winnerRow = await prisma.transfer.findFirst({ where: { id: winner.transfer.id, companyId: pgCompany } });
    const loserRow = await prisma.transfer.findFirst({ where: { id: loser.transfer.id, companyId: pgCompany } });
    expect(winnerRow?.status).toBe("DISPATCHED");
    expect(winnerRow?.dispatchedAt).not.toBeNull();
    expect(loserRow?.status).toBe("DRAFT");
    expect(loserRow?.dispatchedAt).toBeNull();
  });

  it("handles concurrent duplicate transfer references with 201 and 409", async () => {
    const item = `PG-DUP-REF-${crypto.randomUUID()}`;
    const ref = `PG-REF-${crypto.randomUUID()}`;

    const [r1, r2] = await Promise.all([
      request(app).post("/api/v1/transfers").set(pgHeaders).send({ item, fromSite: "SITE-A", toSite: "SITE-B", quantity: 5, reference: ref }),
      request(app).post("/api/v1/transfers").set(pgHeaders).send({ item, fromSite: "SITE-A", toSite: "SITE-B", quantity: 5, reference: ref }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
    const conflict = [r1, r2].find((r) => r.status === 409)!;
    expect(conflict.body.error).toContain(ref);

    const rows = await prisma.transfer.findMany({
      where: { companyId: pgCompany, reference: ref },
    });
    expect(rows).toHaveLength(1);
  });
});
