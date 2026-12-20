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

// Server->client control frames are unmasked and tiny.
export function pongFrame(): Uint8Array {
  return frame(0xa, Buffer.alloc(0), false);
}

// Parses complete frames from a stream chunk. Text fragments (FIN=0 ... FIN=1)
// are reassembled and returned once complete; control frames are returned with
// their opcode and raw payload text.
export function decodeFrames(buffer: Uint8Array): { frames: { text: string; opcode: number }[]; rest: Uint8Array } {
  const frames: { text: string; opcode: number }[] = [];
  const view = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let offset = 0, fragmentOpcode: number | undefined;
  const fragments: Buffer[] = [];
  while (view.length - offset >= 2) {
    const first = view[offset], second = view[offset + 1];
    const fin = (first & 0x80) !== 0, opcode = first & 0x0f, masked = (second & 0x80) !== 0;
    let length = second & 0x7f, cursor = offset + 2;
    if (length === 126) {
      if (view.length - cursor < 2) break;
      length = view.readUInt16BE(cursor); cursor += 2;
    } else if (length === 127) {
      if (view.length - cursor < 8) break;
      const high = view.readUInt32BE(cursor), low = view.readUInt32BE(cursor + 4);
      length = high * 2 ** 32 + low; cursor += 8;
    }
    const maskOffset = cursor;
    if (masked) {
      if (view.length - cursor < 4) break;
      cursor += 4;
    }
    if (view.length - cursor < length) break;
    const payload = Buffer.from(view.subarray(cursor, cursor + length));
    if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= view[maskOffset + (i % 4)];
    offset = cursor + length;
    if (opcode >= 0x8) {
      frames.push({ text: payload.toString("utf8"), opcode });
      continue;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) frames.push({ text: payload.toString("utf8"), opcode });
      else { fragmentOpcode = opcode; fragments.length = 0; fragments.push(payload); }
      continue;
    }
    if (opcode === 0x0 && fragmentOpcode !== undefined) {
      fragments.push(payload);
      if (fin) {
        frames.push({ text: Buffer.concat(fragments).toString("utf8"), opcode: fragmentOpcode });
        fragmentOpcode = undefined;
        fragments.length = 0;
      }
    }
  }
  return { frames, rest: new Uint8Array(view.subarray(offset)) };
}
