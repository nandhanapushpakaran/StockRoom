import { Request, Response, Router } from "express";
import { prisma } from "../../lib/prisma";
import { TenantRequest } from "../../middleware/tenant";
import { safePublishStockUpdated } from "../../socket";

const movementsRouter = Router();

function methodNotAllowed(_req: Request, res: Response) {
  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({
    error: "Method Not Allowed: Movement ledger is append-only",
  });
}

movementsRouter.post("/", async (req: TenantRequest, res: Response, next) => {
  try {
    const { item, site, quantity } = req.body ?? {};

    if (typeof item !== "string" || item.trim() === "") {
      return res.status(400).json({ error: "item is required and must be a non-empty string" });
    }
    if (typeof site !== "string" || site.trim() === "") {
      return res.status(400).json({ error: "site is required and must be a non-empty string" });
    }
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity === 0) {
      return res.status(400).json({ error: "quantity must be a non-zero integer" });
    }
    const movement = await prisma.movement.create({
      data: {
        companyId: req.tenant!.companyId,
        item: item.trim(),
        site: site.trim(),
        quantity,
        actor: req.tenant!.actor,
      },
    });

    await safePublishStockUpdated(
      req.app,
      req.tenant!.companyId,
      movement.item,
      movement.site,
    );

    return res.status(201).json(movement);
  } catch (err) {
    return next(err);
  }
});

movementsRouter.get("/stock", async (req: TenantRequest, res: Response, next) => {
  try {
    const item = typeof req.query.item === "string" ? req.query.item.trim() : "";
    const site = typeof req.query.site === "string" ? req.query.site.trim() : "";

    if (!item || !site) {
      return res.status(400).json({ error: "Both item and site query parameters are required" });
    }

    const aggregation = await prisma.movement.aggregate({
      where: { companyId: req.tenant!.companyId, item, site },
      _sum: { quantity: true },
    });

    return res.status(200).json({
      item,
      site,
      stockOnHand: aggregation._sum.quantity ?? 0,
    });
  } catch (err) {
    return next(err);
  }
});

movementsRouter.get("/", async (req: TenantRequest, res: Response, next) => {
  try {
    const item = typeof req.query.item === "string" ? req.query.item.trim() : undefined;
    const site = typeof req.query.site === "string" ? req.query.site.trim() : undefined;

    const movements = await prisma.movement.findMany({
      where: {
        companyId: req.tenant!.companyId,
        ...(item ? { item } : {}),
        ...(site ? { site } : {}),
      },
      orderBy: { createdAt: "desc" },
    });

    return res.status(200).json({ movements });
  } catch (err) {
    return next(err);
  }
});

movementsRouter.put("/", methodNotAllowed);
movementsRouter.patch("/", methodNotAllowed);
movementsRouter.delete("/", methodNotAllowed);

movementsRouter.put("/:id", methodNotAllowed);
movementsRouter.patch("/:id", methodNotAllowed);
movementsRouter.delete("/:id", methodNotAllowed);

export default movementsRouter;
