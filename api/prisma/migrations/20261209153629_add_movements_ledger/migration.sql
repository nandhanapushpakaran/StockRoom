-- CreateTable
CREATE TABLE "Movement" (
    "id" TEXT NOT NULL,
    "item" TEXT NOT NULL,
    "site" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "actor" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Movement_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Movement_item_site_idx" ON "Movement"("item", "site");
