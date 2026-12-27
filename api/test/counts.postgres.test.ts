import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { tenantHeaders } from "./auth-test-helpers";

const hasDatabase = Boolean(process.env.DATABASE_URL);
const app = createApp();
const runId = `${Date.now()}-${process.pid}`;
const companyId = `count-approval-integration-${runId}`;
const userId = `count-approval-user-${runId}`;
const item = `COUNT-APPROVAL-${runId}`;
const site = "COUNT-APPROVAL-SITE";
let headers: Record<string, string>;

describe.skipIf(!hasDatabase)("Stock count PostgreSQL concurrency integration", () => {
  beforeAll(async () => {
    await prisma.company.create({
      data: {
        id: companyId,
        name: "Stock Count Integration Test",
        code: `CNT-${runId}`,
        activatedAt: new Date(),
      },
    });
    await prisma.user.create({
      data: {
        id: userId,
        email: `${userId}@example.com`,
        passwordHash: "unused-test-hash",
      },
    });
    await prisma.companyMembership.create({
      data: { userId, companyId, role: "OWNER" },
    });
    headers = await tenantHeaders(userId, companyId, { "x-actor": "integration-test" });
  });

  afterAll(async () => {
    await prisma.stockCount.deleteMany({ where: { companyId, item } });
    await prisma.movement.deleteMany({ where: { companyId, item, site } });
    await prisma.companyMembership.deleteMany({ where: { companyId } });
    await prisma.user.deleteMany({ where: { id: userId } });
    await prisma.company.deleteMany({ where: { id: companyId } });
  });

  it("creates exactly one adjustment when the same pending count is approved simultaneously", async () => {
    await prisma.movement.create({
      data: {
        companyId,
        item,
        site,
        quantity: 11,
        movementType: "RECEIPT",
        reference: `seed-${runId}`,
        actor: "integration-test",
      },
    });

    const created = await request(app)
      .post("/api/v1/counts")
      .set(headers)
      .send({ item, site, countedQuantity: 8 });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      systemQuantity: 11,
      difference: -3,
      status: "PENDING_APPROVAL",
    });

    const approve = () =>
      request(app)
        .post(`/api/v1/counts/${created.body.id}/approve`)
        .set(headers);
    const responses = await Promise.all([approve(), approve()]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const adjustments = await prisma.movement.findMany({
      where: {
        companyId,
        item,
        site,
        movementType: "COUNT_ADJUSTMENT",
        reference: created.body.id,
      },
    });
    expect(adjustments).toHaveLength(1);
    expect(adjustments[0].quantity).toBe(-3);
  });
});
