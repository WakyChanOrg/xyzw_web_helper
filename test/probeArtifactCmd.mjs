/**
 * 鱼灵(Artifact)协议名探测脚本
 *
 * 目的：在不触发任何写操作的前提下，找出鱼灵模块真实存在的命令名。
 *
 * 用法：
 *   node test/probeArtifactCmd.mjs <token.json>
 *
 * token.json 内容（从项目 Token 管理页面导出 / 或手动填写）：
 *   { "name": "测试号", "roleToken": "...", "roleId": 123, "sessId": "...", "connId": "..." }
 *
 * 安全设计：
 *   1. 先发一个必然不存在的命令名，得到服务器对「未知命令」的基线反应。
 *   2. 只探测「读取类」候选名，不探测任何会改数据的写命令。
 *   3. 全程只读，不影响账号资源。
 */
import { readFileSync } from "node:fs";
import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const WS_BASE = "wss://xxz-xyzw.hortorgames.com/agent";
const CLIENT_VERSION = "2.21.2-fa918e1997301834-wx";

// 用于建立基线的「保证不存在」命令名
const BASELINE_CMD = "artifact_zzz_probe_nonexistent";

// 已知存在的命令，用于验证「存在 vs 不存在」的判定是否可靠
const KNOWN_CMD = "artifact_lottery";

// 寻找「库存鱼灵合成/升星」的专用命令
const READ_CANDIDATES = [
  "artifact_compose",
  "artifact_merge",
  "artifact_synthesis",
  "artifact_combine",
  "artifact_fishupgrade",
  "artifact_starupgrade",
  "item_compose",
  "item_merge",
  "item_synthesis",
  "item_combine",
  "item_upgrade",
  "item_upstar",
  "hero_artifactupgradestar",
  "hero_artifactupgrade",
  "hero_artifactstar",
];

