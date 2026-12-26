import { createClient } from "redis";

export const redisClient = process.env.REDIS_URL
  ? createClient({ url: process.env.REDIS_URL })
  : null;

redisClient?.on("error", (error) => {
  console.error("Redis client error:", error.message);
});

export async function connectRedis(): Promise<void> {
  if (!redisClient) return;

  if (!redisClient.isOpen) {
    await redisClient.connect();
  }

  await redisClient.ping();
  console.log("Redis connection established");
}

export async function closeRedis(): Promise<void> {
  if (redisClient?.isOpen) {
    await redisClient.quit();
  }
}
