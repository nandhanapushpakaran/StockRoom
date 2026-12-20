import { NextFunction, Router, Response } from "express";
import { prisma } from "../../lib/prisma";
import { emitStockUpdated } from "../../lib/socket";
import { requireTenant, TenantRequest } from "../../middleware/tenant";

export const tenantRouter = Router();

tenantRouter.use(requireTenant);

// --- ITEMS (Company-Scoped Item Master & Size-Ratio Sets) ---
tenantRouter.post("/items", async (req: TenantRequest, res: Response) => {
  try {
    const companyId = req.tenant!.companyId;
    const { skuCode, styleCode, colour, size, isSet, setRatio } = req.body ?? {};

    if (!skuCode || !styleCode || !colour || !size) {
      return res.status(400).json({ error: "skuCode, styleCode, colour, and size are required" });
    }

    if (isSet && (!setRatio || typeof setRatio !== "object" || Object.keys(setRatio).length === 0)) {
      return res.status(400).json({ error: "setRatio object is required when isSet is true" });
    }

    const existing = await prisma.item.findUnique({
      where: { companyId_skuCode: { companyId, skuCode: String(skuCode).trim() } },
    });
    if (existing) {
      return res.status(409).json({ error: "SKU already exists for this company" });
    }

    const item = await prisma.item.create({
      data: {
        companyId,
        skuCode: String(skuCode).trim(),
        styleCode: String(styleCode).trim(),
        colour: String(colour).trim(),
        size: String(size).trim(),
        isSet: Boolean(isSet),
        setRatio: isSet ? setRatio : null,
      },
    });

    return res.status(201).json(item);
  } catch (err) {
    return res.status(500).json({ error: "Failed to create item" });
  }
});

tenantRouter.get("/items", async (req: TenantRequest, res: Response) => {
  const companyId = req.tenant!.companyId;
  const { styleCode, skuCode } = req.query;

  const items = await prisma.item.findMany({
    where: {
      companyId,
      ...(styleCode ? { styleCode: String(styleCode) } : {}),
      ...(skuCode ? { skuCode: String(skuCode) } : {}),
    },
    orderBy: { createdAt: "desc" },
  });

  return res.status(200).json({ data: items });
});

// --- COMPANY-SCOPED STOCK & MOVEMENTS ---
tenantRouter.post("/stock/movements", async (req: TenantRequest, res: Response, next: NextFunction) => {
  try {
    const companyId = req.tenant!.companyId;
    const actor = req.tenant!.actor;
    const { item, site, quantity, movementType, reference } = req.body ?? {};

    if (!item || !site || typeof quantity !== "number" || quantity === 0) {
      return res.status(400).json({ error: "item, site, and non-zero quantity are required" });
    }

    const normalizedItem = String(item).trim();
    const normalizedSite = String(site).trim();

    const { movement, newStock } = await prisma.$transaction(async (tx) => {
      const created = await tx.movement.create({
        data: {
          companyId,
          item: normalizedItem,
          site: normalizedSite,
          quantity,
          movementType: movementType ? String(movementType) : "ADJUSTMENT",
          reference: reference ? String(reference) : null,
          actor,
        },
      });

      const agg = await tx.movement.aggregate({
        where: { companyId, item: normalizedItem, site: normalizedSite },
        _sum: { quantity: true },
      });

      return {
        movement: created,
        newStock: agg._sum.quantity ?? 0,
      };
    }, { maxWait: 15_000, timeout: 15_000 });

    emitStockUpdated({
      companyId,
      item: normalizedItem,
      site: normalizedSite,
      newStock,
    });

    return res.status(201).json(movement);
  } catch (err) {
    return next(err);
  }
});

