import { spawn } from "node:child_process";

import type { AppConfig } from "../../config";
import type { AppDatabase } from "../../db";
import { auditEvents } from "../../db";

const ALLOWED_ENV_KEYS = [
  "PATH",
  "HOME",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_HOME",
] as const;

export const CODEX_STDOUT_LIMIT_BYTES = 64 * 1024;
export const CODEX_STDERR_LIMIT_BYTES = 32 * 1024;
export const CODEX_MAX_CONCURRENCY = 2;
export const CODEX_KILL_GRACE_MS = 5_000;

export type CodexExecutionStatus =
  | "succeeded"
  | "failed"
  | "timed_out"
  | "killed";

export type CodexExecutionResult = {
  status: CodexExecutionStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  startedAt: Date;
  finishedAt: Date;
  runtimeMs: number;
};

export type CodexRunInput = {
  stdinText?: string;
};

export type CodexAuditStore = {
  appendAudit(
    eventName: string,
    payload: Record<string, unknown>,
  ): Promise<void>;
};

export class DrizzleCodexAuditStore implements CodexAuditStore {
  constructor(private readonly db: AppDatabase) {}

  async appendAudit(eventName: string, payload: Record<string, unknown>) {
    await this.db.insert(auditEvents).values({
      category: "codex_supervisor",
      eventName,
      actorType: "system",
      payload,
    });
  }
}

class ConcurrencyLimiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }

    await new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  release() {
    this.active -= 1;
    const next = this.queue.shift();
    next?.();
  }
}

const globalLimiter = new ConcurrencyLimiter(CODEX_MAX_CONCURRENCY);

export function buildCodexEnvironment(env: NodeJS.ProcessEnv = process.env) {
  const filteredEntries = ALLOWED_ENV_KEYS.flatMap((key) => {
    const value = env[key];
    return value ? [[key, value] as const] : [];
  });

  return Object.fromEntries(filteredEntries);
}

export function redactSecrets(
  input: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  return [env.OPENAI_API_KEY, env.OPENAI_BASE_URL, env.CODEX_HOME]
    .filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    )
    .reduce(
      (redacted, secret) => redacted.split(secret).join("[REDACTED]"),
      input,
    );
}

export class CodexCliAdapter {
  constructor(
    private readonly config: Pick<
      AppConfig,
      "codexCommand" | "codexArgs" | "codexWorkdir" | "codexTimeout"
    >,
    private readonly auditStore?: CodexAuditStore,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  async run(input: CodexRunInput = {}) {
    await globalLimiter.acquire();

    try {
      return await this.execute(input);
    } finally {
      globalLimiter.release();
    }
  }

  private async execute(input: CodexRunInput) {
    const startedAt = new Date();
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let killTimer: NodeJS.Timeout | undefined;
    let timedOut = false;

    const child = spawn(this.config.codexCommand, this.config.codexArgs, {
      cwd: this.config.codexWorkdir,
      env: buildCodexEnvironment(this.env),
      shell: false,
    });

    await this.auditStore?.appendAudit("codex_started", {
      command: this.config.codexCommand,
      args: this.config.codexArgs,
      cwd: this.config.codexWorkdir,
      startedAt: startedAt.toISOString(),
    });

    const appendChunk = (chunk: Buffer, current: string, limit: number) => {
      const remaining = limit - Buffer.byteLength(current, "utf8");

      if (remaining <= 0) {
        return {
          value: current,
          truncated: true,
        };
      }

      const nextChunk = chunk.subarray(0, remaining).toString("utf8");
      return {
        value: current + nextChunk,
        truncated: chunk.length > remaining,
      };
    };

    child.stdout.on("data", (chunk: Buffer) => {
      const next = appendChunk(chunk, stdout, CODEX_STDOUT_LIMIT_BYTES);
      stdout = next.value;
      stdoutTruncated = stdoutTruncated || next.truncated;
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const next = appendChunk(chunk, stderr, CODEX_STDERR_LIMIT_BYTES);
      stderr = next.value;
      stderrTruncated = stderrTruncated || next.truncated;
    });

    if (input.stdinText) {
      child.stdin.write(input.stdinText);
    }
    child.stdin.end();

    const result = await new Promise<CodexExecutionResult>(
      (resolve, reject) => {
        child.once("error", reject);

        const timeoutTimer = setTimeout(() => {
          timedOut = true;
          void this.auditStore?.appendAudit("codex_timeout_sigterm", {
            command: this.config.codexCommand,
            args: this.config.codexArgs,
            runtimeMs: Date.now() - startedAt.getTime(),
          });
          child.kill("SIGTERM");
          killTimer = setTimeout(() => {
            void this.auditStore?.appendAudit("codex_timeout_sigkill", {
              command: this.config.codexCommand,
              args: this.config.codexArgs,
              runtimeMs: Date.now() - startedAt.getTime(),
            });
            child.kill("SIGKILL");
          }, CODEX_KILL_GRACE_MS);
        }, this.config.codexTimeout);

        child.once("close", (exitCode, signal) => {
          clearTimeout(timeoutTimer);

          if (killTimer) {
            clearTimeout(killTimer);
          }

          const finishedAt = new Date();
          const status: CodexExecutionStatus = timedOut
            ? "timed_out"
            : signal === "SIGKILL"
              ? "killed"
              : exitCode === 0
                ? "succeeded"
                : "failed";

          resolve({
            status,
            exitCode,
            signal,
            stdout,
            stderr: redactSecrets(stderr, this.env),
            stdoutTruncated,
            stderrTruncated,
            startedAt,
            finishedAt,
            runtimeMs: finishedAt.getTime() - startedAt.getTime(),
          });
        });
      },
    );

    await this.auditStore?.appendAudit("codex_execution", {
      command: this.config.codexCommand,
      args: this.config.codexArgs,
      cwd: this.config.codexWorkdir,
      status: result.status,
      exitCode: result.exitCode,
      signal: result.signal,
      runtimeMs: result.runtimeMs,
      stdoutTruncated: result.stdoutTruncated,
      stderrTruncated: result.stderrTruncated,
      stderrSnippet: result.stderr.slice(0, 512),
    });

    return result;
  }
}
