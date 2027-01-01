/**
 * 用模拟数据验证「批量招募」（活动周临时：单次批量 10 → 30）：
 *   1. 源码常量 RECRUIT_BATCH_SIZE 应为 30；
 *   2. 90 个 → 3 次 30 连；100 个 → 30×3 + 尾单 10；
 *   3. 多账号各自独立发送、互不串号；
 *   4. 定时任务模式读 batchSettings.recruitCount（而非 helperSettings.count）；
 *   5. 服务端报错（如 400010 物品不足）时该账号标记失败并停止后续批次；
 *   6. UI 默认值与校验规则已与 30 对齐。
 *
 * 做法与仓库其它批处理单测一致：从源码中抽取单个函数体，用 `with (scope)` 注入依赖，
 * 不启动 Vue / 不连接服务器。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(
  new URL("../src/utils/batch/tasksItem.js", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");
const VUE = readFileSync(
  new URL("../src/views/BatchDailyTasks.vue", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");
const CONSTANTS = readFileSync(
  new URL("../src/utils/batch/constants.js", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

const constMatch = SRC.match(/const RECRUIT_BATCH_SIZE\s*=\s*(\d+)\s*;/);
assert.ok(constMatch, "未找到 RECRUIT_BATCH_SIZE 常量");
const RECRUIT_BATCH_SIZE = Number(constMatch[1]);

const readConst = (name) => {
  const m = SRC.match(new RegExp(`const ${name}\\s*=\\s*(\\d+)\\s*;`));
  assert.ok(m, `未找到 ${name} 常量`);
  return Number(m[1]);
};
const RECRUIT_ACTION_DELAY_MS = readConst("RECRUIT_ACTION_DELAY_MS");
const RECRUIT_RATE_MAX_RETRY = readConst("RECRUIT_RATE_MAX_RETRY");
const RECRUIT_RATE_RETRY_DELAY_MS = readConst("RECRUIT_RATE_RETRY_DELAY_MS");

/** 与 tasksItem.js 中的 isRateLimitError 保持一致（该函数不在抽取的 batchRecruit 源码内） */
const isRateLimitError = (error) => {
  const msg = error?.message || String(error || "");
  return (
    ["400340", "400312", "200400"].some((code) => msg.includes(code)) ||
    msg.includes("操作太快") ||
    msg.includes("操作过快")
  );
};

/** 从源码里按 `const name = async` 起始、缩进 2 的 `};` 收尾，整块取出函数源码 */
function extractFnSource(name) {
  const lines = SRC.split("\n");
  const start = lines.findIndex((l) => l.includes(`const ${name} = async`));
  assert.ok(start >= 0, `未找到函数 ${name}`);
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}\};?\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  assert.ok(end > start, `未找到函数 ${name} 的结尾`);
  return lines.slice(start, end + 1).join("\n");
}

const REAL_GLOBALS = {
  Promise,
  Infinity,
  NaN,
  Date,
  Error,
  setTimeout,
  clearTimeout,
  console,
  Number,
  String,
  Boolean,
  Math,
  JSON,
  Object,
  Array,
  Map,
  Set,
  Symbol,
  RegExp,
};

