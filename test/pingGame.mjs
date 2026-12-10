/**
 * 连接握手验证：发 role_getroleinfo，确认 token 与连接参数是否可用。
 * 用法: node test/pingGame.mjs <token.json>
 */
import { readFileSync } from "node:fs";
import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const arg = process.argv[2];
if (!arg) {
  console.error("用法: node test/pingGame.mjs <token.json>");
  process.exit(1);
}
const t = JSON.parse(readFileSync(arg, "utf8"));
const tk = {
  roleToken: t.roleToken ?? t.token,
  roleId: t.roleId ?? t.id,
  sessId: t.sessId ?? 100 * Date.now() + Math.floor(100 * Math.random()),
  connId: t.connId ?? 0,
  isRestore: t.isRestore ?? 0,
};
console.log("连接参数:", {
  roleId: tk.roleId,
  sessId: tk.sessId,
  connId: tk.connId,
  roleToken: String(tk.roleToken).slice(0, 8) + "...",
});

const tok = String(tk.roleToken || "").trim();
const p = tok.startsWith("{")
  ? tok
  : JSON.stringify(tk);
const url = `wss://xxz-xyzw.hortorgames.com/agent?p=${encodeURIComponent(p)}&e=x&lang=chinese`;

const ws = new WebSocket(url);
try {
  ws.binaryType = "arraybuffer";
} catch {}

async function toBuffer(d) {
  if (d == null) return null;
  if (Buffer.isBuffer(d)) return d;
  if (typeof d === "string") return Buffer.from(d, "binary");
  if (d instanceof ArrayBuffer) return Buffer.from(d);
  if (ArrayBuffer.isView(d)) {
    return Buffer.from(d.buffer, d.byteOffset, d.byteLength);
  }
  if (typeof d.arrayBuffer === "function") {
    return Buffer.from(await d.arrayBuffer());
  }
  return null;
}

let seq = 0;
let ack = 0;
let done = false;

const finish = (msg) => {
  if (done) return;
  done = true;
  console.log(msg);
  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(0), 300);
};

ws.addEventListener("open", () => {
  console.log("open: 握手成功");
  // 发心跳让服务端进入会话
  const hbSeq = 0;
  ws.send(
    encode(
      { cmd: "_sys/ack", ack, seq: hbSeq, time: Date.now(), body: bon.encode({}) },
      getEnc("x"),
    ),
  );

  setTimeout(() => {
    seq += 1;
    const payload = {
      clientVersion: "2.21.2-fa918e1997301834-wx",
      inviteUid: 0,
      platform: "hortor",
      platformExt: "mix",
      scene: "",
    };
    ws.send(
      encode(
        {
          cmd: "role_getroleinfo",
          ack,
          seq,
          time: Date.now(),
          body: bon.encode(payload),
        },
        getEnc("x"),
      ),
    );
    console.log("已发送 role_getroleinfo, seq:", seq);
  }, 600);
});

ws.addEventListener("message", async (ev) => {
  let msg;
  try {
    const buf = await toBuffer(ev.data);
    if (!buf || !buf.length) return;
    msg = parse(buf, getEnc("auto"));
  } catch (e) {
    console.log("解析失败:", e.message);
    return;
  }
  const raw = msg._raw || {};
  let rawData = null;
  try {
    rawData = msg.rawData;
  } catch {
    rawData = null;
  }
  console.log("收到消息:", {
    cmd: raw.cmd,
    resp: raw.resp,
    code: raw.code,
    hint: raw.hint,
    seq: raw.seq,
    hasData: Boolean(rawData),
  });
  if (rawData) {
    const keys = Object.keys(rawData);
    console.log("  data keys:", keys.slice(0, 15).join(", "));
    if (rawData.role) {
      console.log("  role keys:", Object.keys(rawData.role).slice(0, 30).join(", "));
    }
  }
  if (raw.resp === seq || raw.cmd === "role_getroleinfo" || raw.code !== undefined) {
    finish("握手验证完成");
  }
});

ws.addEventListener("close", (e) => {
  console.log("close:", e.code, e.reason || "(无原因)");
  finish("连接被关闭");
});

ws.addEventListener("error", (e) => {
  console.log("error:", e?.message || e);
});

setTimeout(() => finish("超时，未收到有效响应"), 15000);
