import "dotenv/config";

import pino from "pino";

import { loadConfig } from "../src/config";
import { startFeishuLongConnection } from "../src/modules/feishu";

const config = loadConfig();

if (config.feishuMode !== "long_connection") {
  process.stdout.write(
    "Skip smoke: current FEISHU_MODE is not long_connection.\n",
  );
  process.exit(0);
}

const logger = pino({ name: "smoke-feishu-ws", level: "info" });

const runtime = await startFeishuLongConnection({
  config,
  logger,
  ingest: async () => ({ kind: "accepted" }),
});

const status = runtime.getStatus();

process.stdout.write(
  `Feishu WS smoke passed. state=${status.state}, lastConnectTime=${status.reconnectInfo.lastConnectTime}.\n`,
);

runtime.close();

// SDK 在关闭后可能仍有短暂事件循环任务，显式退出避免 smoke 卡住
setTimeout(() => {
  process.exit(0);
}, 100);
