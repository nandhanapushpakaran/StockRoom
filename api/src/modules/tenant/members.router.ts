
import { randomBytes, createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { NextFunction, Response, Router } from "express";
import { prisma } from "../../lib/prisma";
import { requireTenantRole, TenantRequest } from "../../middleware/tenant";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITATION_LIFETIME_MS = 72 * 60 * 60 * 1000;

export const membersRouter = Router();

// Only company owners and admins can manage members and invitations.
membersRouter.use(requireTenantRole("OWNER", "ADMIN"));

// List members belonging to the authenticated company.
membersRouter.get("/", async (req: TenantRequest, res: Response) => {
  const members = await prisma.companyMembership.findMany({
    where: { companyId: req.tenant!.companyId },
    select: {
      userId: true,
      role: true,
      createdAt: true,
      user: {
        select: {
          email: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  return res.status(200).json({ data: members });
});

// List pending MEMBER invitations belonging to the authenticated company.
membersRouter.get("/invitations", async (req: TenantRequest, res: Response) => {
  const invitations = await prisma.companyInvitation.findMany({
    where: {
      companyId: req.tenant!.companyId,
      purpose: "MEMBER",
      acceptedAt: null,
      revokedAt: null,
    },
    select: {
      id: true,
      email: true,
      role: true,
      expiresAt: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  });

  return res.status(200).json({ data: invitations });
});

// Invite a user as a MEMBER.
membersRouter.post(
  "/invitations",
  async (req: TenantRequest, res: Response, next: NextFunction) => {
    const emailValue = req.body?.email;

    if (typeof emailValue !== "string") {
      return res.status(400).json({
        error: "A valid email address is required",
      });
    }

    const email = emailValue.trim().toLowerCase();

    if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
      return res.status(400).json({
        error: "A valid email address is required",
      });
    }

    const companyId = req.tenant!.companyId;

    try {
      const existingUser = await prisma.user.findUnique({
        where: { email },
        select: { id: true },
      });

      if (existingUser) {
        const existingMembership =
          await prisma.companyMembership.findUnique({
            where: {
              userId_companyId: {
                userId: existingUser.id,
                companyId,
              },
            },
            select: {
              userId: true,
            },
          });

        if (existingMembership) {
          return res.status(409).json({
            error: "This user is already a company member",
          });
        }
      }

      // Generate a cryptographically secure, one-time invitation token.
      const token = randomBytes(32).toString("base64url");
      const tokenHash = createHash("sha256")
        .update(token, "utf8")
        .digest("hex");

      const expiresAt = new Date(
        Date.now() + INVITATION_LIFETIME_MS,
      );

      const invitation = await prisma.companyInvitation.create({
        data: {
          companyId,
          tokenHash,
          email,
          role: "MEMBER",
          purpose: "MEMBER",
          expiresAt,
        },
        select: {
          id: true,
          email: true,
          role: true,
          purpose: true,
          expiresAt: true,
          createdAt: true,
        },
      });

      // The raw token is returned once for manual delivery.
      // Only its hash is stored in the database.
      return res.status(201).json({
        invitation: {
          ...invitation,
          token,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        return res.status(409).json({
          error: "An outstanding invitation already exists for this email",
        });
      }

      return next(error);
    }
  },
);

// Revoke a pending MEMBER invitation belonging to this company.
membersRouter.delete(
  "/invitations/:id",
  async (req: TenantRequest, res: Response) => {
    const result = await prisma.companyInvitation.updateMany({
      where: {
        id: req.params.id,
        companyId: req.tenant!.companyId,
        purpose: "MEMBER",
        acceptedAt: null,
        revokedAt: null,
      },
      data: {
        revokedAt: new Date(),
      },
    });

    if (result.count !== 1) {
      return res.status(404).json({
        error: "Pending invitation not found",
      });
    }

    return res.status(200).json({
      message: "Invitation revoked",
    });
  },
);
