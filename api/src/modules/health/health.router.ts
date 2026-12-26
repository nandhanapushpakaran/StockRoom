import { Router } from "express";
import { redisClient } from "../../lib/redis";

const healthRouter = Router();

healthRouter.get("/", async (_req, res) => {
  let redis = "disabled";

  if (redisClient) {
    try {
      await redisClient.ping();
      redis = "ok";
    } catch {
      redis = "error";
    }
  }

  const status = redis === "error" ? "degraded" : "ok";

  res.status(status === "ok" ? 200 : 503).json({ status, redis });
});

export default healthRouter;
