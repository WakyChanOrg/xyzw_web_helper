/**
 * 列出 bin 账号下的全部角色（调用 /login/serverlist）。
 * 用法: node test/listRoles.mjs <file.bin>
 */
import { readFileSync } from "node:fs";
import { g_utils } from "../src/utils/bonProtocol.js";

const file = process.argv[2];
if (!file) {
  console.error("用法: node test/listRoles.mjs <file.bin>");
  process.exit(1);
}

const bin = readFileSync(file);

const res = await fetch(
  "https://xxz-xyzw.hortorgames.com/login/serverlist?_seq=3",
  {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "referrerPolicy": "no-referrer",
    },
    body: bin,
  },
);
console.log("HTTP:", res.status);
const ab = await res.arrayBuffer();
console.log("响应大小:", ab.byteLength);

let data;
try {
  const msg = g_utils.parse(new Uint8Array(ab));
  data = msg.getData();
} catch (e) {
  console.error("解析失败:", e.message);
  process.exit(1);
}

const roles = data?.roles || data;
console.log("\n=== 角色列表 ===");
const list = Array.isArray(roles) ? roles : Object.values(roles || {});
for (const r of list) {
  const status = r.serverStatus ?? r.status ?? "";
  console.log(
    `  roleId=${String(r.roleId ?? r.id ?? "?").padEnd(12)} ` +
      `serverId=${String(r.serverId ?? "?").padEnd(10)} ` +
      `name=${r.roleName ?? r.name ?? "?"} ${status ? `status=${status}` : ""}`,
  );
}
console.log(`\n共 ${list.length} 个角色`);
