import { defineConfig } from "drizzle-kit";

const defaultPostgresUrl =
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.POSTGRES_URL ?? defaultPostgresUrl,
  },
  verbose: true,
  strict: true,
});
