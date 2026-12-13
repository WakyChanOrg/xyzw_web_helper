/**
 * 验证「一键图鉴升星」的诊断计数与限频处理：
 *   - 每个账号的请求结果按 错误码 / 已受理 / 未发出 归类到完成行；
 *   - 触发 400340 限频时不再重试：打提示日志、收尾本账号、切到下一个账号；
 *   - 账号之间按 accountCooldown 冷却。
 *
 * 做法：用 with(scope) + new Function 直接执行 tasksItem.js 里的**真实源码**，
 * 连同 `RATE_LIMIT_CODES` / `isRateLimitError` 一起注入，不把被测逻辑 mock 掉。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(
  new URL("../src/utils/batch/tasksItem.js", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

const LINES = SRC.split("\n");

/** 取出 `const name = async () => {...};` 这类函数源码 */
function extractFnSource(name) {
  const start = LINES.findIndex((l) => l.includes(`const ${name} = async`));
  assert.ok(start >= 0, `未找到函数 ${name}`);
  for (let i = start + 1; i < LINES.length; i++) {
    if (/^  \};?\s*$/.test(LINES[i])) {
      return LINES.slice(start, i + 1).join("\n");
    }
  }
  throw new Error(`未找到 ${name} 结尾`);
}

/** 取出 `const name = ...;`（支持箭头函数体带花括号） */
function extractConst(name) {
  const start = LINES.findIndex((l) => l.includes(`const ${name} =`));
  assert.ok(start >= 0, `未找到常量 ${name}`);
  let depth = 0;
  let opened = false;
  for (let i = start; i < LINES.length; i++) {
    for (const ch of LINES[i]) {
      if (ch === "{") {
        depth += 1;
        opened = true;
      } else if (ch === "}") {
        depth -= 1;
      }
    }
    if (opened && depth === 0) return LINES.slice(start, i + 1).join("\n");
    if (!opened && LINES[i].trim().endsWith(";")) {
      return LINES.slice(start, i + 1).join("\n");
    }
  }
  throw new Error(`未找到 ${name} 结尾`);
}

