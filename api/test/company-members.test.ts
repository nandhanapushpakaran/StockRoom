
import { createHash } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import {
  installAuthLookupMocks,
  tenantHeaders,
} from "./auth-test-helpers";

const app = createApp();
const ownerId = "members-owner";
const adminId = "members-admin";
const memberId = "members-member";
const companyId = "members-company";
const rawToken = "A".repeat(43);

let auth: ReturnType<typeof installAuthLookupMocks>;

beforeEach(() => {
  auth = installAuthLookupMocks();
  auth.setUser(ownerId, { email: "owner@example.com" });
  auth.setUser(adminId, { email: "admin@example.com" });
  auth.setUser(memberId, { email: "member@example.com" });

  vi.spyOn(prisma.companyMembership, "findMany").mockResolvedValue([
    {
      userId: ownerId,
      companyId,
      role: "OWNER",
      createdAt: new Date(),
      user: { email: "owner@example.com" },
    },
  ] as never);

  vi.spyOn(prisma.companyInvitation, "findMany").mockResolvedValue([
    {
      id: "invitation-1",
      email: "new-member@example.com",
      role: "MEMBER",
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    },
  ] as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function headersFor(
  userId = ownerId,
  role: "OWNER" | "ADMIN" | "MEMBER" = "OWNER",
) {
  auth.setMembership(userId, companyId, role);
  return tenantHeaders(userId, companyId);
}

describe("company member management", () => {
  it("allows an owner to list company members", async () => {
    const headers = await headersFor();

    const response = await request(app)
      .get("/api/v1/tenant/members")
      .set(headers);

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].role).toBe("OWNER");
    expect(prisma.companyMembership.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId },
      }),
    );
  });

  it("allows an admin to list pending invitations", async () => {
    const headers = await headersFor(adminId, "ADMIN");

    const response = await request(app)
      .get("/api/v1/tenant/members/invitations")
      .set(headers);

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].email).toBe("new-member@example.com");
    expect(prisma.companyInvitation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          companyId,
          purpose: "MEMBER",
          acceptedAt: null,
          revokedAt: null,
        }),
      }),
    );
  });

  it("denies a regular member access to management endpoints", async () => {
    const headers = await headersFor(memberId, "MEMBER");

    const response = await request(app)
      .get("/api/v1/tenant/members")
      .set(headers);

    expect(response.status).toBe(403);
    expect(prisma.companyMembership.findMany).not.toHaveBeenCalled();
  });

  it("allows an owner to invite a member and returns the raw token once", async () => {
    const createInvitation = vi
      .spyOn(prisma.companyInvitation, "create")
      .mockImplementation((async ({ data, select }) => ({
        id: "created-invitation",
        email: data.email,
        role: data.role,
        purpose: data.purpose,
        expiresAt: data.expiresAt,
        createdAt: new Date(),
      })) as never);

    const headers = await headersFor();

    const response = await request(app)
      .post("/api/v1/tenant/members/invitations")
      .set(headers)
      .send({ email: "  New-Member@Example.com  " });

    expect(response.status).toBe(201);
    expect(response.body.invitation.email).toBe("new-member@example.com");
    expect(response.body.invitation.role).toBe("MEMBER");
    expect(response.body.invitation.purpose).toBe("MEMBER");
    expect(response.body.invitation.token).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const savedData = createInvitation.mock.calls[0][0].data;
    expect(savedData.companyId).toBe(companyId);
    expect(savedData.email).toBe("new-member@example.com");
    expect(savedData.role).toBe("MEMBER");
    expect(savedData.purpose).toBe("MEMBER");
    expect(savedData.tokenHash).toBe(
      createHash("sha256")
        .update(response.body.invitation.token, "utf8")
        .digest("hex"),
    );
    expect(savedData).not.toHaveProperty("token");
  });

  it("rejects an invalid invitation email", async () => {
    vi.spyOn(prisma.companyInvitation, "create");
    const headers = await headersFor();

    const response = await request(app)
      .post("/api/v1/tenant/members/invitations")
      .set(headers)
      .send({ email: "not-an-email" });

    expect(response.status).toBe(400);
    expect(prisma.companyInvitation.create).not.toHaveBeenCalled();
  });

  it("rejects inviting a user who is already a company member", async () => {
    auth.setUser("existing-user", { email: "existing@example.com" });
    auth.setMembership("existing-user", companyId, "MEMBER");
    vi.spyOn(prisma.companyInvitation, "create");

    const headers = await headersFor();

    const response = await request(app)
      .post("/api/v1/tenant/members/invitations")
      .set(headers)
      .send({ email: "existing@example.com" });

    expect(response.status).toBe(409);
    expect(prisma.companyInvitation.create).not.toHaveBeenCalled();
  });

  it("allows an admin to revoke a pending invitation in their company", async () => {
    const update = vi
      .spyOn(prisma.companyInvitation, "updateMany")
      .mockResolvedValue({ count: 1 } as never);

    const headers = await headersFor(adminId, "ADMIN");

    const response = await request(app)
      .delete("/api/v1/tenant/members/invitations/invitation-1")
      .set(headers);

    expect(response.status).toBe(200);
    expect(update).toHaveBeenCalledWith({
      where: {
        id: "invitation-1",
        companyId,
        purpose: "MEMBER",
        acceptedAt: null,
        revokedAt: null,
      },
      data: expect.objectContaining({
        revokedAt: expect.any(Date),
      }),
    });
  });

  it("does not revoke an invitation outside the selected company", async () => {
    vi.spyOn(prisma.companyInvitation, "updateMany").mockResolvedValue({
      count: 0,
    } as never);

    const headers = await headersFor();

    const response = await request(app)
      .delete("/api/v1/tenant/members/invitations/other-company-invitation")
      .set(headers);

    expect(response.status).toBe(404);
  });
});

