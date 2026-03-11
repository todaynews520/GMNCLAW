import { describe, expect, it } from "vitest";

import {
  REPLY_FAILURE_TEXT,
  REPLY_TIMEOUT_TEXT,
  type ReplyContext,
  type ReplyFlowStore,
  processReplyJob,
} from "../src/modules/reply";

class InMemoryReplyStore implements ReplyFlowStore {
  constructor(private readonly context: ReplyContext) {}

  readonly assistantTurns: string[] = [];
  readonly finalReplies: string[] = [];
  readonly failureReplies: string[] = [];
  readonly operations: string[] = [];

  async getReplyContext() {
    return this.context;
  }

  async persistAssistantTurn(_replyJobId: string, content: string) {
    this.operations.push("persistAssistantTurn");
    if (!this.assistantTurns.includes(content)) {
      this.assistantTurns.push(content);
    }
  }

  async enqueueFinalReply(_replyJobId: string, text: string) {
    this.operations.push("enqueueFinalReply");
    if (!this.finalReplies.includes(text)) {
      this.finalReplies.push(text);
    }
  }

  async enqueueFailureReply(_replyJobId: string, text: string) {
    this.operations.push("enqueueFailureReply");
    if (!this.failureReplies.includes(text)) {
      this.failureReplies.push(text);
    }
  }
}

const replyContext: ReplyContext = {
  replyJobId: "reply-job-1",
  conversationId: "chat-1",
  replyDedupeKey: "reply:evt-1",
  userOpenId: "ou_123",
  correlationId: "corr-1",
  turns: [
    {
      role: "user",
      content: "你好",
    },
  ],
};

const nonFirstReplyContext: ReplyContext = {
  ...replyContext,
  turns: [
    {
      role: "user",
      content: "你好",
    },
    {
      role: "assistant",
      content: "你好，我在。",
    },
    {
      role: "user",
      content: "再问一个问题",
    },
  ],
};

describe("reply flow", () => {
  it("persists assistant turn before enqueueing final reply on success", async () => {
    const store = new InMemoryReplyStore(nonFirstReplyContext);

    const result = await processReplyJob({
      replyJobId: nonFirstReplyContext.replyJobId,
      store,
      codex: {
        run: async () => ({
          status: "succeeded" as const,
          exitCode: 0,
          signal: null,
          stdout: "最终回复",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          startedAt: new Date(),
          finishedAt: new Date(),
          runtimeMs: 10,
        }),
      },
    });

    expect(result).toEqual({ kind: "succeeded", replyText: "最终回复" });
    expect(store.assistantTurns).toEqual(["最终回复"]);
    expect(store.finalReplies).toEqual(["最终回复"]);
    expect(store.failureReplies).toEqual([]);
    expect(store.operations).toEqual([
      "persistAssistantTurn",
      "enqueueFinalReply",
    ]);
  });

  it("enqueues timeout failure reply when Codex times out", async () => {
    const store = new InMemoryReplyStore(nonFirstReplyContext);

    const result = await processReplyJob({
      replyJobId: nonFirstReplyContext.replyJobId,
      store,
      codex: {
        run: async () => ({
          status: "timed_out" as const,
          exitCode: null,
          signal: "SIGTERM",
          stdout: "",
          stderr: "timeout",
          stdoutTruncated: false,
          stderrTruncated: false,
          startedAt: new Date(),
          finishedAt: new Date(),
          runtimeMs: 120_000,
        }),
      },
    });

    expect(result).toEqual({ kind: "failed", reason: "timed_out" });
    expect(store.assistantTurns).toEqual([]);
    expect(store.finalReplies).toEqual([]);
    expect(store.failureReplies).toEqual([REPLY_TIMEOUT_TEXT]);
  });

  it("keeps terminal final replies idempotent across repeated successful processing", async () => {
    const store = new InMemoryReplyStore(nonFirstReplyContext);
    const codex = {
      run: async () => ({
        status: "succeeded" as const,
        exitCode: 0,
        signal: null,
        stdout: "最终回复",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
        startedAt: new Date(),
        finishedAt: new Date(),
        runtimeMs: 10,
      }),
    };

    await processReplyJob({
      replyJobId: nonFirstReplyContext.replyJobId,
      store,
      codex,
    });
    await processReplyJob({
      replyJobId: nonFirstReplyContext.replyJobId,
      store,
      codex,
    });

    expect(store.finalReplies).toEqual(["最终回复"]);
    expect(store.failureReplies).toEqual([]);
    expect(store.assistantTurns).toEqual(["最终回复"]);
  });

  it("runs Codex for the first user message by default", async () => {
    const store = new InMemoryReplyStore(replyContext);
    let codexCalls = 0;

    const result = await processReplyJob({
      replyJobId: replyContext.replyJobId,
      store,
      codex: {
        run: async () => {
          codexCalls += 1;
          return {
            status: "succeeded" as const,
            exitCode: 0,
            signal: null,
            stdout: "首轮最终回复",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            startedAt: new Date(),
            finishedAt: new Date(),
            runtimeMs: 10,
          };
        },
      },
    });

    expect(result).toEqual({ kind: "succeeded", replyText: "首轮最终回复" });
    expect(codexCalls).toBe(1);
    expect(store.assistantTurns).toEqual(["首轮最终回复"]);
    expect(store.finalReplies).toEqual(["首轮最终回复"]);
    expect(store.failureReplies).toEqual([]);
  });

  it("enqueues failure reply when the first user message Codex run fails", async () => {
    const store = new InMemoryReplyStore(replyContext);
    let codexCalls = 0;

    const result = await processReplyJob({
      replyJobId: replyContext.replyJobId,
      store,
      codex: {
        run: async () => {
          codexCalls += 1;
          return {
            status: "failed" as const,
            exitCode: 1,
            signal: null,
            stdout: "",
            stderr: "boom",
            stdoutTruncated: false,
            stderrTruncated: false,
            startedAt: new Date(),
            finishedAt: new Date(),
            runtimeMs: 10,
          };
        },
      },
    });

    expect(result).toEqual({ kind: "failed", reason: "failed" });
    expect(codexCalls).toBe(1);
    expect(store.assistantTurns).toEqual([]);
    expect(store.finalReplies).toEqual([]);
    expect(store.failureReplies).toEqual([REPLY_FAILURE_TEXT]);
  });
});
