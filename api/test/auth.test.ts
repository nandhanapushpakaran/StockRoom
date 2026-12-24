import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { requireAuthenticatedUser } from "../src/modules/auth/auth.middleware";
import { signAccessToken, verifyAccessToken } from "../src/modules/auth/jwt.service";
import {
  hashPassword,
  isPasswordLengthValid,
  verifyPassword,
} from "../src/modules/auth/password.service";
import { prisma } from "../src/lib/prisma";

const signingSecret = "unit-test-jwt-secret-with-32-bytes-minimum";
const password = "correct horse battery staple";

function makeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: "user-1",
    email: "person@example.com",
    passwordHash: "$argon2id$unit-test-hash",
    platformRole: null,
    disabledAt: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    ...overrides,
  };
}

describe("authentication API", () => {
  const originalSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    process.env.JWT_SECRET = signingSecret;
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
    vi.restoreAllMocks();
  });

  it("logs in with a normalized email and returns only a short-lived access token", async () => {
    const storedHash = await hashPassword(password);
    const findUnique = vi.spyOn(prisma.user, "findUnique").mockResolvedValue(
      makeUser({ passwordHash: storedHash }) as never,
    );

    const response = await request(createApp())
      .post("/api/v1/auth/login")
      .send({ email: "  PERSON@Example.COM  ", password });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ tokenType: "Bearer", expiresIn: 900 });
    expect(typeof response.body.accessToken).toBe("string");
    expect(response.body).not.toHaveProperty("passwordHash");
    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { email: "person@example.com" } }),
    );
    expect((await verifyAccessToken(response.body.accessToken)).sub).toBe("user-1");
  });

  it("rejects an incorrect password with the generic credential error", async () => {
    const storedHash = await hashPassword(password);
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue(
      makeUser({ passwordHash: storedHash }) as never,
    );

    const response = await request(createApp())
      .post("/api/v1/auth/login")
      .send({ email: "person@example.com", password: "incorrect password value" });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Invalid email or password" });
  });

  it("rejects an unknown account with the same generic credential error", async () => {
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue(null);

    const response = await request(createApp())
      .post("/api/v1/auth/login")
      .send({ email: "unknown@example.com", password });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Invalid email or password" });
  });

  it("rejects a disabled account with the generic credential error", async () => {
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue(
      makeUser({ disabledAt: new Date() }) as never,
    );

    const response = await request(createApp())
      .post("/api/v1/auth/login")
      .send({ email: "person@example.com", password });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: "Invalid email or password" });
  });

  it.each([
    [{ email: "person@example.com" }],
    [{ email: "not-an-email", password }],
    [{ email: "person@example.com", password: "short" }],
    [null],
  ])("rejects missing or malformed credentials", async (body) => {
    const response = await request(createApp()).post("/api/v1/auth/login").send(body);

    expect(response.status).toBe(400);
  });
});

describe("bootstrap administrator endpoint", () => {
  const strongBootstrapSecret = "unit-test-bootstrap-secret-with-at-least-32-bytes";
  const originalBootstrapSecret = process.env.BOOTSTRAP_ADMIN_SECRET;

  beforeEach(() => {
    process.env.BOOTSTRAP_ADMIN_SECRET = strongBootstrapSecret;
  });

  afterEach(() => {
    if (originalBootstrapSecret === undefined) {
      delete process.env.BOOTSTRAP_ADMIN_SECRET;
    } else {
      process.env.BOOTSTRAP_ADMIN_SECRET = originalBootstrapSecret;
    }
    vi.restoreAllMocks();
  });

  function mockAvailableBootstrap() {
    const transaction = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      user: {
        findFirst: vi.fn().mockResolvedValue(null),
        findUnique: vi.fn().mockResolvedValue(null),
        create: vi.fn().mockResolvedValue({
          id: "admin-1",
          email: "admin@example.com",
          platformRole: "PLATFORM_ADMIN",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        }),
      },
    };
    vi.spyOn(prisma, "$transaction").mockImplementation(
      (async (callback: (tx: typeof prisma) => Promise<unknown>) =>
        callback(transaction as never)) as never,
    );
    return transaction;
  }

  it.each([
    ["missing", undefined],
    ["too short", "short-secret"],
  ])("returns 503 when the configured bootstrap secret is %s", async (_label, secret) => {
    if (secret === undefined) {
      delete process.env.BOOTSTRAP_ADMIN_SECRET;
    } else {
      process.env.BOOTSTRAP_ADMIN_SECRET = secret;
    }

    const response = await request(createApp())
      .post("/api/v1/auth/bootstrap-admin")
      .set("x-bootstrap-admin-secret", strongBootstrapSecret)
      .send({ email: "admin@example.com", password });

    expect(response.status).toBe(503);
  });

  it("rejects an invalid supplied secret", async () => {
    const transaction = mockAvailableBootstrap();

    const response = await request(createApp())
      .post("/api/v1/auth/bootstrap-admin")
      .set("x-bootstrap-admin-secret", "incorrect-bootstrap-secret")
      .send({ email: "admin@example.com", password });

    expect(response.status).toBe(401);
    expect(transaction.user.create).not.toHaveBeenCalled();
  });

  it("creates an administrator with a valid sufficiently strong secret", async () => {
    const transaction = mockAvailableBootstrap();

    const response = await request(createApp())
      .post("/api/v1/auth/bootstrap-admin")
      .set("x-bootstrap-admin-secret", strongBootstrapSecret)
      .send({ email: "admin@example.com", password });

    expect(response.status).toBe(201);
    expect(response.body.user).toMatchObject({
      id: "admin-1",
      email: "admin@example.com",
      platformRole: "PLATFORM_ADMIN",
    });
    expect(response.body.user).not.toHaveProperty("passwordHash");
    expect(transaction.user.create).toHaveBeenCalledOnce();
  });
});

