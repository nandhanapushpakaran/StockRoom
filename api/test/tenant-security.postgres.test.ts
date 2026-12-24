import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signAccessToken } from "../src/modules/auth/jwt.service";

const databaseUrl = process.env.TENANT_SECURITY_TEST_DATABASE_URL;
const expectedDatabaseName = "stockroom_tenant_security_test";
const runId = randomUUID();
const companyA = `tenant-security-a-${runId}`;
const companyB = `tenant-security-b-${runId}`;
const inactiveCompany = `tenant-security-inactive-${runId}`;
const deletedCompany = `tenant-security-deleted-${runId}`;
const userA = `tenant-security-user-a-${runId}`;
const userB = `tenant-security-user-b-${runId}`;
const platformAdmin = `tenant-security-admin-${runId}`;
const disabledUser = `tenant-security-disabled-${runId}`;
const companies = [companyA, companyB, inactiveCompany, deletedCompany];
const postgresSuite = describe.skipIf(!databaseUrl);

postgresSuite("tenant authorization PostgreSQL integration", () => {
  let prisma: typeof import("../src/lib/prisma").prisma;
  let app: Express;

  async function headers(userId: string, companyId: string) {
    return {
      Authorization: `Bearer ${await signAccessToken(userId)}`,
      "x-company-id": companyId,
    };
  }

  beforeAll(async () => {
    if (!databaseUrl) return;

    const parsedUrl = new URL(databaseUrl);
    if (decodeURIComponent(parsedUrl.pathname.slice(1)) !== expectedDatabaseName) {
      throw new Error(
        `TENANT_SECURITY_TEST_DATABASE_URL must target the dedicated ${expectedDatabaseName} database`,
      );
    }

    process.env.DATABASE_URL = databaseUrl;
    process.env.JWT_SECRET = "tenant-security-postgres-test-secret-with-at-least-32-bytes";
    prisma = (await import("../src/lib/prisma")).prisma;
    const databaseRows = await prisma.$queryRaw<Array<{ database_name: string }>>`
      SELECT current_database() AS database_name
    `;
    if (databaseRows[0]?.database_name !== expectedDatabaseName) {
      throw new Error("Connected database name did not match the dedicated tenant test database");
    }

    const activatedAt = new Date();
    await prisma.company.createMany({
      data: [
        { id: companyA, name: "Tenant Security A", code: `TSA-${runId}`, activatedAt },
        { id: companyB, name: "Tenant Security B", code: `TSB-${runId}`, activatedAt },
        { id: inactiveCompany, name: "Tenant Security Inactive", code: `TSI-${runId}` },
        {
          id: deletedCompany,
          name: "Tenant Security Deleted",
          code: `TSD-${runId}`,
          activatedAt,
          deletedAt: new Date(),
        },
      ],
    });
    await prisma.user.createMany({
      data: [
        { id: userA, email: `${userA}@example.com`, passwordHash: "unused-test-hash" },
        { id: userB, email: `${userB}@example.com`, passwordHash: "unused-test-hash" },
        {
          id: platformAdmin,
          email: `${platformAdmin}@example.com`,
          passwordHash: "unused-test-hash",
          platformRole: "PLATFORM_ADMIN",
        },
        {
          id: disabledUser,
          email: `${disabledUser}@example.com`,
          passwordHash: "unused-test-hash",
          disabledAt: new Date(),
        },
      ],
    });
    await prisma.companyMembership.createMany({
      data: [
        { userId: userA, companyId: companyA, role: "MEMBER" },
        { userId: userA, companyId: inactiveCompany, role: "OWNER" },
        { userId: userA, companyId: deletedCompany, role: "OWNER" },
        { userId: userB, companyId: companyB, role: "OWNER" },
      ],
    });
    app = (await import("../src/app")).createApp();
  });

  afterAll(async () => {
    if (!prisma) return;

    await prisma.stockCount.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.movement.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.hold.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.transfer.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.item.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.companyInvitation.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.companyMembership.deleteMany({ where: { companyId: { in: companies } } });
    await prisma.user.deleteMany({
      where: { id: { in: [userA, userB, platformAdmin, disabledUser] } },
    });
    await prisma.company.deleteMany({ where: { id: { in: companies } } });
    await prisma.$disconnect();
  });

  it("uses persisted membership for selected-company authorization and revocation", async () => {
    const headersA = await headers(userA, companyA);
    const headersB = await headers(userA, companyB);
    expect((await request(app).get("/api/v1/tenant/items").set(headersA)).status).toBe(200);
    expect((await request(app).get("/api/v1/tenant/items").set(headersB)).status).toBe(403);

    await prisma.companyMembership.create({
      data: { userId: userA, companyId: companyB, role: "MEMBER" },
    });
    expect((await request(app).get("/api/v1/tenant/items").set(headersB)).status).toBe(200);

    await prisma.companyMembership.delete({
      where: { userId_companyId: { userId: userA, companyId: companyB } },
    });
    expect((await request(app).get("/api/v1/tenant/items").set(headersB)).status).toBe(403);
  });

  it("denies platform admins without membership and enforces company lifecycle", async () => {
    expect(
      (await request(app).get("/api/v1/tenant/items").set(await headers(platformAdmin, companyA))).status,
    ).toBe(403);
    expect(
      (await request(app).get("/api/v1/tenant/items").set(await headers(userA, inactiveCompany))).status,
    ).toBe(403);
    expect(
      (await request(app).get("/api/v1/tenant/items").set(await headers(userA, deletedCompany))).status,
    ).toBe(403);
    expect(
      (await request(app).get("/api/v1/tenant/items").set(await headers(disabledUser, companyA))).status,
    ).toBe(401);
  });

  it("reads current database roles for member count access and OWNER/ADMIN approvals", async () => {
    const memberHeaders = await headers(userA, companyA);
    const created = await request(app)
      .post("/api/v1/counts")
      .set(memberHeaders)
      .send({ item: `MEMBER-${runId}`, site: "SITE", countedQuantity: 3 });
    expect(created.status).toBe(201);
    expect((await request(app).get("/api/v1/counts").set(memberHeaders)).status).toBe(200);
    expect(
      (
        await request(app)
          .post(`/api/v1/counts/${created.body.id}/approve`)
          .set(memberHeaders)
      ).status,
    ).toBe(403);

    await prisma.companyMembership.update({
      where: { userId_companyId: { userId: userA, companyId: companyA } },
      data: { role: "ADMIN" },
    });
    expect(
      (
        await request(app)
          .post(`/api/v1/counts/${created.body.id}/approve`)
          .set(memberHeaders)
      ).status,
    ).toBe(200);

    await prisma.companyMembership.update({
      where: { userId_companyId: { userId: userA, companyId: companyA } },
      data: { role: "OWNER" },
    });
    const ownerCount = await request(app)
      .post("/api/v1/counts")
      .set(memberHeaders)
      .send({ item: `OWNER-${runId}`, site: "SITE", countedQuantity: 2 });
    expect(ownerCount.status).toBe(201);
    expect(
      (
        await request(app)
          .post(`/api/v1/counts/${ownerCount.body.id}/approve`)
          .set(memberHeaders)
      ).status,
    ).toBe(200);
  });

  it("records the authenticated user, not caller actor fields, in movement audits", async () => {
    const response = await request(app)
      .post("/api/v1/movements")
      .set({ ...(await headers(userA, companyA)), "x-actor": "header-attacker" })
      .send({ item: `ACTOR-${runId}`, site: "SITE", quantity: 1, actor: "body-attacker" });

    expect(response.status).toBe(201);
    expect(response.body.actor).toBe(userA);
  });
});