tenantRouter.get("/stock", async (req: TenantRequest, res: Response) => {
  const companyId = req.tenant!.companyId;
  const { item, site } = req.query;

  // Strictly scoped to authenticated companyId — never reads another company's rows
  const movements = await prisma.movement.findMany({
    where: {
      companyId,
      ...(item ? { item: String(item) } : {}),
      ...(site ? { site: String(site) } : {}),
    },
  });

  const grouped = new Map<string, { item: string; site: string; stockOnHand: number }>();
  for (const m of movements) {
    const key = `${m.item}::${m.site}`;
    const curr = grouped.get(key) ?? { item: m.item, site: m.site, stockOnHand: 0 };
    curr.stockOnHand += m.quantity;
    grouped.set(key, curr);
  }

  return res.status(200).json({
    companyId,
    data: Array.from(grouped.values()),
  });
});

// --- BRD RULE 1: CUSTOMER & TAILOR HOLDS ---
tenantRouter.post("/holds", async (req: TenantRequest, res: Response, next: NextFunction) => {
  try {
    const companyId = req.tenant!.companyId;
    const actor = req.tenant!.actor;
    const { item, site, holdType, quantity, reference } = req.body ?? {};

    if (!item || !site || !["CUSTOMER", "TAILOR"].includes(holdType) || typeof quantity !== "number" || quantity <= 0) {
      return res.status(400).json({ error: "Valid item, site, holdType (CUSTOMER|TAILOR), and positive quantity required" });
    }

    const itemKey = String(item);
    const siteKey = String(site);
    const refCode = reference ? String(reference) : `HOLD-${Date.now()}`;

    const result = await prisma.$transaction(async (tx) => {
      // Verify available stock in this company & site before placing hold
      const agg = await tx.movement.aggregate({
        where: { companyId, item: itemKey, site: siteKey },
        _sum: { quantity: true },
      });
      const available = agg._sum.quantity ?? 0;

      if (available < quantity) {
        return { error: `Insufficient available stock (${available}) for hold of ${quantity}` as const };
      }

      const hold = await tx.hold.create({
        data: {
          companyId,
          item: itemKey,
          site: siteKey,
          holdType,
          quantity,
          status: "ACTIVE",
          reference: refCode,
          actor,
        },
      });

      await tx.movement.create({
        data: {
          companyId,
          item: itemKey,
          site: siteKey,
          quantity: -quantity,
          movementType: "HOLD_PLACED",
          reference: refCode,
          actor,
        },
      });

      const updatedAgg = await tx.movement.aggregate({
        where: { companyId, item: itemKey, site: siteKey },
        _sum: { quantity: true },
      });

      return {
        hold,
        newStock: updatedAgg._sum.quantity ?? 0,
      };
    }, { maxWait: 15_000, timeout: 15_000 });

    if ("error" in result) {
      return res.status(400).json({ error: result.error });
    }

    emitStockUpdated({
      companyId,
      item: itemKey,
      site: siteKey,
      newStock: result.newStock,
    });

    return res.status(201).json(result.hold);
  } catch (err) {
    return next(err);
  }
});

tenantRouter.post("/holds/:id/resolve", async (req: TenantRequest, res: Response, next: NextFunction) => {
  try {
    const companyId = req.tenant!.companyId;
    const actor = req.tenant!.actor;
    const { id } = req.params;
    const action = req.body?.action === "COMPLETED" ? "COMPLETED" : "RELEASED";

    const hold = await prisma.hold.findFirst({
      where: { id, companyId },
    });

    if (!hold) {
      return res.status(404).json({ error: "Hold not found for this company" });
    }
    if (hold.status !== "ACTIVE") {
      return res.status(400).json({ error: "Hold is already resolved" });
    }

    const { updated, newStock } = await prisma.$transaction(async (tx) => {
      const resolvedHold = await tx.hold.update({
        where: { id: hold.id },
        data: { status: action, resolvedAt: new Date() },
      });

      // If RELEASED back to floor, restore available quantity via append-only movement
      if (action === "RELEASED") {
        await tx.movement.create({
          data: {
            companyId,
            item: hold.item,
            site: hold.site,
            quantity: hold.quantity,
            movementType: "HOLD_RELEASED",
            reference: hold.reference,
            actor,
          },
        });

        const agg = await tx.movement.aggregate({
          where: { companyId, item: hold.item, site: hold.site },
          _sum: { quantity: true },
        });

        return {
          updated: resolvedHold,
          newStock: agg._sum.quantity ?? 0,
        };
      }

      return {
        updated: resolvedHold,
        newStock: null as number | null,
      };
    }, { maxWait: 15_000, timeout: 15_000 });

    if (newStock !== null) {
      emitStockUpdated({
        companyId,
        item: hold.item,
        site: hold.site,
        newStock,
      });
    }

    return res.status(200).json(updated);
  } catch (err) {
    return next(err);
  }
});

