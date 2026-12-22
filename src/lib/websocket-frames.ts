// Minimal RFC 6455 text frames and a transport-neutral socket contract shared by
// the upstream Responses WebSocket client and the local service bridge.
import { createHash, randomBytes } from "node:crypto";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export interface WebSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: unknown) => void): void;
  removeEventListener(type: "open" | "message" | "close" | "error", listener: (event: unknown) => void): void;
}

export function acceptKey(key: string): string {
  return createHash("sha1").update(key + GUID).digest("base64");
}

function frame(opcode: number, payload: Buffer, mask: boolean): Uint8Array {
  const length = payload.length;
  const header = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const maskBytes = mask ? 4 : 0;
  const out = Buffer.alloc(header + maskBytes + length);
  out[0] = 0x80 | opcode;
  if (length < 126) out[1] = length;
  else if (length < 65536) { out[1] = 126; out[2] = length >> 8; out[3] = length & 0xff; }
  else {
    out[1] = 127;
    const high = Math.floor(length / 2 ** 32), low = length >>> 0;
    out[2] = high >>> 24; out[3] = (high >>> 16) & 0xff; out[4] = (high >>> 8) & 0xff; out[5] = high & 0xff;
    out[6] = low >>> 24; out[7] = (low >>> 16) & 0xff; out[8] = (low >>> 8) & 0xff; out[9] = low & 0xff;
  }
  if (mask) {
    out[1] |= 0x80;
    const key = randomBytes(4);
    out.set(key, header);
    for (let i = 0; i < length; i++) out[header + 4 + i] = payload[i] ^ key[i % 4];
  } else payload.copy(out, header);
  return out;
}

export function encodeFrame(text: string, mask: boolean): Uint8Array {
  return frame(0x1, Buffer.from(text, "utf8"), mask);
}

export function closeFrame(code: number, reason = "", mask: boolean): Uint8Array {
  const body = Buffer.alloc(2 + Buffer.byteLength(reason));
  body.writeUInt16BE(code, 0);
  body.write(reason, 2);
  return frame(0x8, body, mask);
}

// A pong echoes the ping payload. Client->server frames must be masked
// (RFC 6455 5.3); server->client frames must not be.
export function pongFrame(payload: Uint8Array, mask: boolean): Uint8Array {
  return frame(0xa, Buffer.from(payload), mask);
}

export interface DecodedFrame {
  opcode: number;
  text: string;
  payload: Buffer;
  masked: boolean;
  code?: number;
}

// Incremental frame decoder. Unconsumed bytes and an unfinished fragmented
// message survive across `push` calls, so frames and fragments may span any
// number of TCP chunks. Text/binary messages are returned once complete;
// control frames (close/ping/pong) are returned immediately.
export function createFrameDecoder() {
  let rest: Buffer = Buffer.alloc(0);
  let fragmentOpcode: number | undefined;
  let fragments: Buffer[] = [];
  return {
    push(chunk: Uint8Array): DecodedFrame[] {
      const view = rest.length ? Buffer.concat([rest, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const frames: DecodedFrame[] = [];
      let offset = 0;
      while (view.length - offset >= 2) {
        const first = view[offset], second = view[offset + 1];
        const fin = (first & 0x80) !== 0, opcode = first & 0x0f, masked = (second & 0x80) !== 0;
        let length = second & 0x7f, cursor = offset + 2;
        if (length === 126) {
          if (view.length - cursor < 2) break;
          length = view.readUInt16BE(cursor); cursor += 2;
        } else if (length === 127) {
          if (view.length - cursor < 8) break;
          length = view.readUInt32BE(cursor) * 2 ** 32 + view.readUInt32BE(cursor + 4); cursor += 8;
        }
        const maskOffset = cursor;
        if (masked) cursor += 4;
        if (view.length - cursor < length) break;
        const payload = Buffer.from(view.subarray(cursor, cursor + length));
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= view[maskOffset + (i % 4)];
        offset = cursor + length;
        if (opcode >= 0x8) {
          const close = opcode === 0x8 && payload.length >= 2;
          frames.push({ opcode, payload, masked, text: (close ? payload.subarray(2) : payload).toString("utf8"),
            ...(close ? { code: payload.readUInt16BE(0) } : {}) });
        } else if (opcode === 0x1 || opcode === 0x2) {
          if (fin) frames.push({ opcode, payload, masked, text: payload.toString("utf8") });
          else { fragmentOpcode = opcode; fragments = [payload]; }
        } else if (opcode === 0x0 && fragmentOpcode !== undefined) {
          fragments.push(payload);
          if (fin) {
            const message = Buffer.concat(fragments);
            frames.push({ opcode: fragmentOpcode, payload: message, masked, text: message.toString("utf8") });
            fragmentOpcode = undefined;
            fragments = [];
          }
        }
      }
      rest = Buffer.from(view.subarray(offset));
      return frames;
    },
  };
}
