import { vi } from "vitest";
import { prisma } from "../src/lib/prisma";
import { signAccessToken } from "../src/modules/auth/jwt.service";

export const TEST_JWT_SECRET = "tenant-security-test-jwt-secret-with-at-least-32-bytes";

type TestUser = {
  id: string;
  email: string;
  platformRole: "PLATFORM_ADMIN" | null;
  disabledAt: Date | null;
};

type TestMembership = {
  userId: string;
  companyId: string;
  role: "OWNER" | "ADMIN" | "MEMBER";
  deactivatedAt: Date | null;
  company: {
    deletedAt: Date | null;
    activatedAt: Date | null;
  };
};

export interface AuthLookupMocks {
  setUser(userId: string, values?: Partial<Omit<TestUser, "id">>): void;
  setMembership(
    userId: string,
    companyId: string,
    role: TestMembership["role"] | null,
    lifecycle?: Partial<TestMembership["company"]> & { deactivatedAt?: Date | null },
  ): void;
}

export function installAuthLookupMocks(): AuthLookupMocks {
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  const users = new Map<string, TestUser>();
  const memberships = new Map<string, TestMembership | null>();
  const membershipKey = (userId: string, companyId: string) => `${userId}\u0000${companyId}`;

  vi.spyOn(prisma.user, "findUnique").mockImplementation((async ({ where }: {
    where: { id?: string; email?: string };
  }) => {
    if (where.id) return users.get(where.id) ?? null;
    if (where.email) {
      return [...users.values()].find(
        (user) => user.email === where.email,
      ) ?? null;
    }
    return null;
  }) as never);

  vi.spyOn(prisma.companyMembership, "findUnique").mockImplementation((async ({ where }: {
    where: { userId_companyId: { userId: string; companyId: string } };
  }) => {
    const { userId, companyId } = where.userId_companyId;
    const key = membershipKey(userId, companyId);
    return memberships.get(key) ?? null;
  }) as never);

  return {
    setUser(userId, values = {}) {
      users.set(userId, {
        id: userId,
        email: `${userId}@example.com`,
        platformRole: null,
        disabledAt: null,
        ...values,
      });
    },
    setMembership(userId, companyId, role, lifecycle = {}) {
      memberships.set(
        membershipKey(userId, companyId),
        role
          ? {
              userId,
              companyId,
              role,
              deactivatedAt: lifecycle.deactivatedAt ?? null,
              company: {
                deletedAt: null,
                activatedAt: new Date(),
                ...lifecycle,
              },
            }
          : null,
      );
    },
  };
}

export async function tenantHeaders(
  userId: string,
  companyId: string,
  additional: Record<string, string> = {},
) {
  process.env.JWT_SECRET ??= TEST_JWT_SECRET;
  const token = await signAccessToken(userId);
  return {
    Authorization: `Bearer ${token}`,
    "x-company-id": companyId,
    ...additional,
  };
}
