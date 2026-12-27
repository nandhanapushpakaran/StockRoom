import { Response, Router } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { TenantRequest } from "../../middleware/tenant";
import { safePublishStockUpdated } from "../../socket";
import { checkTransition, TransferStatusValue } from "./transfer-status";

/**
 * Two-step stock transfers: DRAFT -> DISPATCHED -> RECEIVED.
 *
 * Stock effects are written to the existing append-only Movement ledger.
 * A DRAFT transfer never touches stock.
 */
export const transfersRouter = Router();

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

/** Reserved ledger site holding stock that has left the source but not yet arrived. */
export const IN_TRANSIT_SITE = "IN_TRANSIT";

class TransferError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

function handleTransferError(err: unknown, res: Response, next: (err?: unknown) => void) {
  if (err instanceof TransferError) {
    return res.status(err.status).json({ error: err.message });
  }
  return next(err);
}

function assertTransition(from: TransferStatusValue, to: TransferStatusValue, reference: string) {
  const check = checkTransition(from, to);
  if (!check.ok) {
    throw new TransferError(check.status ?? 400, `${check.error} (transfer ${reference})`);
  }
}

/**
 * Compare-and-set status update. Only succeeds if the row is still in the
 * expected status, so concurrent/duplicate requests cannot both apply the
 * same step; the loser's transaction (including its ledger rows) rolls back.
 */
async function guardedStatusUpdate(
  tx: Prisma.TransactionClient,
  id: string,
  companyId: string,
  from: TransferStatusValue,
  data: Prisma.TransferUpdateManyMutationInput,
) {
  const { count } = await tx.transfer.updateMany({ where: { id, companyId, status: from }, data });
  if (count !== 1) {
    throw new TransferError(409, "Transfer was modified by a concurrent request; no changes were applied");
  }
}

function isDuplicateReferenceError(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") {
    return false;
  }
  const target = err.meta?.target;
  return (
    Array.isArray(target) &&
    target.length === 2 &&
    target.includes("companyId") &&
    target.includes("reference")
  );
}

/**
 * Acquires a PostgreSQL transaction-level advisory lock scoped to a single
 * (companyId, item, fromSite) tuple so concurrent dispatches of different
 * transfers serialize their stock check and debit until commit/rollback.
 */
