import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import healthRouter from "./modules/health/health.router";
import movementsRouter from "./modules/movements/movements.router";
import { tenantRouter } from "./modules/tenant/tenant.router";
import { transfersRouter } from "./modules/transfers/transfers.router";
import { countsRouter } from "./modules/counts/counts.router";
import { createAuthRouter } from "./modules/auth/auth.router";

export function createApp() {
  const app = express();

  app.use(cors());
  app.use(express.json());

  app.use("/api/v1/health", healthRouter);
  app.use("/api/v1/auth", createAuthRouter());
  app.use("/api/v1/movements", movementsRouter);
  app.use("/api/v1/tenant", tenantRouter);
  app.use("/api/v1/transfers", transfersRouter);
  app.use("/api/v1/counts", countsRouter);

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error(err);
    res.status(500).json({ error: "Internal Server Error" });
  });

  return app;
}
