/**
 * 模拟「鱼灵一键升星」卡片的完整算法，用于端到端验证。
 *
 * 与 src/utils/batch/tasksItem.js 的 batchArtifactUpgrade 逻辑一致：
 *   1. role_getroleinfo 取 heroes + artifactBooks
 *   2. 筛出「已装备鱼灵且 claimedStar < 5」的武将
 *   3. 逐个发 artifact_upgradestar { heroId, itemId }
 *   4. 业务失败（材料不足 400000 / 未装备 400150 / 满星 400160）一律跳过
 *
 * 用法: node test/runArtifactUpgrade.mjs <token.json> [--dry-run]
 *   --dry-run 只拉数据筛候选，不发送任何升星命令
 */
import { readFileSync } from "node:fs";
import { bon, encode, getEnc, parse } from "../src/utils/bonProtocol.js";

const MAX_STAR = 5;

// 与 tasksItem.js 保持一致：各图鉴系列每升一级消耗的同星本体数
const UPGRADE_COST = { 11: 1, 12: 1, 13: 1, 14: 2, 15: 5, 16: 20 };
const DEFAULT_COST = 5;
const upgradeCostOf = (itemId) =>
  UPGRADE_COST[String(itemId).slice(0, 2)] ?? DEFAULT_COST;

// 末位即星级（实测 16041 -> 16042），末位不在 1~5 返回 0 表示无法识别
const artifactStarOf = (itemId) => {
  const star = Number(String(itemId).slice(-1));
  return star >= 1 && star <= MAX_STAR ? star : 0;
};

