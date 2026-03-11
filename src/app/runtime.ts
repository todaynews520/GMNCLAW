import { spawn } from "node:child_process";

import type { AppConfig } from "../config";

export type StartupChecksResult = {
  ready: boolean;
  postgres: boolean;
  codexCommand: boolean;
  errors: string[];
};

export async function checkPostgresReachable(postgresUrl: string) {
  const { Client } = await import("pg");
  const client = new Client({
    connectionString: postgresUrl,
    connectionTimeoutMillis: 500,
  });

  try {
    await client.connect();
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => undefined);
    return false;
  }
}

export async function checkCommandAvailable(command: string) {
  return new Promise<boolean>((resolve) => {
    const child = spawn(command, ["--version"], {
      shell: false,
      stdio: "ignore",
    });
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      resolve(false);
    }, 1_000);

    child.once("error", () => {
      clearTimeout(timeout);
      resolve(false);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve(code === 0 || code === 1);
    });
  });
}

export async function runStartupChecks(
  config: AppConfig,
): Promise<StartupChecksResult> {
  const [postgres, codexCommand] = await Promise.all([
    checkPostgresReachable(config.postgresUrl),
    checkCommandAvailable(config.codexCommand),
  ]);

  const errors: string[] = [];

  if (!postgres) {
    errors.push("postgres_unreachable");
  }

  if (!codexCommand) {
    errors.push("codex_command_unavailable");
  }

  return {
    ready: errors.length === 0,
    postgres,
    codexCommand,
    errors,
  };
}

export type ReadinessState = {
  startupChecks: StartupChecksResult;
  feishuConnectionState:
    | "disabled"
    | "connecting"
    | "connected"
    | "disconnected";
  feishuReconnectInfo?: {
    lastConnectTime: number;
    nextConnectTime: number;
  };
};

export function createReadinessState(): ReadinessState {
  return {
    startupChecks: {
      ready: true,
      postgres: true,
      codexCommand: true,
      errors: [],
    },
    feishuConnectionState: "disabled",
  };
}
