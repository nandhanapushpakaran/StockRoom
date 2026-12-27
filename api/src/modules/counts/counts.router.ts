import { Prisma, StockCountStatus } from "@prisma/client";
import { Response, Router } from "express";
import { prisma } from "../../lib/prisma";
import { requireTenantRole, TenantRequest } from "../../middleware/tenant";
import { safePublishStockUpdated } from "../../socket";

export const countsRouter = Router();

class CountError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function handleCountError(err: unknown, res: Response, next: (err?: unknown) => void) {
  if (err instanceof CountError) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2034") {
    return res.status(409).json({ error: "Stock changed during approval; no changes were applied" });
  }
  return next(err);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

async function lockStock(tx: Prisma.TransactionClient, companyId: string, item: string, site: string) {
  const lockKey = JSON.stringify([companyId, item, site]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0::bigint))`;
}

countsRouter.post("/", async (req: TenantRequest, res: Response, next) => {
  const { item, site, countedQuantity } = req.body ?? {};
  if (!isNonEmptyString(item)) {
    return res.status(400).json({ error: "item is required and must be a non-empty string" });
  }
  if (!isNonEmptyString(site)) {
    return res.status(400).json({ error: "site is required and must be a non-empty string" });
  }
  if (
    typeof countedQuantity !== "number" ||
    !Number.isInteger(countedQuantity) ||
    countedQuantity < 0 ||
    countedQuantity > 2_147_483_647
  ) {
    return res.status(400).json({ error: "countedQuantity must be a non-negative integer" });
  }

  try {
    const companyId = req.tenant!.companyId;
    const aggregation = await prisma.movement.aggregate({
      where: { companyId, item: item.trim(), site: site.trim() },
      _sum: { quantity: true },
    });
    const systemQuantity = aggregation._sum.quantity ?? 0;
    const difference = countedQuantity - systemQuantity;
    const status: StockCountStatus = difference === 0 ? "NO_DIFFERENCE" : "PENDING_APPROVAL";

    const count = await prisma.stockCount.create({
      data: {
        companyId,
        item: item.trim(),
        site: site.trim(),
        countedQuantity,
        systemQuantity,
        difference,
        status,
        actor: req.tenant!.actor,
      },
    });

    return res.status(201).json(count);
  } catch (err) {
    return next(err);
  }
});

countsRouter.get("/", async (req: TenantRequest, res: Response, next) => {
  try {
    const item = typeof req.query.item === "string" ? req.query.item.trim() : undefined;
    const site = typeof req.query.site === "string" ? req.query.site.trim() : undefined;
    const counts = await prisma.stockCount.findMany({
      where: {
        companyId: req.tenant!.companyId,
        ...(item ? { item } : {}),
        ...(site ? { site } : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    return res.status(200).json({ data: counts });
  } catch (err) {
    return next(err);
  }
});

countsRouter.post("/:id/approve", requireTenantRole("OWNER", "ADMIN"), async (req: TenantRequest, res: Response, next) => {
  try {
    const companyId = req.tenant!.companyId;
    const actor = req.tenant!.actor;
    const result = await prisma.$transaction(
      async (tx) => {
        const initial = await tx.stockCount.findFirst({
          where: { id: req.params.id, companyId },
        });
        if (!initial) {
          throw new CountError(404, "Stock count not found");
        }
        if (initial.status !== "PENDING_APPROVAL") {
          throw new CountError(409, "Only pending stock counts can be approved");
        }

        await lockStock(tx, companyId, initial.item, initial.site);

        const count = await tx.stockCount.findFirst({
          where: { id: req.params.id, companyId },
        });
        if (!count) {
          throw new CountError(404, "Stock count not found");
        }
        if (count.status !== "PENDING_APPROVAL") {
          throw new CountError(409, "Only pending stock counts can be approved");
        }

        const aggregation = await tx.movement.aggregate({
          where: { companyId, item: count.item, site: count.site },
          _sum: { quantity: true },
        });
        const currentQuantity = aggregation._sum.quantity ?? 0;
        if (currentQuantity !== count.systemQuantity) {
          throw new CountError(409, "Stock changed since the count was recorded; record a new count");
        }

        const approvedAt = new Date();
        const updated = await tx.stockCount.updateMany({
          where: { id: count.id, companyId, status: "PENDING_APPROVAL" },
          data: { status: "APPROVED", approvedAt, approvedBy: actor },
        });
        if (updated.count !== 1) {
          throw new CountError(409, "Stock count was modified by a concurrent request; no changes were applied");
        }

        await tx.movement.create({
          data: {
            companyId,
            item: count.item,
            site: count.site,
            quantity: count.difference,
            movementType: "COUNT_ADJUSTMENT",
            reference: count.id,
            actor,
          },
        });

        return { ...count, status: "APPROVED" as const, approvedAt, approvedBy: actor };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (result.difference !== 0) {
      await safePublishStockUpdated(req.app, companyId, result.item, result.site);
    }
    return res.status(200).json(result);
  } catch (err) {
    return handleCountError(err, res, next);
  }
});
