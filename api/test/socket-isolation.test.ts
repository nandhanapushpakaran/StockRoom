import http from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "socket.io";
import { io as createClient, type Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  emitStockUpdated,
  onSocketConnection,
  setIO,
  socketAuthMiddleware,
  type StockUpdatedPayload,
} from "../src/lib/socket";

function waitForConnect(socket: ClientSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for socket connect")), 3000);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("connect_error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function waitForConnectError(socket: ClientSocket): Promise<Error> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for connect_error")), 3000);
    socket.once("connect", () => {
      clearTimeout(timer);
      reject(new Error("Expected connection to be rejected, but it succeeded"));
    });
    socket.once("connect_error", (err) => {
      clearTimeout(timer);
      resolve(err);
    });
  });
}

describe("Socket.IO Tenant Room Isolation", () => {
  const companyA = "comp-socket-a";
  const companyB = "comp-socket-b";
  let httpServer: http.Server;
  let io: Server;
  let baseUrl: string;
  const openClients: ClientSocket[] = [];

  beforeAll(async () => {
    httpServer = http.createServer();
    io = new Server(httpServer, {
      cors: {
        origin: "*",
        methods: ["GET", "POST"],
      },
    });
    setIO(io);
    io.use(socketAuthMiddleware);
    io.on("connection", onSocketConnection);

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });

    const address = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    for (const client of openClients) {
      if (client.connected || client.active) {
        client.disconnect();
      }
    }
    setIO(null);
    await new Promise<void>((resolve) => {
      io.close(() => {
        if (httpServer.listening) {
          httpServer.close(() => resolve());
        } else {
          resolve();
        }
      });
    });
  });

  it("delivers Company A stock:updated events only to Company A and rejects unauthenticated clients", async () => {
    const clientA = createClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      extraHeaders: {
        "x-company-id": companyA,
        "x-actor": "user-a",
      },
    });
    const clientB = createClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      extraHeaders: {
        authorization: `Bearer company:${companyB}:user-b`,
      },
    });
    const unauthClient = createClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
    });

    openClients.push(clientA, clientB, unauthClient);

    const receivedA: StockUpdatedPayload[] = [];
    const receivedB: StockUpdatedPayload[] = [];
    const receivedUnauth: StockUpdatedPayload[] = [];

    clientA.on("stock:updated", (payload: StockUpdatedPayload) => receivedA.push(payload));
    clientB.on("stock:updated", (payload: StockUpdatedPayload) => receivedB.push(payload));
    unauthClient.on("stock:updated", (payload: StockUpdatedPayload) => receivedUnauth.push(payload));

    // (a) & (b) Authenticated clients connect; (c) unauthenticated client is rejected
    const [, , authError] = await Promise.all([
      waitForConnect(clientA),
      waitForConnect(clientB),
      waitForConnectError(unauthClient),
    ]);

    expect(authError.message).toBe("Unauthorized: missing tenant company context");
    expect(unauthClient.connected).toBe(false);

    // Client B attempts arbitrary client-driven room joins (must have no effect)
    clientB.emit("join", `company:${companyA}`);
    clientB.emit("joinRoom", companyA);
    clientB.emit("subscribe", { companyId: companyA });

    const payloadA: StockUpdatedPayload = {
      companyId: companyA,
      item: "SKU-RED-M",
      site: "STORE-1",
      newStock: 42,
    };

    const eventAPromise = new Promise<StockUpdatedPayload>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for Company A event")), 3000);
      clientA.once("stock:updated", (payload: StockUpdatedPayload) => {
        clearTimeout(timer);
        resolve(payload);
      });
    });

    emitStockUpdated(payloadA);
    // Missing companyId must be ignored and not broadcast
    emitStockUpdated({ companyId: "", item: "SKU-NO-TENANT", site: "STORE-1", newStock: 999 });

    const gotA = await eventAPromise;
    expect(gotA).toEqual(payloadA);

    // Give a short window to verify neither Company B nor the unauthenticated client receives anything
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(receivedA).toEqual([payloadA]);
    expect(receivedB).toEqual([]);
    expect(receivedUnauth).toEqual([]);
  });

  it("supports handshake.auth fallback for authenticated Socket.IO connections", async () => {
    const authClient = createClient(baseUrl, {
      transports: ["websocket"],
      reconnection: false,
      auth: {
        token: `company:${companyB}:auth-user`,
      },
    });
    openClients.push(authClient);

    await waitForConnect(authClient);

    const payloadB: StockUpdatedPayload = {
      companyId: companyB,
      item: "SKU-BLUE-L",
      site: "STORE-2",
      newStock: 18,
    };

    const receivedPromise = new Promise<StockUpdatedPayload>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for Company B event")), 3000);
      authClient.once("stock:updated", (payload: StockUpdatedPayload) => {
        clearTimeout(timer);
        resolve(payload);
      });
    });

    emitStockUpdated(payloadB);
    expect(await receivedPromise).toEqual(payloadB);
  });
});
