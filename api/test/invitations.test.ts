import { createHash } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { verifyAccessToken } from "../src/modules/auth/jwt.service";
import { verifyPassword } from "../src/modules/auth/password.service";

const rawToken = "A".repeat(43);
const normalizedEmail = "owner@example.com";
const password = "correct horse battery staple";
const signingSecret = "unit-test-jwt-secret-with-32-bytes-minimum";
let requestIp = 0;

function acceptanceRequest() {
  const app = createApp();
  app.set("trust proxy", "loopback");
  requestIp += 1;
  return request(app)
    .post("/api/v1/invitations/accept")
    .set("X-Forwarded-For", `192.0.2.${requestIp}`);
}

function makeInvitation(overrides: Record<string, unknown> = {}) {
  return {
    id: "invitation-1",
    companyId: "company-1",
    email: " OWNER@Example.COM ",
    role: "OWNER",
    purpose: "INITIAL_OWNER",
    expiresAt: new Date(Date.now() + 60_000),
    acceptedAt: null,
    revokedAt: null,
    company: { deletedAt: null },
    ...overrides,
  };
}

function createTransaction(invitation = makeInvitation()) {
  return {
    companyInvitation: {
      findUnique: vi.fn().mockResolvedValue(invitation),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "new-owner" }),
    },
    companyMembership: {
      create: vi.fn().mockResolvedValue({}),
    },
    company: {
      update: vi.fn().mockResolvedValue({
        id: "company-1",
        activatedAt: new Date(),
      }),
    },
  };
}

function mockTransaction(transaction: ReturnType<typeof createTransaction>) {
  vi.spyOn(prisma, "$transaction").mockImplementation(
    (async (callback: (tx: unknown) => Promise<unknown>) =>
      callback(transaction)) as never,
  );
}

