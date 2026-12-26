import { createServer } from "node:http";
import { createApp } from "./app";
import { attachSocketIO } from "./socket";
import { connectRedis, closeRedis } from "./lib/redis";

const PORT = Number(process.env.PORT) || 5000;
const HOST = "0.0.0.0";

async function startServer() {
  await connectRedis();

  const app = createApp();
  const server = createServer(app);
  const io = attachSocketIO(server, app);

  server.listen(PORT, HOST, () => {
    console.log(`StockRoom API listening on http://${HOST}:${PORT}`);
  });

  const shutdown = (signal: string) => {
    console.log(`${signal} received, shutting down`);
    io.close(async () => {
      await closeRedis();
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

startServer().catch((error) => {
  console.error("Failed to start StockRoom API:", error);
  process.exit(1);
});
