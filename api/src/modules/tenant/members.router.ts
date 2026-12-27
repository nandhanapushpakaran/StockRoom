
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
      deactivatedAt: true,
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

// Membership lifecycle operations use a per-company lock so concurrent
// requests cannot bypass the last-active-OWNER safeguard.
class MemberManagementError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function lockCompanyMemberships(
  tx: Prisma.TransactionClient,
  companyId: string,
) {
  const lockKey = `company-membership:${companyId}`;
  await tx.$queryRaw`
    SELECT pg_advisory_xact_lock(
      hashtextextended(${lockKey}, 0::bigint)
    )
  `;
}

function handleMemberManagementError(
  error: unknown,
  res: Response,
  next: NextFunction,
) {
  if (error instanceof MemberManagementError) {
    return res.status(error.status).json({ error: error.message });
  }

  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2034"
  ) {
    return res.status(409).json({
      error: "Membership changed concurrently; no changes were applied",
    });
  }

  return next(error);
}

async function getTargetMembership(
  tx: Prisma.TransactionClient,
  companyId: string,
  targetUserId: string,
) {
  const membership = await tx.companyMembership.findUnique({
    where: {
      userId_companyId: {
        userId: targetUserId,
        companyId,
      },
    },
    select: {
      userId: true,
      role: true,
      deactivatedAt: true,
    },
  });

  if (!membership) {
    throw new MemberManagementError(404, "Company member not found");
  }

  return membership;
}

function preventSelfManagement(actorId: string, targetUserId: string) {
  if (actorId === targetUserId) {
    throw new MemberManagementError(
      403,
      "You cannot manage your own company membership",
    );
  }
}

function ensureTargetIsManageable(
  actorRole: "OWNER" | "ADMIN" | "MEMBER",
  targetRole: "OWNER" | "ADMIN" | "MEMBER",
) {
  if (actorRole === "OWNER") {
    return;
  }

  if (actorRole === "ADMIN" && targetRole === "MEMBER") {
    return;
  }

  throw new MemberManagementError(
    403,
    "Insufficient permission to manage this member",
  );
}

async function ensureAnotherActiveOwnerRemains(
  tx: Prisma.TransactionClient,
  companyId: string,
) {
  const activeOwnerCount = await tx.companyMembership.count({
    where: {
      companyId,
      role: "OWNER",
      deactivatedAt: null,
    },
  });

  if (activeOwnerCount <= 1) {
    throw new MemberManagementError(
      409,
      "The last active OWNER cannot be demoted, deactivated, or removed",
    );
  }
}

// Change a member's role. Role changes are OWNER-only.
membersRouter.patch(
  "/:userId/role",
  async (req: TenantRequest, res: Response, next: NextFunction) => {
    if (req.tenant!.role !== "OWNER") {
      return res.status(403).json({
        error: "Only an OWNER can change company member roles",
      });
    }

    const role = req.body?.role;
    if (!["OWNER", "ADMIN", "MEMBER"].includes(role)) {
      return res.status(400).json({
        error: "role must be OWNER, ADMIN, or MEMBER",
      });
    }

    const companyId = req.tenant!.companyId;
    const actorId = req.tenant!.actor;
    const targetUserId = req.params.userId;

    try {
      const updated = await prisma.$transaction(async (tx) => {
        await lockCompanyMemberships(tx, companyId);
        preventSelfManagement(actorId, targetUserId);

        const target = await getTargetMembership(
          tx,
          companyId,
          targetUserId,
        );

        if (
          target.role === "OWNER" &&
          role !== "OWNER" &&
          target.deactivatedAt === null
        ) {
          await ensureAnotherActiveOwnerRemains(tx, companyId);
        }

        return tx.companyMembership.update({
          where: {
            userId_companyId: {
              userId: targetUserId,
              companyId,
            },
          },
          data: { role },
          select: {
            userId: true,
            role: true,
            createdAt: true,
            deactivatedAt: true,
          },
        });
      });

      return res.status(200).json({ data: updated });
    } catch (error) {
      return handleMemberManagementError(error, res, next);
    }
  },
);

// Deactivate or reactivate a member. ADMINs may manage MEMBER accounts only.
membersRouter.patch(
  "/:userId/status",
  async (req: TenantRequest, res: Response, next: NextFunction) => {
    const active = req.body?.active;

    if (typeof active !== "boolean") {
      return res.status(400).json({
        error: "active must be a boolean",
      });
    }

    const companyId = req.tenant!.companyId;
    const actorId = req.tenant!.actor;
    const actorRole = req.tenant!.role;
    const targetUserId = req.params.userId;

    try {
      const updated = await prisma.$transaction(async (tx) => {
        await lockCompanyMemberships(tx, companyId);
        preventSelfManagement(actorId, targetUserId);

        const target = await getTargetMembership(
          tx,
          companyId,
          targetUserId,
        );
        ensureTargetIsManageable(actorRole, target.role);

        if (
          !active &&
          target.role === "OWNER" &&
          target.deactivatedAt === null
        ) {
          await ensureAnotherActiveOwnerRemains(tx, companyId);
        }

        return tx.companyMembership.update({
          where: {
            userId_companyId: {
              userId: targetUserId,
              companyId,
            },
          },
          data: {
            deactivatedAt: active ? null : new Date(),
          },
          select: {
            userId: true,
            role: true,
            createdAt: true,
            deactivatedAt: true,
          },
        });
      });

      return res.status(200).json({ data: updated });
    } catch (error) {
      return handleMemberManagementError(error, res, next);
    }
  },
);

// Remove a membership without deleting the user's platform account.
membersRouter.delete(
  "/:userId",
  async (req: TenantRequest, res: Response, next: NextFunction) => {
    const companyId = req.tenant!.companyId;
    const actorId = req.tenant!.actor;
    const actorRole = req.tenant!.role;
    const targetUserId = req.params.userId;

    try {
      await prisma.$transaction(async (tx) => {
        await lockCompanyMemberships(tx, companyId);
        preventSelfManagement(actorId, targetUserId);

        const target = await getTargetMembership(
          tx,
          companyId,
          targetUserId,
        );
        ensureTargetIsManageable(actorRole, target.role);

        if (
          target.role === "OWNER" &&
          target.deactivatedAt === null
        ) {
          await ensureAnotherActiveOwnerRemains(tx, companyId);
        }

        await tx.companyMembership.delete({
          where: {
            userId_companyId: {
              userId: targetUserId,
              companyId,
            },
          },
        });
      });

      return res.status(200).json({
        message: "Company membership removed",
      });
    } catch (error) {
      return handleMemberManagementError(error, res, next);
    }
  },
);
