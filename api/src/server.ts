import "./load-env";
import { createApp } from "./app";

const PORT = Number(process.env.PORT) || 5000;
const HOST = "0.0.0.0";

const app = createApp();

const server = app.listen(PORT, HOST, () => {
  console.log(`StockRoom API listening on http://${HOST}:${PORT}`);
});

const shutdown = (signal: string) => {
  console.log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