describe("invitation acceptance", () => {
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

  it.each([
    ["unknown", null],
    ["expired", makeInvitation({ expiresAt: new Date(Date.now() - 1_000) })],
    ["revoked", makeInvitation({ revokedAt: new Date() })],
    ["already accepted", makeInvitation({ acceptedAt: new Date() })],
    ["wrong purpose", makeInvitation({ purpose: "MEMBER" })],
  ])("rejects an %s invitation with a generic error", async (_label, invitation) => {
    const transaction = createTransaction(invitation ?? undefined);
    if (invitation === null) {
      transaction.companyInvitation.findUnique.mockResolvedValue(null);
    }
    mockTransaction(transaction);

    const response = await acceptanceRequest().send({ token: rawToken, password });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "Invitation is invalid or no longer available" });
    expect(transaction.companyInvitation.updateMany).not.toHaveBeenCalled();
  });

  it.each([["empty", ""], ["short", "A".repeat(42)], ["long", "A".repeat(44)]])(
    "rejects a token with %s length before looking up an invitation",
    async (_label, token) => {
      const transaction = createTransaction();
      mockTransaction(transaction);

      const response = await acceptanceRequest().send({ token, password });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: "A valid 43-character invitation token is required",
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it("creates an owner account, hashes its password, and returns an access token", async () => {
    const transaction = createTransaction();
    mockTransaction(transaction);

    const response = await acceptanceRequest().send({ token: rawToken, password });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ tokenType: "Bearer", expiresIn: 900 });
    expect((await verifyAccessToken(response.body.accessToken)).sub).toBe("new-owner");
    const createUserData = transaction.user.create.mock.calls[0][0].data;
    expect(createUserData.email).toBe(normalizedEmail);
    expect(createUserData.passwordHash).not.toBe(password);
    expect(createUserData.passwordHash).toMatch(/^\$argon2id\$/);
    await expect(verifyPassword(password, createUserData.passwordHash)).resolves.toBe(true);
    expect(transaction.companyMembership.create).toHaveBeenCalledWith({
      data: { userId: "new-owner", companyId: "company-1", role: "OWNER" },
    });
    expect(transaction.companyInvitation.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          tokenHash: createHash("sha256").update(rawToken, "utf8").digest("hex"),
        },
      }),
    );
    expect(JSON.stringify(transaction.companyInvitation.findUnique.mock.calls)).not.toContain(
      rawToken,
    );
    expect(transaction.companyInvitation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: expect.any(Date) },
          purpose: "INITIAL_OWNER",
          role: "OWNER",
        }),
        data: { acceptedAt: expect.any(Date) },
      }),
    );
    expect(transaction.company.update).toHaveBeenCalledWith({
      where: { id: "company-1" },
      data: { activatedAt: expect.any(Date) },
   });
  });

  it("lets a matching authenticated account accept without changing its password", async () => {
    const transaction = createTransaction();
    transaction.user.findUnique.mockResolvedValue({
      id: "existing-owner",
      email: "OWNER@EXAMPLE.COM",
    });
    mockTransaction(transaction);
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "existing-owner",
      email: "owner@example.com",
      passwordHash: "$argon2id$existing-hash",
      platformRole: null,
      disabledAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    const { signAccessToken } = await import("../src/modules/auth/jwt.service");
    const accessToken = await signAccessToken("existing-owner");
    const response = await acceptanceRequest()
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ token: rawToken });

    expect(response.status).toBe(200);
    expect((await verifyAccessToken(response.body.accessToken)).sub).toBe("existing-owner");
    expect(transaction.user.create).not.toHaveBeenCalled();
    expect(transaction.companyMembership.create).toHaveBeenCalledOnce();
  });

  it("rejects an authenticated request that supplies a password", async () => {
    const transaction = createTransaction();
    mockTransaction(transaction);
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "existing-owner",
      email: normalizedEmail,
      passwordHash: "$argon2id$existing-hash",
      platformRole: null,
      disabledAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
    const { signAccessToken } = await import("../src/modules/auth/jwt.service");
    const accessToken = await signAccessToken("existing-owner");

    const response = await acceptanceRequest()
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ token: rawToken, password });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: "Do not provide a password when accepting an invitation while authenticated",
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("rejects an authenticated user whose email does not match the invitation", async () => {
    const transaction = createTransaction();
    mockTransaction(transaction);
    vi.spyOn(prisma.user, "findUnique").mockResolvedValue({
      id: "other-user",
      email: "other@example.com",
      passwordHash: "$argon2id$existing-hash",
      platformRole: null,
      disabledAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);
    const { signAccessToken } = await import("../src/modules/auth/jwt.service");
    const accessToken = await signAccessToken("other-user");

    const response = await acceptanceRequest()
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ token: rawToken });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "Invitation is invalid or no longer available" });
    expect(transaction.companyInvitation.updateMany).not.toHaveBeenCalled();
    expect(transaction.companyMembership.create).not.toHaveBeenCalled();
  });

  it("requires login when the invitation email already belongs to an account", async () => {
    const transaction = createTransaction();
    transaction.user.findUnique.mockResolvedValue({ id: "existing-owner" });
    mockTransaction(transaction);

    const response = await acceptanceRequest().send({ token: rawToken });

    expect(response.status).toBe(401);
    expect(response.body.error).toMatch(/log in/i);
    expect(transaction.companyInvitation.updateMany).not.toHaveBeenCalled();
  });

  it("rejects invitations for deleted companies without claiming them", async () => {
    const transaction = createTransaction(
      makeInvitation({ company: { deletedAt: new Date() } }),
    );
    mockTransaction(transaction);

    const response = await acceptanceRequest().send({ token: rawToken, password });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "Invitation is invalid or no longer available" });
    expect(transaction.companyInvitation.updateMany).not.toHaveBeenCalled();
  });

  it("allows only one of two concurrent requests to claim the invitation", async () => {
    const transaction = createTransaction();
    transaction.companyInvitation.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    mockTransaction(transaction);

    const sendAcceptance = () =>
      acceptanceRequest().send({ token: rawToken, password });
    const responses = await Promise.all([sendAcceptance(), sendAcceptance()]);

    expect(responses.map(({ status }) => status).sort()).toEqual([200, 400]);
    expect(transaction.user.create).toHaveBeenCalledOnce();
    expect(transaction.companyMembership.create).toHaveBeenCalledOnce();
  });

  it("rolls back the invitation claim when membership creation fails", async () => {
    const transaction = createTransaction();
    transaction.companyMembership.create.mockRejectedValue(new Error("membership failed"));
    let claimed = false;
    let committed = false;
    transaction.companyInvitation.updateMany.mockImplementation(async () => {
      claimed = true;
      return { count: 1 };
    });
    vi.spyOn(prisma, "$transaction").mockImplementation(
      (async (callback: (tx: unknown) => Promise<unknown>) => {
        try {
          const result = await callback(transaction);
          committed = claimed;
          return result;
        } catch (error) {
          claimed = false;
          throw error;
        }
      }) as never,
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await acceptanceRequest().send({ token: rawToken, password });

    expect(response.status).toBe(500);
    expect(claimed).toBe(false);
    expect(committed).toBe(false);
  });
});
