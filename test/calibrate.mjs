/**
 * 错误码校准：观察已知命令在「错误参数」下的返回码，
 * 用来判断 400080 到底是「参数错误」还是「功能未开放/其他」。
 *
 * 安全：所有 heroId / itemId 均使用不存在的超大值，不会触发真实操作。
 */
import { readFileSync } from "node:fs";
import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const arg = process.argv[2];
if (!arg) {
  console.error("用法: node test/calibrate.mjs <token.json>");
  process.exit(1);
}
const t = JSON.parse(readFileSync(arg, "utf8"));
const tok = String(t.roleToken || "").trim();
const p = tok.startsWith("{") ? tok : JSON.stringify(t);
const url = `wss://xxz-xyzw.hortorgames.com/agent?p=${encodeURIComponent(p)}&e=x&lang=chinese`;

async function toBuffer(d) {
  if (d == null) return null;
  if (Buffer.isBuffer(d)) return d;
  if (typeof d === "string") return Buffer.from(d, "binary");
  if (d instanceof ArrayBuffer) return Buffer.from(d);
  if (ArrayBuffer.isView(d))
    return Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  if (typeof d.arrayBuffer === "function")
    return Buffer.from(await d.arrayBuffer());
  return null;
}

const ws = new WebSocket(url);
try {
  ws.binaryType = "arraybuffer";
} catch {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
let ack = 0;
const pending = new Map();

ws.addEventListener("message", async (ev) => {
  const buf = await toBuffer(ev.data);
  if (!buf || !buf.length) return;
  let msg;
  try {
    msg = parse(buf, getEnc("auto"));
  } catch {
    return;
  }
  const raw = msg._raw || {};
  if (raw.resp === undefined) return;
  const p2 = pending.get(raw.resp);
  if (!p2) return;
  pending.delete(raw.resp);
  clearTimeout(p2.timer);
  p2.resolve({ code: raw.code, hint: raw.hint });
});

function send(cmd, params, timeoutMs = 3000) {
  return new Promise((resolve) => {
    seq += 1;
    const mySeq = seq;
    const timer = setTimeout(() => {
      pending.delete(mySeq);
      resolve({ timeout: true });
    }, timeoutMs);
    pending.set(mySeq, { resolve, timer });
    ws.send(
      encode(
        { cmd, ack, seq: mySeq, time: Date.now(), body: bon.encode(params) },
        getEnc("x"),
      ),
    );
  });
}

const CASES = [
  ["不存在的命令", "artifact_zzz_nonexistent", {}],
  ["hero_heroupgradestar 空参数", "hero_heroupgradestar", {}],
  [
    "hero_heroupgradestar 无效heroId",
    "hero_heroupgradestar",
    { heroId: 99999999 },
  ],
  ["hero_heroupgradelevel 空参数", "hero_heroupgradelevel", {}],
  ["book_upgrade 空参数", "book_upgrade", {}],
  // 图鉴升星到底认哪个字段：空参数报 20002（参数缺失），
  // 若某个字段名被服务端接受，错误码会变成「值无效」类的另一个码。
  ["book_upgrade {heroId无效}", "book_upgrade", { heroId: 99999999 }],
  ["book_upgrade {bookId无效}", "book_upgrade", { bookId: 999999 }],
  ["book_upgrade {fishId无效}", "book_upgrade", { fishId: 999999 }],
  ["book_upgrade {bookId+level}", "book_upgrade", { bookId: 999999, level: 1 }],
  ["book_claimpointreward 空参数", "book_claimpointreward", {}],
  ["artifact_upgradestar 空参数", "artifact_upgradestar", {}],
  ["artifact_exchange 空参数", "artifact_exchange", {}],
  ["artifact_load 空参数", "artifact_load", {}],
];

ws.addEventListener("open", async () => {
  await sleep(600);
  console.log("错误码校准\n");
  for (const [label, cmd, params] of CASES) {
    const r = await send(cmd, params);
    console.log(
      `${label.padEnd(38)} -> code=${String(r.code).padEnd(8)}${r.hint ? ` hint=${r.hint}` : ""}`,
    );
    await sleep(400);
  }
  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(0), 300);
});

setTimeout(() => {
  console.error("超时");
  process.exit(1);
}, 45000);
