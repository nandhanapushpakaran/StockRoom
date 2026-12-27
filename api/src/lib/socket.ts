import type { Server, Socket } from "socket.io";
import {
  extractTenantFromHeaders,
  type HeaderLike,
  type TenantContext,
} from "../middleware/tenant";

export interface StockUpdatedPayload {
  companyId: string;
  item: string;
  site: string;
  newStock: number;
}

let ioInstance: Server | null = null;

export function getCompanyRoom(companyId: string): string {
  return `company:${companyId}`;
}

export function setIO(io: Server | null): void {
  ioInstance = io;
}

export function getIO(): Server | null {
  return ioInstance;
}

export function emitStockUpdated(payload: StockUpdatedPayload): void {
  const companyId = payload.companyId?.trim();
  if (!companyId) {
    return;
  }

  ioInstance?.to(getCompanyRoom(companyId)).emit("stock:updated", payload);
}

export function socketAuthMiddleware(socket: Socket, next: (err?: Error) => void): void {
  const auth = socket.handshake.auth ?? {};
  const headers = socket.handshake.headers ?? {};

  const mergedHeaders: HeaderLike = {
    "x-company-id":
      headers["x-company-id"] ??
      (typeof auth.companyId === "string"
        ? auth.companyId
        : typeof auth["x-company-id"] === "string"
          ? auth["x-company-id"]
          : undefined),
    authorization:
      headers.authorization ??
      (typeof auth.authorization === "string"
        ? auth.authorization
        : typeof auth.token === "string"
          ? auth.token.startsWith("Bearer ")
            ? auth.token
            : `Bearer ${auth.token}`
          : undefined),
    "x-actor":
      headers["x-actor"] ??
      (typeof auth.actor === "string"
        ? auth.actor
        : typeof auth["x-actor"] === "string"
          ? auth["x-actor"]
          : undefined),
  };

  const tenant = extractTenantFromHeaders(mergedHeaders);
  if (!tenant) {
    return next(new Error("Unauthorized: missing tenant company context"));
  }

  socket.data.tenant = tenant;
  return next();
}

export function onSocketConnection(socket: Socket): void {
  const tenant = socket.data.tenant as TenantContext | undefined;
  if (!tenant?.companyId) {
    socket.disconnect(true);
    return;
  }

  const room = getCompanyRoom(tenant.companyId);
  socket.join(room);
  console.log(`Socket connected: ${socket.id} (company: ${tenant.companyId})`);

  socket.on("disconnect", (reason) => {
    console.log(`Socket disconnected: ${socket.id} (${reason})`);
  });
}
