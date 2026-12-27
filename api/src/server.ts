import { createServer } from "node:http";
import { createApp } from "./app";
import { attachSocketIO } from "./socket";

const PORT = Number(process.env.PORT) || 5000;
const HOST = "0.0.0.0";

const app = createApp();
const server = createServer(app);
const io = attachSocketIO(server, app);

server.listen(PORT, HOST, () => {
  console.log(`StockRoom API listening on http://${HOST}:${PORT}`);
});

const shutdown = (signal: string) => {
  console.log(`${signal} received, shutting down`);
  io.close(() => process.exit(0));
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
