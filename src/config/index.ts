import { z } from "zod";

const requiredString = z.string().trim().min(1);

const envSchema = z.object({
  FEISHU_MODE: z
    .enum(["long_connection", "webhook"])
    .default("long_connection"),
  FEISHU_APP_ID: requiredString,
  FEISHU_APP_SECRET: requiredString,
  FEISHU_VERIFICATION_TOKEN: z.string().trim().optional(),
  APP_PORT: z.coerce.number().int().positive().default(3000),
  POSTGRES_URL: requiredString,
  CODEX_COMMAND: requiredString,
  CODEX_ARGS: requiredString,
  CODEX_WORKDIR: requiredString,
  CODEX_TIMEOUT: z.coerce.number().int().positive().max(120_000),
  WORKER_POOL_SIZE: z.coerce.number().int().positive().max(4).default(4),
  WORKER_LEASE_MS: z.coerce.number().int().positive().default(300_000),
  WORKER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1_000),
  MCP_AUTH_TOKEN: requiredString,
  MCP_PORT: z.coerce.number().int().positive(),
  FEISHU_DOCS_PARENT_NODE_TOKEN: requiredString,
  FEISHU_ENCRYPT_KEY: z.string().trim().optional(),
});

export type AppConfig = {
  feishuMode: "long_connection" | "webhook";
  feishuAppId: string;
  feishuAppSecret: string;
  feishuVerificationToken?: string;
  appPort: number;
  postgresUrl: string;
  codexCommand: string;
  codexArgs: string[];
  codexWorkdir: string;
  codexTimeout: number;
  workerPoolSize: number;
  workerLeaseMs: number;
  workerPollIntervalMs: number;
  mcpAuthToken: string;
  mcpPort: number;
  feishuDocsParentNodeToken: string;
  feishuEncryptKey?: string;
};

export type ConfigIssue = {
  key: keyof z.input<typeof envSchema>;
  reason: "missing_or_invalid";
};

function parseEnv(env: NodeJS.ProcessEnv) {
  return envSchema.safeParse(env);
}

function splitCodexArgs(rawArgs: string): string[] {
  return rawArgs
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

export function getConfigIssues(
  env: NodeJS.ProcessEnv = process.env,
): ConfigIssue[] {
  const result = parseEnv(env);

  if (result.success) {
    return [];
  }

  const keys = new Set<ConfigIssue["key"]>();

  for (const issue of result.error.issues) {
    const [firstPathSegment] = issue.path;

    if (typeof firstPathSegment === "string") {
      keys.add(firstPathSegment as ConfigIssue["key"]);
    }
  }

  return Array.from(keys).map((key) => ({ key, reason: "missing_or_invalid" }));
}

export function formatConfigIssues(issues: ConfigIssue[]): string {
  const keys = issues.map((issue) => issue.key).join(", ");
  return `Missing or invalid configuration: ${keys}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = parseEnv(env);

  if (!result.success) {
    throw new Error(formatConfigIssues(getConfigIssues(env)));
  }

  return {
    feishuMode: result.data.FEISHU_MODE,
    feishuAppId: result.data.FEISHU_APP_ID,
    feishuAppSecret: result.data.FEISHU_APP_SECRET,
    feishuVerificationToken: result.data.FEISHU_VERIFICATION_TOKEN,
    appPort: result.data.APP_PORT,
    postgresUrl: result.data.POSTGRES_URL,
    codexCommand: result.data.CODEX_COMMAND,
    codexArgs: splitCodexArgs(result.data.CODEX_ARGS),
    codexWorkdir: result.data.CODEX_WORKDIR,
    codexTimeout: result.data.CODEX_TIMEOUT,
    workerPoolSize: result.data.WORKER_POOL_SIZE,
    workerLeaseMs: result.data.WORKER_LEASE_MS,
    workerPollIntervalMs: result.data.WORKER_POLL_INTERVAL_MS,
    mcpAuthToken: result.data.MCP_AUTH_TOKEN,
    mcpPort: result.data.MCP_PORT,
    feishuDocsParentNodeToken: result.data.FEISHU_DOCS_PARENT_NODE_TOKEN,
    feishuEncryptKey: result.data.FEISHU_ENCRYPT_KEY,
  };
}
