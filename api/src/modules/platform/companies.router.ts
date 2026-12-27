import { randomBytes, createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { NextFunction, Request, Response, Router } from "express";
import { rateLimit } from "express-rate-limit";
import { prisma } from "../../lib/prisma";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITATION_LIFETIME_MS = 72 * 60 * 60 * 1000;

type CompanyProvisioningInput = {
  name: string;
  code: string;
  ownerEmail: string;
};

function isValidEmail(email: string): boolean {
  return email.length <= 254 && EMAIL_PATTERN.test(email);
}

function provisioningInput(body: unknown): CompanyProvisioningInput | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }

  const { name, code, ownerEmail } = body as Record<string, unknown>;
  if (typeof name !== "string" || typeof code !== "string" || typeof ownerEmail !== "string") {
    return undefined;
  }

  const normalizedName = name.trim().replace(/\s+/g, " ");
  const normalizedCode = code.trim().toUpperCase();
  const normalizedEmail = ownerEmail.trim().toLowerCase();

  if (
    normalizedName.length < 1 ||
    normalizedName.length > 120 ||
    /[\u0000-\u001f\u007f]/.test(normalizedName) ||
    !/^[A-Z0-9][A-Z0-9-]{1,28}[A-Z0-9]$/.test(normalizedCode) ||
    !isValidEmail(normalizedEmail)
  ) {
    return undefined;
  }

  return {
    name: normalizedName,
    code: normalizedCode,
    ownerEmail: normalizedEmail,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export const platformCompaniesRouter = Router();

const provisioningRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many company provisioning attempts" },
});

platformCompaniesRouter.post(
  "/",
  provisioningRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    const input = provisioningInput(req.body);
    if (!input) {
      return res.status(400).json({
        error: "Valid company name, company code, and owner email are required",
      });
    }

    const token = randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
    const expiresAt = new Date(Date.now() + INVITATION_LIFETIME_MS);

    try {
      const result = await prisma.$transaction(async (transaction) => {
        const company = await transaction.company.create({
          data: {
            name: input.name,
            code: input.code,
            activatedAt: null,
            deletedAt: null,
          },
          select: {
            id: true,
            name: true,
            code: true,
            createdAt: true,
            activatedAt: true,
            deletedAt: true,
          },
        });

        const invitation = await transaction.companyInvitation.create({
          data: {
            companyId: company.id,
            tokenHash,
            email: input.ownerEmail,
            role: "OWNER",
            purpose: "INITIAL_OWNER",
            expiresAt,
          },
          select: {
            id: true,
            email: true,
            role: true,
            purpose: true,
            expiresAt: true,
          },
        });

        return { company, invitation };
      });

      return res.status(201).json({
        company: result.company,
        invitation: {
          ...result.invitation,
          token,
        },
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return res.status(409).json({ error: "Company or outstanding invitation conflict" });
      }
      return next(error);
    }
  },
);