async function lockSourceStock(
  tx: Prisma.TransactionClient,
  companyId: string,
  item: string,
  fromSite: string,
) {
  const lockKey = JSON.stringify([companyId, item, fromSite]);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0::bigint))`;
}

transfersRouter.post("/:id/dispatch", async (req: TenantRequest, res: Response, next) => {
  const companyId = req.tenant!.companyId;
  const actor = req.tenant!.actor;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const initial = await tx.transfer.findFirst({ where: { id: req.params.id, companyId } });
      if (!initial) {
        throw new TransferError(404, "Transfer not found");
      }
      if (!initial.fromSite || !initial.toSite || initial.fromSite === initial.toSite) {
        throw new TransferError(400, "Transfer has invalid source or destination location");
      }
      if (initial.fromSite === IN_TRANSIT_SITE || initial.toSite === IN_TRANSIT_SITE) {
        throw new TransferError(400, `${IN_TRANSIT_SITE} is reserved and cannot be a transfer location`);
      }
      if (!Number.isInteger(initial.quantity) || initial.quantity <= 0) {
        throw new TransferError(400, "Transfer quantity must be a positive integer");
      }

      await lockSourceStock(tx, companyId, initial.item, initial.fromSite);

      // Re-read after acquiring the lock so duplicate concurrent dispatches
      // see the committed status (409) rather than a post-debit stock error (400).
      const transfer = await tx.transfer.findFirst({ where: { id: req.params.id, companyId } });
      if (!transfer) {
        throw new TransferError(404, "Transfer not found");
      }
      assertTransition(transfer.status, "DISPATCHED", transfer.reference);

      const agg = await tx.movement.aggregate({
        where: { companyId, item: transfer.item, site: transfer.fromSite },
        _sum: { quantity: true },
      });
      const available = agg._sum.quantity ?? 0;
      if (available < transfer.quantity) {
        throw new TransferError(
          400,
          `Insufficient stock at ${transfer.fromSite}: available ${available}, requested ${transfer.quantity}`,
        );
      }

      const now = new Date();
      await tx.movement.create({
        data: {
          companyId,
          item: transfer.item,
          site: transfer.fromSite,
          quantity: -transfer.quantity,
          movementType: "TRANSFER_DISPATCH",
          reference: transfer.reference,
          actor,
        },
      });
      await tx.movement.create({
        data: {
          companyId,
          item: transfer.item,
          site: IN_TRANSIT_SITE,
          quantity: transfer.quantity,
          movementType: "TRANSFER_DISPATCH",
          reference: transfer.reference,
          actor,
        },
      });

      await guardedStatusUpdate(tx, transfer.id, companyId, "DRAFT", { status: "DISPATCHED", dispatchedAt: now });

      return { ...transfer, status: "DISPATCHED" as const, dispatchedAt: now };
    });

    await Promise.all([
      safePublishStockUpdated(req.app, companyId, result.item, result.fromSite),
      safePublishStockUpdated(req.app, companyId, result.item, IN_TRANSIT_SITE),
    ]);
    return res.status(200).json(result);
  } catch (err) {
    return handleTransferError(err, res, next);
  }
});

transfersRouter.post("/:id/receive", async (req: TenantRequest, res: Response, next) => {
  const companyId = req.tenant!.companyId;
  const actor = req.tenant!.actor;
  const requested = req.body?.quantity;

  if (requested !== undefined && (typeof requested !== "number" || !Number.isInteger(requested) || requested <= 0)) {
    return res.status(400).json({ error: "quantity must be a positive integer when provided" });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const transfer = await tx.transfer.findFirst({ where: { id: req.params.id, companyId } });
      if (!transfer) {
        throw new TransferError(404, "Transfer not found");
      }
      assertTransition(transfer.status, "RECEIVED", transfer.reference);

      // Initial implementation: transfers are received in full.
      const quantity = requested ?? transfer.quantity;
      if (quantity > transfer.quantity) {
        throw new TransferError(400, `Received quantity ${quantity} exceeds dispatched quantity ${transfer.quantity}`);
      }
      if (quantity !== transfer.quantity) {
        throw new TransferError(400, `Partial receipts are not supported; expected quantity ${transfer.quantity}`);
      }

      const now = new Date();
      await tx.movement.create({
        data: {
          companyId,
          item: transfer.item,
          site: IN_TRANSIT_SITE,
          quantity: -quantity,
          movementType: "TRANSFER_RECEIPT",
          reference: transfer.reference,
          actor,
        },
      });
      await tx.movement.create({
        data: {
          companyId,
          item: transfer.item,
          site: transfer.toSite,
          quantity,
          movementType: "TRANSFER_RECEIPT",
          reference: transfer.reference,
          actor,
        },
      });

      await guardedStatusUpdate(tx, transfer.id, companyId, "DISPATCHED", { status: "RECEIVED", receivedAt: now });

      return { ...transfer, status: "RECEIVED" as const, receivedAt: now };
    });

    await Promise.all([
      safePublishStockUpdated(req.app, companyId, result.item, IN_TRANSIT_SITE),
      safePublishStockUpdated(req.app, companyId, result.item, result.toSite),
    ]);
    return res.status(200).json(result);
  } catch (err) {
    return handleTransferError(err, res, next);
  }
});

transfersRouter.post("/", async (req: TenantRequest, res: Response, next) => {
  try {
    const companyId = req.tenant!.companyId;
    const actor = req.tenant!.actor;
    const { item, fromSite, toSite, quantity, reference } = req.body ?? {};

    if (!isNonEmptyString(item)) {
      return res.status(400).json({ error: "item is required and must be a non-empty string" });
    }
    if (!isNonEmptyString(fromSite) || !isNonEmptyString(toSite)) {
      return res.status(400).json({ error: "fromSite and toSite are required and must be non-empty strings" });
    }
    if (fromSite.trim() === toSite.trim()) {
      return res.status(400).json({ error: "fromSite and toSite must be different" });
    }
    if (fromSite.trim() === IN_TRANSIT_SITE || toSite.trim() === IN_TRANSIT_SITE) {
      return res.status(400).json({ error: `${IN_TRANSIT_SITE} is reserved and cannot be a transfer location` });
    }
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: "quantity must be a positive integer" });
    }
    if (reference !== undefined && !isNonEmptyString(reference)) {
      return res.status(400).json({ error: "reference must be a non-empty string when provided" });
    }

    const refCode = reference
      ? reference.trim()
      : `TRF-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;

    const existing = await prisma.transfer.findFirst({ where: { companyId, reference: refCode } });
    if (existing) {
      return res.status(409).json({ error: `Transfer reference ${refCode} already exists` });
    }

    let transfer;
    try {
      transfer = await prisma.transfer.create({
        data: {
          companyId,
          reference: refCode,
          item: item.trim(),
          fromSite: fromSite.trim(),
          toSite: toSite.trim(),
          quantity,
          status: "DRAFT",
          actor,
        },
      });
    } catch (err) {
      if (isDuplicateReferenceError(err)) {
        return res.status(409).json({ error: `Transfer reference ${refCode} already exists` });
      }
      throw err;
    }

    return res.status(201).json(transfer);
  } catch (err) {
    return next(err);
  }
});

