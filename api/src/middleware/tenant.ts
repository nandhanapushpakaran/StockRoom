import { NextFunction, Request, Response } from "express";

export interface TenantContext {
  companyId: string;
  actor: string;
}

export interface TenantRequest extends Request {
  tenant?: TenantContext;
}

export type HeaderValue = string | string[] | undefined;

export interface HeaderLike {
  "x-company-id"?: HeaderValue;
  authorization?: HeaderValue;
  "x-actor"?: HeaderValue;
  [key: string]: HeaderValue;
}

function readHeader(headers: HeaderLike, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0]?.trim() || undefined;
  }
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function extractTenantFromHeaders(headers: HeaderLike): TenantContext | null {
  const headerCompany = readHeader(headers, "x-company-id");
  const authHeader = readHeader(headers, "authorization");
  let companyId = headerCompany;
  let tokenActor: string | undefined;

  if (!companyId && authHeader?.startsWith("Bearer ")) {
    // Token format: Bearer company:<companyId>:<actor>
    const parts = authHeader.slice(7).split(":");
    if (parts[0] === "company" && parts[1]) {
      companyId = parts[1].trim() || undefined;
      tokenActor = parts[2]?.trim() || undefined;
    }
  }

  if (!companyId) {
    return null;
  }

  const actor = readHeader(headers, "x-actor") || tokenActor || "system-user";
  return { companyId, actor };
}

export function requireTenant(req: TenantRequest, res: Response, next: NextFunction) {
  const tenant = extractTenantFromHeaders(req.headers);

  if (!tenant) {
    return res.status(401).json({ error: "Unauthorized: missing tenant company context" });
  }

  req.tenant = tenant;
  return next();
}
