import { NextFunction, Request, Response } from "express";
import { prisma } from "../lib/prisma";

type TenantRole = "OWNER" | "ADMIN" | "MEMBER";

export interface TenantRequest extends Request {
  tenant?: {
    companyId: string;
    actor: string;
    role: TenantRole;
  };
}

export async function requireTenant(
  req: TenantRequest,
  res: Response,
  next: NextFunction,
) {
  const userId = req.authenticatedUser?.id;
  if (!userId) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const selectedCompanyId = req.header("x-company-id")?.trim();
  if (!selectedCompanyId) {
    return res.status(400).json({ error: "A valid x-company-id is required" });
  }

  try {
    const membership = await prisma.companyMembership.findUnique({
      where: {
        userId_companyId: {
          userId,
          companyId: selectedCompanyId,
        },
      },
      select: {
        userId: true,
        companyId: true,
        role: true,
        deactivatedAt: true,
        company: {
          select: {
            deletedAt: true,
            activatedAt: true,
          },
        },
      },
    });

    if (!membership) {
      return res.status(403).json({ error: "Company membership required" });
    }
    if (membership.deactivatedAt) {
      return res.status(403).json({ error: "Company membership is deactivated" });
    }
    if (membership.company.deletedAt || !membership.company.activatedAt) {
      return res.status(403).json({ error: "Company is not active" });
    }

    req.tenant = {
      companyId: membership.companyId,
      actor: userId,
      role: membership.role,
    };
    return next();
  } catch (error) {
    return next(error);
  }
}

export function requireTenantRole(...allowedRoles: TenantRole[]) {
  return (req: TenantRequest, res: Response, next: NextFunction) => {
    if (!req.tenant || !allowedRoles.includes(req.tenant.role)) {
      return res.status(403).json({ error: "Insufficient company role" });
    }
    return next();
  };
}
