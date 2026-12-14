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
