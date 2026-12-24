import { NextFunction, Request, Response } from "express";

export function requirePlatformAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.authenticatedUser) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  if (req.authenticatedUser.platformRole !== "PLATFORM_ADMIN") {
    return res.status(403).json({ error: "Platform administrator required" });
  }
  return next();
}
