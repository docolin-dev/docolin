// Run bun scripts/db-bootstrap.ts on an explicitly verified development target.
// An empty database also receives migrations and its own target marker.
// On an existing marked database this only refreshes the prerequisites.
import { bootstrapDevelopment } from "./verify-analytics-target";

if (import.meta.main) {
  await bootstrapDevelopment().catch((error: unknown) => {
    console.error(
      error instanceof Error && error.constructor === Error && !error.message.includes("://")
        ? error.message
        : "Development bootstrap failed",
    );
    process.exitCode = 1;
  });
}
