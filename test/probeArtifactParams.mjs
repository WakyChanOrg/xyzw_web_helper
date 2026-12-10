/**
 * 探测 artifact_upgradestar 的参数名。
 *
 * 原理：命令存在时，空参数返回固定错误码（400080）。
 *   - 若传了服务器不认识的字段 -> 仍返回 400080（等于没传）
 *   - 若字段名正确但值无效       -> 返回不同的错误码（参数错误/物品不存在等）
 *
 * 安全：全部使用 0 作为值，0 不是任何合法鱼灵 ID，不会触发真实升星。
 */
import { readFileSync } from "node:fs";
import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const arg = process.argv[2];
if (!arg) {
  console.error("用法: node test/probeArtifactParams.mjs <token.json>");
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
  if (ArrayBuffer.isView(d)) return Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  if (typeof d.arrayBuffer === "function") return Buffer.from(await d.arrayBuffer());
  return null;
}

const ws = new WebSocket(url);
try {
  ws.binaryType = "arraybuffer";
} catch {}

const CMD = "artifact_upgradestar";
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

function send(params, timeoutMs = 3000) {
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
        { cmd: CMD, ack, seq: mySeq, time: Date.now(), body: bon.encode(params) },
        getEnc("x"),
      ),
    );
  });
}

// 最后一组：服务器是否读的是 artifactId 而不是 itemId？
// 若 {heroId, artifactId:库存ID} 与 {heroId, artifactId:不存在ID} 结果不同，
// 说明 artifactId 才是有意义的目标字段（可用于库存鱼灵）。
const CASES = [
  { label: "heroId=104,itemId=16041 (基准)", params: { heroId: 104, itemId: 16041 } },
  { label: "heroId=104,artifactId=16041", params: { heroId: 104, artifactId: 16041 } },
  { label: "heroId=104,artifactId=999999", params: { heroId: 104, artifactId: 999999 } },
  { label: "heroId=104,artifactId=13023 (104装的)", params: { heroId: 104, artifactId: 13023 } },
  { label: "heroId=104,artifactItemId=16041", params: { heroId: 104, artifactItemId: 16041 } },
  { label: "heroId=104,fishId=16041", params: { heroId: 104, fishId: 16041 } },
  { label: "heroId=104,pos=0,itemId=16041", params: { heroId: 104, pos: 0, itemId: 16041 } },
];

ws.addEventListener("open", async () => {
  await sleep(600);
  console.log("参数名探测，命令:", CMD, "\n");
  const baseline = await send({});
  console.log(`基线(空参数) -> code=${baseline.code}`);
  console.log("");
  for (const c of CASES) {
    await sleep(400);
    const r = await send(c.params);
    const changed = r.code !== baseline.code;
    console.log(
      `${c.label.padEnd(24)} -> code=${String(r.code).padEnd(8)} ${
        changed ? "★ 字段被识别" : "无变化"
      } ${r.hint ? `hint=${r.hint}` : ""}`,
    );
  }
  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(0), 300);
});

setTimeout(() => {
  console.error("超时");
  process.exit(1);
}, 40000);
