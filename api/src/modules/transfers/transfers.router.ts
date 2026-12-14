import { Response, Router } from "express";
import { prisma } from "../../lib/prisma";
import { requireTenant, TenantRequest } from "../../middleware/tenant";

/**
 * Two-step stock transfers: DRAFT -> DISPATCHED -> RECEIVED.
 *
 * Stock effects are written to the existing append-only Movement ledger.
 * A DRAFT transfer never touches stock.
 */
export const transfersRouter = Router();

transfersRouter.use(requireTenant);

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

transfersRouter.post("/:id/dispatch", async (req: TenantRequest, res: Response, next) => {
  const companyId = req.tenant!.companyId;
  const actor = req.tenant!.actor;

  try {
    const result = await prisma.$transaction(async (tx) => {
      const transfer = await tx.transfer.findFirst({ where: { id: req.params.id, companyId } });
      if (!transfer) {
        throw new TransferError(404, "Transfer not found");
      }
      if (transfer.status === "DISPATCHED" || transfer.status === "RECEIVED") {
        throw new TransferError(409, `Transfer ${transfer.reference} has already been dispatched (status ${transfer.status})`);
      }
      if (transfer.status !== "DRAFT") {
        throw new TransferError(400, `Cannot dispatch a transfer in status ${transfer.status}`);
      }
      if (!transfer.fromSite || !transfer.toSite || transfer.fromSite === transfer.toSite) {
        throw new TransferError(400, "Transfer has invalid source or destination location");
      }
      if (transfer.fromSite === IN_TRANSIT_SITE || transfer.toSite === IN_TRANSIT_SITE) {
        throw new TransferError(400, `${IN_TRANSIT_SITE} is reserved and cannot be a transfer location`);
      }
      if (!Number.isInteger(transfer.quantity) || transfer.quantity <= 0) {
        throw new TransferError(400, "Transfer quantity must be a positive integer");
      }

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

      await tx.transfer.updateMany({
        where: { id: transfer.id, companyId },
        data: { status: "DISPATCHED", dispatchedAt: now },
      });

      return { ...transfer, status: "DISPATCHED" as const, dispatchedAt: now };
    });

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
      if (transfer.status === "RECEIVED") {
        throw new TransferError(409, `Transfer ${transfer.reference} has already been received`);
      }
      if (transfer.status !== "DISPATCHED") {
        throw new TransferError(400, `Cannot receive a transfer in status ${transfer.status}; it must be DISPATCHED first`);
      }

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

      await tx.transfer.updateMany({
        where: { id: transfer.id, companyId },
        data: { status: "RECEIVED", receivedAt: now },
      });

      return { ...transfer, status: "RECEIVED" as const, receivedAt: now };
    });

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
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: "quantity must be a positive integer" });
    }
    if (reference !== undefined && !isNonEmptyString(reference)) {
      return res.status(400).json({ error: "reference must be a non-empty string when provided" });
    }

    const refCode = reference ? reference.trim() : `TRF-${Date.now()}`;

    const existing = await prisma.transfer.findFirst({ where: { companyId, reference: refCode } });
    if (existing) {
      return res.status(409).json({ error: `Transfer reference ${refCode} already exists` });
    }

    const transfer = await prisma.transfer.create({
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
