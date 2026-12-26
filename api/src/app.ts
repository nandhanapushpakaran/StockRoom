import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import healthRouter from "./modules/health/health.router";
import movementsRouter from "./modules/movements/movements.router";
import { tenantRouter } from "./modules/tenant/tenant.router";
import { transfersRouter } from "./modules/transfers/transfers.router";
import { countsRouter } from "./modules/counts/counts.router";
import { createAuthRouter } from "./modules/auth/auth.router";
import { requireAuthenticatedUser } from "./modules/auth/auth.middleware";
import { requireTenant } from "./middleware/tenant";
import { requirePlatformAdmin } from "./middleware/platform-admin";
import { platformCompaniesRouter } from "./modules/platform/companies.router";
import { invitationsRouter } from "./modules/invitations/invitations.router";
import { importsRouter } from "./modules/imports/imports.router";


export function createApp() {
  const app = express();

  app.use(cors());
  app.use(express.json());

  app.use("/api/v1/health", healthRouter);
  app.use("/api/v1/auth", createAuthRouter());
  app.use("/api/v1/invitations", invitationsRouter);
  app.use(
    "/api/v1/platform/companies",
    requireAuthenticatedUser,
    requirePlatformAdmin,
    platformCompaniesRouter,
  );
  app.use("/api/v1/movements", requireAuthenticatedUser, requireTenant, movementsRouter);
  app.use("/api/v1/tenant", requireAuthenticatedUser, requireTenant, tenantRouter);
  app.use("/api/v1/transfers", requireAuthenticatedUser, requireTenant, transfersRouter);
  app.use("/api/v1/counts", requireAuthenticatedUser, requireTenant, countsRouter);

  app.use("/api/v1/imports", requireAuthenticatedUser, requireTenant, importsRouter);

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    res.status(500).json({ error: "Internal Server Error" });
  });

  return app;
}
