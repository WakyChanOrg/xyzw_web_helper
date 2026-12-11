/**
 * 图鉴（book_upgrade）预检所需字段的探测脚本。
 *
 * 背景：图鉴升星目前是「盲发」——不判断这一条图鉴还能不能升、材料/点数够不够，就直接发请求。
 * 要做预检必须有数据，而 role 里我们只知道 `artifactBooks[fishId] = { artifactId, claimedStar }`
 * （claimedStar 实测与星级对不上：13023 三星 claimedStar=1、13045 五星 claimedStar=4），
 * 武将图鉴更是完全没有星级字段。所以先跑一次本脚本，把真实结构打出来，再决定按哪个字段预检。
 *
 * 用法（只读，不发任何升级请求，不消耗任何资源）：
 *   node test/tokenFromBin.mjs <凭证.bin> scratch/token.json
 *   node test/dumpBookSchema.mjs scratch/token.json
 *
 * 输出：role 顶层字段名、heroes 首条/107 的全字段、artifactBooks 全部条目、
 *       items 全量（用来找「图鉴点数/图鉴道具」的 id 与数量）、以及所有「数字键对象」字段概览。
 */
import { readFileSync } from "node:fs";

import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const arg = process.argv[2];
if (!arg) {
  console.error("用法: node test/dumpBookSchema.mjs <token.json>");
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

let seq = 0;
const ack = 0;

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
    console.log("已请求 role_getroleinfo（只读）");
  }, 500);
});

/** 把「键是数字的对象」摘要成 {id: 值摘要}，避免整份数据糊一屏 */
const numericMapSummary = (obj) =>
  Object.fromEntries(
    Object.entries(obj)
      .slice(0, 8)
      .map(([k, v]) => [k, v && typeof v === "object" ? v : v]),
  );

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

  const role = (msg.rawData || {}).role || {};

  console.log("\n=== 1. role 顶层字段 ===");
  console.log(Object.keys(role).join(", "));

  console.log("\n=== 2. heroes ===");
  const heroIds = Object.keys(role.heroes || {});
  console.log(
    "数量:",
    heroIds.length,
    "| 前 10 个 id:",
    heroIds.slice(0, 10).join(", "),
  );
  const sampleHeroId = heroIds.includes("107") ? "107" : heroIds[0];
  console.log(`heroes[${sampleHeroId}] 全字段:`);
  console.log(JSON.stringify(role.heroes?.[sampleHeroId], null, 2));

  console.log("\n=== 3. artifactBooks（鱼灵图鉴） ===");
  const books = role.artifactBooks || {};
  console.log("数量:", Object.keys(books).length);
  console.log(JSON.stringify(books, null, 2));

  console.log("\n=== 4. items（找图鉴点数/图鉴道具） ===");
  const items = role.items || {};
  const itemEntries = Object.entries(items).filter(([, v]) => Number(v) > 0);
  console.log("有数量的道具条数:", itemEntries.length);
  console.log(
    itemEntries
      .map(([id, v]) => `${id}=${v}`)
      .join(", ")
      .slice(0, 4000),
  );

  console.log("\n=== 5. 其它「数字键对象」字段（潜在的图鉴星级表） ===");
  for (const [k, v] of Object.entries(role)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const keys = Object.keys(v);
    if (keys.length === 0) continue;
    if (keys.every((x) => /^\d+$/.test(x))) {
      console.log(
        `- ${k}: ${keys.length} 条，样例`,
        JSON.stringify(numericMapSummary(v)),
      );
    }
  }

  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(0), 200);
});

setTimeout(() => {
  console.error("超时（15s）");
  process.exit(1);
}, 15000);
