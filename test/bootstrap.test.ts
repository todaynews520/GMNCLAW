import { describe, expect, it } from "vitest";

import { formatConfigIssues, getConfigIssues, loadConfig } from "../src/config";

const validEnv = {
  FEISHU_APP_ID: "cli_app_id",
  FEISHU_APP_SECRET: "cli_app_secret",
  FEISHU_VERIFICATION_TOKEN: "verification-token",
  POSTGRES_URL: "postgres://postgres:postgres@127.0.0.1:5432/postgres",
  CODEX_COMMAND: "codex",
  CODEX_ARGS: "exec,--json",
  CODEX_WORKDIR: ".",
  CODEX_TIMEOUT: "120000",
  WORKER_POOL_SIZE: "4",
  WORKER_LEASE_MS: "300000",
  WORKER_POLL_INTERVAL_MS: "1000",
  MCP_AUTH_TOKEN: "test-token",
  MCP_PORT: "3333",
  FEISHU_DOCS_PARENT_NODE_TOKEN: "parent-node-token",
} satisfies NodeJS.ProcessEnv;

describe("bootstrap config", () => {
  it("loads config and normalizes codex args", () => {
    const config = loadConfig(validEnv);

    expect(config.feishuAppId).toBe("cli_app_id");
    expect(config.postgresUrl).toContain("postgres://");
    expect(config.codexArgs).toEqual(["exec", "--json"]);
    expect(config.codexTimeout).toBe(120000);
    expect(config.workerPoolSize).toBe(4);
    expect(config.workerLeaseMs).toBe(300000);
    expect(config.workerPollIntervalMs).toBe(1000);
    expect(config.mcpPort).toBe(3333);
  });

  it("reports every missing key in one pass", () => {
    const env = {
      ...validEnv,
      FEISHU_APP_SECRET: undefined,
      CODEX_TIMEOUT: undefined,
      MCP_AUTH_TOKEN: undefined,
    } satisfies NodeJS.ProcessEnv;

    const issues = getConfigIssues(env);

    expect(issues.map((issue) => issue.key)).toEqual([
      "FEISHU_APP_SECRET",
      "CODEX_TIMEOUT",
      "MCP_AUTH_TOKEN",
    ]);
    expect(formatConfigIssues(issues)).toContain(
      "Missing or invalid configuration: FEISHU_APP_SECRET, CODEX_TIMEOUT, MCP_AUTH_TOKEN",
    );
  });
});
