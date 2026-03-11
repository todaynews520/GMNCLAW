import "dotenv/config";
import { startApplicationRuntime } from "./application";

const runtime = await startApplicationRuntime();

const shutdown = async () => {
  await runtime.close();
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});

process.on("SIGTERM", () => {
  void shutdown();
});
