import { createServer, type Server as HttpServer } from "node:http";
import type { Express } from "express";
import request from "supertest";
import { io as createSocketClient, type Socket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/lib/prisma";
import { attachSocketIO } from "../src/socket";
import { installAuthLookupMocks, tenantHeaders } from "./auth-test-helpers";

interface MockMovement {
  id: string;
  companyId: string;
  item: string;
  site: string;
  quantity: number;
  actor: string;
  createdAt: Date;
}

const runId = `${Date.now()}-${process.pid}`;
const companyA = `realtime-memory-a-${runId}`;
const companyB = `realtime-memory-b-${runId}`;
const userA = `realtime-memory-user-a-${runId}`;
const userB = `realtime-memory-user-b-${runId}`;
const item = `REALTIME-MEMORY-${runId}`;
const site = "REALTIME-SITE";
const mockMovements: MockMovement[] = [];
let failNextMovementCreate = false;
let failNextMovementAggregate = false;

describe("real-time stock updates Socket.IO integration", () => {
  let app: Express;
  let httpServer: HttpServer;
  let ioServer: ReturnType<typeof attachSocketIO>;
  let baseUrl: string;
  let tokenA: string;
  let tokenB: string;
  let headersA: Record<string, string>;

  async function connect(token: string, selectedCompanyId: string) {
    const socket = createSocketClient(baseUrl, {
      auth: { token, companyId: selectedCompanyId },
      transports: ["websocket"],
      reconnection: false,
      timeout: 5000,
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("connect_error", reject);
    });
    return socket;
  }

  async function expectNoStockEvent(socket: Socket) {
    const received = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        socket.off("stock-updated", onUpdate);
        resolve(false);
      }, 200);
      const onUpdate = () => {
        clearTimeout(timer);
        resolve(true);
      };
      socket.once("stock-updated", onUpdate);
    });
    expect(received).toBe(false);
  }

  beforeAll(async () => {
    const authMocks = installAuthLookupMocks();
    authMocks.setUser(userA);
    authMocks.setUser(userB);
    authMocks.setMembership(userA, companyA, "OWNER");
    authMocks.setMembership(userB, companyB, "OWNER");

    vi.spyOn(prisma.movement, "create").mockImplementation((async ({ data }: {
      data: Pick<MockMovement, "companyId" | "item" | "site" | "quantity" | "actor">
    }) => {
      if (failNextMovementCreate) {
        failNextMovementCreate = false;
        throw new Error("simulated movement write failure");
      }

      const movement: MockMovement = {
        id: `mock-${mockMovements.length + 1}`,
        companyId: data.companyId,
        item: data.item,
        site: data.site,
        quantity: data.quantity,
        actor: data.actor,
        createdAt: new Date(),
      };
      mockMovements.push(movement);
      return movement;
    }) as never);
    vi.spyOn(prisma.movement, "aggregate").mockImplementation((async ({ where }: {
      where: { companyId: string; item: string; site: string }
    }) => {
      if (failNextMovementAggregate) {
        failNextMovementAggregate = false;
        throw new Error("sensitive database connection details");
      }

      const quantity = mockMovements
        .filter((movement) =>
          movement.companyId === where.companyId &&
          movement.item === where.item &&
          movement.site === where.site,
        )
        .reduce((sum, movement) => sum + movement.quantity, 0);
      return { _sum: { quantity } };
    }) as never);

    tokenA = await (await import("../src/modules/auth/jwt.service")).signAccessToken(userA);
    tokenB = await (await import("../src/modules/auth/jwt.service")).signAccessToken(userB);
    headersA = await tenantHeaders(userA, companyA);
    app = (await import("../src/app")).createApp();
    httpServer = createServer(app);
    ioServer = attachSocketIO(httpServer, app);
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", resolve);
    });
    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Could not determine the real-time test server address");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    if (ioServer) {
      await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    }
    mockMovements.length = 0;
    vi.restoreAllMocks();
  });

  it("authenticates company rooms and isolates stock update events", async () => {
    const socketA = await connect(tokenA, companyA);
    const socketB = await connect(tokenB, companyB);
    const eventPromise = new Promise<unknown>((resolve) => socketA.once("stock-updated", resolve));
    const response = await request(baseUrl)
      .post("/api/v1/movements")
      .set(headersA)
      .send({ item, site, quantity: 9 });

    expect(response.status).toBe(201);
    await expect(eventPromise).resolves.toEqual({ item, site, stockOnHand: 9 });
    await expectNoStockEvent(socketB);

    const unauthorizedSocket = createSocketClient(baseUrl, {
      auth: { token: tokenA, companyId: companyB },
      transports: ["websocket"],
      reconnection: false,
      timeout: 5000,
    });
    const connectionError = new Promise<Error>((resolve) => {
      unauthorizedSocket.once("connect_error", resolve);
    });
    await expect(connectionError).resolves.toBeInstanceOf(Error);
    unauthorizedSocket.close();
    socketA.close();
    socketB.close();
  });

  it("keeps all 50 parallel authenticated movements in the final stock balance", async () => {
    const quantities = Array.from({ length: 50 }, (_, index) => index + 1);
    const responses = await Promise.all(
      quantities.map((quantity) =>
        request(baseUrl)
          .post("/api/v1/movements")
          .set(headersA)
          .send({ item: `${item}-PARALLEL`, site, quantity }),
      ),
    );
    const successfulQuantities = responses
      .filter((response) => response.status === 201)
      .map((response) => response.body.quantity as number);
    expect(successfulQuantities).toHaveLength(50);

    const stockResponse = await request(baseUrl)
      .get("/api/v1/movements/stock")
      .set(headersA)
      .query({ item: `${item}-PARALLEL`, site });
    expect(stockResponse.status).toBe(200);
    expect(stockResponse.body.stockOnHand).toBe(
      successfulQuantities.reduce((total, quantity) => total + quantity, 0),
    );
  }, 30000);

  it("does not emit when the movement database write fails", async () => {
    const socketA = await connect(tokenA, companyA);
    failNextMovementCreate = true;
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await request(baseUrl)
        .post("/api/v1/movements")
        .set(headersA)
        .send({ item: `${item}-FAILED`, site, quantity: 1 });
      expect(response.status).toBe(500);
      await expectNoStockEvent(socketA);
    } finally {
      errorLog.mockRestore();
      socketA.close();
    }
  });

  it("returns the saved movement when stock notification aggregation fails", async () => {
    const socketA = await connect(tokenA, companyA);
    failNextMovementAggregate = true;
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await request(baseUrl)
        .post("/api/v1/movements")
        .set(headersA)
        .send({ item: `${item}-NOTIFICATION-FAILURE`, site, quantity: 4 });

      expect(response.status).toBe(201);
      expect(response.body.quantity).toBe(4);
      await expectNoStockEvent(socketA);
      expect(errorLog).toHaveBeenCalledWith("Stock update notification failed");
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain("sensitive database connection details");

      const stockResponse = await request(baseUrl)
        .get("/api/v1/movements/stock")
        .set(headersA)
        .query({ item: `${item}-NOTIFICATION-FAILURE`, site });
      expect(stockResponse.body.stockOnHand).toBe(4);
    } finally {
      failNextMovementAggregate = false;
      errorLog.mockRestore();
      socketA.close();
    }
  });
});