const REAL_GLOBALS = {
  Promise,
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

/** 用真实源码 + 假依赖构造可执行的 batchBookUpgrade */
function buildBookUpgrade(deps) {
  const proxy = new Proxy(deps, {
    has: () => true,
    get(target, key) {
      if (typeof key === "symbol") return undefined;
      if (key in target) return target[key];
      if (key in REAL_GLOBALS) return REAL_GLOBALS[key];
      return () => {};
    },
  });

  const code = [
    "with (__scope) {",
    extractConst("RATE_LIMIT_CODES"),
    extractConst("isRateLimitError"),
    extractFnSource("batchBookUpgrade"),
    ";",
    "return batchBookUpgrade;",
    "}",
  ].join("\n");

  return new Function("__scope", code)(proxy);
}

function makeCase({
  send,
  heroIds = [101, 102, 103],
  accounts = ["tokA"],
  delayConfig = {},
  ensureConnection = async () => {},
}) {
  const logs = [];
  const deps = {
    selectedTokens: { value: [...accounts] },
    isRunning: { value: false },
    shouldStop: { value: false },
    tokenStatus: { value: {} },
    currentRunningTokenId: { value: null },
    tokens: { value: accounts.map((id) => ({ id, name: `账号${id}` })) },
    heroIds,
    // 延时压到 1ms、账号冷却置 0，避免单测跑几十秒
    delayConfig: { action: 1, accountCooldown: 0, ...delayConfig },
    addLog: (entry) => logs.push(entry),
    message: { success: () => {}, error: () => {}, warning: () => {} },
    ensureConnection,
    releaseConnectionSlot: () => {},
    tokenStore: {
      sendMessageWithPromise: send,
      closeWebSocketConnection: () => {},
      getWebSocketStatus: () => "connected",
    },
    getResponseRole: (res) => res?.role,
  };
  return { deps, logs, fn: buildBookUpgrade(deps) };
}

const doneLines = (logs) =>
  logs.filter((l) => l.message.includes("图鉴升星完成"));

test("全部被 600010 拒绝时，统计里能看到 600010×N", async () => {
  const { fn, logs } = makeCase({
    send: async () => {
      throw new Error("服务器错误: 600010 - 图鉴条件不满足（材料/点数不足）");
    },
  });
  await fn();
  const line = doneLines(logs)[0];
  assert.match(line.message, /发出 3 次/);
  assert.match(line.message, /600010×3/);
});

test("请求都 resolve 但响应体没有 code 时，归类为「已受理」并列出武将ID", async () => {
  const { fn, logs } = makeCase({ send: async () => ({}) });
  await fn();
  const line = doneLines(logs)[0];
  assert.match(line.message, /已受理×3/);
  assert.match(line.message, /英雄101,102,103/);
});

test("限频中止本账号后切下一号，跑完再补跑该账号", async () => {
  const callsByAccount = new Map();
  const beginOrder = [];
  const { fn, logs } = makeCase({
    accounts: ["tokA", "tokB"],
    heroIds: [101, 102, 103],
    delayConfig: { accountCooldown: 0 },
    send: async (tokenId) => {
      callsByAccount.set(tokenId, (callsByAccount.get(tokenId) || 0) + 1);
      // tokA 第一次请求就被限频，之后放行
      if (tokenId === "tokA" && callsByAccount.get("tokA") === 1) {
        throw new Error("服务器错误: 400340 - 操作太快");
      }
      return {};
    },
  });
  await fn();

  const begins = logs.filter((l) => l.message.includes("=== 开始图鉴升星"));
  beginOrder.push(...begins.map((l) => l.message));
  assert.equal(begins.length, 3, "tokA 应跑两次（首轮中止 + 补跑），tokB 一次");
  assert.match(beginOrder[0], /账号tokA/);
  assert.match(beginOrder[1], /账号tokB/);
  assert.match(beginOrder[2], /账号tokA/, "被限频的账号应排到最后补跑");

  const warn = logs.find((l) => l.message.includes("触发限频（操作太快）"));
  assert.ok(warn, "应有触发限频的提示日志");
  assert.equal(warn.type, "warning");

  const aDone = logs.find(
    (l) => l.message.includes("账号tokA") && l.message.includes("提前结束"),
  );
  assert.ok(aDone, "首轮应有「因限频提前结束」的完成行");

  const deferredHint = logs.find((l) => l.message.includes("将在最后补跑"));
  assert.ok(deferredHint, "应提示哪些账号会补跑");

  // 首轮 1 次 + 补跑 3 次
  assert.equal(callsByAccount.get("tokA"), 4, "补跑应把剩余武将处理完");
  assert.equal(callsByAccount.get("tokB"), 3, "中间账号应正常处理完");
});

test("补跑仍被限频时明确放弃，不再无限重来", async () => {
  const callsByAccount = new Map();
  const { fn, logs } = makeCase({
    accounts: ["tokA", "tokB"],
    heroIds: [101, 102, 103],
    delayConfig: { accountCooldown: 0 },
    send: async (tokenId) => {
      callsByAccount.set(tokenId, (callsByAccount.get(tokenId) || 0) + 1);
      if (tokenId === "tokA") {
        throw new Error("服务器错误: 400340 - 操作太快");
      }
      return {};
    },
  });
  await fn();

  assert.equal(callsByAccount.get("tokA"), 2, "只补跑一次，不在循环里反复重来");
  const giveUp = logs.find((l) => l.message.includes("补跑仍被限频"));
  assert.ok(giveUp, "应提示补跑仍被限频并放弃");
  assert.equal(giveUp.type, "warning");
});

test("账号之间按 accountCooldown 冷却后再跑下一个号", async () => {
  const startedAt = [];
  const { fn, logs } = makeCase({
    accounts: ["tokA", "tokB"],
    heroIds: [101],
    delayConfig: { accountCooldown: 80 },
    send: async () => {
      startedAt.push(Date.now());
      return {};
    },
  });
  await fn();
  assert.equal(doneLines(logs).length, 2, "两个账号都应跑完");
  assert.ok(startedAt.length >= 2, "两个账号都应发出请求");
  const gap = startedAt[startedAt.length - 1] - startedAt[0];
  assert.ok(gap >= 70, `第二个账号应等冷却后再请求，实际间隔 ${gap}ms`);
});

test("一次请求都没发出时给出明确警告，而不是假装完成", async () => {
  const { fn, logs } = makeCase({ send: async () => ({}), heroIds: [] });
  await fn();
  const line = doneLines(logs)[0];
  assert.match(line.message, /一次请求都没发出/);
  assert.equal(line.type, "warning");
});

test("ensureConnection 抛错时记录「图鉴升星失败」", async () => {
  const { fn, logs, deps } = makeCase({
    send: async () => ({}),
    heroIds: [101],
    ensureConnection: async () => {
      throw new Error("连接失败 (重试后仍超时)");
    },
  });
  await fn();
  const errLine = logs.find((l) => l.message.includes("图鉴升星失败"));
  assert.ok(errLine, "应有一行失败日志");
  assert.equal(errLine.type, "error");
  assert.equal(deps.tokenStatus.value.tokA, "failed");
});
