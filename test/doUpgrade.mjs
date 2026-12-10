/**
 * 受控升星验证：对指定 itemId 发一次 artifact_upgradestar，
 * 并在执行前后各拉一次 role 数据做对比。
 *
 * 用法: node test/doUpgrade.mjs <token.json> <itemId>
 */
import { readFileSync } from "node:fs";
import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const arg = process.argv[2];
const targetItemId = Number(process.argv[3]);
if (!arg || !targetItemId) {
  console.error("用法: node test/doUpgrade.mjs <token.json> <itemId>");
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
let ack = 0;
const pending = new Map();
const roleData = new Map();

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

  let data = null;
  try {
    data = msg.rawData;
  } catch {
    data = null;
  }

  const req = pending.get(raw.resp);
  if (req) {
    pending.delete(raw.resp);
    clearTimeout(req.timer);
    req.resolve({ code: raw.code, hint: raw.hint, data });
  }
});

function call(cmd, params, timeoutMs = 8000) {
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

const ROLE_PARAMS = {
  clientVersion: "2.21.2-fa918e1997301834-wx",
  inviteUid: 0,
  platform: "hortor",
  platformExt: "mix",
  scene: "",
};

/** 取某个 itemId 及同图鉴相邻星级的持有数量 */
function snapshot(role, itemId) {
  const items = role?.items || {};
  const base = String(itemId).slice(0, 4); // 16041 -> 1604
  const related = {};
  for (const k of Object.keys(items)) {
    if (String(k).startsWith(base)) related[k] = items[k].quantity;
  }
  return {
    roleName: role?.name,
    target: items[String(itemId)]?.quantity ?? null,
    related,
  };
}

ws.addEventListener("open", async () => {
  await sleep(600);

  console.log("=== 升星前 ===");
  const before = await call("role_getroleinfo", ROLE_PARAMS);
  if (!before.data?.role) {
    console.error("拉取角色数据失败:", before);
    process.exit(1);
  }
  const snapBefore = snapshot(before.data.role, targetItemId);
  console.log("角色:", snapBefore.roleName);
  console.log("目标 itemId", targetItemId, "数量:", snapBefore.target);
  console.log("同图鉴相关:", JSON.stringify(snapBefore.related));

  console.log("\n=== 发送 artifact_upgradestar ===");
  const up = await call("artifact_upgradestar", { itemId: targetItemId });
  console.log("返回:", JSON.stringify({ code: up.code, hint: up.hint }));

  await sleep(1200);

  console.log("\n=== 升星后 ===");
  const after = await call("role_getroleinfo", ROLE_PARAMS);
  const snapAfter = snapshot(after.data?.role, targetItemId);
  console.log("目标 itemId", targetItemId, "数量:", snapAfter.target);
  console.log("同图鉴相关:", JSON.stringify(snapAfter.related));

  console.log("\n=== 变化 ===");
  const changed = [];
  const keys = new Set([
    ...Object.keys(snapBefore.related),
    ...Object.keys(snapAfter.related),
  ]);
  for (const k of [...keys].sort()) {
    const a = snapBefore.related[k] ?? 0;
    const b = snapAfter.related[k] ?? 0;
    if (a !== b) changed.push(`${k}: ${a} -> ${b}`);
  }
  console.log(changed.length ? changed.join("\n") : "（数量无变化）");

  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(0), 300);
});

setTimeout(() => {
  console.error("超时");
  process.exit(1);
}, 45000);
