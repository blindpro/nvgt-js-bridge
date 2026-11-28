import { loadConfig } from "./config.js";
import { createBridge } from "./bridge.js";
import { createLogger } from "./util/logger.js";

function usage() {
  process.stdout.write(
    "usage: node src/index.js [config.json]\n" +
      "       BRIDGE_CONFIG=config.json node src/index.js\n",
  );
}

const args = process.argv.slice(2);
if (args.includes("-h") || args.includes("--help")) {
  usage();
  process.exit(0);
}

let config;
try {
  config = loadConfig({ file: args.find((arg) => !arg.startsWith("-")) });
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}

const logger = createLogger(config.logLevel);

let bridge;
try {
  bridge = await createBridge(config, { logger });
  await bridge.start();
} catch (error) {
  logger.error("startup failed", { error: error.message });
  process.exit(1);
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  logger.info("shutting down", { signal });
  try {
    await bridge.stop();
    process.exit(0);
  } catch (error) {
    logger.error("shutdown failed", { error: error.message });
    process.exit(1);
  }
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

process.on("unhandledRejection", (reason) => {
  logger.error("unhandled rejection", {
    error: reason instanceof Error ? reason.message : String(reason),
  });
});
