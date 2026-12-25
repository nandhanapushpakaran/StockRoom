import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import {
  installAuthLookupMocks,
  tenantHeaders,
} from "./auth-test-helpers";

const app = createApp();

const ownerId = "profile-owner";
const adminId = "profile-admin";
const memberId = "profile-member";
const companyId = "profile-company";

let auth: ReturnType<typeof installAuthLookupMocks>;

const company = {
  id: companyId,
  name: "Original Company",
  code: "ORIGINAL",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  activatedAt: new Date("2026-01-02T00:00:00.000Z"),
};

beforeEach(() => {
  auth = installAuthLookupMocks();

  auth.setUser(ownerId, { email: "owner@example.com" });
  auth.setUser(adminId, { email: "admin@example.com" });
  auth.setUser(memberId, { email: "member@example.com" });

  vi.spyOn(prisma.company, "findFirst").mockResolvedValue(company as never);
  vi.spyOn(prisma.company, "update").mockResolvedValue(company as never);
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

describe("company profile management", () => {
  it("allows a company member to view the company profile", async () => {
    const headers = await headersFor(memberId, "MEMBER");

    const response = await request(app)
      .get("/api/v1/tenant/company")
      .set(headers);

    expect(response.status).toBe(200);
    expect(response.body.company.name).toBe("Original Company");

    expect(prisma.company.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: companyId },
      }),
    );
  });

  it("allows an owner to update the company name", async () => {
    const headers = await headersFor();

    const response = await request(app)
      .patch("/api/v1/tenant/company")
      .set(headers)
      .send({ name: "Updated Company" });

    expect(response.status).toBe(200);

    expect(prisma.company.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: companyId },
        data: { name: "Updated Company" },
      }),
    );
  });

  it("allows an admin to update the company name", async () => {
    const headers = await headersFor(adminId, "ADMIN");

    const response = await request(app)
      .patch("/api/v1/tenant/company")
      .set(headers)
      .send({ name: "Admin Updated Company" });

    expect(response.status).toBe(200);
    expect(prisma.company.update).toHaveBeenCalled();
  });

  it("denies a regular member from updating the company name", async () => {
    const headers = await headersFor(memberId, "MEMBER");

    const response = await request(app)
      .patch("/api/v1/tenant/company")
      .set(headers)
      .send({ name: "Unauthorized Update" });

    expect(response.status).toBe(403);
    expect(prisma.company.update).not.toHaveBeenCalled();
  });

  it("rejects an empty company name", async () => {
    const headers = await headersFor();

    const response = await request(app)
      .patch("/api/v1/tenant/company")
      .set(headers)
      .send({ name: "   " });

    expect(response.status).toBe(400);
    expect(prisma.company.update).not.toHaveBeenCalled();
  });

  it("rejects attempts to update immutable company fields", async () => {
    const headers = await headersFor();

    const response = await request(app)
      .patch("/api/v1/tenant/company")
      .set(headers)
      .send({
        name: "Updated Company",
        code: "CHANGED",
      });

    expect(response.status).toBe(400);
    expect(prisma.company.update).not.toHaveBeenCalled();
  });

  it("returns 404 when the company profile does not exist", async () => {
    vi.spyOn(prisma.company, "findFirst").mockResolvedValue(null);

    const headers = await headersFor(memberId, "MEMBER");

    const response = await request(app)
      .get("/api/v1/tenant/company")
      .set(headers);

    expect(response.status).toBe(404);
  });
});
