import { createServer, type Server as HttpServer } from "node:http";
import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import { io as createSocketClient, type Socket } from "socket.io-client";
import type { Server as SocketIOServer } from "socket.io";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { signAccessToken } from "../src/modules/auth/jwt.service";

const databaseUrl = process.env.TENANT_SECURITY_TEST_DATABASE_URL;
const expectedDatabaseName = "stockroom_tenant_security_test";
const realtimeSuite = describe.skipIf(!databaseUrl);
const runId = randomUUID();
const companyA = `realtime-stock-a-${runId}`;
const companyB = `realtime-stock-b-${runId}`;
const userA = `realtime-stock-user-a-${runId}`;
const userB = `realtime-stock-user-b-${runId}`;
const eventItem = `REALTIME-STOCK-EVENT-${runId}`;
const parallelItem = `REALTIME-STOCK-PARALLEL-${runId}`;
const failedItem = `REALTIME-STOCK-FAILED-${runId}`;
const site = "REALTIME-SITE";

realtimeSuite("real-time stock updates PostgreSQL integration", () => {
  let prisma: typeof import("../src/lib/prisma").prisma;
  let app: Express;
  let httpServer: HttpServer;
  let ioServer: SocketIOServer;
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
    if (!databaseUrl) return;

    const parsedUrl = new URL(databaseUrl);
    if (
      parsedUrl.hostname !== "127.0.0.1" ||
      !["55439", "55440"].includes(parsedUrl.port) ||
      decodeURIComponent(parsedUrl.pathname.slice(1)) !== expectedDatabaseName
    ) {
      throw new Error(
        `TENANT_SECURITY_TEST_DATABASE_URL must target the dedicated ${expectedDatabaseName} database on an approved local port`,
      );
    }

    process.env.DATABASE_URL = databaseUrl;
    process.env.JWT_SECRET = "realtime-stock-test-secret-with-at-least-32-bytes";
    prisma = (await import("../src/lib/prisma")).prisma;
    const databaseRows = await prisma.$queryRaw<Array<{ database_name: string }>>`
      SELECT current_database() AS database_name
    `;
    if (databaseRows[0]?.database_name !== expectedDatabaseName) {
      throw new Error("Connected database name did not match the dedicated real-time test database");
    }

    await prisma.company.createMany({
      data: [
        { id: companyA, name: "Real-time Stock A", code: `RSA-${runId}`, activatedAt: new Date() },
        { id: companyB, name: "Real-time Stock B", code: `RSB-${runId}`, activatedAt: new Date() },
      ],
    });
    await prisma.user.createMany({
      data: [
        { id: userA, email: `${userA}@example.com`, passwordHash: "unused-test-hash" },
        { id: userB, email: `${userB}@example.com`, passwordHash: "unused-test-hash" },
      ],
    });
    await prisma.companyMembership.createMany({
      data: [
        { userId: userA, companyId: companyA, role: "OWNER" },
        { userId: userB, companyId: companyB, role: "OWNER" },
      ],
    });

    tokenA = await signAccessToken(userA);
    tokenB = await signAccessToken(userB);
    headersA = { Authorization: `Bearer ${tokenA}`, "x-company-id": companyA };
    app = (await import("../src/app")).createApp();
    httpServer = createServer(app);
    const { attachSocketIO } = await import("../src/socket");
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
    if (!prisma) return;

    if (ioServer) {
      await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    }
    await prisma.movement.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
    await prisma.companyMembership.deleteMany({ where: { companyId: { in: [companyA, companyB] } } });
    await prisma.user.deleteMany({ where: { id: { in: [userA, userB] } } });
    await prisma.company.deleteMany({ where: { id: { in: [companyA, companyB] } } });
    await prisma.$disconnect();
  });

  it("authenticates company rooms and delivers movement events only to that company", async () => {
    const socketA = await connect(tokenA, companyA);
    const socketB = await connect(tokenB, companyB);
    const eventPromise = new Promise<unknown>((resolve) => socketA.once("stock-updated", resolve));

    const response = await request(baseUrl)
      .post("/api/v1/movements")
      .set(headersA)
      .send({ item: eventItem, site, quantity: 9 });

    expect(response.status).toBe(201);
    await expect(eventPromise).resolves.toEqual({ item: eventItem, site, stockOnHand: 9 });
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
          .send({ item: parallelItem, site, quantity }),
      ),
    );
    const successfulQuantities = responses
      .filter((response) => response.status === 201)
      .map((response) => response.body.quantity as number);
    expect(successfulQuantities).toHaveLength(50);

    const stockResponse = await request(baseUrl)
      .get("/api/v1/movements/stock")
      .set(headersA)
      .query({ item: parallelItem, site });
    expect(stockResponse.status).toBe(200);
    expect(stockResponse.body.stockOnHand).toBe(
      successfulQuantities.reduce((total, quantity) => total + quantity, 0),
    );
  });

  it("does not emit when the movement database write fails", async () => {
    const socketA = await connect(tokenA, companyA);
    const movementCreate = vi
      .spyOn(prisma.movement, "create")
      .mockRejectedValueOnce(new Error("simulated movement write failure"));
    try {
      const response = await request(baseUrl)
        .post("/api/v1/movements")
        .set(headersA)
        .send({ item: failedItem, site, quantity: 1 });
      expect(response.status).toBe(500);
      await expectNoStockEvent(socketA);
    } finally {
      movementCreate.mockRestore();
      socketA.close();
    }
  });
});