// --- BRD RULE 2: FIXED SIZE-RATIO SETS UNPACK ---
tenantRouter.post("/sets/unpack", async (req: TenantRequest, res: Response, next: NextFunction) => {
  try {
    const companyId = req.tenant!.companyId;
    const actor = req.tenant!.actor;
    const { setSkuCode, site, setsToUnpack } = req.body ?? {};

    if (!setSkuCode || !site || typeof setsToUnpack !== "number" || setsToUnpack <= 0) {
      return res.status(400).json({ error: "setSkuCode, site, and positive setsToUnpack are required" });
    }

    const setItem = await prisma.item.findUnique({
      where: { companyId_skuCode: { companyId, skuCode: String(setSkuCode) } },
    });

    if (!setItem || !setItem.isSet || !setItem.setRatio) {
      return res.status(404).json({ error: "Set SKU not found for this company" });
    }

    const siteKey = String(site);
    const ratio = setItem.setRatio as Record<string, number>;
    const unpackRef = `UNPACK-${Date.now()}`;

    const result = await prisma.$transaction(async (tx) => {
      const agg = await tx.movement.aggregate({
        where: { companyId, item: setItem.skuCode, site: siteKey },
        _sum: { quantity: true },
      });
      const setStock = agg._sum.quantity ?? 0;

      if (setStock < setsToUnpack) {
        return { error: `Insufficient set stock (${setStock}) to unpack ${setsToUnpack} sets` as const };
      }

      const stockUpdates: Array<{ companyId: string; item: string; site: string; newStock: number }> = [];

      // Deduct intact sets
      await tx.movement.create({
        data: {
          companyId,
          item: setItem.skuCode,
          site: siteKey,
          quantity: -setsToUnpack,
          movementType: "SET_UNPACK",
          reference: unpackRef,
          actor,
        },
      });
      const setAgg = await tx.movement.aggregate({
        where: { companyId, item: setItem.skuCode, site: siteKey },
        _sum: { quantity: true },
      });
      stockUpdates.push({
        companyId,
        item: setItem.skuCode,
        site: siteKey,
        newStock: setAgg._sum.quantity ?? 0,
      });

      // Credit individual size SKUs (<styleCode>-<colour>-<size>)
      const unpackedSizes: Array<{ skuCode: string; quantityAdded: number }> = [];
      for (const [size, qtyPerSet] of Object.entries(ratio)) {
        const childSku = `${setItem.styleCode}-${setItem.colour}-${size}`;
        const totalQty = qtyPerSet * setsToUnpack;

        await tx.movement.create({
          data: {
            companyId,
            item: childSku,
            site: siteKey,
            quantity: totalQty,
            movementType: "SET_UNPACK",
            reference: unpackRef,
            actor,
          },
        });
        const childAgg = await tx.movement.aggregate({
          where: { companyId, item: childSku, site: siteKey },
          _sum: { quantity: true },
        });
        stockUpdates.push({
          companyId,
          item: childSku,
          site: siteKey,
          newStock: childAgg._sum.quantity ?? 0,
        });
        unpackedSizes.push({ skuCode: childSku, quantityAdded: totalQty });
      }

      return { unpackedSizes, stockUpdates };
    }, { maxWait: 15_000, timeout: 15_000 });

    if ("error" in result) {
      return res.status(400).json({ error: result.error });
    }

    for (const update of result.stockUpdates) {
      emitStockUpdated(update);
    }

    return res.status(200).json({
      reference: unpackRef,
      setSkuCode: setItem.skuCode,
      setsUnpacked: setsToUnpack,
      unpackedSizes: result.unpackedSizes,
    });
  } catch (err) {
    return next(err);
  }
});
