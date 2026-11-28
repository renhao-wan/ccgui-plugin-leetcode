/* 极简 WebSocket 客户端：只支持 CDP 需要的那部分
 * - 握手（HTTP Upgrade + Sec-WebSocket-Key）
 * - 文本帧收发（server→client 不掩码，client→server 必须掩码）
 * - 分片重组、ping→pong
 * 零依赖，Node 18+ 可用。
 */
import net from "node:net";
import crypto from "node:crypto";

/** 编码一帧客户端 WebSocket 帧（必须掩码）。导出供单测。 */
export function encodeClientFrame(op, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const mask = crypto.randomBytes(4);
  const len = data.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | op, 0x80 | len]);
  else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | op;
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | op;
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  const body = Buffer.from(data.map((v, i) => v ^ mask[i % 4]));
  return Buffer.concat([head, mask, body]);
}

/**
 * 解析服务端→客户端帧流（不掩码为主）。
 * @returns {{ frames: Array<{op:number, fin:boolean, text?:string, payload:Buffer}>, rest: Buffer }}
 */
export function decodeServerFrames(buf) {
  const frames = [];
  let cur = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  while (cur.length >= 2) {
    const b0 = cur[0];
    const b1 = cur[1];
    const op = b0 & 0x0f;
    const fin = (b0 & 0x80) !== 0;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) {
      if (cur.length < 4) break;
      len = cur.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (cur.length < 10) break;
      len = Number(cur.readBigUInt64BE(2));
      off = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (cur.length < off + maskLen + len) break;
    let payload = cur.subarray(off + maskLen, off + maskLen + len);
    if (masked) {
      const m = cur.subarray(off, off + 4);
      payload = Buffer.from(payload.map((v, i) => v ^ m[i % 4]));
    }
    cur = cur.subarray(off + maskLen + len);
    const frame = { op, fin, payload };
    if (op === 0x1 || op === 0x0) frame.text = payload.toString("utf8");
    frames.push(frame);
  }
  return { frames, rest: cur };
}

export class MiniWS {
  constructor(url) {
    this.url = url;
    this.buf = Buffer.alloc(0);
    this.handlers = [];
    this.frag = [];
  }
  connect() {
    const u = new URL(this.url);
    const key = crypto.randomBytes(16).toString("base64");
    return new Promise((resolve, reject) => {
      const sock = net.connect(Number(u.port), u.hostname, () => {
        sock.write(
          `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
            `Host: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      this.sock = sock;
      sock.on("error", reject);
      let upgraded = false;
      sock.on("data", (chunk) => {
        if (!upgraded) {
          this.buf = Buffer.concat([this.buf, chunk]);
          const i = this.buf.indexOf("\r\n\r\n");
          if (i === -1) return;
          const head = this.buf.subarray(0, i).toString();
          // Chrome 回的是 "HTTP/1.1 101 WebSocket Protocol Handshake"，
          // 不是教材里的 "101 Switching Protocols"。
          if (!/^HTTP\/1\.[01] 101/.test(head)) {
            return reject(new Error("upgrade failed: " + head.split("\r\n")[0]));
          }
          upgraded = true;
          this.buf = this.buf.subarray(i + 4);
          resolve();
          if (this.buf.length) this._drain();
          return;
        }
        this.buf = Buffer.concat([this.buf, chunk]);
        this._drain();
      });
    });
  }
  _drain() {
    while (this.buf.length >= 2) {
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const op = b0 & 0x0f;
      const fin = (b0 & 0x80) !== 0;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (this.buf.length < off + maskLen + len) return;
      let payload = this.buf.subarray(off + maskLen, off + maskLen + len);
      if (masked) {
        const m = this.buf.subarray(off, off + 4);
        payload = Buffer.from(payload.map((v, i) => v ^ m[i % 4]));
      }
      this.buf = this.buf.subarray(off + maskLen + len);
      if (op === 0x1 || op === 0x0) {
        // 分片消息：首帧 op=0x1，续帧 op=0x0，最后一帧 FIN=1 才拼接并派发。
        // 不按 FIN 收尾会把一条大消息拆成几条半截 JSON 派发出去。
        this.frag.push(payload.toString("utf8"));
        if (!fin) continue;
        const text = this.frag.join("");
        this.frag = [];
        for (const h of this.handlers) h(text);
      } else if (op === 0x8) {
        this.close();
        return;
      } else if (op === 0x9) {
        this._frame(0xa, payload);
      }
    }
  }
  _frame(op, payload) {
    this.sock.write(encodeClientFrame(op, payload));
  }
  send(text) {
    this._frame(0x1, Buffer.from(text, "utf8"));
  }
  onMessage(fn) {
    this.handlers.push(fn);
  }
  closed() {
    return Boolean(this.sock && (this.sock.destroyed || !this.sock.writable));
  }
  close() {
    try {
      this.sock.destroy();
    } catch {
      /* ignore */
    }
  }
}
