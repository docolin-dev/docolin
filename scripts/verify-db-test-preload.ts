import { verifyTarget } from "./verify-analytics-target";
import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

const verified = await verifyTarget("dev", "check");
export function getVerifiedTestDatabaseUrl(): string {
  return verified;
}
export function createVerifiedTestDb(): NeonQueryFunction<false, false> {
  return neon(verified);
}
