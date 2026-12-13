import { execFileSync } from "node:child_process";
import { verifyFoundation, verifyTarget } from "./verify-analytics-target";

// Use the ordinary dev server with a dedicated database. Keep credentials
// out of the checkout and refuse to fall back to DATABASE_URL from .env.
const [project, branch, database] = (process.env.ANALYTICS_DB_TARGET_ID ?? "").split("/");
if (!project || !branch || !database || !branch.startsWith("br-"))
  throw Error("Configure a development branch in .env.stats.local first.");

process.env.DATABASE_URL = execFileSync(
  "neon",
  [
    "connection-string",
    branch,
    "--project-id",
    project,
    "--database-name",
    database,
    "--pooled",
    "--no-analytics",
  ],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], timeout: 15000 },
).trim();
const verified = await verifyTarget("dev", "check");
await verifyFoundation(verified);

const server = Bun.spawn(["vite", "dev", "--host", "localhost", "--port", "5173", "--strictPort"], {
  env: { ...process.env, DATABASE_URL: verified },
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exitCode = await server.exited;
