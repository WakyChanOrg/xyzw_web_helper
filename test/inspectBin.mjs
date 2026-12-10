/**
 * 解析 bin 凭证文件内部载荷（不发起网络请求）。
 * 用法: node test/inspectBin.mjs <file.bin>
 */
import { readFileSync } from "node:fs";
import { g_utils } from "../src/utils/bonProtocol.js";

const file = process.argv[2];
if (!file) {
  console.error("用法: node test/inspectBin.mjs <file.bin>");
  process.exit(1);
}

const bin = readFileSync(file);
const u8 = new Uint8Array(bin);

let payload;
try {
  const msg = g_utils.parse(u8);
  payload = msg.getData() || msg._raw;
} catch (e) {
  console.error("解析失败:", e.message);
  process.exit(1);
}

const mask = (v) => {
  const s = String(v);
  if (s.length <= 12) return s;
  return `${s.slice(0, 6)}...${s.slice(-4)}(${s.length})`;
};

console.log("=== bin 载荷 ===");
for (const [k, v] of Object.entries(payload || {})) {
  const isSecret = /token|secret|key|pwd|pass/i.test(k);
  console.log(`  ${k.padEnd(20)} = ${isSecret ? mask(v) : JSON.stringify(v)}`);
}

// 推导文件名对应的 serverId
if (payload?.serverId !== undefined) {
  const sid = Number(payload.serverId);
  let idx = 0;
  let norm = sid;
  if (norm >= 2000000) {
    idx = 2;
    norm -= 2000000;
  } else if (norm >= 1000000) {
    idx = 1;
    norm -= 1000000;
  }
  console.log(
    `\n推断文件名: bin-${norm - 27}服-${idx}-<roleId>-<name>.bin  (serverId=${sid})`,
  );
}