function buildRecruitFn(overrides = {}) {
  const logs = [];
  const calls = [];
  const toasts = [];
  const closed = [];
  const releases = [];

  const defaults = {
    RECRUIT_BATCH_SIZE,
    isRateLimitError,
    RECRUIT_RATE_MAX_RETRY,
    // 单测里把等待时间压到 0/1ms，避免拖慢；真实值由下方的常量断言覆盖
    RECRUIT_ACTION_DELAY_MS: 0,
    RECRUIT_RATE_RETRY_DELAY_MS: 1,
    selectedTokens: { value: ["tokA"] },
    tokens: { value: [{ id: "tokA", name: "账号A" }] },
    tokenStatus: { value: {} },
    isRunning: { value: false },
    shouldStop: { value: false },
    currentRunningTokenId: { value: null },
    helperSettings: { count: 100, recruitCount: 90 },
    batchSettings: { recruitCount: 60, maxActive: 2 },
    delayConfig: { action: 0 },
    connectionQueue: { active: 1 },
    addLog: (entry) => logs.push(entry),
    message: {
      success: (m) => toasts.push({ type: "success", m }),
      error: (m) => toasts.push({ type: "error", m }),
      warning: (m) => toasts.push({ type: "warning", m }),
    },
    ensureConnection: async (tokenId, retries, onSlotChange) => {
      onSlotChange?.(true);
      return true;
    },
    releaseConnectionSlot: () => releases.push(true),
    tokenStore: {
      sendMessageWithPromise: async (tokenId, cmd, params, timeout) => {
        calls.push({ tokenId, cmd, params, timeout });
        return { role: {} };
      },
      sendMessage: (tokenId, cmd) => {
        calls.push({ tokenId, cmd, params: null, fireAndForget: true });
        return true;
      },
      closeWebSocketConnection: (tokenId) => closed.push(tokenId),
    },
  };
  const scope = { ...defaults, ...overrides };

  const proxy = new Proxy(scope, {
    has: () => true,
    get(target, key) {
      if (typeof key === "symbol") return undefined;
      if (key in target) return target[key];
      if (key in REAL_GLOBALS) return REAL_GLOBALS[key];
      return () => {};
    },
  });

  const code = `with (__scope) {\n${extractFnSource("batchRecruit")}\nreturn batchRecruit;\n}`;
  // eslint-disable-next-line no-new-func
  const fn = new Function("__scope", code)(proxy);
  return { fn, scope, logs, calls, toasts, closed, releases };
}

const recruitCalls = (calls) =>
  calls.filter((c) => c.cmd === "hero_recruit").map((c) => c.params);

test("源码常量 RECRUIT_BATCH_SIZE = 30", () => {
  assert.equal(RECRUIT_BATCH_SIZE, 30);
  // 实测 300ms 连发会触发 400312，间隔下限提到 1.2s，并带线性退避重试
  assert.equal(RECRUIT_ACTION_DELAY_MS, 1200);
  assert.equal(RECRUIT_RATE_RETRY_DELAY_MS, 1500);
  assert.ok(RECRUIT_RATE_MAX_RETRY >= 1);
});

test("手动批量招募 90（读 helperSettings.recruitCount，与开箱/钓鱼 count 隔离）：发出 3 次 30 连，进度/状态正确", async () => {
  // 开箱/钓鱼的 count 故意设成非 30 倍数，验证招募只认 recruitCount，不会被它干扰
  const t = buildRecruitFn({
    helperSettings: { count: 100, recruitCount: 90 },
  });
  await t.fn();

  assert.deepEqual(recruitCalls(t.calls), [
    { recruitType: 1, recruitNumber: 30 },
    { recruitType: 1, recruitNumber: 30 },
    { recruitType: 1, recruitNumber: 30 },
  ]);
  assert.equal(t.calls.filter((c) => c.cmd === "hero_recruit").length, 3);
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");

  const msgs = t.logs.map((l) => l.message);
  assert.ok(msgs.some((m) => m.includes("招募进度: 30/90")));
  assert.ok(msgs.some((m) => m.includes("招募进度: 60/90")));
  assert.ok(msgs.some((m) => m.includes("招募进度: 90/90")));
  assert.ok(!msgs.some((m) => m.includes("招募进度: 10/90")));

  // 收尾：刷新角色、关闭连接、弹完成提示，槽位只归还一次
  assert.ok(t.calls.some((c) => c.cmd === "role_getroleinfo"));
  assert.deepEqual(t.closed, ["tokA"]);
  assert.equal(t.releases.length, 1);
  assert.deepEqual(t.toasts, [{ type: "success", m: "批量招募结束" }]);
});

test("非 30 倍数 100：30×3 + 尾单 10", async () => {
  const t = buildRecruitFn({
    helperSettings: { count: 100, recruitCount: 100 },
  });
  await t.fn();

  assert.deepEqual(
    recruitCalls(t.calls).map((p) => p.recruitNumber),
    [30, 30, 30, 10],
  );
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  assert.ok(t.logs.some((l) => l.message.includes("招募进度: 100/100")));
});

