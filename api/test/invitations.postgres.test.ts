import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { verifyAccessToken } from "../src/modules/auth/jwt.service";

const databaseUrl = process.env.INVITATIONS_TEST_DATABASE_URL;
const expectedDatabaseName = "stockroom_invitations_test";
const runId = randomUUID();
const emailPrefix = `invitation-${runId}@example.test`;
const companyCodePrefix = `INV-${runId.slice(0, 8).toUpperCase()}`;
const postgresSuite = describe.skipIf(!databaseUrl);

postgresSuite("invitation acceptance PostgreSQL integration", () => {
  let prisma: typeof import("../src/lib/prisma").prisma;
  let app: Express;
  let databaseVerified = false;

  const companyIds: string[] = [];
  const testEmails: string[] = [];

  async function createInitialOwnerInvitation(label: string) {
    const email = `${label}+${emailPrefix}`;
    testEmails.push(email);

    const company = await prisma.company.create({
      data: {
        name: `Invitation Test ${label}`,
        code: `${companyCodePrefix}-${label.toUpperCase()}`,
      },
      select: { id: true },
    });

    companyIds.push(company.id);

    const token = randomBytes(32).toString("base64url");

    const invitation = await prisma.companyInvitation.create({
      data: {
        companyId: company.id,
        tokenHash: createHash("sha256")
          .update(token, "utf8")
          .digest("hex"),
        email,
        role: "OWNER",
        purpose: "INITIAL_OWNER",
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
      select: { id: true },
    });

    return {
      companyId: company.id,
      email,
      invitationId: invitation.id,
      token,
    };
  }

  beforeAll(async () => {
    if (!databaseUrl) return;

    const parsedUrl = new URL(databaseUrl);

    if (
      decodeURIComponent(parsedUrl.pathname.slice(1)) !==
      expectedDatabaseName
    ) {
      throw new Error(
        `INVITATIONS_TEST_DATABASE_URL must target the dedicated ${expectedDatabaseName} database`,
      );
    }

    process.env.DATABASE_URL = databaseUrl;
    process.env.JWT_SECRET =
      "invitation-postgres-test-secret-at-least-32-bytes";

    prisma = (await import("../src/lib/prisma")).prisma;

    const databaseRows = await prisma.$queryRaw<
      Array<{ database_name: string }>
    >`
      SELECT current_database() AS database_name
    `;

    if (databaseRows[0]?.database_name !== expectedDatabaseName) {
      throw new Error(
        "Connected database name did not match the dedicated invitation test database",
      );
    }

    databaseVerified = true;

    // Force membership creation to fail only for the rollback test company.
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION public.reject_invitation_rollback_membership()
      RETURNS trigger
      LANGUAGE plpgsql
      AS $$
      BEGIN
        IF EXISTS (
          SELECT 1
          FROM "Company"
          WHERE id = NEW."companyId"
            AND code LIKE 'INV-%-ROLLBACK'
        ) THEN
          RAISE EXCEPTION 'Forced invitation membership creation failure';
        END IF;

        RETURN NEW;
      END;
      $$;
    `);

    await prisma.$executeRawUnsafe(`
      DROP TRIGGER IF EXISTS reject_invitation_rollback_membership
      ON "CompanyMembership";
    `);

    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER reject_invitation_rollback_membership
      BEFORE INSERT ON "CompanyMembership"
      FOR EACH ROW
      EXECUTE FUNCTION public.reject_invitation_rollback_membership();
    `);

    app = (await import("../src/app")).createApp();
  });

  afterEach(async () => {
    if (!prisma || !databaseVerified) return;

    if (companyIds.length > 0) {
      await prisma.companyMembership.deleteMany({
        where: { companyId: { in: companyIds } },
      });

      await prisma.companyInvitation.deleteMany({
        where: { companyId: { in: companyIds } },
      });
    }

    if (testEmails.length > 0) {
      await prisma.user.deleteMany({
        where: { email: { in: testEmails } },
      });
    }

    if (companyIds.length > 0) {
      await prisma.company.deleteMany({
        where: { id: { in: companyIds } },
      });
    }

    companyIds.length = 0;
    testEmails.length = 0;
  });

  afterAll(async () => {
    if (prisma && databaseVerified) {
      await prisma.$executeRawUnsafe(`
        DROP TRIGGER IF EXISTS reject_invitation_rollback_membership
        ON "CompanyMembership";
      `);

      await prisma.$executeRawUnsafe(`
        DROP FUNCTION IF EXISTS public.reject_invitation_rollback_membership();
      `);
    }

    if (prisma) {
      await prisma.$disconnect();
    }
  });

  it("accepts an initial-owner invitation and creates an OWNER account and membership", async () => {
    const { companyId, email, invitationId, token } =
      await createInitialOwnerInvitation("success");

    const response = await request(app)
      .post("/api/v1/invitations/accept")
      .send({
        token,
        password: "correct horse battery staple",
      });

    expect(response.status).toBe(200);

    expect(response.body).toMatchObject({
      tokenType: "Bearer",
      expiresIn: 900,
    });

    const [user, invitation, memberships, company] = await Promise.all([
      prisma.user.findUnique({ where: { email } }),
      prisma.companyInvitation.findUniqueOrThrow({
        where: { id: invitationId },
      }),
      prisma.companyMembership.findMany({
        where: { companyId },
      }),
      prisma.company.findUniqueOrThrow({
        where: { id: companyId },
      }),
    ]);

    expect(user).not.toBeNull();

    expect(
      (await verifyAccessToken(response.body.accessToken)).sub,
    ).toBe(user?.id);

    expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
    expect(invitation.acceptedAt).not.toBeNull();
    expect(memberships).toHaveLength(1);

    expect(memberships[0]).toMatchObject({
      userId: user?.id,
      role: "OWNER",
    });

    expect(company.activatedAt).not.toBeNull();
  });

  it("allows exactly one of two concurrent requests to accept the same invitation", async () => {
    const { companyId, token } =
      await createInitialOwnerInvitation("concurrent");

    const attempt = () =>
      request(app)
        .post("/api/v1/invitations/accept")
        .send({
          token,
          password: "correct horse battery staple",
        });

    const responses = await Promise.all([
      attempt(),
      attempt(),
    ]);

    expect(
      responses.filter(({ status }) => status === 200),
    ).toHaveLength(1);

    expect(
      responses.filter(({ status }) => status === 400),
    ).toHaveLength(1);

    expect(
      await prisma.companyMembership.count({
        where: {
          companyId,
          role: "OWNER",
        },
      }),
    ).toBe(1);
  });

  it("rolls back the invitation claim and user creation when membership creation fails", async () => {
    const { companyId, email, invitationId, token } =
       await createInitialOwnerInvitation("rollback");

    const errorLog = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    let response: { status: number } | undefined;

    try {
      response = await request(app)
        .post("/api/v1/invitations/accept")
        .send({
          token,
          password: "correct horse battery staple",
        });
    } finally {
      errorLog.mockRestore();
    }

    expect(response?.status).toBe(500);

    const [invitation, user, company] = await Promise.all([
      prisma.companyInvitation.findUniqueOrThrow({
         where: { id: invitationId },
      }),
      prisma.user.findUnique({
         where: { email },
      }),
      prisma.company.findUniqueOrThrow({
         where: { id: companyId },
      }),
   ]);

    expect(invitation.acceptedAt).toBeNull();
    expect(user).toBeNull();
    expect(company.activatedAt).toBeNull();
  });
});