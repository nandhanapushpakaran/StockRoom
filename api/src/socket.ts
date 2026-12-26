import type { Server as HttpServer } from "node:http";
import type { Application } from "express";
import { Server as SocketIOServer } from "socket.io";
import { prisma } from "./lib/prisma";
import { JwtConfigurationError, verifyAccessToken } from "./modules/auth/jwt.service";

interface ServerToClientEvents {
  "stock-updated": (update: { item: string; site: string; stockOnHand: number }) => void;
}

interface SocketData {
  companyId: string;
}

type StockSocketServer = SocketIOServer<
  Record<string, never>,
  ServerToClientEvents,
  Record<string, never>,
  SocketData
>;

const socketServers = new WeakMap<Application, StockSocketServer>();

function companyRoom(companyId: string) {
  return `company:${companyId}`;
}

export function attachSocketIO(server: HttpServer, app: Application): StockSocketServer {
  const io: StockSocketServer = new SocketIOServer(server);

  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    const companyId = socket.handshake.auth?.companyId;
    if (typeof token !== "string" || typeof companyId !== "string" || !companyId.trim()) {
      return next(new Error("Unauthorized"));
    }

    let userId: string;
    try {
      const payload = await verifyAccessToken(token);
      if (!payload.sub) {
        return next(new Error("Unauthorized"));
      }
      userId = payload.sub;
    } catch (error) {
      if (error instanceof JwtConfigurationError) {
        return next(new Error("Authentication is not configured"));
      }
      return next(new Error("Unauthorized"));
    }

    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, disabledAt: true },
      });
      if (!user || user.disabledAt) {
        return next(new Error("Unauthorized"));
      }

      const membership = await prisma.companyMembership.findUnique({
        where: {
          userId_companyId: {
            userId: user.id,
            companyId: companyId.trim(),
          },
        },
        select: {
          companyId: true,
          deactivatedAt: true,
          company: { select: { deletedAt: true, activatedAt: true } },
        },
      });
      if (
        !membership ||
        membership.deactivatedAt ||
        membership.company.deletedAt ||
        !membership.company.activatedAt
      ) {
        return next(new Error("Company membership required"));
      }

      socket.data.companyId = membership.companyId;
      return next();
    } catch (error) {
      console.error("Socket authentication lookup failed", error);
      return next(new Error("Authentication service unavailable"));
    }
  });

  io.on("connection", (socket) => {
    const companyId = socket.data.companyId;
    void socket.join(companyRoom(companyId));
  });

  socketServers.set(app, io);
  return io;
}

async function publishStockUpdated(
  app: Application,
  companyId: string,
  item: string,
  site: string,
) {
  const io = socketServers.get(app);
  if (!io) return;

  const aggregation = await prisma.movement.aggregate({
    where: { companyId, item, site },
    _sum: { quantity: true },
  });
  io.to(companyRoom(companyId)).emit("stock-updated", {
    item,
    site,
    stockOnHand: aggregation._sum.quantity ?? 0,
  });
}

export async function safePublishStockUpdated(
  app: Application,
  companyId: string,
  item: string,
  site: string,
): Promise<void> {
  try {
    await publishStockUpdated(app, companyId, item, site);
  } catch {
    console.error("Stock update notification failed");
  }
}
