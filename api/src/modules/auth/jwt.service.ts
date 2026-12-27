import { randomUUID } from "node:crypto";
import type { JWTPayload } from "jose";

const ISSUER = "stockroom-api";
const AUDIENCE = "stockroom-client";
const ACCESS_TOKEN_LIFETIME = "15m";

export class JwtConfigurationError extends Error {
  constructor() {
    super("JWT_SECRET must contain at least 32 bytes");
    this.name = "JwtConfigurationError";
  }
}

function getSigningKey(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new JwtConfigurationError();
  }

  const key = Buffer.from(secret, "utf8");
  if (key.byteLength < 32) {
    throw new JwtConfigurationError();
  }
  return key;
}

export async function signAccessToken(userId: string): Promise<string> {
  const { SignJWT } = await import("jose");
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(ACCESS_TOKEN_LIFETIME)
    .setJti(randomUUID())
    .sign(getSigningKey());
}

export async function verifyAccessToken(token: string): Promise<JWTPayload> {
  const { jwtVerify } = await import("jose");
  const { payload } = await jwtVerify(token, getSigningKey(), {
    algorithms: ["HS256"],
    issuer: ISSUER,
    audience: AUDIENCE,
  });

  if (
    typeof payload.sub !== "string" ||
    payload.sub.length === 0 ||
    typeof payload.iat !== "number" ||
    typeof payload.exp !== "number" ||
    typeof payload.jti !== "string" ||
    payload.jti.length === 0
  ) {
    throw new Error("JWT claims are invalid");
  }

  return payload;
}
