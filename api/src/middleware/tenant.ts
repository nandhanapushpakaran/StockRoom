import { NextFunction, Request, Response } from "express";

export interface TenantRequest extends Request {
  tenant?: {
    companyId: string;
    actor: string;
  };
}

export function requireTenant(req: TenantRequest, res: Response, next: NextFunction) {
  const headerCompany = req.header("x-company-id")?.trim();
  const authHeader = req.header("authorization")?.trim();
  let companyId = headerCompany;

  if (!companyId && authHeader?.startsWith("Bearer ")) {
    // Token format: Bearer company:<companyId>:<actor>
    const parts = authHeader.slice(7).split(":");
    if (parts[0] === "company" && parts[1]) {
      companyId = parts[1];
    }
  }

  if (!companyId) {
    return res.status(401).json({ error: "Unauthorized: missing tenant company context" });
  }

  const actor = req.header("x-actor")?.trim() || "system-user";
  req.tenant = { companyId, actor };
  return next();
}
