import { PROTOCOL_VERSION } from "./framing.js";

export class ControlError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ControlError";
    this.code = code;
  }
}

export function parseControl(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ControlError("bad_frame", "control message is not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ControlError("bad_frame", "control message must be a JSON object");
  }
  if (typeof value.t !== "string") {
    throw new ControlError("bad_frame", "control message missing string field t");
  }
  return value;
}

export function validateHello(msg, { maxChannels }) {
  if (msg.v !== PROTOCOL_VERSION) {
    throw new ControlError("bad_version", `unsupported protocol version ${msg.v}`);
  }
  if (!Number.isInteger(msg.channels) || msg.channels < 1 || msg.channels > 255) {
    throw new ControlError("bad_hello", "channels must be an integer from 1 to 255");
  }
  if (msg.token !== undefined && typeof msg.token !== "string") {
    throw new ControlError("bad_hello", "token must be a string");
  }
  if (msg.client !== undefined) {
    if (msg.client === null || typeof msg.client !== "object") {
      throw new ControlError("bad_hello", "client must be an object");
    }
    if (msg.client.name !== undefined && typeof msg.client.name !== "string") {
      throw new ControlError("bad_hello", "client.name must be a string");
    }
    if (msg.client.version !== undefined && typeof msg.client.version !== "string") {
      throw new ControlError("bad_hello", "client.version must be a string");
    }
  }
  return {
    channels: Math.min(msg.channels, maxChannels),
    token: msg.token,
    client: msg.client ?? null,
  };
}

export function validatePing(msg) {
  if (!Number.isInteger(msg.id)) {
    throw new ControlError("bad_frame", "ping.id must be an integer");
  }
  return { id: msg.id };
}
