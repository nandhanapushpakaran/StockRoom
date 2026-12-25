import { createHash } from "node:crypto";
import { InvitationPurpose, Prisma } from "@prisma/client";
import { NextFunction, Request, Response, Router } from "express";
import { rateLimit } from "express-rate-limit";
import { prisma } from "../../lib/prisma";
import { requireAuthenticatedUser } from "../auth/auth.middleware";
import { JwtConfigurationError, signAccessToken } from "../auth/jwt.service";
import { hashPassword, isPasswordLengthValid } from "../auth/password.service";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVALID_INVITATION_ERROR = "Invitation is invalid or no longer available";

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function isValidEmail(email: string): boolean {
  return email.length <= 254 && EMAIL_PATTERN.test(email);
}

function optionalAuthentication(req: Request, res: Response, next: NextFunction) {
  if (!req.header("authorization")) {
    return next();
  }
  return requireAuthenticatedUser(req, res, next);
}

function acceptanceInput(body: unknown):
  | { token: string; password?: string }
  | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }

  const { token, password } = body as Record<string, unknown>;
  if (typeof token !== "string" || token.length !== 43) {
    return undefined;
  }
  if (password !== undefined && typeof password !== "string") {
    return undefined;
  }

  return { token, password };
}

export const invitationsRouter = Router();

const acceptanceRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many invitation acceptance attempts" },
});

// Initial company owner invitation acceptance.
invitationsRouter.post(
  "/accept",
  acceptanceRateLimit,
  optionalAuthentication,
  async (req: Request, res: Response, next: NextFunction) => {
    const input = acceptanceInput(req.body);
    if (!input) {
      return res.status(400).json({ error: "A valid 43-character invitation token is required" });
    }
    if (req.authenticatedUser && input.password !== undefined) {
      return res.status(400).json({
        error: "Do not provide a password when accepting an invitation while authenticated",
      });
    }

    const tokenHash = createHash("sha256").update(input.token, "utf8").digest("hex");
    const now = new Date();

    try {
      const result = await prisma.$transaction(async (transaction) => {
        const invitation = await transaction.companyInvitation.findUnique({
          where: { tokenHash },
          select: {
            id: true,
            companyId: true,
            email: true,
            role: true,
            purpose: true,
            expiresAt: true,
            acceptedAt: true,
            revokedAt: true,
            company: { select: { deletedAt: true } },
          },
        });

        if (
          !invitation ||
          invitation.acceptedAt ||
          invitation.revokedAt ||
          invitation.expiresAt <= now ||
          invitation.purpose !== InvitationPurpose.INITIAL_OWNER ||
          invitation.role !== "OWNER"
        ) {
          return { error: "invalid" as const };
        }

        if (invitation.company.deletedAt) {
          return { error: "deleted" as const };
        }

        const invitationEmail = normalizeEmail(invitation.email);
        if (!isValidEmail(invitationEmail)) {
          return { error: "invalid" as const };
        }

        let userId: string;
        let passwordHash: string | undefined;

        if (req.authenticatedUser) {
          if (normalizeEmail(req.authenticatedUser.email) !== invitationEmail) {
            return { error: "email-mismatch" as const };
          }

          const user = await transaction.user.findUnique({
            where: { id: req.authenticatedUser.id },
            select: { id: true, email: true },
          });
          if (!user || normalizeEmail(user.email) !== invitationEmail) {
            return { error: "email-mismatch" as const };
          }
          userId = user.id;
        } else {
          const existingUser = await transaction.user.findUnique({
            where: { email: invitationEmail },
            select: { id: true },
          });
          if (existingUser) {
            return { error: "login-required" as const };
          }
          if (!input.password || !isPasswordLengthValid(input.password)) {
            return { error: "password-required" as const };
          }
          passwordHash = await hashPassword(input.password);
          userId = "";
        }

        const claimTime = new Date();
        const claim = await transaction.companyInvitation.updateMany({
          where: {
            id: invitation.id,
            purpose: InvitationPurpose.INITIAL_OWNER,
            role: "OWNER",
            acceptedAt: null,
            revokedAt: null,
            expiresAt: { gt: claimTime },
            company: { is: { deletedAt: null } },
          },
          data: { acceptedAt: claimTime },
        });
        if (claim.count !== 1) {
          return { error: "invalid" as const };
        }

        if (passwordHash) {
          const user = await transaction.user.create({
            data: { email: invitationEmail, passwordHash },
            select: { id: true },
          });
          userId = user.id;
        }

        await transaction.companyMembership.create({
          data: { userId, companyId: invitation.companyId, role: "OWNER" },
        });

        await transaction.company.update({
          where: { id: invitation.companyId },
          data: { activatedAt: claimTime },
        });

        const accessToken = await signAccessToken(userId);
        return { accessToken };
      });

      if ("error" in result) {
        if (result.error === "login-required") {
          return res.status(401).json({ error: "Log in before accepting this invitation" });
        }
        if (result.error === "email-mismatch") {
          return res.status(400).json({ error: INVALID_INVITATION_ERROR });
        }
        if (result.error === "password-required") {
          return res.status(400).json({ error: "A valid password is required for a new account" });
        }
        if (result.error === "deleted") {
          return res.status(400).json({ error: INVALID_INVITATION_ERROR });
        }
        return res.status(400).json({ error: INVALID_INVITATION_ERROR });
      }

      return res.status(200).json({
        accessToken: result.accessToken,
        tokenType: "Bearer",
        expiresIn: 900,
      });
    } catch (error) {
      if (error instanceof JwtConfigurationError) {
        return res.status(503).json({ error: "Authentication is not configured" });
      }
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        return res.status(400).json({ error: INVALID_INVITATION_ERROR });
      }
      return next(error);
    }
  },
);

