import { createHash, randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signAccessToken } from "../src/modules/auth/jwt.service";

const databaseUrl = process.env.COMPANY_PROVISIONING_TEST_DATABASE_URL;
const expectedDatabaseName = "stockroom_company_provisioning_test";
const runId = randomUUID();
const adminId = `company-provisioning-admin-${runId}`;
const userId = `company-provisioning-user-${runId}`;
const codePrefix = `CP-${runId.slice(0, 8).toUpperCase()}`;
const postgresSuite = describe.skipIf(!databaseUrl);

postgresSuite("platform company provisioning PostgreSQL integration", () => {
  let prisma: typeof import("../src/lib/prisma").prisma;
  let app: Express;
  let databaseVerified = false;

  async function headers(user: string) {
    return { Authorization: `Bearer ${await signAccessToken(user)}` };
  }

  beforeAll(async () => {
    if (!databaseUrl) return;

    const parsedUrl = new URL(databaseUrl);
    if (decodeURIComponent(parsedUrl.pathname.slice(1)) !== expectedDatabaseName) {
      throw new Error(
        `COMPANY_PROVISIONING_TEST_DATABASE_URL must target the dedicated ${expectedDatabaseName} database`,
      );
    }

    process.env.DATABASE_URL = databaseUrl;
    process.env.JWT_SECRET = "company-provisioning-postgres-secret-at-least-32-bytes";
    prisma = (await import("../src/lib/prisma")).prisma;
    const databaseRows = await prisma.$queryRaw<Array<{ database_name: string }>>`
      SELECT current_database() AS database_name
    `;
    if (databaseRows[0]?.database_name !== expectedDatabaseName) {
      throw new Error("Connected database name did not match the dedicated provisioning test database");
    }
    databaseVerified = true;

    await prisma.user.createMany({
      data: [
        {
          id: adminId,
          email: `${adminId}@example.test`,
          passwordHash: "unused-test-hash",
          platformRole: "PLATFORM_ADMIN",
        },
        {
          id: userId,
          email: `${userId}@example.test`,
          passwordHash: "unused-test-hash",
        },
      ],
    });
    app = (await import("../src/app")).createApp();
  });

  afterAll(async () => {
    if (!prisma) return;

    try {
      if (!databaseVerified) return;

      const testCompanies = await prisma.company.findMany({
        where: { code: { startsWith: `${codePrefix}-` } },
        select: { id: true },
      });
      const testCompanyIds = testCompanies.map(({ id }) => id);
      await prisma.companyInvitation.deleteMany({
        where: { companyId: { in: testCompanyIds } },
      });
      await prisma.company.deleteMany({
        where: { id: { in: testCompanyIds } },
      });
      await prisma.user.deleteMany({ where: { id: { in: [adminId, userId] } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it("provisions company data atomically, returns the token once, and relies on the owner uniqueness index", async () => {
    const response = await request(app)
      .post("/api/v1/platform/companies")
      .set(await headers(adminId))
      .send({
        name: " PostgreSQL   Provisioned Company ",
        code: `${codePrefix}-01`,
        ownerEmail: "  OWNER@EXAMPLE.TEST ",
      });

    expect(response.status).toBe(201);
    expect(response.body.company).toMatchObject({
      name: "PostgreSQL Provisioned Company",
      code: `${codePrefix}-01`,
      activatedAt: null,
      deletedAt: null,
    });
    expect(response.body.invitation).toMatchObject({
      email: "owner@example.test",
      purpose: "INITIAL_OWNER",
      role: "OWNER",
    });
    expect(response.body).not.toHaveProperty("passwordHash");
    expect(response.body.invitation).not.toHaveProperty("tokenHash");

    const companyId = response.body.company.id as string;
    const returnedToken = response.body.invitation.token as string;
    const savedInvitation = await prisma.companyInvitation.findUniqueOrThrow({
      where: { id: response.body.invitation.id },
    });
    expect(savedInvitation.tokenHash).toBe(
      createHash("sha256").update(returnedToken, "utf8").digest("hex"),
    );
    expect(Object.values(savedInvitation)).not.toContain(returnedToken);
    expect(savedInvitation.tokenHash).toMatch(/^[a-f0-9]{64}$/);

    // The initial-owner uniqueness index is company-scoped; the endpoint always creates a new company.
    await expect(
      prisma.companyInvitation.create({
        data: {
          companyId,
          tokenHash: randomUUID(),
          email: "another-owner@example.test",
          role: "OWNER",
          purpose: "INITIAL_OWNER",
          expiresAt: new Date(Date.now() + 60 * 60 * 1000),
        },
      }),
    ).rejects.toMatchObject({ code: "P2002" });
  });

  it("returns 409 on a duplicate company code and rolls back the second invitation attempt", async () => {
    const companyCode = `${codePrefix}-02`;
    const firstOwnerEmail = `first-${runId}@example.test`;
    const secondOwnerEmail = `second-${runId}@example.test`;
    const original = await request(app)
      .post("/api/v1/platform/companies")
      .set(await headers(adminId))
      .send({
        name: "Duplicate Code Company",
        code: companyCode,
        ownerEmail: firstOwnerEmail,
      });
    expect(original.status).toBe(201);
    const companyCountBeforeDuplicate = await prisma.company.count({
      where: { code: companyCode },
    });

    const duplicate = await request(app)
      .post("/api/v1/platform/companies")
      .set(await headers(adminId))
      .send({
        name: "Another Company",
        code: companyCode,
        ownerEmail: secondOwnerEmail,
      });

    expect(duplicate.status).toBe(409);
    expect(
      await prisma.company.count({ where: { code: companyCode } }),
    ).toBe(companyCountBeforeDuplicate);
    expect(
      await prisma.companyInvitation.count({
        where: { email: secondOwnerEmail },
      }),
    ).toBe(0);
    expect(
      await prisma.companyInvitation.count({
        where: { company: { code: companyCode } },
      }),
    ).toBe(1);
  });
});
