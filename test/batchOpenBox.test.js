/**
 * 用模拟数据验证「批量开箱」（活动周临时：木质宝箱每档 100，青铜/黄金/铂金每档 30）：
 *   1. 源码常量 WOODEN_BOX_BATCH_SIZE = 100、BOX_BATCH_SIZE = 30；
 *   2. 木质 200 → 2 次 100；青铜 90 → 3 次 30；铂金 100 → 30×3 + 尾单 10；定时模式读 batchSettings；
 *   3. 限频 400312 自动退避重试；非限频错误立即失败；
 *   4. 连接槽位只归还一次，连接失败/复用已有连接时不误关；
 *   5. UI 默认数量、按宝箱类型动态档位（100 / 30）与校验规则对齐。
 *
 * 与 test/batchRecruit.test.js 同一套做法：抽取函数源码 + `with (scope)` 注入依赖。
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

const readConst = (name) => {
  const m = SRC.match(new RegExp(`const ${name}\\s*=\\s*(\\d+)\\s*;`));
  assert.ok(m, `未找到 ${name} 常量`);
  return Number(m[1]);
};
const WOODEN_BOX_BATCH_SIZE = readConst("WOODEN_BOX_BATCH_SIZE");
const BOX_BATCH_SIZE = readConst("BOX_BATCH_SIZE");
const BOX_ACTION_DELAY_MS = readConst("BOX_ACTION_DELAY_MS");
const BOX_RATE_MAX_RETRY = readConst("BOX_RATE_MAX_RETRY");
const BOX_RATE_RETRY_DELAY_MS = readConst("BOX_RATE_RETRY_DELAY_MS");

/** 与 tasksItem.js 中的 isRateLimitError 保持一致 */
const isRateLimitError = (error) => {
  const msg = error?.message || String(error || "");
  return (
    ["400340", "400312", "200400"].some((code) => msg.includes(code)) ||
    msg.includes("操作太快") ||
    msg.includes("操作过快")
  );
};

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

