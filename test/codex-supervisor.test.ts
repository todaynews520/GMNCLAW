import process from "node:process";

import { describe, expect, it } from "vitest";

import type { AppConfig } from "../src/config";
import {
  CODEX_STDERR_LIMIT_BYTES,
  CODEX_STDOUT_LIMIT_BYTES,
} from "../src/modules/codex";
import { type CodexAuditStore, CodexCliAdapter } from "../src/modules/codex";

const baseConfig: Pick<
  AppConfig,
  "codexCommand" | "codexArgs" | "codexWorkdir" | "codexTimeout"
> = {
  codexCommand: process.execPath,
  codexArgs: [],
  codexWorkdir: process.cwd(),
  codexTimeout: 120_000,
};

class MemoryAuditStore implements CodexAuditStore {
  readonly events: Array<{
    eventName: string;
    payload: Record<string, unknown>;
  }> = [];

  async appendAudit(eventName: string, payload: Record<string, unknown>) {
    this.events.push({ eventName, payload });
  }
}

describe("codex supervisor", () => {
  it("executes mock codex commands successfully and records redacted audit metadata", async () => {
    const auditStore = new MemoryAuditStore();
    const adapter = new CodexCliAdapter(
      {
        ...baseConfig,
        codexArgs: [
          "-e",
          "process.stdout.write('ok'); process.stderr.write(process.env.OPENAI_API_KEY ?? '')",
        ],
      },
      auditStore,
      {
        PATH: process.env.PATH,
        OPENAI_API_KEY: "secret-token",
      },
    );

    const result = await adapter.run();

    expect(result.status).toBe("succeeded");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ok");
    expect(result.stderr).toContain("[REDACTED]");
    expect(auditStore.events.map((event) => event.eventName)).toEqual([
      "codex_started",
      "codex_execution",
    ]);
  });

  it("terminates hanging commands after timeout and records timed_out status", async () => {
    const auditStore = new MemoryAuditStore();
    const adapter = new CodexCliAdapter(
      {
        ...baseConfig,
        codexArgs: ["-e", "setInterval(() => {}, 1000)"],
        codexTimeout: 100,
      },
      auditStore,
      {
        PATH: process.env.PATH,
      },
    );

    const result = await adapter.run();

    expect(result.status).toBe("timed_out");
    expect(result.runtimeMs).toBeGreaterThanOrEqual(100);
    expect(auditStore.events.map((event) => event.eventName)).toEqual(
      expect.arrayContaining([
        "codex_started",
        "codex_timeout_sigterm",
        "codex_execution",
      ]),
    );
    expect(auditStore.events.at(-1)?.payload.status).toBe("timed_out");
  });

  it("truncates extremely large stdout and stderr without crashing and exposes truncation flags", async () => {
    const auditStore = new MemoryAuditStore();
    const adapter = new CodexCliAdapter(
      {
        ...baseConfig,
        codexArgs: [
          "-e",
          "process.stdout.write('A'.repeat(70000)); process.stderr.write('B'.repeat(40000));",
        ],
        codexTimeout: 120_000,
      },
      auditStore,
      {
        PATH: process.env.PATH,
        OPENAI_API_KEY: "secret-token",
      },
    );

    const result = await adapter.run();

    expect(result.status).toBe("succeeded");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBe(CODEX_STDOUT_LIMIT_BYTES);
    expect(result.stderr.length).toBe(CODEX_STDERR_LIMIT_BYTES);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stderrTruncated).toBe(true);
  });

  it("enforces a global concurrency cap of 2", async () => {
    const createAdapter = () =>
      new CodexCliAdapter(
        {
          ...baseConfig,
          codexArgs: ["-e", "setTimeout(() => process.exit(0), 150)"],
          codexTimeout: 1_000,
        },
        undefined,
        {
          PATH: process.env.PATH,
        },
      );

    const startedAt = Date.now();
    await Promise.all([
      createAdapter().run(),
      createAdapter().run(),
      createAdapter().run(),
    ]);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(250);
  });
});
