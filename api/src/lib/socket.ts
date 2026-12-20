import type { Server } from "socket.io";

export interface StockUpdatedPayload {
  companyId: string;
  item: string;
  site: string;
  newStock: number;
}

let ioInstance: Server | null = null;

export function setIO(io: Server): void {
  ioInstance = io;
}

export function getIO(): Server | null {
  return ioInstance;
}

export function emitStockUpdated(payload: StockUpdatedPayload): void {
  ioInstance?.emit("stock:updated", payload);
}