test("最小批量 30：只发 1 次 30 连", async () => {
  const t = buildRecruitFn({
    helperSettings: { count: 100, recruitCount: 30 },
  });
  await t.fn();

  assert.deepEqual(recruitCalls(t.calls), [
    { recruitType: 1, recruitNumber: 30 },
  ]);
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
});

test("多账号 2 个 × 60：各发 2 次 30 连，共 4 次且互不串号", async () => {
  const t = buildRecruitFn({
    selectedTokens: { value: ["tokA", "tokB"] },
    tokens: {
      value: [
        { id: "tokA", name: "账号A" },
        { id: "tokB", name: "账号B" },
      ],
    },
    helperSettings: { count: 100, recruitCount: 60 },
  });
  await t.fn();

  const heroCalls = t.calls.filter((c) => c.cmd === "hero_recruit");
  assert.equal(heroCalls.length, 4);
  // 两账号并发执行，调用顺序交错是正常的：每个账号各发 2 次 30 连即可
  for (const tokenId of ["tokA", "tokB"]) {
    const mine = heroCalls.filter((c) => c.tokenId === tokenId);
    assert.equal(mine.length, 2, `${tokenId} 应发 2 次`);
    assert.ok(mine.every((c) => c.params.recruitNumber === 30));
  }
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  assert.equal(t.scope.tokenStatus.value.tokB, "completed");
  assert.deepEqual(t.closed.sort(), ["tokA", "tokB"]);
});

test("定时任务模式读 batchSettings.recruitCount=60 → 2 次 30 连（忽略手动 helperSettings）", async () => {
  const t = buildRecruitFn({
    helperSettings: { count: 999, recruitCount: 999 },
    batchSettings: { recruitCount: 60, maxActive: 2 },
  });
  await t.fn(true);

  assert.deepEqual(
    recruitCalls(t.calls).map((p) => p.recruitNumber),
    [30, 30],
  );
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
});

test("服务端返回 400010 物品不足：该账号失败并停止后续批次", async () => {
  let sent = 0;
  const t = buildRecruitFn({
    helperSettings: { count: 100, recruitCount: 90 },
    tokenStore: {
      sendMessageWithPromise: async (tokenId, cmd, params) => {
        if (cmd === "hero_recruit") {
          sent += 1;
          if (sent === 2) {
            throw new Error("服务器错误: 400010 - 物品数量不足");
          }
          t.calls.push({ tokenId, cmd, params, timeout: 5000 });
        }
        return { role: {} };
      },
      sendMessage: () => true,
      closeWebSocketConnection: () => {},
    },
  });
  await t.fn();

  // 第 2 次（第二个 30 连）失败后不再发第 3 次，也不发尾单
  assert.equal(sent, 2);
  assert.equal(t.calls.filter((c) => c.cmd === "hero_recruit").length, 1);
  assert.equal(t.scope.tokenStatus.value.tokA, "failed");
  assert.ok(
    t.logs.some((l) =>
      l.message.includes("招募失败: 服务器错误: 400010 - 物品数量不足"),
    ),
  );
});

test("触发一次 400312 限频：自动退避重试后成功，不标记失败", async () => {
  const attempts = [];
  const t = buildRecruitFn({
    helperSettings: { count: 100, recruitCount: 60 },
    tokenStore: {
      sendMessageWithPromise: async (tokenId, cmd, params) => {
        if (cmd === "hero_recruit") {
          attempts.push(params.recruitNumber);
          // 第 2 批第一次发送返回 400312 限频，重试后成功
          if (attempts.length === 2) {
            throw new Error("服务器错误: 400312 - 未知错误");
          }
        }
        return { role: {} };
      },
      sendMessage: () => true,
      closeWebSocketConnection: () => {},
    },
  });
  await t.fn();

  // 60 = 30 + 30，第 2 批多试了 1 次，共 3 次请求
  assert.deepEqual(attempts, [30, 30, 30]);
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  const msgs = t.logs.map((l) => l.message);
  assert.ok(msgs.some((m) => m.includes("触发限频") && m.includes("400312")));
  assert.ok(msgs.some((m) => m.includes("重试 (1/")));
  assert.ok(!t.logs.some((l) => l.type === "error"));
});

