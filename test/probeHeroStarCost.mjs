/**
 * 探「武将升星」消耗规则，用于给批量英雄升星做库存预检。
 *
 * 做法：拉一次 role → 记录目标武将的 star 与全部物品数量 →
 * 只发 N 次 hero_heroupgradestar → 再拉一次 role → 打印到底扣了什么、扣了多少。
 *
 * 用法:
 *   node test/probeHeroStarCost.mjs <token.json> [--hero=102] [--steps=1]
 *
 *   --hero=ID   指定武将来测（默认自动挑一个「已拥有且未满星」的）
 *   --steps=N   连升 N 级，逐级打印 diff（默认 1，建议先跑 1）
 *
 * 安全：只会对该武将发升星，不会碰其它武将 / 鱼灵 / 图鉴。
 * 注意：会真实消耗碎片，先用 --steps=1 跑一个低星武将。
 */
import { readFileSync } from "node:fs";
import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const arg = process.argv[2];
if (!arg) {
  console.error(
    "用法: node test/probeHeroStarCost.mjs <token.json> [--hero=102] [--steps=1]",
  );
  process.exit(1);
}

const heroArg = process.argv.find((a) => a.startsWith("--hero="));
const stepsArg = process.argv.find((a) => a.startsWith("--steps="));
const wantHeroId = heroArg ? Number(heroArg.split("=")[1]) : 0;
const steps = Math.max(1, Math.min(10, Number(stepsArg?.split("=")[1] || 1)));

const t = JSON.parse(readFileSync(arg, "utf8"));
const tok = String(t.roleToken || "").trim();
const p = tok.startsWith("{") ? tok : JSON.stringify(t);
const url = `wss://xxz-xyzw.hortorgames.com/agent?p=${encodeURIComponent(p)}&e=x&lang=chinese`;

const ROLE_PARAMS = {
  clientVersion: "2.21.2-fa918e1997301834-wx",
  inviteUid: 0,
  platform: "hortor",
  platformExt: "mix",
  scene: "",
};

/** 已知碎片/万能类物品，仅用于打印可读名字 */
const ITEM_NAMES = {
  3005: "紫色随机碎片",
  3006: "橙色随机碎片",
  3007: "红色随机碎片",
  3201: "红色万能碎片",
  3302: "橙色万能碎片",
};

const itemLabel = (id) => `${id}(${ITEM_NAMES[id] || "未知物品"})`;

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
  req.resolve({
    ok: raw.code === 0 || raw.code === undefined,
    code: raw.code,
    hint: raw.hint,
    data,
  });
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
      encode(
        { cmd, ack, seq: mySeq, time: Date.now(), body: bon.encode(params) },
        getEnc("x"),
      ),
    );
  });
}

const fetchRole = async () => {
  const r = await call("role_getroleinfo", ROLE_PARAMS);
  return r.data?.role || null;
};

const itemQty = (role, id) =>
  role?.items?.[String(id)]?.quantity ?? role?.items?.[id]?.quantity ?? 0;

/** 全部物品数量的快照，用于 diff 出「到底扣了什么」 */
const itemSnapshot = (role) => {
  const snap = new Map();
  for (const [id, item] of Object.entries(role?.items || {})) {
    snap.set(String(id), item?.quantity ?? 0);
  }
  return snap;
};

const diffItems = (before, after) => {
  const keys = new Set([...before.keys(), ...after.keys()]);
  const rows = [];
  for (const k of [...keys].sort()) {
    const a = before.get(k) ?? 0;
    const b = after.get(k) ?? 0;
    if (a !== b) rows.push(`${itemLabel(k)}: ${a} -> ${b} (${b - a})`);
  }
  return rows;
};

ws.addEventListener("open", async () => {
  await sleep(800);
  console.log("=== 探武将升星消耗 ===\n");

  let role = await fetchRole();
  if (!role) {
    console.error("拉取角色失败，token 可能已过期");
    process.exit(1);
  }
  console.log(`角色: ${role.name}`);

  const heroes = role.heroes || {};
  const pool = ["3005", "3006", "3007", "3201", "3302"]
    .map((id) => `${ITEM_NAMES[id]}=${itemQty(role, id)}`)
    .join("  ");
  console.log(`碎片库存: ${pool}\n`);

  // 选目标：优先 --hero 指定，否则挑一个已拥有、星级最低的
  let target = wantHeroId
    ? heroes[wantHeroId] || heroes[String(wantHeroId)]
    : null;
  let heroId = wantHeroId;
  if (!target) {
    const candidates = Object.entries(heroes)
      .map(([id, h]) => ({
        id: Number(id),
        star: Number(h?.star) || 0,
        level: Number(h?.level) || 0,
      }))
      .filter((h) => Number.isFinite(h.id) && h.id > 0)
      .sort((a, b) => a.star - b.star);
    if (!candidates.length) {
      console.error("角色数据里没有武将");
      process.exit(1);
    }
    heroId = candidates[0].id;
    target = heroes[String(heroId)] || heroes[heroId];
  }

  console.log(`目标武将: ${heroId}`);
  console.log(`  原始字段: ${JSON.stringify(target)}\n`);

  for (let step = 1; step <= steps; step++) {
    const beforeRole = role;
    const beforeItems = itemSnapshot(beforeRole);
    const beforeStar = Number(beforeRole.heroes?.[String(heroId)]?.star) || 0;

    console.log(`--- 第 ${step}/${steps} 次升星 ---`);
    const res = await call("hero_heroupgradestar", { heroId });
    console.log(
      `  返回: code=${res.code}${res.hint ? ` hint=${res.hint}` : ""}${res.ok ? " (成功)" : ""}`,
    );

    if (!res.ok) {
      console.log("  服务端拒绝，停止探测\n");
      break;
    }

    await sleep(1200);
    role = await fetchRole();
    if (!role) {
      console.error("  升星后拉取角色失败");
      break;
    }

    const afterStar = Number(role.heroes?.[String(heroId)]?.star) || 0;
    console.log(
      `  star: ${beforeStar} -> ${afterStar} (+${afterStar - beforeStar})`,
    );

    const rows = diffItems(beforeItems, itemSnapshot(role));
    if (rows.length) {
      console.log("  物品变化:");
      for (const row of rows) console.log(`    ${row}`);
    } else {
      console.log("  物品无变化（可能是同名武将本体，不是 items 里的碎片）");
    }

    // 顺带把该武将的完整字段打出来，便于确认消耗对应关系
    console.log(
      `  武将字段: ${JSON.stringify(role.heroes?.[String(heroId)] ?? null)}\n`,
    );
  }

  console.log("=== 探测结束 ===");
  console.log("请把上面「物品变化」和「star 变化」贴上，用来生成消耗表。");

  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(0), 300);
});

setTimeout(() => {
  console.error("超时");
  process.exit(1);
}, 120000);
