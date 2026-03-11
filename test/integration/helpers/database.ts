import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import { createDb } from "../../../src/db/client";
import { schemaTableNames } from "../../../src/db/schema";

const migrationsFolder = fileURLToPath(
  new URL("../../../drizzle", import.meta.url),
);

const defaultIntegrationDatabaseUrl =
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

export function requireIntegrationDatabaseUrl() {
  return process.env.POSTGRES_URL ?? defaultIntegrationDatabaseUrl;
}

export async function createIntegrationDatabase() {
  const pool = new Pool({
    connectionString: requireIntegrationDatabaseUrl(),
  });
  const db = createDb(pool);

  await migrate(db, { migrationsFolder });

  return { db, pool };
}

export async function resetIntegrationDatabase(pool: Pool) {
  await pool.query(
    `TRUNCATE TABLE ${schemaTableNames.join(", ")} RESTART IDENTITY CASCADE`,
  );
}
