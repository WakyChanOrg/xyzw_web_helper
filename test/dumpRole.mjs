/**
 * 拉取并保存 role_getroleinfo 完整数据，用于分析鱼灵(artifact)字段结构。
 * 用法: node test/dumpRole.mjs <token.json> [out.json]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const arg = process.argv[2];
const out = process.argv[3] || "tmp_role.json";
if (!arg) {
  console.error("用法: node test/dumpRole.mjs <token.json> [out.json]");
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

let seq = 0;
let ack = 0;

ws.addEventListener("open", () => {
  setTimeout(() => {
    seq += 1;
    ws.send(
      encode(
        {
          cmd: "role_getroleinfo",
          ack,
          seq,
          time: Date.now(),
          body: bon.encode({
            clientVersion: "2.21.2-fa918e1997301834-wx",
            inviteUid: 0,
            platform: "hortor",
            platformExt: "mix",
            scene: "",
          }),
        },
        getEnc("x"),
      ),
    );
    console.log("已请求 role_getroleinfo");
  }, 500);
});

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
  if (raw.resp !== seq && raw.cmd !== "role_getroleinforesp") return;

  let data = null;
  try {
    data = msg.rawData;
  } catch {
    data = null;
  }
  if (!data) return;

  writeFileSync(out, JSON.stringify(data, null, 2), "utf8");
  console.log("已保存", out, "大小:", JSON.stringify(data).length);
  const role = data.role || {};
  console.log("\nrole 顶层字段:", Object.keys(role).join(", "));
  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(0), 200);
});

setTimeout(() => {
  console.error("超时");
  process.exit(1);
}, 15000);
