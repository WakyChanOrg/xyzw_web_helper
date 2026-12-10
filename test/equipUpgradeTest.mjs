/**
 * 验证「库存鱼灵」升星链路：
 *   artifact_load 装备 -> artifact_upgradestar 升星 -> artifact_unload 卸下
 *
 * 用法: node test/equipUpgradeTest.mjs <token.json> [itemId]
 *   itemId 默认 16041（小号库存 65 个的 1 星鱼灵）
 *
 * 结束后会尝试恢复：卸下测试鱼灵，使武将回到未装备状态。
 */
import { readFileSync } from "node:fs";
import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const arg = process.argv[2];
const targetItemId = Number(process.argv[3] || 16041);
if (!arg) {
  console.error("用法: node test/equipUpgradeTest.mjs <token.json> [itemId]");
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ws = new WebSocket(url);
try {
  ws.binaryType = "arraybuffer";
} catch {}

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
  const req = pending.get(raw.resp);
  if (!req) return;
  pending.delete(raw.resp);
  clearTimeout(req.timer);
  let data = null;
  try {
    data = msg.rawData;
  } catch {
    data = null;
  }
  req.resolve({ ok: raw.code === 0 || raw.code === undefined, code: raw.code, hint: raw.hint, data });
});

function call(cmd, params, timeoutMs = 8000) {
  return new Promise((resolve) => {
    seq += 1;
    const mySeq = seq;
    const timer = setTimeout(() => {
      pending.delete(mySeq);
      resolve({ ok: false, code: "TIMEOUT" });
    }, timeoutMs);
    pending.set(mySeq, { resolve, timer });
    ws.send(
      encode({ cmd, ack, seq: mySeq, time: Date.now(), body: bon.encode(params) }, getEnc("x")),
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

const fetchRole = async () => {
  const r = await call("role_getroleinfo", ROLE_PARAMS);
  return r.data?.role;
};

ws.addEventListener("open", async () => {
  await sleep(600);

  let role = await fetchRole();
  if (!role) {
    console.error("拉取角色失败");
    process.exit(1);
  }
  console.log(`角色: ${role.name}`);

  // 1. 选一个空槽武将（artifactId = -1）
  const emptyHero = Object.entries(role.heroes || {}).find(
    ([, h]) => !h?.artifactId || h.artifactId <= 0,
  );
  if (!emptyHero) {
    console.error("没有空槽武将，无法测试");
    process.exit(1);
  }
  const testHeroId = Number(emptyHero[0]);
  const qtyBefore = role.items?.[String(targetItemId)]?.quantity ?? 0;
  console.log(`测试武将: ${testHeroId} (当前未装备)  目标鱼灵: ${targetItemId} 库存 ${qtyBefore}`);

  // 2. 装备
  console.log("\n[1] artifact_load 装备...");
  const loadRes = await call("artifact_load", {
    heroId: testHeroId,
    itemId: targetItemId,
    pearlId: 0,
  });
  console.log("    返回:", JSON.stringify({ code: loadRes.code, ok: loadRes.ok }));
  await sleep(1200);

  role = await fetchRole();
  const heroAfterLoad = role?.heroes?.[testHeroId];
  console.log(`    武将${testHeroId}.artifactId = ${heroAfterLoad?.artifactId}`);

  if (heroAfterLoad?.artifactId !== targetItemId) {
    console.log("    装备未生效，终止测试");
    process.exit(1);
  }

  // 3. 升星
  console.log("\n[2] artifact_upgradestar 升星...");
  const upRes = await call("artifact_upgradestar", { heroId: testHeroId });
  console.log("    返回:", JSON.stringify({ code: upRes.code, hint: upRes.hint, ok: upRes.ok }));
  await sleep(1500);

  role = await fetchRole();
  const heroAfterUp = role?.heroes?.[testHeroId];
  const qtyAfter = role?.items?.[String(targetItemId)]?.quantity ?? 0;
  console.log(`    武将${testHeroId}.artifactId = ${heroAfterUp?.artifactId}`);
  console.log(`    ${targetItemId} 库存: ${qtyBefore} -> ${qtyAfter}`);
  const related = {};
  for (const k of Object.keys(role.items || {})) {
    if (String(k).startsWith(String(targetItemId).slice(0, 4))) {
      related[k] = role.items[k].quantity;
    }
  }
  console.log(`    同图鉴库存: ${JSON.stringify(related)}`);

  // 4. 卸下恢复
  console.log("\n[3] artifact_unload 卸下恢复...");
  const unloadRes = await call("artifact_unload", { heroId: testHeroId });
  console.log("    返回:", JSON.stringify({ code: unloadRes.code, ok: unloadRes.ok }));
  await sleep(1200);

  role = await fetchRole();
  const heroFinal = role?.heroes?.[testHeroId];
  console.log(`    武将${testHeroId}.artifactId = ${heroFinal?.artifactId} (应为 -1)`);

  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(0), 300);
});

setTimeout(() => {
  console.error("超时");
  process.exit(1);
}, 90000);
