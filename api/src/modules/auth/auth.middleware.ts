import { NextFunction, Request, Response } from "express";
import { prisma } from "../../lib/prisma";
import { JwtConfigurationError, verifyAccessToken } from "./jwt.service";

export async function requireAuthenticatedUser(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const authorization = req.header("authorization");
  const match = authorization?.match(/^Bearer ([^\s]+)$/i);
  if (!match) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  let userId: string;
  try {
    const payload = await verifyAccessToken(match[1]);
    if (!payload.sub) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    userId = payload.sub;
  } catch (error) {
    if (error instanceof JwtConfigurationError) {
      return res.status(503).json({ error: "Authentication is not configured" });
    }
    return res.status(401).json({ error: "Unauthorized" });
  }

  try {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, platformRole: true, disabledAt: true },
    });

    if (!user || user.disabledAt) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    req.authenticatedUser = {
      id: user.id,
      email: user.email,
      platformRole: user.platformRole,
    };
    return next();
  } catch (error) {
    return next(error);
  }
}