describe("company member lifecycle management", () => {
  function mockLifecycleTransaction(options: {
    targetRole?: "OWNER" | "ADMIN" | "MEMBER";
    targetUserId?: string;
    deactivatedAt?: Date | null;
    activeOwnerCount?: number;
    targetExists?: boolean;
  } = {}) {
    const target = options.targetExists === false
      ? null
      : {
          userId: options.targetUserId ?? memberId,
          role: options.targetRole ?? "MEMBER",
          createdAt: new Date(),
          deactivatedAt: options.deactivatedAt ?? null,
        };

    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ pg_advisory_xact_lock: null }]),
      companyMembership: {
        findUnique: vi.fn().mockResolvedValue(target),
        count: vi.fn().mockResolvedValue(options.activeOwnerCount ?? 2),
        update: vi.fn().mockImplementation(async ({ data }: any) => ({
          ...target,
          ...data,
        })),
        delete: vi.fn().mockResolvedValue({}),
      },
    };

    vi.spyOn(prisma, "$transaction").mockImplementation(
      (async (callback: (transaction: unknown) => Promise<unknown>) =>
        callback(tx)) as never,
    );

    return tx;
  }

  it("allows an owner to change a member role", async () => {
    const tx = mockLifecycleTransaction();
    const headers = await headersFor();

    const response = await request(app)
      .patch(`/api/v1/tenant/members/${memberId}/role`)
      .set(headers)
      .send({ role: "ADMIN" });

    expect(response.status).toBe(200);
    expect(tx.companyMembership.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_companyId: {
            userId: memberId,
            companyId,
          },
        },
        data: { role: "ADMIN" },
      }),
    );
  });

  it("does not allow an admin to change member roles", async () => {
    mockLifecycleTransaction();
    const headers = await headersFor(adminId, "ADMIN");

    const response = await request(app)
      .patch(`/api/v1/tenant/members/${memberId}/role`)
      .set(headers)
      .send({ role: "ADMIN" });

    expect(response.status).toBe(403);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("prevents demoting the last active owner", async () => {
    const tx = mockLifecycleTransaction({
      targetRole: "OWNER",
      targetUserId: "another-owner",
      activeOwnerCount: 1,
    });
    const headers = await headersFor();

    const response = await request(app)
      .patch("/api/v1/tenant/members/another-owner/role")
      .set(headers)
      .send({ role: "ADMIN" });

    expect(response.status).toBe(409);
    expect(tx.companyMembership.update).not.toHaveBeenCalled();
  });

  it("allows an admin to deactivate a member", async () => {
    const tx = mockLifecycleTransaction();
    const headers = await headersFor(adminId, "ADMIN");

    const response = await request(app)
      .patch(`/api/v1/tenant/members/${memberId}/status`)
      .set(headers)
      .send({ active: false });

    expect(response.status).toBe(200);
    expect(tx.companyMembership.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_companyId: {
            userId: memberId,
            companyId,
          },
        },
        data: { deactivatedAt: expect.any(Date) },
      }),
    );
  });

  it("does not allow an admin to deactivate an admin account", async () => {
    const tx = mockLifecycleTransaction({
      targetRole: "ADMIN",
      targetUserId: "another-admin",
    });
    const headers = await headersFor(adminId, "ADMIN");

    const response = await request(app)
      .patch("/api/v1/tenant/members/another-admin/status")
      .set(headers)
      .send({ active: false });

    expect(response.status).toBe(403);
    expect(tx.companyMembership.update).not.toHaveBeenCalled();
  });

  it("prevents deactivating the last active owner", async () => {
    const tx = mockLifecycleTransaction({
      targetRole: "OWNER",
      targetUserId: "another-owner",
      activeOwnerCount: 1,
    });
    const headers = await headersFor();

    const response = await request(app)
      .patch("/api/v1/tenant/members/another-owner/status")
      .set(headers)
      .send({ active: false });

    expect(response.status).toBe(409);
    expect(tx.companyMembership.update).not.toHaveBeenCalled();
  });

  it("removes a member only from the selected company", async () => {
    const tx = mockLifecycleTransaction();
    const headers = await headersFor();

    const response = await request(app)
      .delete(`/api/v1/tenant/members/${memberId}`)
      .set(headers);

    expect(response.status).toBe(200);
    expect(tx.companyMembership.delete).toHaveBeenCalledWith({
      where: {
        userId_companyId: {
          userId: memberId,
          companyId,
        },
      },
    });
  });

  it("returns not found when the target is not a member of this company", async () => {
    const tx = mockLifecycleTransaction({ targetExists: false });
    const headers = await headersFor();

    const response = await request(app)
      .delete("/api/v1/tenant/members/not-in-this-company")
      .set(headers);

    expect(response.status).toBe(404);
    expect(tx.companyMembership.delete).not.toHaveBeenCalled();
  });

  it("prevents users from managing their own membership", async () => {
    const tx = mockLifecycleTransaction({
      targetUserId: ownerId,
      targetRole: "OWNER",
    });
    const headers = await headersFor();

    const response = await request(app)
      .patch(`/api/v1/tenant/members/${ownerId}/status`)
      .set(headers)
      .send({ active: false });

    expect(response.status).toBe(403);
    expect(tx.companyMembership.update).not.toHaveBeenCalled();
  });
});