function buildOpenBoxFn(overrides = {}) {
  const logs = [];
  const calls = [];
  const toasts = [];
  const closed = [];
  const releases = [];

  const defaults = {
    WOODEN_BOX_BATCH_SIZE,
    BOX_BATCH_SIZE,
    BOX_ACTION_DELAY_MS: 0, // 单测压缩等待，真实值由常量断言覆盖
    BOX_RATE_MAX_RETRY,
    BOX_RATE_RETRY_DELAY_MS: 1,
    isRateLimitError,
    boxNames: { 2001: "木质宝箱", 2002: "青铜宝箱", 2003: "黄金宝箱", 2004: "铂金宝箱" },
    selectedTokens: { value: ["tokA"] },
    tokens: { value: [{ id: "tokA", name: "账号A" }] },
    tokenStatus: { value: {} },
    isRunning: { value: false },
    shouldStop: { value: false },
    currentRunningTokenId: { value: null },
    helperSettings: { boxType: 2001, boxCount: 100, count: 100 },
    batchSettings: { boxCount: 100, defaultBoxType: 2001, maxActive: 2 },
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

  const code = `with (__scope) {\n${extractFnSource("batchOpenBox")}\nreturn batchOpenBox;\n}`;
  // eslint-disable-next-line no-new-func
  const fn = new Function("__scope", code)(proxy);
  return { fn, scope, logs, calls, toasts, closed, releases };
}

const openBoxCalls = (calls) =>
  calls.filter((c) => c.cmd === "item_openbox").map((c) => c.params);

test("源码常量：木质 100、其余 30，且带限频重试/间隔下限", () => {
  assert.equal(WOODEN_BOX_BATCH_SIZE, 100);
  assert.equal(BOX_BATCH_SIZE, 30);
  assert.equal(BOX_ACTION_DELAY_MS, 1200);
  assert.equal(BOX_RATE_RETRY_DELAY_MS, 1500);
  assert.ok(BOX_RATE_MAX_RETRY >= 1);
});

test("手动批量开箱 木质 200（每档 100）：2 次 100 个", async () => {
  const t = buildOpenBoxFn({
    helperSettings: { boxType: 2001, boxCount: 200, count: 100 },
  });
  await t.fn();

  assert.deepEqual(openBoxCalls(t.calls), [
    { itemId: 2001, number: 100 },
    { itemId: 2001, number: 100 },
  ]);
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  const msgs = t.logs.map((l) => l.message);
  assert.ok(msgs.some((m) => m.includes("开箱进度: 100/200")));
  assert.ok(msgs.some((m) => m.includes("开箱进度: 200/200")));
  assert.ok(!msgs.some((m) => m.includes("30/200")));

  // 收尾：领取宝箱积分奖励、刷新角色、关闭连接、归还槽位一次
  assert.ok(t.calls.some((c) => c.cmd === "item_batchclaimboxpointreward"));
  assert.ok(t.calls.some((c) => c.cmd === "role_getroleinfo"));
  assert.deepEqual(t.closed, ["tokA"]);
  assert.equal(t.releases.length, 1);
  assert.deepEqual(t.toasts, [{ type: "success", m: "批量开箱结束" }]);
});

test("手动批量开箱 青铜 90（每档 30）：3 次 30 个", async () => {
  const t = buildOpenBoxFn({
    helperSettings: { boxType: 2002, boxCount: 90, count: 100 },
  });
  await t.fn();

  assert.deepEqual(openBoxCalls(t.calls), [
    { itemId: 2002, number: 30 },
    { itemId: 2002, number: 30 },
    { itemId: 2002, number: 30 },
  ]);
  const msgs = t.logs.map((l) => l.message);
  assert.ok(msgs.some((m) => m.includes("开箱进度: 30/90")));
  assert.ok(msgs.some((m) => m.includes("开箱进度: 90/90")));
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
});

test("铂金同样 30 一档；非 30 倍数 100：30×3 + 尾单 10", async () => {
  const t = buildOpenBoxFn({
    helperSettings: { boxType: 2004, boxCount: 100, count: 100 },
  });
  await t.fn();

  const calls = openBoxCalls(t.calls);
  assert.deepEqual(
    calls.map((p) => p.number),
    [30, 30, 30, 10],
  );
  assert.ok(calls.every((p) => p.itemId === 2004));
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  assert.ok(t.logs.some((l) => l.message.includes("开箱进度: 100/100")));
});

test("最小批量：木质 100 → 1 次 100；黄金 30 → 1 次 30", async () => {
  const t1 = buildOpenBoxFn({
    helperSettings: { boxType: 2001, boxCount: 100, count: 100 },
  });
  await t1.fn();
  assert.deepEqual(openBoxCalls(t1.calls), [{ itemId: 2001, number: 100 }]);

  const t2 = buildOpenBoxFn({
    helperSettings: { boxType: 2003, boxCount: 30, count: 100 },
  });
  await t2.fn();
  assert.deepEqual(openBoxCalls(t2.calls), [{ itemId: 2003, number: 30 }]);
});

test("定时任务模式：默认木质 200 → 2 次 100；默认黄金 60 → 2 次 30（忽略手动设置）", async () => {
  const t1 = buildOpenBoxFn({
    helperSettings: { boxType: 2004, boxCount: 999, count: 100 },
    batchSettings: { boxCount: 200, defaultBoxType: 2001, maxActive: 2 },
  });
  await t1.fn(true);
  assert.deepEqual(openBoxCalls(t1.calls), [
    { itemId: 2001, number: 100 },
    { itemId: 2001, number: 100 },
  ]);

  const t2 = buildOpenBoxFn({
    helperSettings: { boxType: 2004, boxCount: 999, count: 100 },
    batchSettings: { boxCount: 60, defaultBoxType: 2003, maxActive: 2 },
  });
  await t2.fn(true);
  assert.deepEqual(openBoxCalls(t2.calls), [
    { itemId: 2003, number: 30 },
    { itemId: 2003, number: 30 },
  ]);
});

test("服务端返回 400010 物品不足：该账号失败并停止后续批次", async () => {
  let sent = 0;
  const t = buildOpenBoxFn({
    helperSettings: { boxType: 2002, boxCount: 90, count: 100 },
    tokenStore: {
      sendMessageWithPromise: async (tokenId, cmd, params) => {
        if (cmd === "item_openbox") {
          sent += 1;
          if (sent === 2) {
            throw new Error("服务器错误: 400010 - 物品数量不足");
          }
        }
        return { role: {} };
      },
      sendMessage: () => true,
      closeWebSocketConnection: () => {},
    },
  });
  await t.fn();

  assert.equal(sent, 2);
  assert.equal(t.scope.tokenStatus.value.tokA, "failed");
  assert.ok(
    t.logs.some((l) =>
      l.message.includes("开箱失败: 服务器错误: 400010 - 物品数量不足"),
    ),
  );
});

test("触发一次 400312 限频：自动退避重试后成功", async () => {
  const attempts = [];
  const t = buildOpenBoxFn({
    helperSettings: { boxType: 2002, boxCount: 60, count: 100 },
    tokenStore: {
      sendMessageWithPromise: async (tokenId, cmd, params) => {
        if (cmd === "item_openbox") {
          attempts.push(params.number);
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

  assert.deepEqual(attempts, [30, 30, 30]);
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  const msgs = t.logs.map((l) => l.message);
  assert.ok(msgs.some((m) => m.includes("触发限频") && m.includes("400312")));
  assert.ok(!t.logs.some((l) => l.type === "error"));
});

test("持续 400312 超过重试上限：最终失败", async () => {
  let sent = 0;
  const t = buildOpenBoxFn({
    helperSettings: { boxType: 2001, boxCount: 100, count: 100 },
    tokenStore: {
      sendMessageWithPromise: async (tokenId, cmd) => {
        if (cmd === "item_openbox") {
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

  assert.equal(sent, 1 + BOX_RATE_MAX_RETRY);
  assert.equal(t.scope.tokenStatus.value.tokA, "failed");
});

test("ensureConnection 失败：不额外关闭连接或归还槽位", async () => {
  const t = buildOpenBoxFn({
    ensureConnection: async (tokenId, retries, onSlotChange) => {
      onSlotChange?.(true);
      onSlotChange?.(false);
      throw new Error("连接失败 (重试后仍超时)");
    },
  });
  await t.fn();

  assert.equal(t.scope.tokenStatus.value.tokA, "failed");
  assert.equal(t.closed.length, 0);
  assert.equal(t.releases.length, 0);
  assert.ok(t.logs.some((l) => l.message.includes("开箱失败: 连接失败")));
});

test("连接已存在（未占用新槽位）：完成开箱但不关闭连接、不归还槽位", async () => {
  const t = buildOpenBoxFn({
    ensureConnection: async () => true,
  });
  await t.fn();

  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  assert.equal(t.closed.length, 0);
  assert.equal(t.releases.length, 0);
  assert.ok(
    t.logs.some((l) => l.message.includes("复用已有连接，未占用新槽位")),
  );
});

test("UI 默认数量、按宝箱类型动态档位（100 / 30）与校验规则对齐", () => {
  // helperSettings：开箱 boxCount=100（默认木质 100 一档）、钓鱼 count=100、招募 recruitCount=90
  assert.match(
    VUE,
    /const helperSettings = reactive\(\{[\s\S]*?boxCount:\s*100[\s\S]*?count:\s*100[\s\S]*?recruitCount:\s*90[\s\S]*?\}\)/,
  );
  // batchSettings：boxCount=100、recruitCount=90；constants 默认 boxCount=100
  assert.match(
    VUE,
    /const batchSettings = reactive\(\{[\s\S]*?boxCount:\s*100[\s\S]*?recruitCount:\s*90[\s\S]*?\}\)/,
  );
  assert.match(
    CONSTANTS,
    /export const defaultBatchSettings = \{[\s\S]*?boxCount:\s*100[\s\S]*?\};/,
  );
  // 档位计算：木质(2001) 100，其余 30；切换宝箱类型自动对齐数量
  assert.match(
    VUE,
    /const helperBoxStep = computed\(\(\) =>[\s\S]*?Number\(helperSettings\.boxType\) === 2001 \? 100 : 30/,
  );
  assert.match(
    VUE,
    /const batchBoxStep = computed\(\(\) =>[\s\S]*?Number\(batchSettings\.defaultBoxType\) === 2001 \? 100 : 30/,
  );
  assert.match(VUE, /watch\(\s*\(\) => helperSettings\.boxType/);
  // 开箱校验动态档位
  assert.match(
    VUE,
    /helperType\.value === "box"[\s\S]*?const step = helperBoxStep\.value[\s\S]*?helperSettings\.boxCount % step !== 0 \|\| helperSettings\.boxCount < step/,
  );
  // 弹窗：开箱输入框绑定 boxCount，min/step 用动态档位
  assert.match(
    VUE,
    /v-model:value="helperSettings\.boxCount"[\s\S]*?:min="helperBoxStep"[\s\S]*?:step="helperBoxStep"/,
  );
  // 弹窗：钓鱼输入框绑定 count，min/step=10
  assert.match(
    VUE,
    /v-model:value="helperSettings\.count"[\s\S]*?:min="10"[\s\S]*?:step="10"/,
  );
  // 定时设置弹窗：开箱数量动态档位
  assert.match(
    VUE,
    /开箱数量\(\{\{ batchBoxStep \}\}倍\)[\s\S]*?v-model:value="batchSettings\.boxCount"[\s\S]*?:min="batchBoxStep"[\s\S]*?:step="batchBoxStep"/,
  );
});
