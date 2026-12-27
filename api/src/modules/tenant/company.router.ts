import { NextFunction, Response, Router } from "express";
import { prisma } from "../../lib/prisma";
import { requireTenantRole, TenantRequest } from "../../middleware/tenant";

export const companyRouter = Router();

// All authenticated company members can view their company profile.
companyRouter.get("/", async (req: TenantRequest, res: Response, next: NextFunction) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.tenant!.companyId },
      select: {
        id: true,
        name: true,
        code: true,
        createdAt: true,
        activatedAt: true,
      },
    });

    if (!company) {
      return res.status(404).json({ error: "Company not found" });
    }

    return res.status(200).json({ company });
  } catch (error) {
    return next(error);
  }
});

// Only OWNER and ADMIN can update the company name.
companyRouter.patch(
  "/",
  requireTenantRole("OWNER", "ADMIN"),
  async (req: TenantRequest, res: Response, next: NextFunction) => {
    try {
      const body = req.body;

      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        typeof body.name !== "string"
      ) {
        return res.status(400).json({
          error: "Only the company name can be updated",
        });
      }

      const name = body.name.trim();

      if (name.length < 1 || name.length > 120) {
        return res.status(400).json({
          error: "Company name must be between 1 and 120 characters",
        });
      }

      const company = await prisma.company.update({
        where: { id: req.tenant!.companyId },
        data: { name },
        select: {
          id: true,
          name: true,
          code: true,
          createdAt: true,
          activatedAt: true,
        },
      });

      return res.status(200).json({ company });
    } catch (error) {
      return next(error);
    }
  },
);