const arg = process.argv[2];
const dryRun = process.argv.includes("--dry-run");
if (!arg) {
  console.error("用法: node test/runArtifactUpgrade.mjs <token.json> [--dry-run]");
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

  // 与前端一致：code 非 0 视为业务失败
  if (raw.code === 0 || raw.code === undefined) {
    req.resolve({ ok: true, data });
  } else {
    req.resolve({ ok: false, code: raw.code, hint: raw.hint });
  }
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

const ERR_TEXT = {
  400000: "材料不足",
  400150: "该武将未装备鱼灵",
  400160: "已满星",
  400080: "参数无效",
};

function buildStarMap(role) {
  const map = {};
  for (const v of Object.values(role?.artifactBooks || {})) {
    if (v?.artifactId !== undefined) map[String(v.artifactId)] = v?.claimedStar ?? 0;
  }
  return map;
}

function collectTargets(role) {
  const starMap = buildStarMap(role);
  const items = role?.items || {};
  const list = [];
  for (const [heroId, hero] of Object.entries(role?.heroes || {})) {
    const itemId = hero?.artifactId;
    if (!itemId || itemId <= 0) continue;
    // 星级取 itemId 末位；claimedStar 是图鉴领取等级，仅作对照打印
    list.push({
      heroId: Number(heroId),
      itemId,
      star: artifactStarOf(itemId),
      claimedStar: starMap[String(itemId)] ?? 0,
      quantity: items[String(itemId)]?.quantity ?? 0,
      cost: upgradeCostOf(itemId),
    });
  }
  return list;
}

const ROLE_PARAMS = {
  clientVersion: "2.21.2-fa918e1997301834-wx",
  inviteUid: 0,
  platform: "hortor",
  platformExt: "mix",
  scene: "",
};

ws.addEventListener("open", async () => {
  await sleep(600);

  let res = await call("role_getroleinfo", ROLE_PARAMS);
  let role = res.data?.role;
  if (!role) {
    console.error("拉取角色失败:", res);
    process.exit(1);
  }
  console.log(`角色: ${role.name}  武将数: ${Object.keys(role.heroes || {}).length}`);

  const targets = collectTargets(role);
  console.log(`\n【武将身上】鱼灵: ${targets.length} 个`);
  let heroInsufficient = 0;
  let heroMaxStar = 0;
  for (const t of targets) {
    const isMax = t.star === MAX_STAR;
    const ok = t.quantity >= t.cost;
    if (isMax) heroMaxStar++;
    else if (!ok) heroInsufficient++;
    console.log(
      `  heroId=${t.heroId} itemId=${t.itemId} ${t.star}星(claimed ${t.claimedStar}) 库存${t.quantity} 单次耗${t.cost} ${
        isMax ? "→ 已满星跳过" : ok ? "→ 可升星" : "→ 库存不足跳过"
      }`,
    );
  }
  if (heroMaxStar + heroInsufficient > 0) {
    console.log(
      `  其中 ${heroMaxStar} 个已满星、${heroInsufficient} 个库存不足，均不会发出任何请求`,
    );
  }

  // ===== 仓库（未装备）鱼灵 =====
  const bookKeys = new Set(Object.keys(role.artifactBooks || {}));
  const isArtifactItem = (id) => {
    const s = String(id);
    return s.length === 5 && bookKeys.has(s.slice(0, 4));
  };
  const equippedIds = new Set(
    Object.values(role.heroes || {})
      .map((h) => h?.artifactId)
      .filter((id) => id > 0)
      .map((id) => String(id)),
  );
  const stockCandidates = [];
  let stockInsufficient = 0;
  for (const [idStr, item] of Object.entries(role.items || {})) {
    const quantity = item?.quantity ?? 0;
    if (quantity <= 0) continue;
    if (equippedIds.has(idStr)) continue;
    if (!isArtifactItem(idStr)) continue;
    const star = artifactStarOf(Number(idStr));
    if (star < 1 || star >= MAX_STAR) continue;
    const itemId = Number(idStr);
    const cost = upgradeCostOf(itemId);
    // 装备本身占用 1 个本体，至少需要 cost + 1 才值得装备
    if (quantity < cost + 1) {
      stockInsufficient++;
      console.log(
        `  itemId=${itemId} ${star}星 库存${quantity} 单次耗${cost} → 不够装备+升星，跳过`,
      );
      continue;
    }
    stockCandidates.push({ itemId, star, quantity, cost });
  }
  console.log(
    `\n【仓库】可升星鱼灵: ${stockCandidates.length} 个${
      stockInsufficient > 0 ? `（另有 ${stockInsufficient} 个库存不足已跳过）` : ""
    }`,
  );
  for (const c of stockCandidates) {
    console.log(`  itemId=${c.itemId} ${c.star}星 库存${c.quantity} 单次耗${c.cost}`);
  }

  if (dryRun) {
    console.log("\n[dry-run] 未发送任何升星命令");
    process.exit(0);
  }

  let upgraded = 0;
  let skipped = 0;

  // 库存池：多个武将装备同 itemId 时共用一批材料
  const stockPool = new Map();

  for (const target of targets) {
    const poolKey = String(target.itemId);
    if (!stockPool.has(poolKey)) stockPool.set(poolKey, target.quantity);

    // 满星不再尝试
    if (target.star === MAX_STAR) {
      console.log(
        `  武将${target.heroId} 鱼灵${target.itemId} 已是 ${MAX_STAR} 星满星，跳过`,
      );
      skipped++;
      continue;
    }

    // 与卡片一致：库存不够直接跳过，不白发必然失败的请求
    let remaining = stockPool.get(poolKey);
    if (remaining < target.cost) {
      console.log(
        `  武将${target.heroId} 鱼灵${target.itemId} 库存不足(需${target.cost}，有${remaining})，跳过`,
      );
      skipped++;
      continue;
    }

    const maxSteps = target.star > 0 ? MAX_STAR - target.star : MAX_STAR - 1;
    let itemId = target.itemId;
    for (let step = 0; step < maxSteps; step++) {
      if (remaining < target.cost) break;
      await sleep(400);
      const r = await call("artifact_upgradestar", {
        heroId: target.heroId,
        itemId,
      });

      if (!r.ok) {
        console.log(
          `  武将${target.heroId} 鱼灵${itemId} 跳过: code=${r.code} ${
            ERR_TEXT[r.code] || r.hint || ""
          }`,
        );
        skipped++;
        break;
      }

      upgraded++;
      remaining -= target.cost;
      stockPool.set(poolKey, remaining);
      console.log(
        `  武将${target.heroId} 鱼灵${itemId} 升星成功（剩余本体${remaining}）`,
      );

      // 升星后重新取数据
      await sleep(400);
      res = await call("role_getroleinfo", ROLE_PARAMS);
      role = res.data?.role;
      const nextItemId = role?.heroes?.[target.heroId]?.artifactId;
      if (!nextItemId || nextItemId <= 0) break;
      itemId = nextItemId;
    }
  }

  // ===== 阶段 B 执行：仓库鱼灵 装备->升星->卸下 =====
  const limitArg = process.argv.find((a) => a.startsWith("--limit="));
  const maxStock = limitArg ? Number(limitArg.split("=")[1]) : Infinity;
  const onlyArg = process.argv.find((a) => a.startsWith("--only="));
  const onlyIds = onlyArg
    ? new Set(onlyArg.split("=")[1].split(",").map((v) => Number(v)))
    : null;

  let stockDone = 0;
  for (const c of stockCandidates) {
    if (stockDone >= maxStock) break;
    if (onlyIds && !onlyIds.has(c.itemId)) continue;

    role = (await call("role_getroleinfo", ROLE_PARAMS)).data?.role;
    const emptyEntry = Object.entries(role?.heroes || {}).find(
      ([, h]) => !h?.artifactId || h.artifactId <= 0,
    );
    if (!emptyEntry) {
      console.log("  没有空槽武将，停止");
      break;
    }
    const holderHeroId = Number(emptyEntry[0]);

    let equipped = false;
    try {
      const loadRes = await call("artifact_load", {
        heroId: holderHeroId,
        itemId: c.itemId,
        pearlId: 0,
      });
      if (!loadRes.ok) {
        console.log(`  ${c.itemId} 装备失败: code=${loadRes.code}`);
        skipped++;
        continue;
      }
      equipped = true;
      console.log(`  装备 ${c.itemId} -> 武将${holderHeroId}`);

      // 装备已占用 1 个本体，剩下的才是材料
      let remaining = c.quantity - 1;
      for (let step = 0; step < MAX_STAR - c.star; step++) {
        if (remaining < c.cost) break;
        await sleep(400);
        const r = await call("artifact_upgradestar", { heroId: holderHeroId });
        if (!r.ok) {
          console.log(`    ${c.itemId} 升星跳过: code=${r.code} ${ERR_TEXT[r.code] || ""}`);
          skipped++;
          break;
        }
        upgraded++;
        remaining -= c.cost;
        role = (await call("role_getroleinfo", ROLE_PARAMS)).data?.role;
        const cur = role?.heroes?.[holderHeroId]?.artifactId;
        console.log(
          `    升星成功 -> 武将${holderHeroId}.artifactId=${cur}（剩余本体${remaining}）`,
        );
        if (!cur || Number(String(cur).slice(-1)) >= MAX_STAR) break;
      }
    } catch (e) {
      console.log("  异常:", e.message);
    } finally {
      if (equipped) {
        await sleep(400);
        const un = await call("artifact_unload", { heroId: holderHeroId });
        role = (await call("role_getroleinfo", ROLE_PARAMS)).data?.role;
        const finalId = role?.heroes?.[holderHeroId]?.artifactId;
        console.log(`  卸下: ok=${un.ok} 武将${holderHeroId}.artifactId=${finalId}`);
      }
    }
    stockDone++;
  }

  console.log(`\n结果: 成功 ${upgraded} 次, 跳过 ${skipped} 个`);

  try {
    ws.close();
  } catch {}
  setTimeout(() => process.exit(0), 300);
});

setTimeout(() => {
  console.error("超时");
  process.exit(1);
}, 90000);
