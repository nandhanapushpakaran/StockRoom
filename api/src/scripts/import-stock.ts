import "../load-env";
import { createPrismaStockDumpWriter } from "../modules/imports/prisma-writer";
import { loadStockDump } from "../modules/imports/stock-dump.load";
import { defaultImportJob } from "../modules/imports/stock-dump.queue";

async function main() {
  const job = defaultImportJob();
  const report = await loadStockDump(createPrismaStockDumpWriter(), job);

  console.log(
    JSON.stringify(
      {
        fileName: report.fileName,
        totalRows: report.totalRows,
        loadedRows: report.loadedRows,
        correctedRows: report.correctedRows,
        skippedRows: report.skippedRows,
        openingPieces: report.openingPieces,
        warnings: report.warnings,
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
