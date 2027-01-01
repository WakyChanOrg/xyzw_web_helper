/**
 * 用模拟数据验证「按积分开箱」（活动周临时：开箱步长 10 → 30）：
 *   1. 规划与发送均按 30 个一档（青铜/黄金/铂金/木质）；
 *   2. 木质优先分支按 30 向下取整、最小一档 30；
 *   3. 限频 400312 自动退避重试；
 *   4. 连接槽位只归还一次，复用已有连接时不误关；
 *   5. 积分无解时不发任何 item_openbox。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(
  new URL("../src/utils/batch/tasksItem.js", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

const readConst = (name) => {
  const m = SRC.match(new RegExp(`const ${name}\\s*=\\s*(\\d+)\\s*;`));
  assert.ok(m, `未找到 ${name} 常量`);
  return Number(m[1]);
};
const WOODEN_BOX_BATCH_SIZE = readConst("WOODEN_BOX_BATCH_SIZE");
const BOX_BATCH_SIZE = readConst("BOX_BATCH_SIZE");
const BOX_RATE_MAX_RETRY = readConst("BOX_RATE_MAX_RETRY");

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

function buildByPointsFn(overrides = {}) {
  const logs = [];
  const calls = [];
  const toasts = [];
  const closed = [];
  const releases = [];

  const defaults = {
    WOODEN_BOX_BATCH_SIZE,
    BOX_BATCH_SIZE,
    BOX_ACTION_DELAY_MS: 0,
    BOX_RATE_MAX_RETRY,
    BOX_RATE_RETRY_DELAY_MS: 1,
    isRateLimitError,
    selectedTokens: { value: ["tokA"] },
    tokens: { value: [{ id: "tokA", name: "账号A" }] },
    tokenStatus: { value: {} },
    isRunning: { value: false },
    shouldStop: { value: false },
    currentRunningTokenId: { value: null },
    helperSettings: { targetPoints: 900 },
    batchSettings: { targetBoxPoints: 900, maxActive: 2 },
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
        if (cmd === "role_getroleinfo") {
          return {
            role: {
              items: scope.roleItems,
            },
          };
        }
        return { role: {} };
      },
      sendMessage: (tokenId, cmd) => {
        calls.push({ tokenId, cmd, params: null, fireAndForget: true });
        return true;
      },
      closeWebSocketConnection: (tokenId) => closed.push(tokenId),
    },
    roleItems: {},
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

  const code = `with (__scope) {\n${extractFnSource("batchOpenBoxByPoints")}\nreturn batchOpenBoxByPoints;\n}`;
  // eslint-disable-next-line no-new-func
  const fn = new Function("__scope", code)(proxy);
  return { fn, scope, logs, calls, toasts, closed, releases };
}

const boxCalls = (calls) =>
  calls
    .filter((c) => c.cmd === "item_openbox")
    .map((c) => c.params);

test("青铜/黄金/铂金按 30 一档：目标 900 分、青铜 90 个 → 3 次 30 个青铜", async () => {
  const t = buildByPointsFn({
    roleItems: { 2002: { quantity: 90 } },
    helperSettings: { targetPoints: 900 },
  });
  await t.fn();

  assert.deepEqual(boxCalls(t.calls), [
    { itemId: 2002, number: 30 },
    { itemId: 2002, number: 30 },
    { itemId: 2002, number: 30 },
  ]);
  const msgs = t.logs.map((l) => l.message);
  assert.ok(msgs.some((m) => m.includes("计划开 青铜宝箱: 90 个")));
  assert.ok(msgs.some((m) => m.includes("青铜宝箱 开箱进度: 90/90")));
  assert.ok(!msgs.some((m) => m.includes("计划开") && m.includes(": 10 个")));
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  assert.equal(t.releases.length, 1);
  assert.deepEqual(t.closed, ["tokA"]);
  assert.deepEqual(t.toasts, [{ type: "success", m: "按积分开箱结束" }]);
});

test("木质按 100 一档：目标 200 分 → 开 200 个木质（2 × 100，保留 200 个）", async () => {
  const t = buildByPointsFn({
    roleItems: { 2001: { quantity: 500 } },
    helperSettings: { targetPoints: 200 },
  });
  await t.fn();

  assert.deepEqual(boxCalls(t.calls), [
    { itemId: 2001, number: 100 },
    { itemId: 2001, number: 100 },
  ]);
  assert.ok(
    t.logs.some((l) => l.message.includes("计划开 木质宝箱: 200 个")),
  );
  assert.ok(t.logs.some((l) => l.message.includes("木质宝箱 开箱进度: 200/200")));
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
});

test("木质最小一档 100：目标 90 分 → 至少开 100 个木质（1 × 100）", async () => {
  const t = buildByPointsFn({
    roleItems: { 2001: { quantity: 500 } },
    helperSettings: { targetPoints: 90 },
  });
  await t.fn();

  assert.deepEqual(boxCalls(t.calls), [{ itemId: 2001, number: 100 }]);
  assert.ok(
    t.logs.some((l) => l.message.includes("计划开 木质宝箱: 100 个")),
  );
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
});

test("木质不足 100（保留 200 后剩 80）：不参与木质优先分支；青铜 30 步长无解 → 不发请求", async () => {
  const t = buildByPointsFn({
    roleItems: { 2001: { quantity: 280 } },
    helperSettings: { targetPoints: 80 },
  });
  await t.fn();

  // 总积分 280 >= 80，但木质可用只有 80 < 100，
  // 青铜/黄金/铂金库存为 0 且木质补差必须是 100 的倍数（> woodenTotal 80）→ 无方案
  assert.equal(boxCalls(t.calls).length, 0);
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
});

test("步长 30 下目标 100 分、仅青铜 90 个：无满足方案，不发任何开箱请求", async () => {
  const t = buildByPointsFn({
    roleItems: { 2002: { quantity: 90 } },
    helperSettings: { targetPoints: 100 },
  });
  await t.fn();

  assert.equal(boxCalls(t.calls).length, 0);
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  assert.ok(!t.logs.some((l) => l.message.includes("计划开")));
});

test("青铜库存不足 30 个（25 个）：不参与规划，不发请求", async () => {
  const t = buildByPointsFn({
    roleItems: { 2002: { quantity: 25 } },
    helperSettings: { targetPoints: 200 },
  });
  await t.fn();

  assert.equal(boxCalls(t.calls).length, 0);
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
});

test("触发一次 400312 限频：自动退避重试后成功", async () => {
  const attempts = [];
  const t = buildByPointsFn({
    roleItems: { 2002: { quantity: 30 } },
    helperSettings: { targetPoints: 300 },
    tokenStore: {
      sendMessageWithPromise: async (tokenId, cmd, params) => {
        if (cmd === "item_openbox") {
          attempts.push(params.number);
          if (attempts.length === 1) {
            throw new Error("服务器错误: 400312 - 未知错误");
          }
          return {};
        }
        if (cmd === "role_getroleinfo") {
          return { role: { items: { 2002: { quantity: 30 } } } };
        }
        return { role: {} };
      },
      sendMessage: () => true,
      closeWebSocketConnection: () => {},
    },
  });
  await t.fn();

  assert.deepEqual(attempts, [30, 30]); // 首次限频失败 + 重试成功
  assert.equal(t.scope.tokenStatus.value.tokA, "completed");
  assert.ok(
    t.logs.some(
      (l) =>
        l.message.includes("触发限频") && l.message.includes("400312"),
    ),
  );
});

test("持续 400312 超过重试上限：最终失败", async () => {
  let sent = 0;
  const t = buildByPointsFn({
    roleItems: { 2002: { quantity: 30 } },
    helperSettings: { targetPoints: 300 },
    tokenStore: {
      sendMessageWithPromise: async (tokenId, cmd) => {
        if (cmd === "item_openbox") {
          sent += 1;
          throw new Error("服务器错误: 400312 - 未知错误");
        }
        if (cmd === "role_getroleinfo") {
          return { role: { items: { 2002: { quantity: 30 } } } };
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

test("连接已存在（未占用新槽位）：完成开箱但不关闭连接、不归还槽位", async () => {
  const t = buildByPointsFn({
    roleItems: { 2002: { quantity: 90 } },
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

test("ensureConnection 失败：不额外关闭连接或归还槽位", async () => {
  const t = buildByPointsFn({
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
});
