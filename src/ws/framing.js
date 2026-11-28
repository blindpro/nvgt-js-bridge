export const PROTOCOL_VERSION = 1;
export const TYPE_DATA = 1;
export const FLAG_RELIABLE = 1;
export const HEADER_SIZE = 8;

export class FrameError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FrameError";
    this.code = code;
  }
}

export function encodeDataFrame({ channel, payload, reliable = false }) {
  if (!Number.isInteger(channel) || channel < 0 || channel > 255) {
    throw new RangeError("channel out of range");
  }
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const frame = Buffer.allocUnsafe(HEADER_SIZE + body.length);
  frame[0] = PROTOCOL_VERSION;
  frame[1] = TYPE_DATA;
  frame[2] = channel;
  frame[3] = reliable ? FLAG_RELIABLE : 0;
  frame.writeUInt32LE(body.length, 4);
  body.copy(frame, HEADER_SIZE);
  return frame;
}

export function decodeDataFrame(buffer, { maxPayload, maxChannels }) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < HEADER_SIZE) {
    throw new FrameError("bad_frame", "frame shorter than header");
  }
  const version = buf[0];
  if (version !== PROTOCOL_VERSION) {
    throw new FrameError("bad_version", `unsupported frame version ${version}`);
  }
  const type = buf[1];
  if (type !== TYPE_DATA) {
    throw new FrameError("bad_frame", `unsupported frame type ${type}`);
  }
  const channel = buf[2];
  if (channel >= maxChannels) {
    throw new FrameError("bad_channel", `channel ${channel} not in 0..${maxChannels - 1}`);
  }
  const flags = buf[3];
  if (flags & ~FLAG_RELIABLE) {
    throw new FrameError("bad_frame", `reserved flag bits set: 0x${flags.toString(16)}`);
  }
  const length = buf.readUInt32LE(4);
  if (length > maxPayload) {
    throw new FrameError("frame_too_large", `payload ${length} exceeds ${maxPayload}`);
  }
  if (buf.length !== HEADER_SIZE + length) {
    throw new FrameError(
      "bad_frame",
      `declared ${length} payload bytes, got ${buf.length - HEADER_SIZE}`,
    );
  }
  return {
    channel,
    reliable: (flags & FLAG_RELIABLE) !== 0,
    payload: buf.subarray(HEADER_SIZE),
  };
}