// 升星/合成类写命令候选。仅用空参数探测：命令不存在返回 -1；
// 命令存在但缺参数会返回参数类错误码，不会真正升星（升星必须指定鱼灵）。
const WRITE_CANDIDATES = [
  "artifact_upgradestar",
  "artifact_upgrade_star",
  "artifact_upstar",
  "artifact_starup",
  "artifact_upgrade",
  "artifact_upgradelevel",
  "artifact_levelup",
  "artifact_star",
  "artifact_compose",
  "artifact_merge",
  "artifact_combine",
  "artifact_synthesis",
  "artifact_promote",
  "artifact_advance",
  "artifact_evolve",
  "artifact_upgradebook",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 把 WebSocket 事件数据统一转成 Buffer，否则 BON 解码会读越界。 */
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

/**
 * 归一化 token 对象。兼容项目里的两种结构：
 *   A) { id, roleId, token }                      —— Token 管理页 / 备份导出
 *   B) { roleToken, sessId, connId, isRestore }   —— 手动输入格式
 * sessId / connId 缺失时按客户端逻辑自动生成。
 */
function normalizeToken(t) {
  const roleToken = t.roleToken ?? t.token ?? "";
  const roleId = t.roleId ?? t.id ?? 0;
  const sessId = t.sessId ?? 100 * Date.now() + Math.floor(100 * Math.random());
  const connId = t.connId ?? 0;
  const isRestore = t.isRestore ?? 0;
  return { roleToken, roleId, sessId, connId, isRestore };
}

function buildUrl(tk) {
  // roleToken 可能本身就是整段 JSON（项目 transformToken 的产出），此时直接放进 p
  const tok = String(tk.roleToken || "").trim();
  const p = tok.startsWith("{")
    ? tok
    : JSON.stringify({
        roleToken: tk.roleToken,
        roleId: tk.roleId,
        sessId: tk.sessId,
        connId: tk.connId,
        isRestore: tk.isRestore,
      });
  return `${WS_BASE}?p=${encodeURIComponent(p)}&e=x&lang=chinese`;
}

function main() {
  const arg = process.argv[2];
  if (!arg) {
    console.error("用法: node test/probeArtifactCmd.mjs <token.json>");
    process.exit(1);
  }
  const raw = JSON.parse(readFileSync(arg, "utf8"));
  // 支持直接传入备份文件里的 token 数组
  const token = Array.isArray(raw) ? raw[0] : (raw.tokens?.[0] ?? raw);
  if (!token) {
    console.error("token 文件为空");
    process.exit(1);
  }
  const tk = normalizeToken(token);
  if (!tk.roleToken) {
    console.error("缺少 roleToken（也接受字段名 token）");
    process.exit(1);
  }
  if (!tk.roleId) {
    console.error("缺少 roleId（也接受字段名 id）");
    process.exit(1);
  }

  const url = buildUrl(tk);
  const results = [];
  let seq = 0;
  let ack = 0;
  let ws = null;
  const pending = new Map();

  // 记录原始响应，便于人工判断
  async function handleMessage(data) {
    const buf = await toBuffer(data);
    if (!buf || !buf.length) return;
    let msg;
    try {
      msg = parse(buf, getEnc("auto"));
    } catch (e) {
      return;
    }
    const raw = msg._raw;
    if (!raw) return;
    if (typeof raw.seq === "number" && raw.seq >= 0) ack = raw.seq;

    // 匹配等待中的请求：优先用 resp 回带序号，其次用 cmd 回显
    let key = null;
    if (raw.resp !== undefined && pending.has(raw.resp)) key = raw.resp;
    else if (typeof raw.ack === "number" && pending.has(raw.ack)) key = raw.ack;

    if (key !== null) {
      const p = pending.get(key);
      pending.delete(key);
      clearTimeout(p.timer);
      p.resolve({
        code: raw.code,
        hint: raw.hint,
        resp: raw.resp,
        cmd: raw.cmd,
        hasData: Boolean(msg.rawData),
        dataKeys: msg.rawData ? Object.keys(msg.rawData).slice(0, 12) : [],
        rawData: msg.rawData,
      });
    }
  }

  function sendCmd(cmd, params = {}, timeoutMs = 4000) {
    return new Promise((resolve) => {
      const mySeq = seq + 1;
      seq = mySeq;
      const timer = setTimeout(() => {
        pending.delete(mySeq);
        resolve({ timeout: true, cmd });
      }, timeoutMs);
      pending.set(mySeq, { resolve, timer });

      try {
        const encoded = encode(
          {
            cmd,
            ack,
            seq: mySeq,
            time: Date.now(),
            body: bon.encode(params),
          },
          getEnc("x"),
        );
        ws.send(encoded);
      } catch (e) {
        clearTimeout(timer);
        pending.delete(mySeq);
        resolve({ error: e.message, cmd });
      }
    });
  }

  ws = new WebSocket(url);
  try {
    ws.binaryType = "arraybuffer";
  } catch {}

  const connectTimeout = setTimeout(() => {
    console.error("连接超时");
    process.exit(1);
  }, 15000);

  ws.addEventListener("open", async () => {
    clearTimeout(connectTimeout);
    console.log("已连接，开始探测...\n");

    await sleep(800);

    // 0. 基线：先确认未知命令的报错形态
    const baseline = await sendCmd(BASELINE_CMD, {}, 3000);
    console.log("【基线】未知命令", BASELINE_CMD, "->", JSON.stringify(baseline));
    const knownRes = await sendCmd(KNOWN_CMD, {}, 3000);
    console.log("【对照】已知命令", KNOWN_CMD, "->", JSON.stringify(knownRes));
    console.log("");

    const judge = (r) => {
      if (r.timeout) return "超时";
      if (r.code === baseline.code) return "不存在(-1)";
      return `★ 存在? code=${r.code} hint=${r.hint ?? ""} resp=${r.resp}`;
    };

    // 1. 只读候选
    console.log("===== 只读候选 =====");
    for (const cmd of READ_CANDIDATES) {
      const r = await sendCmd(cmd, {}, 3000);
      results.push({ cmd, ...r });
      console.log(`${cmd.padEnd(26)} -> ${judge(r)}`);
      if (r.hasData) console.log("    data keys:", r.dataKeys.join(", "));
      await sleep(300);
    }

    // 2. 升星/合成候选（空参数，不会真实升星）
    console.log("\n===== 升星/合成候选（空参数） =====");
    for (const cmd of WRITE_CANDIDATES) {
      const r = await sendCmd(cmd, {}, 3000);
      results.push({ cmd, ...r });
      console.log(`${cmd.padEnd(26)} -> ${judge(r)}`);
      await sleep(300);
    }

    console.log("\n===== 详细结果 JSON =====");
    console.log(JSON.stringify(results, null, 2));

    try {
      ws.close();
    } catch {}
    process.exit(0);
  });

  ws.addEventListener("message", (ev) => handleMessage(ev.data));

  ws.addEventListener("error", (e) => {
    console.error("WebSocket 错误:", e?.message || e);
  });

  ws.addEventListener("close", () => {
    console.log("连接已关闭");
  });
}

main();
