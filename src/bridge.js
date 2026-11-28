import { createLogger } from "./util/logger.js";
import { normalizeConfig } from "./config.js";
import { createAuthenticator } from "./auth.js";
import { ensureEnet, releaseEnet } from "./enet.js";
import { Upstream } from "./bridge/upstream.js";
import { Registry } from "./bridge/registry.js";
import { createWsServer } from "./ws/server.js";

export async function createBridge(rawConfig, { logger } = {}) {
  const config = normalizeConfig(rawConfig);
  const log = logger ?? createLogger(config.logLevel);

  ensureEnet();
  const auth = createAuthenticator(config.auth);

  const upstreams = new Map();
  for (const [id, upstreamConfig] of Object.entries(config.upstreams)) {
    upstreams.set(
      id,
      new Upstream(id, upstreamConfig, {
        logger: log.child({ upstream: id }),
        tickMs: config.tickMs,
      }),
    );
  }

  const registry = new Registry({ config, logger: log, auth });
  const { server, wss } = createWsServer({
    config,
    registry,
    upstreams,
    logger: log,
  });

  let started = false;

  const bridge = {
    config,
    logger: log,
    registry,
    upstreams,
    httpServer: server,
    wss,
    address: null,

    async start() {
      if (started) return bridge.address;
      const startedUpstreams = [];
      try {
        for (const upstream of upstreams.values()) {
          upstream.start();
          startedUpstreams.push(upstream);
        }
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            server.off("listening", onListening);
            reject(error);
          };
          const onListening = () => {
            server.off("error", onError);
            resolve();
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(config.ws.port, config.ws.host);
        });
      } catch (error) {
        for (const upstream of startedUpstreams) upstream.shutdown();
        releaseEnet();
        throw error;
      }

      const address = server.address();
      bridge.address = {
        host: config.ws.host,
        port: address.port,
        path: config.ws.path,
        url: `ws://${config.ws.host}:${address.port}${config.ws.path}`,
      };
      started = true;
      log.info("bridge listening", bridge.address);
      return bridge.address;
    },

    async stop() {
      if (!started) return;
      started = false;
      registry.shutdown();
      await new Promise((resolve) => wss.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
      for (const upstream of upstreams.values()) upstream.shutdown();
      releaseEnet();
      log.info("bridge stopped");
    },
  };

  return bridge;
}
