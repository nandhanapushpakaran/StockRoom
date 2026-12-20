import http from "node:http";
import { Server } from "socket.io";
import { createApp } from "./app";
import { setIO } from "./lib/socket";

const PORT = Number(process.env.PORT) || 5000;
const HOST = "0.0.0.0";

const app = createApp();
const server = http.createServer(app);

export const io = new Server(server, {
  cors: {
    origin: process.env.CORS_ORIGIN || "*",
    methods: ["GET", "POST"],
  },
});

setIO(io);

io.on("connection", (socket) => {
  console.log(`Socket connected: ${socket.id}`);

  socket.on("disconnect", (reason) => {
    console.log(`Socket disconnected: ${socket.id} (${reason})`);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`StockRoom API listening on http://${HOST}:${PORT}`);
});

const shutdown = (signal: string) => {
  console.log(`${signal} received, shutting down`);
  io.close(() => {
    if (server.listening) {
      server.close(() => process.exit(0));
    } else {
      process.exit(0);
    }
  });
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
