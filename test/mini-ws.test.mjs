import assert from "node:assert/strict";
import test from "node:test";
import { MiniWS, decodeServerFrames, encodeClientFrame } from "../scripts/mini-ws.mjs";

test("客户端帧必须掩码且可解码长度", () => {
  const payload = Buffer.from("hello-cdp", "utf8");
  const frame = encodeClientFrame(0x1, payload);
  assert.equal(frame[0] & 0x0f, 0x1);
  assert.equal(frame[1] & 0x80, 0x80); // masked
  const len = frame[1] & 0x7f;
  assert.equal(len, payload.length);
  const mask = frame.subarray(2, 6);
  const body = frame.subarray(6);
  const plain = Buffer.from(body.map((v, i) => v ^ mask[i % 4]));
  assert.equal(plain.toString("utf8"), "hello-cdp");
});

test("服务端短帧与 126 长度帧", () => {
  // 未掩码文本帧 "ok"
  const short = Buffer.from([0x81, 0x02, 0x6f, 0x6b]);
  const a = decodeServerFrames(short);
  assert.equal(a.frames.length, 1);
  assert.equal(a.frames[0].text, "ok");

  // 长度 126 编码：payload 130 个 'x'
  const payload = Buffer.alloc(130, 0x78);
  const head = Buffer.alloc(4);
  head[0] = 0x81;
  head[1] = 126;
  head.writeUInt16BE(130, 2);
  const long = Buffer.concat([head, payload]);
  const b = decodeServerFrames(long);
  assert.equal(b.frames.length, 1);
  assert.equal(b.frames[0].text.length, 130);
});

test("握手成功行正则接受 Chrome 文案", () => {
  const re = /^HTTP\/1\.[01] 101/;
  assert.equal(re.test("HTTP/1.1 101 WebSocket Protocol Handshake"), true);
  assert.equal(re.test("HTTP/1.0 101 Switching Protocols"), true);
  assert.equal(re.test("HTTP/1.1 200 OK"), false);
});

test("分片消息按 FIN 收尾才派发，不会切成半截 JSON", () => {
  const part1 = Buffer.from('{"result":{"ok":true,', "utf8");
  const part2 = Buffer.from('"n":1}}', "utf8");
  // 首帧 op=text FIN=0；续帧 op=cont FIN=1
  const f1 = Buffer.concat([Buffer.from([0x01, part1.length]), part1]);
  const f2 = Buffer.concat([Buffer.from([0x80, part2.length]), part2]);
  const { frames } = decodeServerFrames(Buffer.concat([f1, f2]));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].fin, false);
  assert.equal(frames[1].fin, true);

  // MiniWS 侧：拼到最后一段才交给 handler，且只交一次
  const ws = new MiniWS("ws://127.0.0.1:1/x");
  const got = [];
  ws.onMessage((t) => got.push(t));
  ws.buf = Buffer.concat([f1, f2]);
  ws._drain();
  assert.equal(got.length, 1, "分片必须只派发一次");
  assert.equal(got[0], '{"result":{"ok":true,"n":1}}');
  assert.doesNotThrow(() => JSON.parse(got[0]), "拼出的必须是一段完整 JSON");
});