describe("member invitation acceptance", () => {
  function acceptanceRequest() {
    const acceptanceApp = createApp();
    acceptanceApp.set("trust proxy", "loopback");

    return request(acceptanceApp)
      .post("/api/v1/invitations/accept-member")
      .set("X-Forwarded-For", "192.0.2.201");
  }

  function mockAcceptanceTransaction(options: {
    email?: string;
    purpose?: "MEMBER" | "INITIAL_OWNER";
    role?: "MEMBER" | "OWNER";
    acceptedAt?: Date | null;
    revokedAt?: Date | null;
    expiresAt?: Date;
    deletedAt?: Date | null;
    activatedAt?: Date | null;
  } = {}) {
    const invitation = {
      id: "member-invitation",
      companyId,
      email: options.email ?? "member@example.com",
      role: options.role ?? "MEMBER",
      purpose: options.purpose ?? "MEMBER",
      expiresAt: options.expiresAt ?? new Date(Date.now() + 60_000),
      acceptedAt: options.acceptedAt ?? null,
      revokedAt: options.revokedAt ?? null,
      company: {
        deletedAt: options.deletedAt ?? null,
        activatedAt: options.activatedAt ?? new Date(),
      },
    };

    const tx = {
      companyInvitation: {
        findUnique: vi.fn().mockResolvedValue(invitation),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: memberId,
          email: "member@example.com",
        }),
      },
      companyMembership: {
        create: vi.fn().mockResolvedValue({
          userId: memberId,
          companyId,
          role: "MEMBER",
        }),
      },
      company: {
        update: vi.fn(),
      },
    };

    vi.spyOn(prisma, "$transaction").mockImplementation(
      (async (callback: (transaction: unknown) => Promise<unknown>) =>
        callback(tx)) as never,
    );

    return tx;
  }

  it("accepts a valid member invitation for the authenticated email", async () => {
    auth.setUser(memberId, { email: "member@example.com" });
    const tx = mockAcceptanceTransaction();
    const headers = await tenantHeaders(memberId, companyId);

    const response = await acceptanceRequest()
      .set("Authorization", headers.Authorization)
      .send({ token: rawToken });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      message: "Invitation accepted",
      companyId,
      role: "MEMBER",
    });
    expect(tx.companyInvitation.updateMany).toHaveBeenCalled();
    expect(tx.companyMembership.create).toHaveBeenCalledWith({
      data: {
        userId: memberId,
        companyId,
        role: "MEMBER",
      },
    });
    expect(tx.company.update).not.toHaveBeenCalled();
  });

  it("rejects a member invitation addressed to another email", async () => {
    auth.setUser(memberId, { email: "member@example.com" });
    const tx = mockAcceptanceTransaction({
      email: "someone-else@example.com",
    });
    const headers = await tenantHeaders(memberId, companyId);

    const response = await acceptanceRequest()
      .set("Authorization", headers.Authorization)
      .send({ token: rawToken });

    expect(response.status).toBe(400);
    expect(tx.companyInvitation.updateMany).not.toHaveBeenCalled();
    expect(tx.companyMembership.create).not.toHaveBeenCalled();
  });

  it("rejects an initial-owner invitation on the member acceptance endpoint", async () => {
    auth.setUser(memberId, { email: "member@example.com" });
    const tx = mockAcceptanceTransaction({
      purpose: "INITIAL_OWNER",
      role: "OWNER",
    });
    const headers = await tenantHeaders(memberId, companyId);

    const response = await acceptanceRequest()
      .set("Authorization", headers.Authorization)
      .send({ token: rawToken });

    expect(response.status).toBe(400);
    expect(tx.companyInvitation.updateMany).not.toHaveBeenCalled();
    expect(tx.companyMembership.create).not.toHaveBeenCalled();
  });

  it("rejects an expired member invitation", async () => {
    auth.setUser(memberId, { email: "member@example.com" });
    const tx = mockAcceptanceTransaction({
      expiresAt: new Date(Date.now() - 60_000),
    });
    const headers = await tenantHeaders(memberId, companyId);

    const response = await acceptanceRequest()
      .set("Authorization", headers.Authorization)
      .send({ token: rawToken });

    expect(response.status).toBe(400);
    expect(tx.companyInvitation.updateMany).not.toHaveBeenCalled();
    expect(tx.companyMembership.create).not.toHaveBeenCalled();
  });
});
