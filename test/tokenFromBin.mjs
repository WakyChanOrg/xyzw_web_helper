/**
 * 从 bin 凭证文件换取 roleToken / roleId。
 *
 * 用法: node test/tokenFromBin.mjs <file.bin> [out.json]
 *
 * 流程与项目内 src/utils/token.ts 的 transformToken 完全一致：
 *   POST https://xxz-xyzw.hortorgames.com/login/authuser?_seq=1
 *   Content-Type: application/octet-stream
 *   body = bin 原始字节
 *   响应为 BON 编码，解析后 getData() 即角色凭证字段
 *
 * 输出: 默认写入 tmp_token.json，供 probeArtifactCmd.mjs 使用。
 * 控制台只打印字段名与脱敏值，不输出完整凭证。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { g_utils } from "../src/utils/bonProtocol.js";

const AUTH_URL = "https://xxz-xyzw.hortorgames.com/login/authuser?_seq=1";

const file = process.argv[2];
const out = process.argv[3] || "tmp_token.json";
if (!file) {
  console.error("用法: node test/tokenFromBin.mjs <file.bin> [out.json]");
  process.exit(1);
}

/** 脱敏：只保留前 6 位和后 4 位 */
const mask = (v) => {
  const s = String(v);
  if (s.length <= 12) return `${s.slice(0, 2)}***(${s.length})`;
  return `${s.slice(0, 6)}...${s.slice(-4)}(${s.length})`;
};

const main = async () => {
  const bin = readFileSync(file);
  console.log("bin 大小:", bin.length, "字节");

  // 与项目 buildRoleBin 一致：先解出载荷，再以 lx(LZ4) 格式重新编码，
  // 并显式写入目标 serverId，否则服务器会返回账号默认角色。
  const parsed = g_utils.parse(new Uint8Array(bin));
  const payload = parsed.getData() || parsed._raw;
  const targetServerId = process.argv[4]
    ? Number(process.argv[4])
    : Number(payload.serverId);
  console.log("目标 serverId:", targetServerId);

  const rebuilt = g_utils.encode({ ...payload, serverId: targetServerId }, "lx");
  const body = Buffer.from(rebuilt);
  console.log("重新编码后大小:", body.length, "字节");

  const res = await fetch(AUTH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "referrerPolicy": "no-referrer",
    },
    body,
  });

  console.log("HTTP:", res.status, res.statusText);
  const ab = await res.arrayBuffer();
  console.log("响应大小:", ab.byteLength, "字节");

  if (!ab.byteLength) {
    console.error("响应为空，登录失败");
    process.exit(1);
  }

  let data;
  try {
    const msg = g_utils.parse(new Uint8Array(ab));
    data = msg.getData();
  } catch (e) {
    console.error("BON 解析失败:", e.message);
    console.error("原始响应头:", Buffer.from(ab).slice(0, 64).toString("hex"));
    process.exit(1);
  }

  console.log("\n=== 解析出的字段 ===");
  for (const [k, v] of Object.entries(data || {})) {
    const isSecret = /token|secret|key|pwd|pass/i.test(k);
    console.log(`  ${k.padEnd(20)} = ${isSecret ? mask(v) : JSON.stringify(v)}`);
  }

  if (!data || !data.roleToken) {
    console.error("\n响应里没有 roleToken，无法继续");
    process.exit(1);
  }

  const now = Date.now();
  // 关键：与项目 transformToken 一致，整段 JSON 字符串才是 WebSocket 的 p 参数，
  // 不能拆开只取 roleToken，否则服务器会在握手后立刻断开。
  const sessId = now * 100 + Math.floor(Math.random() * 100);
  const connId = now + Math.floor(Math.random() * 10);
  const tokenStr = JSON.stringify({ ...data, sessId, connId, isRestore: 0 });

  const token = {
    name: "probe",
    roleToken: tokenStr, // 整段 JSON，供 p= 直接使用
    roleId: data.roleId ?? 0,
    sessId,
    connId,
    isRestore: 0,
  };

  writeFileSync(out, JSON.stringify(token, null, 2), "utf8");
  console.log(`\n已写入 ${out}（roleId=${token.roleId}, p 长度=${tokenStr.length}）`);
};

main().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});
