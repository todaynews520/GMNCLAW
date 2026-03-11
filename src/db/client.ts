import { type NodePgDatabase, drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";

import { loadConfig } from "../config";
import * as schema from "./schema";

export type AppDatabase = NodePgDatabase<typeof schema>;

export function createDbPool(
  connectionString = loadConfig().postgresUrl,
  config: Omit<PoolConfig, "connectionString"> = {},
) {
  return new Pool({
    connectionString,
    ...config,
  });
}

export function createDb(pool: Pool): AppDatabase {
  return drizzle(pool, { schema });
}
