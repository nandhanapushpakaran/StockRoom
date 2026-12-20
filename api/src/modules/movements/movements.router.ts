import { Request, Response, Router } from "express";
import { prisma } from "../../lib/prisma";
import { emitStockUpdated } from "../../lib/socket";

const movementsRouter = Router();

function methodNotAllowed(_req: Request, res: Response) {
  res.setHeader("Allow", "GET, POST");
  return res.status(405).json({
    error: "Method Not Allowed: Movement ledger is append-only",
  });
}

movementsRouter.post("/", async (req: Request, res: Response, next) => {
  try {
    const { item, site, quantity, actor } = req.body ?? {};

    if (typeof item !== "string" || item.trim() === "") {
      return res.status(400).json({ error: "item is required and must be a non-empty string" });
    }
    if (typeof site !== "string" || site.trim() === "") {
      return res.status(400).json({ error: "site is required and must be a non-empty string" });
    }
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity === 0) {
      return res.status(400).json({ error: "quantity must be a non-zero integer" });
    }
    if (typeof actor !== "string" || actor.trim() === "") {
      return res.status(400).json({ error: "actor is required and must be a non-empty string" });
    }

    const { movement, newStock } = await prisma.$transaction(async (tx) => {
      const created = await tx.movement.create({
        data: {
          item: item.trim(),
          site: site.trim(),
          quantity,
          actor: actor.trim(),
        },
      });

      const aggregation = await tx.movement.aggregate({
        where: {
          companyId: created.companyId,
          item: created.item,
          site: created.site,
        },
        _sum: { quantity: true },
      });

      return {
        movement: created,
        newStock: aggregation._sum.quantity ?? 0,
      };
    }, { maxWait: 15_000, timeout: 15_000 });

    emitStockUpdated({
      companyId: movement.companyId,
      item: movement.item,
      site: movement.site,
      newStock,
    });

    return res.status(201).json(movement);
  } catch (err) {
    return next(err);
  }
});

movementsRouter.get("/stock", async (req: Request, res: Response, next) => {
  try {
    const item = typeof req.query.item === "string" ? req.query.item.trim() : "";
    const site = typeof req.query.site === "string" ? req.query.site.trim() : "";

    if (!item || !site) {
      return res.status(400).json({ error: "Both item and site query parameters are required" });
    }

    const aggregation = await prisma.movement.aggregate({
      where: { item, site },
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

movementsRouter.get("/", async (req: Request, res: Response, next) => {
  try {
    const item = typeof req.query.item === "string" ? req.query.item.trim() : undefined;
    const site = typeof req.query.site === "string" ? req.query.site.trim() : undefined;

    const movements = await prisma.movement.findMany({
      where: {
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
