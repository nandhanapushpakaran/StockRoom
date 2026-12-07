import { spawnSync } from "node:child_process";

process.env.DATABASE_URL ||=
  "postgresql://stockroom:stockroom@localhost:5432/stockroom?schema=public";

const result = spawnSync("npx prisma generate", {
  stdio: "inherit",
  shell: true,
  env: process.env,
});

process.exit(result.status ?? 1);
