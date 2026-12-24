import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { installAuthLookupMocks, tenantHeaders } from "./auth-test-helpers";

const adminId = "platform-company-admin";
const regularUserId = "platform-company-user";
const validInput = {
  name: "  Example   Company ",
  code: " ex-company ",
  ownerEmail: " Owner@Example.COM ",
};

describe("platform company provisioning", () => {
  let auth: ReturnType<typeof installAuthLookupMocks>;
  let transaction: {
    company: { create: ReturnType<typeof vi.fn> };
    companyInvitation: { create: ReturnType<typeof vi.fn> };
  };

  beforeEach(() => {
    auth = installAuthLookupMocks();
    auth.setUser(adminId, { platformRole: "PLATFORM_ADMIN" });
    auth.setUser(regularUserId);

    transaction = {
      company: {
        create: vi.fn().mockResolvedValue({
          id: "created-company",
          name: "Example Company",
          code: "EX-COMPANY",
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
          activatedAt: null,
          deletedAt: null,
        }),
      },
      companyInvitation: {
        create: vi.fn().mockImplementation(async ({ data }) => ({
          id: "created-invitation",
          email: data.email,
          role: data.role,
          purpose: data.purpose,
          expiresAt: data.expiresAt,
        })),
      },
    };
    vi.spyOn(prisma, "$transaction").mockImplementation(
      (async (callback: (tx: unknown) => Promise<unknown>) => {
        return callback(transaction);
      }) as never,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function adminHeaders() {
    return tenantHeaders(adminId, "unused-company");
  }

  it("rejects unauthenticated requests", async () => {
    const response = await request(createApp())
      .post("/api/v1/platform/companies")
      .send(validInput);

    expect(response.status).toBe(401);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("forbids authenticated users without the platform administrator role", async () => {
    const headers = await tenantHeaders(regularUserId, "unused-company");
    const response = await request(createApp())
      .post("/api/v1/platform/companies")
      .set(headers)
      .send(validInput);

    expect(response.status).toBe(403);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("creates an inactive company and an initial-owner invitation without exposing stored secrets", async () => {
    const response = await request(createApp())
      .post("/api/v1/platform/companies")
      .set(await adminHeaders())
      .send(validInput);

    expect(response.status).toBe(201);
    expect(response.body.company).toMatchObject({
      id: "created-company",
      name: "Example Company",
      code: "EX-COMPANY",
      activatedAt: null,
      deletedAt: null,
    });
    expect(response.body.invitation).toMatchObject({
      email: "owner@example.com",
      role: "OWNER",
      purpose: "INITIAL_OWNER",
    });
    expect(Date.parse(response.body.invitation.expiresAt)).toBeGreaterThan(Date.now());
    expect(Date.parse(response.body.invitation.expiresAt) - Date.now()).toBeLessThanOrEqual(
      72 * 60 * 60 * 1000,
    );

    const rawToken = response.body.invitation.token;
    expect(typeof rawToken).toBe("string");
    expect(rawToken.length).toBeGreaterThanOrEqual(40);
    const createInvitationData = transaction.companyInvitation.create.mock.calls[0][0].data;
    expect(createInvitationData.tokenHash).toBe(createHash("sha256").update(rawToken).digest("hex"));
    expect(createInvitationData.tokenHash).not.toBe(rawToken);
    expect(transaction.company.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: "Example Company",
          code: "EX-COMPANY",
          activatedAt: null,
          deletedAt: null,
        }),
      }),
    );
    expect(JSON.stringify(response.body)).not.toContain("tokenHash");
    expect(JSON.stringify(response.body)).not.toContain("passwordHash");
  });

  it("returns 409 when a unique company or invitation constraint conflicts", async () => {
    transaction.company.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("duplicate", {
        code: "P2002",
        clientVersion: "test",
      }),
    );

    const response = await request(createApp())
      .post("/api/v1/platform/companies")
      .set(await adminHeaders())
      .send(validInput);

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: "Company or outstanding invitation conflict" });
  });

  it("returns 409 when the database rejects a second outstanding invitation", async () => {
    transaction.companyInvitation.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("duplicate invitation", {
        code: "P2002",
        clientVersion: "test",
      }),
    );

    const response = await request(createApp())
      .post("/api/v1/platform/companies")
      .set(await adminHeaders())
      .send(validInput);

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: "Company or outstanding invitation conflict" });
    expect(transaction.company.create).toHaveBeenCalledOnce();
    expect(transaction.companyInvitation.create).toHaveBeenCalledOnce();
  });

  it.each([
    [{ ...validInput, name: "  " }],
    [{ ...validInput, name: "x".repeat(121) }],
    [{ ...validInput, code: "not a code" }],
    [{ ...validInput, code: "ab" }],
    [{ ...validInput, ownerEmail: "not-an-email" }],
  ])("rejects invalid company provisioning input", async (body) => {
    const response = await request(createApp())
      .post("/api/v1/platform/companies")
      .set(await adminHeaders())
      .send(body);

    expect(response.status).toBe(400);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