describe("password service", () => {
  it("enforces the supported password length and safely rejects malformed hashes", async () => {
    expect(isPasswordLengthValid("a".repeat(11))).toBe(false);
    expect(isPasswordLengthValid("a".repeat(12))).toBe(true);
    expect(isPasswordLengthValid("a".repeat(128))).toBe(true);
    expect(isPasswordLengthValid("a".repeat(129))).toBe(false);
    await expect(hashPassword("too-short")).rejects.toThrow(/length/);
    await expect(verifyPassword(password, "not-an-argon2-hash")).resolves.toBe(false);
  });
});

describe("JWT service", () => {
  const originalSecret = process.env.JWT_SECRET;
  const testSecret = "unit-test-jwt-secret-with-32-bytes-minimum";

  beforeEach(() => {
    process.env.JWT_SECRET = testSecret;
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
  });

  it("signs and verifies a valid token with required identity and timing claims", async () => {
    const token = await signAccessToken("user-123");
    const payload = await verifyAccessToken(token);

    expect(payload).toMatchObject({
      sub: "user-123",
      iss: "stockroom-api",
      aud: "stockroom-client",
    });
    expect(typeof payload.iat).toBe("number");
    expect(typeof payload.exp).toBe("number");
    expect(typeof payload.jti).toBe("string");
    expect(payload).not.toHaveProperty("platformRole");
  });

  it("rejects a forged token", async () => {
    const token = await signAccessToken("user-123");
    const [header, payload, signature] = token.split(".");
    const forged = `${header}.${payload}.${signature[0] === "a" ? "b" : "a"}${signature.slice(1)}`;

    await expect(verifyAccessToken(forged)).rejects.toThrow();
  });

  it("rejects a malformed token", async () => {
    await expect(verifyAccessToken("not-a-jwt")).rejects.toThrow();
  });

  it("rejects an expired token", async () => {
    const { SignJWT } = await import("jose");
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("stockroom-api")
      .setAudience("stockroom-client")
      .setSubject("user-123")
      .setIssuedAt(Math.floor(Date.now() / 1000) - 60)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 1)
      .setJti("expired-token")
      .sign(Buffer.from(testSecret));

    await expect(verifyAccessToken(token)).rejects.toThrow();
  });

  it.each([
    ["wrong issuer", { issuer: "other-api", audience: "stockroom-client" }],
    ["wrong audience", { issuer: "stockroom-api", audience: "other-client" }],
  ])("rejects a token with %s", async (_label, claims) => {
    const { SignJWT } = await import("jose");
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(claims.issuer)
      .setAudience(claims.audience)
      .setSubject("user-123")
      .setIssuedAt()
      .setExpirationTime("15m")
      .setJti("wrong-claim-token")
      .sign(Buffer.from(testSecret));

    await expect(verifyAccessToken(token)).rejects.toThrow();
  });

  it("rejects tokens signed with an algorithm other than HS256", async () => {
    const { SignJWT } = await import("jose");
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS384" })
      .setIssuer("stockroom-api")
      .setAudience("stockroom-client")
      .setSubject("user-123")
      .setIssuedAt()
      .setExpirationTime("15m")
      .setJti("wrong-algorithm-token")
      .sign(Buffer.from(testSecret));

    await expect(verifyAccessToken(token)).rejects.toThrow();
  });

  it("fails closed when JWT configuration is missing or too short", async () => {
    delete process.env.JWT_SECRET;
    await expect(signAccessToken("user-123")).rejects.toThrow(/32 bytes/);

    process.env.JWT_SECRET = "too-short";
    await expect(signAccessToken("user-123")).rejects.toThrow(/32 bytes/);
  });
});

describe("authentication middleware", () => {
  const originalSecret = process.env.JWT_SECRET;

  beforeEach(() => {
    process.env.JWT_SECRET = signingSecret;
  });

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
    vi.restoreAllMocks();
  });

  it("loads the current user role and rejects disabled or nonexistent users", async () => {
    const app = express();
    app.get("/protected", requireAuthenticatedUser, (req, res) => {
      res.json({ user: req.authenticatedUser });
    });
    const token = await signAccessToken("user-1");
    const findUnique = vi.spyOn(prisma.user, "findUnique");

    findUnique.mockResolvedValue(
      makeUser({ platformRole: "PLATFORM_ADMIN" }) as never,
    );
    const accepted = await request(app).get("/protected").set("Authorization", `Bearer ${token}`);
    expect(accepted.status).toBe(200);
    expect(accepted.body.user).toEqual({
      id: "user-1",
      email: "person@example.com",
      platformRole: "PLATFORM_ADMIN",
    });

    findUnique.mockResolvedValue(makeUser({ disabledAt: new Date() }) as never);
    expect((await request(app).get("/protected").set("Authorization", `Bearer ${token}`)).status)
      .toBe(401);

    findUnique.mockResolvedValue(null);
    expect((await request(app).get("/protected").set("Authorization", `Bearer ${token}`)).status)
      .toBe(401);
  });
});