test("持续 400312 超过重试上限：最终失败并记录错误", async () => {
  let sent = 0;
  const t = buildRecruitFn({
    helperSettings: { count: 100, recruitCount: 30 },
    tokenStore: {
      sendMessageWithPromise: async (tokenId, cmd) => {
        if (cmd === "hero_recruit") {
          sent += 1;
          throw new Error("服务器错误: 400312 - 未知错误");
        }
        return { role: {} };
      },
      sendMessage: () => true,
      closeWebSocketConnection: () => {},
    },
  });
  await t.fn();

  // 首次 + RECRUIT_RATE_MAX_RETRY 次重试
  assert.equal(sent, 1 + RECRUIT_RATE_MAX_RETRY);
  assert.equal(t.scope.tokenStatus.value.tokA, "failed");
  assert.ok(
    t.logs.some((l) => l.message.includes("招募失败: 服务器错误: 400312")),
  );
});

test("ensureConnection 失败：不额外关闭连接或归还槽位（避免把别的账号槽位减掉）", async () => {
  const t = buildRecruitFn({
    helperSettings: { count: 100, recruitCount: 90 },
    ensureConnection: async (tokenId, retries, onSlotChange) => {
      // 真实 ensureConnection 在连接失败时会先回调 false 释放自己刚占的槽位，再抛错
      onSlotChange?.(true);
      onSlotChange?.(false);
      throw new Error("连接失败 (重试后仍超时)");
    },
  });
  await t.fn();

  assert.equal(t.scope.tokenStatus.value.tokA, "failed");
  assert.equal(t.closed.length, 0);
  assert.equal(t.releases.length, 0);
  assert.ok(
    t.logs.some((l) => l.message.includes("招募失败: 连接失败")),
  );
});

test("连接已存在（未占用新槽位）：完成招募但不关闭连接、不归还槽位", async () => {
  const t = buildRecruitFn({
    helperSettings: { count: 100, recruitCount: 30 },
    ensureConnection: async () => true, // 不调用 onSlotChange → ownsSlot 保持 false
  });
  await t.fn();

  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  assert.deepEqual(
    recruitCalls(t.calls).map((p) => p.recruitNumber),
    [30],
  );
  assert.equal(t.closed.length, 0);
  assert.equal(t.releases.length, 0);
  assert.ok(
    t.logs.some((l) => l.message.includes("复用已有连接，未占用新槽位")),
  );
});

test("UI 默认数量、独立计数与校验规则已与 30 对齐", () => {
  // helperSettings：开箱/钓鱼 count=100（10 的倍数），招募 recruitCount=90（30 的倍数），两者隔离
  assert.match(VUE, /const helperSettings = reactive\(\{[\s\S]*?count:\s*100[\s\S]*?recruitCount:\s*90[\s\S]*?\}\)/);
  // batchSettings.recruitCount 默认 90
  assert.match(VUE, /const batchSettings = reactive\(\{[\s\S]*?recruitCount:\s*90[\s\S]*?\}\)/);
  assert.match(CONSTANTS, /export const defaultBatchSettings = \{[\s\S]*?recruitCount:\s*90[\s\S]*?\};/);
  // 招募校验按 30 的倍数、最小 30，读 recruitCount
  assert.match(VUE, /helperType\.value === "recruit"[\s\S]*?helperSettings\.recruitCount % 30 !== 0 \|\|[\s\S]*?helperSettings\.recruitCount < 30/);
  // 弹窗：招募输入框绑定 recruitCount，min/step=30
  assert.match(VUE, /v-model:value="helperSettings\.recruitCount"[\s\S]*?:min="30"[\s\S]*?:step="30"/);
  // 弹窗：开箱/钓鱼输入框绑定 count，min/step=10
  assert.match(VUE, /v-model:value="helperSettings\.count"[\s\S]*?:min="10"[\s\S]*?:step="10"/);
  // 定时设置弹窗“招募数量(30倍)” min/step 30
  assert.match(VUE, /招募数量\(30倍\)[\s\S]*?v-model:value="batchSettings\.recruitCount"[\s\S]*?:min="30"[\s\S]*?:step="30"/);
});