// Existing authenticated users accept invitations to join a company as MEMBER.
invitationsRouter.post(
  "/accept-member",
  acceptanceRateLimit,
  requireAuthenticatedUser,
  async (req: Request, res: Response, next: NextFunction) => {
    const input = acceptanceInput(req.body);

    if (!input || input.password !== undefined) {
      return res.status(400).json({
        error: "A valid invitation token is required",
      });
    }

    const tokenHash = createHash("sha256")
      .update(input.token, "utf8")
      .digest("hex");

    const now = new Date();

    try {
      const result = await prisma.$transaction(async (transaction) => {
        const invitation = await transaction.companyInvitation.findUnique({
          where: { tokenHash },
          select: {
            id: true,
            companyId: true,
            email: true,
            role: true,
            purpose: true,
            expiresAt: true,
            acceptedAt: true,
            revokedAt: true,
            company: {
              select: {
                deletedAt: true,
                activatedAt: true,
              },
            },
          },
        });

        if (
          !invitation ||
          invitation.acceptedAt ||
          invitation.revokedAt ||
          invitation.expiresAt <= now ||
          invitation.purpose !== InvitationPurpose.MEMBER ||
          invitation.role !== "MEMBER" ||
          invitation.company.deletedAt ||
          !invitation.company.activatedAt
        ) {
          return { error: "invalid" as const };
        }

        const invitationEmail = normalizeEmail(invitation.email);

        if (
          !isValidEmail(invitationEmail) ||
          normalizeEmail(req.authenticatedUser!.email) !== invitationEmail
        ) {
          return { error: "invalid" as const };
        }

        const user = await transaction.user.findUnique({
          where: { id: req.authenticatedUser!.id },
          select: { id: true, email: true },
        });

        if (!user || normalizeEmail(user.email) !== invitationEmail) {
          return { error: "invalid" as const };
        }

        const claimTime = new Date();

        const claim = await transaction.companyInvitation.updateMany({
          where: {
            id: invitation.id,
            purpose: InvitationPurpose.MEMBER,
            role: "MEMBER",
            acceptedAt: null,
            revokedAt: null,
            expiresAt: { gt: claimTime },
            company: {
              is: {
                deletedAt: null,
                activatedAt: { not: null },
              },
            },
          },
          data: { acceptedAt: claimTime },
        });

        if (claim.count !== 1) {
          return { error: "invalid" as const };
        }

        await transaction.companyMembership.create({
          data: {
            userId: user.id,
            companyId: invitation.companyId,
            role: "MEMBER",
          },
        });

        return { companyId: invitation.companyId };
      });

      if ("error" in result) {
        return res.status(400).json({
          error: INVALID_INVITATION_ERROR,
        });
      }

      return res.status(200).json({
        message: "Invitation accepted",
        companyId: result.companyId,
        role: "MEMBER",
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        return res.status(400).json({
          error: INVALID_INVITATION_ERROR,
        });
      }

      return next(error);
    }
  },
);
