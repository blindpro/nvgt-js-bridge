import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");

const candidates = [
  process.env.ENET_LIB_PATH,
  path.join(repoRoot, "native", "lib", "enet.dll"),
  path.join(repoRoot, "native", "lib", "libenet.so"),
  path.join(repoRoot, "native", "lib", "libenet.dylib"),
];

if (!process.env.ENET_LIB_PATH) {
  const found = candidates.find((p) => p && existsSync(p));
  if (found) process.env.ENET_LIB_PATH = found;
}

const mod = await import("enet-js");

export const enet = mod.enet;
export const ENetEventType = mod.ENetEventType;
export const ENetPacketFlag = mod.ENetPacketFlag;

let initialized = false;
let references = 0;

export function ensureEnet() {
  if (initialized) return;
  if (enet.initialize() !== 0) {
    throw new Error(
      "enet.initialize() failed; check ENET_LIB_PATH and that the library is loadable",
    );
  }
  initialized = true;
}

export function acquireEnet() {
  ensureEnet();
  references += 1;
}

export function releaseEnet() {
  if (references > 0) references -= 1;
  if (references === 0) shutdownEnet();
}

export function shutdownEnet() {
  if (!initialized) return;
  enet.deinitialize();
  initialized = false;
}