transfersRouter.get("/", async (req: TenantRequest, res: Response, next) => {
  try {
    const companyId = req.tenant!.companyId;
    const transfers = await prisma.transfer.findMany({
      where: { companyId },
      orderBy: { createdAt: "desc" },
    });
    return res.status(200).json({ data: transfers });
  } catch (err) {
    return next(err);
  }
});

transfersRouter.get("/in-transit", async (req: TenantRequest, res: Response, next) => {
  try {
    const companyId = req.tenant!.companyId;

    const transfers = await prisma.transfer.findMany({
      where: { companyId, status: "DISPATCHED" },
      orderBy: { dispatchedAt: "asc" },
    });

    // Balances come from the ledger (source of truth), not from the transfer rows.
    const movements = await prisma.movement.findMany({
      where: { companyId, site: IN_TRANSIT_SITE },
    });
    const byItem = new Map<string, number>();
    for (const m of movements) {
      byItem.set(m.item, (byItem.get(m.item) ?? 0) + m.quantity);
    }
    const balances = Array.from(byItem.entries())
      .filter(([, qty]) => qty !== 0)
      .map(([item, inTransit]) => ({ item, site: IN_TRANSIT_SITE, inTransit }));

    return res.status(200).json({
      companyId,
      totalInTransit: balances.reduce((sum, b) => sum + b.inTransit, 0),
      balances,
      transfers,
    });
  } catch (err) {
    return next(err);
  }
});

transfersRouter.get("/:id", async (req: TenantRequest, res: Response, next) => {
  try {
    const companyId = req.tenant!.companyId;
    const transfer = await prisma.transfer.findFirst({ where: { id: req.params.id, companyId } });
    if (!transfer) {
      return res.status(404).json({ error: "Transfer not found" });
    }
    return res.status(200).json(transfer);
  } catch (err) {
    return next(err);
  }
});

// Transfers change state only through the dispatch/receive workflow.
// Direct edits (e.g. returning a transfer to DRAFT) are rejected.
function workflowOnly(_req: TenantRequest, res: Response) {
  res.setHeader("Allow", "GET");
  return res.status(405).json({
    error: "Method Not Allowed: transfer status changes only via /dispatch and /receive (DRAFT -> DISPATCHED -> RECEIVED)",
  });
}

transfersRouter.put("/:id", workflowOnly);
transfersRouter.patch("/:id", workflowOnly);
transfersRouter.delete("/:id", workflowOnly);
