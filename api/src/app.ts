import express, { NextFunction, Request, Response } from "express";
import healthRouter from "./modules/health/health.router";
import movementsRouter from "./modules/movements/movements.router";

export function createApp() {
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json());

  app.use("/api/v1/health", healthRouter);
  app.use("/api/v1/movements", movementsRouter);

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "Not Found" });
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error("Unhandled error:", err instanceof Error ? err.message : err);
    res.status(500).json({ error: "Internal Server Error" });
  });

  return app;
}
