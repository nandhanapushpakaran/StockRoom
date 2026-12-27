import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Express } from "express";

const testDatabaseUrl = process.env.AUTH_TEST_DATABASE_URL;
const expectedDatabaseName = "stockroom_auth_primitives_test";
const testEmailPrefix = "stage2-auth-test+";
const configuredSecret = "postgres-test-bootstrap-secret-with-at-least-32-bytes";

const authSuite = describe.skipIf(!testDatabaseUrl);

authSuite("authentication bootstrap PostgreSQL integration", () => {
  let appFactory: () => Express;
  let prisma: typeof import("../src/lib/prisma").prisma;

  beforeAll(async () => {
    if (!testDatabaseUrl) {
      return;
    }

    const parsedUrl = new URL(testDatabaseUrl);
    if (decodeURIComponent(parsedUrl.pathname.slice(1)) !== expectedDatabaseName) {
      throw new Error(
        `AUTH_TEST_DATABASE_URL must target the dedicated ${expectedDatabaseName} database`,
      );
    }

    process.env.DATABASE_URL = testDatabaseUrl;
    process.env.BOOTSTRAP_ADMIN_SECRET = configuredSecret;
    process.env.JWT_SECRET = "postgres-integration-jwt-secret-at-least-32-bytes";

    ({ prisma } = await import("../src/lib/prisma"));
    const databases = await prisma.$queryRaw<Array<{ database_name: string }>>`
      SELECT current_database() AS database_name
    `;
    if (databases[0]?.database_name !== expectedDatabaseName) {
      throw new Error("Connected database name did not match the dedicated test database");
    }

    await prisma.user.deleteMany({
      where: { email: { startsWith: testEmailPrefix } },
    });
    const unrelatedAdmins = await prisma.user.count({
      where: {
        platformRole: "PLATFORM_ADMIN",
        NOT: { email: { startsWith: testEmailPrefix } },
      },
    });
    if (unrelatedAdmins > 0) {
      throw new Error("Dedicated auth test database contains a non-test platform administrator");
    }

    const appModule = await import("../src/app");
    appFactory = appModule.createApp;
  });

  afterEach(async () => {
    if (!prisma) {
      return;
    }
    await prisma.user.deleteMany({
      where: { email: { startsWith: testEmailPrefix } },
    });
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
  });

  it("creates the first platform administrator with a valid bootstrap secret", async () => {
    const response = await request(appFactory())
      .post("/api/v1/auth/bootstrap-admin")
      .set("x-bootstrap-admin-secret", configuredSecret)
      .send({
        email: `  ${testEmailPrefix}ADMIN@Example.com `,
        password: "correct horse battery staple",
      });

    expect(response.status).toBe(201);
    expect(response.body.user).toMatchObject({
      email: `${testEmailPrefix}admin@example.com`,
      platformRole: "PLATFORM_ADMIN",
    });
    expect(response.body.user).not.toHaveProperty("passwordHash");
  });

  it("rejects an invalid bootstrap secret", async () => {
    const response = await request(appFactory())
      .post("/api/v1/auth/bootstrap-admin")
      .set("x-bootstrap-admin-secret", "invalid-secret")
      .send({ email: "admin@example.com", password: "correct horse battery staple" });

    expect(response.status).toBe(401);
  });

  it("fails closed when the bootstrap secret is not configured", async () => {
    const previousSecret = process.env.BOOTSTRAP_ADMIN_SECRET;
    delete process.env.BOOTSTRAP_ADMIN_SECRET;
    try {
      const response = await request(appFactory())
        .post("/api/v1/auth/bootstrap-admin")
        .set("x-bootstrap-admin-secret", configuredSecret)
        .send({ email: "admin@example.com", password: "correct horse battery staple" });

      expect(response.status).toBe(503);
    } finally {
      if (previousSecret === undefined) {
        delete process.env.BOOTSTRAP_ADMIN_SECRET;
      } else {
        process.env.BOOTSTRAP_ADMIN_SECRET = previousSecret;
      }
    }
  });

  it("fails closed when the configured bootstrap secret is too short", async () => {
    const previousSecret = process.env.BOOTSTRAP_ADMIN_SECRET;
    process.env.BOOTSTRAP_ADMIN_SECRET = "too-short";
    try {
      const response = await request(appFactory())
        .post("/api/v1/auth/bootstrap-admin")
        .set("x-bootstrap-admin-secret", configuredSecret)
        .send({ email: "admin@example.com", password: "correct horse battery staple" });

      expect(response.status).toBe(503);
    } finally {
      if (previousSecret === undefined) {
        delete process.env.BOOTSTRAP_ADMIN_SECRET;
      } else {
        process.env.BOOTSTRAP_ADMIN_SECRET = previousSecret;
      }
    }
  });

  it("rejects a second administrator after one exists", async () => {
    await prisma.user.create({
      data: {
        email: `${testEmailPrefix}existing@example.com`,
        passwordHash: "existing-password-hash",
        platformRole: "PLATFORM_ADMIN",
      },
    });

    const response = await request(appFactory())
      .post("/api/v1/auth/bootstrap-admin")
      .set("x-bootstrap-admin-secret", configuredSecret)
      .send({ email: "next@example.com", password: "correct horse battery staple" });

    expect(response.status).toBe(409);
  });

  it("allows exactly one winner for concurrent bootstrap requests", async () => {
    const bootstrapApp = appFactory();
    const attempt = (index: number) =>
      request(bootstrapApp)
        .post("/api/v1/auth/bootstrap-admin")
        .set("x-bootstrap-admin-secret", configuredSecret)
        .send({
          email: `${testEmailPrefix}${index}@example.com`,
          password: "correct horse battery staple",
        });

    const responses = await Promise.all([0, 1, 2, 3, 4].map(attempt));

    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(4);
    expect(
      await prisma.user.count({
        where: {
          email: { startsWith: testEmailPrefix },
          platformRole: "PLATFORM_ADMIN",
        },
      }),
    ).toBe(1);
  });
});
