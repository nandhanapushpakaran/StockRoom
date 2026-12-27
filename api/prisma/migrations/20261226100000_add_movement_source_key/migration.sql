ALTER TABLE "Movement" ADD COLUMN "sourceKey" TEXT;
CREATE UNIQUE INDEX "Movement_companyId_sourceKey_key" ON "Movement"("companyId", "sourceKey");
