export interface AuthenticatedUser {
  id: string;
  email: string;
  platformRole: "PLATFORM_ADMIN" | null;
}

declare global {
  namespace Express {
    interface Request {
      authenticatedUser?: AuthenticatedUser;
    }
  }
}

export {};
