import { createCipheriv, createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";

import Fastify from "fastify";

import type { AppConfig } from "../src/config";
import {
  computeFeishuSignature,
  createFeishuWebhookHandler,
} from "../src/modules/feishu";
import { WorkerCoordinator, type WorkerJobStore } from "../src/modules/jobs";

const evidencePath = ".sisyphus/evidence/task-11-hardening.txt";
const now = new Date("2026-03-10T00:00:00.000Z");
const timestamp = String(Math.floor(now.getTime() / 1000));

const config: AppConfig = {
  feishuMode: "webhook",
  feishuAppId: "cli_app_id",
  feishuAppSecret: "cli_app_secret",
  feishuVerificationToken: "verification-token",
  appPort: 3000,
  postgresUrl: "postgres://postgres:postgres@127.0.0.1:5432/postgres",
  codexCommand: process.execPath,
  codexArgs: ["-e", "process.exit(0)"],
  codexWorkdir: process.cwd(),
  codexTimeout: 120000,
  workerPoolSize: 4,
  workerLeaseMs: 300000,
  workerPollIntervalMs: 1000,
  mcpAuthToken: "test-token",
  mcpPort: 3333,
  feishuDocsParentNodeToken: "docs-parent-token",
  feishuEncryptKey: "encrypt-key",
};

function createPayload(eventId: string) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "im.message.receive_v1",
      create_time: String(now.getTime()),
      token: config.feishuVerificationToken,
    },
    event: {
      message: {
        message_id: `om_${eventId}`,
        chat_id: "oc_123",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
      },
      sender: {
        sender_id: {
          open_id: "ou_123",
        },
      },
    },
  };
}

function createHeaders(rawBody: string, validSignature = true) {
  const secret = config.feishuEncryptKey ?? config.feishuAppSecret;

  return {
    "content-type": "application/json",
    "x-lark-request-timestamp": timestamp,
    "x-lark-request-nonce": "nonce-123",
    "x-lark-signature": validSignature
      ? computeFeishuSignature({
          rawBody,
          timestamp,
          nonce: "nonce-123",
          encryptKey: secret,
        })
      : "invalid-signature",
  };
}

function encryptPayload(payload: Record<string, unknown>, key: string) {
  const iv = Buffer.alloc(16, 1);
  const cipher = createCipheriv(
    "aes-256-cbc",
    createHash("sha256").update(key).digest(),
    iv,
  );
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, encrypted]).toString("base64");
}

type JobState = {
  queue: "reply";
  id: string;
  conversationId: string;
  attemptCount: number;
  maxAttempts: number;
  status: "leased" | "queued" | "succeeded";
  leaseExpiresAt?: number;
};

class RecoveryStore implements WorkerJobStore {
  constructor(private readonly job: JobState) {}

  recovered = 0;
  completed = 0;

  async recoverStale(nowDate: Date) {
    if (
      this.job.status === "leased" &&
      this.job.leaseExpiresAt !== undefined &&
      this.job.leaseExpiresAt < nowDate.getTime()
    ) {
      this.job.status = "queued";
      this.recovered += 1;
      return 1;
    }
    return 0;
  }

  async claimNextReplyJob() {
    if (this.job.status !== "queued") {
      return null;
    }

    this.job.status = "leased";
    return {
      queue: "reply" as const,
      id: this.job.id,
      conversationId: this.job.conversationId,
      attemptCount: this.job.attemptCount,
      maxAttempts: this.job.maxAttempts,
    };
  }

  async claimNextOutboxMessage() {
    return null;
  }

  async claimNextDocsPublishJob() {
    return null;
  }

  async claimNextMaintenanceJob() {
    return null;
  }

  async completeJob() {
    this.completed += 1;
    this.job.status = "succeeded";
  }

  async retryJob() {}

  async failJob() {}
}

await mkdir(".sisyphus/evidence", { recursive: true });

const seen = new Set<string>();
const app = Fastify();
app.post(
  "/feishu/events",
  createFeishuWebhookHandler({
    config,
    now: () => now,
    ingest: async (event) => {
      if (seen.has(event.eventDedupeKey)) {
        return { kind: "duplicate" };
      }

      seen.add(event.eventDedupeKey);
      return { kind: "accepted" };
    },
  }),
);

const validPayload = createPayload("evt-valid");
const validRawBody = JSON.stringify(validPayload);
const valid = await app.inject({
  method: "POST",
  url: "/feishu/events",
  headers: createHeaders(validRawBody),
  payload: validRawBody,
});

const duplicate = await app.inject({
  method: "POST",
  url: "/feishu/events",
  headers: createHeaders(validRawBody),
  payload: validRawBody,
});

const invalidSignature = await app.inject({
  method: "POST",
  url: "/feishu/events",
  headers: createHeaders(validRawBody, false),
  payload: validRawBody,
});

const stale = await app.inject({
  method: "POST",
  url: "/feishu/events",
  headers: {
    ...createHeaders(
      JSON.stringify({
        type: "url_verification",
        token: config.feishuVerificationToken,
        challenge: "challenge-token",
      }),
    ),
    "x-lark-request-timestamp": String(
      Math.floor(new Date("2026-03-09T23:40:00.000Z").getTime() / 1000),
    ),
  },
  payload: {
    type: "url_verification",
    token: config.feishuVerificationToken,
    challenge: "challenge-token",
  },
});

const encryptKey = config.feishuEncryptKey ?? "encrypt-key";
const encryptedEnvelope = {
  encrypt: encryptPayload(createPayload("evt-encrypted"), encryptKey),
};
const encryptedRawBody = JSON.stringify(encryptedEnvelope);
const encrypted = await app.inject({
  method: "POST",
  url: "/feishu/events",
  headers: createHeaders(encryptedRawBody),
  payload: encryptedRawBody,
});

const recoveryStore = new RecoveryStore({
  queue: "reply",
  id: randomUUID(),
  conversationId: "chat-stale",
  attemptCount: 0,
  maxAttempts: 3,
  status: "leased",
  leaseExpiresAt: now.getTime() - 1000,
});
const coordinator = new WorkerCoordinator({
  store: recoveryStore,
  workerCount: 1,
  pollIntervalMs: 10,
  recoverIntervalMs: 10,
  now: () => now,
  processors: {
    reply: async () => {},
    outbox: async () => {},
    docsPublish: async () => {},
    maintenance: async () => {},
  },
});
await coordinator.start();
await new Promise((resolve) => setTimeout(resolve, 50));
await coordinator.stop();

const evidence = {
  valid: valid.statusCode,
  duplicate: duplicate.statusCode,
  duplicateBody: duplicate.json(),
  invalidSignature: invalidSignature.statusCode,
  stale: stale.statusCode,
  encrypted: encrypted.statusCode,
  recovery: {
    recovered: recoveryStore.recovered,
    completed: recoveryStore.completed,
  },
};

if (
  valid.statusCode !== 200 ||
  duplicate.json().status !== "duplicate" ||
  invalidSignature.statusCode !== 401 ||
  stale.statusCode !== 401 ||
  encrypted.statusCode !== 200 ||
  recoveryStore.recovered !== 1 ||
  recoveryStore.completed !== 1
) {
  throw new Error(`Feishu smoke failed: ${JSON.stringify(evidence)}`);
}

await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
await app.close();
