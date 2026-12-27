import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { installAuthLookupMocks, tenantHeaders } from "./auth-test-helpers";

const app = createApp();
const userId = "tenant-security-user";
const platformAdminId = "tenant-security-platform-admin";
const companyA = "tenant-security-company-a";
const companyB = "tenant-security-company-b";

let auth: ReturnType<typeof installAuthLookupMocks>;

beforeEach(() => {
  auth = installAuthLookupMocks();
  auth.setUser(userId);
  vi.spyOn(prisma.movement, "create").mockImplementation((async ({ data }) => ({
    id: "created-movement",
    createdAt: new Date(),
    ...data,
  })) as never);
  vi.spyOn(prisma.movement, "findMany").mockResolvedValue([] as never);
  vi.spyOn(prisma.item, "findMany").mockResolvedValue([] as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function selectedCompanyHeaders(
  user = userId,
  company = companyA,
  additional: Record<string, string> = {},
) {
  auth.setMembership(user, company, "OWNER");
  return tenantHeaders(user, company, additional);
}

describe("tenant authentication and membership authorization", () => {
  it("rejects missing, forged, and legacy fake company bearer tokens", async () => {
    const missing = await request(app).get("/api/v1/tenant/items").set("x-company-id", companyA);
    const forged = await request(app)
      .get("/api/v1/tenant/items")
      .set({ Authorization: "Bearer not.a.valid.token", "x-company-id": companyA });
    const legacy = await request(app)
      .get("/api/v1/tenant/items")
      .set({ Authorization: `Bearer company:${companyA}:fake-actor`, "x-company-id": companyA });

    expect([missing.status, forged.status, legacy.status]).toEqual([401, 401, 401]);
  });

  it("rejects a valid token for a user absent from the database", async () => {
    const unknownUser = "tenant-security-unknown-user";
    auth.setMembership(unknownUser, companyA, "OWNER");
    const headers = await tenantHeaders(unknownUser, companyA);

    const response = await request(app).get("/api/v1/tenant/items").set(headers);

    expect(response.status).toBe(401);
  });

  it("rejects missing tenant selectors and valid users without a membership", async () => {
    const tokenHeaders = await tenantHeaders(userId, companyA);
    const missingSelector = await request(app)
      .get("/api/v1/tenant/items")
      .set({ Authorization: tokenHeaders.Authorization });
    auth.setMembership(userId, companyA, null);
    const noMembership = await request(app)
      .get("/api/v1/tenant/items")
      .set(tokenHeaders);

    expect(missingSelector.status).toBe(400);
    expect(noMembership.status).toBe(403);
  });

  it("rejects access to an unassigned company even when x-company-id changes", async () => {
    auth.setMembership(userId, companyA, "OWNER");
    auth.setMembership(userId, companyB, null);
    const headersA = await tenantHeaders(userId, companyA);
    const headersB = await tenantHeaders(userId, companyB);

    const deniedRead = await request(app).get("/api/v1/tenant/items").set(headersB);
    const deniedWrite = await request(app)
      .post("/api/v1/movements")
      .set(headersB)
      .send({ item: "SKU", site: "SITE", quantity: 1 });

    expect(deniedRead.status).toBe(403);
    expect(deniedWrite.status).toBe(403);
    expect(prisma.movement.create).not.toHaveBeenCalled();
    expect(headersA["x-company-id"]).toBe(companyA);
  });

  it("does not grant platform administrators access without a company membership", async () => {
    auth.setUser(platformAdminId, { platformRole: "PLATFORM_ADMIN" });
    auth.setMembership(platformAdminId, companyA, null);
    const headers = await tenantHeaders(platformAdminId, companyA);

    const response = await request(app).get("/api/v1/tenant/items").set(headers);

    expect(response.status).toBe(403);
  });

  it("applies membership revocation on the next request", async () => {
    const headers = await selectedCompanyHeaders();
    const allowed = await request(app).get("/api/v1/tenant/items").set(headers);
    auth.setMembership(userId, companyA, null);
    const revoked = await request(app).get("/api/v1/tenant/items").set(headers);

    expect(allowed.status).toBe(200);
    expect(revoked.status).toBe(403);
    expect(prisma.companyMembership.findUnique).toHaveBeenCalledTimes(2);
  });

  it("blocks deactivated memberships and restores access after reactivation", async () => {
    const headers = await selectedCompanyHeaders();

    const allowed = await request(app)
      .get("/api/v1/tenant/items")
      .set(headers);

    auth.setMembership(userId, companyA, "OWNER", {
      deactivatedAt: new Date(),
    });
    const deactivated = await request(app)
      .get("/api/v1/tenant/items")
      .set(headers);

    auth.setMembership(userId, companyA, "OWNER");
    const reactivated = await request(app)
      .get("/api/v1/tenant/items")
      .set(headers);

    expect(allowed.status).toBe(200);
    expect(deactivated.status).toBe(403);
    expect(reactivated.status).toBe(200);
  });

  it("rejects disabled users, deleted companies, and inactive companies", async () => {
    auth.setUser(userId, { disabledAt: new Date() });
    const headers = await selectedCompanyHeaders();
    const disabled = await request(app).get("/api/v1/tenant/items").set(headers);
    expect(disabled.status).toBe(401);

    auth.setUser(userId, { disabledAt: null });
    auth.setMembership(userId, companyA, "OWNER", { deletedAt: new Date() });
    const deleted = await request(app).get("/api/v1/tenant/items").set(headers);
    auth.setMembership(userId, companyA, "OWNER", { activatedAt: null });
    const inactive = await request(app).get("/api/v1/tenant/items").set(headers);

    expect(deleted.status).toBe(403);
    expect(inactive.status).toBe(403);
  });

  it("ignores x-actor and body actor in movement audit identity", async () => {
    const headers = await selectedCompanyHeaders(userId, companyA, { "x-actor": "header-spoof" });
    const response = await request(app)
      .post("/api/v1/movements")
      .set(headers)
      .send({ item: "SKU", site: "SITE", quantity: 1, actor: "body-spoof" });

    expect(response.status).toBe(201);
    expect(response.body.actor).toBe(userId);
    expect(response.body.companyId).toBe(companyA);
  });

  it("uses the authenticated user for hold and transfer audit actors", async () => {
    const headers = await selectedCompanyHeaders(userId, companyA, { "x-actor": "header-spoof" });
    vi.spyOn(prisma, "$transaction").mockImplementation((async (fn: (tx: typeof prisma) => unknown) => {
      return fn(prisma);
    }) as never);
    vi.spyOn(prisma.movement, "aggregate").mockResolvedValue({ _sum: { quantity: 10 } } as never);
    vi.spyOn(prisma.hold, "create").mockImplementation((async ({ data }) => ({
      id: "created-hold",
      createdAt: new Date(),
      ...data,
    })) as never);
    vi.spyOn(prisma.transfer, "findFirst").mockResolvedValue(null);
    vi.spyOn(prisma.transfer, "create").mockImplementation((async ({ data }) => ({
      id: "created-transfer",
      status: "DRAFT",
      createdAt: new Date(),
      ...data,
    })) as never);

    const hold = await request(app)
      .post("/api/v1/tenant/holds")
      .set(headers)
      .send({
        item: "SKU",
        site: "SITE",
        holdType: "CUSTOMER",
        quantity: 2,
        actor: "body-spoof",
      });
    const transfer = await request(app)
      .post("/api/v1/transfers")
      .set(headers)
      .send({
        item: "SKU",
        fromSite: "SITE-A",
        toSite: "SITE-B",
        quantity: 2,
        actor: "body-spoof",
      });

    expect(hold.status).toBe(201);
    expect(hold.body.actor).toBe(userId);
    expect(transfer.status).toBe(201);
    expect(transfer.body.actor).toBe(userId);
  });
});

describe("company role authorization", () => {
  function mockCountApproval() {
    const count = {
      id: "pending-count",
      companyId: companyA,
      item: "SKU",
      site: "SITE",
      countedQuantity: 3,
      systemQuantity: 1,
      difference: 2,
      status: "PENDING_APPROVAL",
    };
    const findFirst = vi.fn().mockResolvedValue(count);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const createMovement = vi.fn().mockResolvedValue({ id: "adjustment" });
    const transaction = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      stockCount: { findFirst, updateMany },
      movement: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { quantity: 1 } }),
        create: createMovement,
      },
    };
    vi.spyOn(prisma, "$transaction").mockImplementation(
      (async (callback: (tx: typeof prisma) => Promise<unknown>) =>
        callback(transaction as never)) as never,
    );
    return { transaction, updateMany, createMovement };
  }

  it.each(["OWNER", "ADMIN"] as const)("%s can approve a stock count", async (role) => {
    auth.setMembership(userId, companyA, role);
    const { updateMany, createMovement } = mockCountApproval();
    const headers = await tenantHeaders(userId, companyA);

    const response = await request(app)
      .post("/api/v1/counts/pending-count/approve")
      .set(headers);

    expect(response.status).toBe(200);
    expect(updateMany).toHaveBeenCalledOnce();
    expect(createMovement).toHaveBeenCalledOnce();
  });

  it("allows MEMBER to create and view counts but not approve them", async () => {
    auth.setMembership(userId, companyA, "MEMBER");
    vi.spyOn(prisma.movement, "aggregate").mockResolvedValue({ _sum: { quantity: 0 } } as never);
    vi.spyOn(prisma.stockCount, "create").mockImplementation((async ({ data }) => ({
      id: "member-count",
      createdAt: new Date(),
      ...data,
    })) as never);
    vi.spyOn(prisma.stockCount, "findMany").mockResolvedValue([] as never);
    const headers = await tenantHeaders(userId, companyA);

    const created = await request(app)
      .post("/api/v1/counts")
      .set(headers)
      .send({ item: "SKU", site: "SITE", countedQuantity: 2 });
    const listed = await request(app).get("/api/v1/counts").set(headers);
    const transactionSpy = vi.spyOn(prisma, "$transaction");
    const approval = await request(app)
      .post("/api/v1/counts/member-count/approve")
      .set(headers);

    expect(created.status).toBe(201);
    expect(listed.status).toBe(200);
    expect(approval.status).toBe(403);
    expect(transactionSpy).not.toHaveBeenCalled();
  });

  it("uses changed database roles on the next request", async () => {
    auth.setMembership(userId, companyA, "MEMBER");
    const headers = await tenantHeaders(userId, companyA);
    const denied = await request(app)
      .post("/api/v1/counts/pending-count/approve")
      .set(headers);

    auth.setMembership(userId, companyA, "ADMIN");
    mockCountApproval();
    const allowed = await request(app)
      .post("/api/v1/counts/pending-count/approve")
      .set(headers);

    expect(denied.status).toBe(403);
    expect(allowed.status).toBe(200);
    expect(prisma.companyMembership.findUnique).toHaveBeenCalledTimes(2);
  });
});

describe("public endpoints", () => {
  it("keeps health and login endpoints public", async () => {
    const health = await request(app).get("/api/v1/health");
    const login = await request(app).post("/api/v1/auth/login").send({});

    expect(health.status).toBe(200);
    expect(login.status).toBe(400);
  });
});
