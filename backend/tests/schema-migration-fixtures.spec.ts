import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PrismaClient } from "@prisma/client";
import { SCHEMA_VERSIONS, getVersionMismatch } from "../src/constants.js";
import { SchemaVersionService } from "../src/services/schemaVersionService.js";

const here = dirname(fileURLToPath(import.meta.url));

interface CompatibilityCase {
  name: string;
  database: string;
  indexer: string;
  compatible: boolean;
}

const cases = JSON.parse(
  readFileSync(resolve(here, "fixtures/schema-migrations/compatibility.json"), "utf8")
) as CompatibilityCase[];

const migrationStamps = readdirSync(resolve(here, "../prisma/migrations"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name.slice(0, 14))
  .sort();

const newest = migrationStamps[migrationStamps.length - 1]!;

function serviceWith(queryRaw: () => Promise<Array<{ migration_name: string }>>) {
  return new SchemaVersionService({
    $queryRaw: queryRaw,
    indexerCheckpoint: { findUnique: async () => ({ indexerVersion: SCHEMA_VERSIONS.INDEXER }) }
  } as unknown as PrismaClient);
}

describe("schema migration compatibility (#1212)", () => {
  it("keeps the supported window in step with the migration folders", () => {
    expect(SCHEMA_VERSIONS.DATABASE).toBe(newest);
    expect(SCHEMA_VERSIONS.INDEXER).toBe(newest);
    for (const stamp of migrationStamps.filter((s) => s >= SCHEMA_VERSIONS.OLDEST)) {
      expect(SCHEMA_VERSIONS.SUPPORTED_DATABASE_VERSIONS).toContain(stamp);
      expect(SCHEMA_VERSIONS.SUPPORTED_INDEXER_VERSIONS).toContain(stamp);
    }
  });

  it.each(cases)("$name", ({ database, indexer, compatible }) => {
    expect(getVersionMismatch(database, indexer).compatible).toBe(compatible);
  });

  it("accepts a database migrated to the newest folder", async () => {
    const service = serviceWith(async () => [{ migration_name: `${newest}_latest` }]);

    await expect(service.validateSchemaVersions()).resolves.toMatchObject({ valid: true, issues: [] });
  });

  it("fails closed while the version query fails, then recovers on retry", async () => {
    let calls = 0;
    const service = serviceWith(async () => {
      calls += 1;
      if (calls === 1) throw new Error("connection reset");
      return [{ migration_name: `${newest}_latest` }];
    });

    await expect(service.validateSchemaVersions()).resolves.toMatchObject({
      valid: false,
      databaseVersion: "unknown"
    });
    await expect(service.validateSchemaVersions()).resolves.toMatchObject({ valid: true });
  });
});
