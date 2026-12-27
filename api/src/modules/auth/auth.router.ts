import { createHash, timingSafeEqual } from "node:crypto";
import express, { NextFunction, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { prisma } from "../../lib/prisma";
import { JwtConfigurationError, signAccessToken } from "./jwt.service";
import { hashPassword, isPasswordLengthValid, verifyPassword } from "./password.service";

const BOOTSTRAP_LOCK_KEY = 824_639_127_051n;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

function isValidEmail(email: string): boolean {
  return email.length <= 254 && EMAIL_PATTERN.test(email);
}

function credentialsFromBody(body: unknown):
  | { email: string; password: string }
  | undefined {
  if (!body || typeof body !== "object") {
    return undefined;
  }

  const { email, password } = body as Record<string, unknown>;
  if (typeof email !== "string" || typeof password !== "string") {
    return undefined;
  }

  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(normalizedEmail) || !isPasswordLengthValid(password)) {
    return undefined;
  }

  return { email: normalizedEmail, password };
}

function secretsMatch(provided: string, configured: string): boolean {
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const configuredDigest = createHash("sha256").update(configured, "utf8").digest();
  return timingSafeEqual(providedDigest, configuredDigest);
}

function accountResponse(user: {
  id: string;
  email: string;
  platformRole: "PLATFORM_ADMIN" | null;
  createdAt: Date;
}) {
  return {
    id: user.id,
    email: user.email,
    platformRole: user.platformRole,
    createdAt: user.createdAt,
  };
}

export function createAuthRouter() {
  const router = express.Router();
  const loginRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many authentication attempts" },
  });
  const bootstrapRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many bootstrap attempts" },
  });

  router.post(
    "/login",
    loginRateLimit,
    async (req: Request, res: Response, next: NextFunction) => {
      const credentials = credentialsFromBody(req.body);
      if (!credentials) {
        return res.status(400).json({ error: "Valid email and password are required" });
      }

      try {
        const user = await prisma.user.findUnique({
          where: { email: credentials.email },
          select: {
            id: true,
            email: true,
            passwordHash: true,
            platformRole: true,
            disabledAt: true,
          },
        });

        if (
          !user ||
          user.disabledAt ||
          !(await verifyPassword(credentials.password, user.passwordHash))
        ) {
          return res.status(401).json({ error: "Invalid email or password" });
        }

        const accessToken = await signAccessToken(user.id);
        return res.status(200).json({ accessToken, tokenType: "Bearer", expiresIn: 900 });
      } catch (error) {
        if (error instanceof JwtConfigurationError) {
          return res.status(503).json({ error: "Authentication is not configured" });
        }
        return next(error);
      }
    },
  );

  router.post(
    "/bootstrap-admin",
    bootstrapRateLimit,
    async (req: Request, res: Response, next: NextFunction) => {
      const configuredSecret = process.env.BOOTSTRAP_ADMIN_SECRET;
      if (!configuredSecret || Buffer.byteLength(configuredSecret, "utf8") < 32) {
        return res.status(503).json({ error: "Bootstrap is not configured" });
      }

      const providedSecret = req.header("x-bootstrap-admin-secret");
      if (!providedSecret || !secretsMatch(providedSecret, configuredSecret)) {
        return res.status(401).json({ error: "Invalid bootstrap credentials" });
      }

      const credentials = credentialsFromBody(req.body);
      if (!credentials) {
        return res.status(400).json({ error: "Valid email and password are required" });
      }

      try {
        const user = await prisma.$transaction(async (transaction) => {
          await transaction.$queryRaw`
            WITH advisory_lock AS MATERIALIZED (
              SELECT pg_advisory_xact_lock(${BOOTSTRAP_LOCK_KEY})
            )
            SELECT TRUE AS locked FROM advisory_lock
          `;

          const existingAdmin = await transaction.user.findFirst({
            where: { platformRole: "PLATFORM_ADMIN" },
            select: { id: true },
          });
          if (existingAdmin) {
            return undefined;
          }

          const existingUser = await transaction.user.findUnique({
            where: { email: credentials.email },
            select: { id: true },
          });
          if (existingUser) {
            return undefined;
          }

          const passwordHash = await hashPassword(credentials.password);
          return transaction.user.create({
            data: {
              email: credentials.email,
              passwordHash,
              platformRole: "PLATFORM_ADMIN",
            },
            select: { id: true, email: true, platformRole: true, createdAt: true },
          });
        });

        if (!user) {
          return res.status(409).json({ error: "Bootstrap is unavailable" });
        }

        return res.status(201).json({ user: accountResponse(user) });
      } catch (error) {
        return next(error);
      }
    },
  );

  return router;
}
