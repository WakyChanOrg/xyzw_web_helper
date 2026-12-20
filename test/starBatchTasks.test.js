/**
 * 验证「一键英雄升星 / 一键图鉴升星 / 一键领取图鉴奖励」三个批量按钮：
 *   1. 多个账号串行执行（不并发、不遗漏）；
 *   2. 成功响应体不含信封 code 时也能正确识别成功并统计数量；
 *   3. 触发限频时中止当前账号、其它账号继续，最后再补跑被中止账号。
 *
 * 做法与仓库其它批处理单测一致：从源码中抽取单个函数体，用 `with(scope)` 注入依赖，
 * 不启动 Vue / 不连接服务器。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(
  new URL("../src/utils/batch/tasksItem.js", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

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

function buildTaskFn(name, overrides = {}) {
  const defaults = {
    selectedTokens: { value: ["tokA", "tokB", "tokC"] },
    isRunning: { value: false },
    shouldStop: { value: false },
    tokenStatus: { value: {} },
    currentRunningTokenId: { value: null },
    tokens: {
      value: [
        { id: "tokA", name: "账号A" },
        { id: "tokB", name: "账号B" },
        { id: "tokC", name: "账号C" },
      ],
    },
    heroIds: [101, 102],
    delayConfig: { action: 0, accountCooldown: 0 },
    logs: [],
    addLog: (entry) => defaults.logs.push(entry),
    message: { success: () => {}, error: () => {}, warning: () => {} },
    ensureConnection: async (tokenId, retries, onSlotChange) => {
      onSlotChange?.(true);
    },
    releaseConnectionSlot: () => {},
    tokenStore: {
      sendMessageWithPromise: async () => ({ role: {} }),
      closeWebSocketConnection: () => {},
      getWebSocketStatus: () => "connected",
    },
    isCmdSuccess: (res) =>
      !(res && typeof res.code === "number" && res.code !== 0),
    describeStarStop: (error) => {
      const msg = error?.message || String(error || "");
      if (msg.includes("400010"))
        return { reason: "碎片/本体不足", expected: true, kind: "material" };
      if (msg.includes("600020"))
        return {
          reason: "图鉴暂无可领取的奖励",
          expected: true,
          kind: "empty",
        };
      if (/400340|400312|200400|操作太快/.test(msg))
        return { reason: "重试后仍被限频", expected: false, kind: "rate" };
      return { reason: msg, expected: false, kind: "unknown" };
    },
  };
  const scope = { ...defaults, ...overrides };

  // 最薄包装：直接调用本测试注入的 tokenStore（跳过真实闸门的 300ms 等待，保持单测快速）
  if (!scope.sendStarCmdWithRetry) {
    scope.sendStarCmdWithRetry = async (tokenId, cmd, params) => {
      const res = await scope.tokenStore.sendMessageWithPromise(
        tokenId,
        cmd,
        params,
        8000,
      );
      if (!scope.isCmdSuccess(res)) throw new Error("响应返回失败状态");
      return res;
    };
  }

  const proxy = new Proxy(scope, {
    has: () => true,
    get(target, key) {
      if (typeof key === "symbol") return undefined;
      if (key in target) return target[key];
      if (key in REAL_GLOBALS) return REAL_GLOBALS[key];
      return () => {};
    },
  });

  const code = `with (__scope) {\n${extractFnSource("runAccountsSerial")}\n${extractFnSource(name)}\nreturn ${name};\n}`;
  // eslint-disable-next-line no-new-func
  return { fn: new Function("__scope", code)(proxy), scope };
}

const CASES = [
  {
    name: "batchHeroUpgrade",
    expected: "成功升星 2 个英雄（共 2 次）",
  },
  {
    name: "batchBookUpgrade",
    expected: "成功升星 2 次（涉及 2 个英雄）",
  },
  {
    name: "batchClaimStarRewards",
    expected: "成功领取 1 次",
  },
];

for (const c of CASES) {
  test(`${c.name}: 多账号串行执行，成功响应体无 code 也能正确统计`, async () => {
    const events = [];
    const succeeded = new Set();
    const tokensDone = [];
    const tokenStore = {
      async sendMessageWithPromise(tokenId, cmd, params) {
        events.push({ tokenId, cmd, heroId: params?.heroId });
        const key = `${tokenId}:${c.name}:${params?.heroId ?? "-"}`;
        const isClaim = c.name === "batchClaimStarRewards";
        if (tokenId === "tokA" && !succeeded.has(key)) {
          succeeded.add(key);
          // 成功时 resolve 的是响应体本身，没有信封 code
          return { role: {} };
        }
        throw new Error(
          isClaim
            ? "服务器错误: 600020 - 暂无奖励"
            : "服务器错误: 400010 - 物品数量不足",
        );
      },
      closeWebSocketConnection: () => {},
      getWebSocketStatus: () => "connected",
    };

    const toasts = [];
    const { fn, scope } = buildTaskFn(c.name, {
      tokenStore,
      message: {
        success: (m) => toasts.push(m),
        error: () => {},
        warning: () => {},
      },
    });

    await fn();

    // 每个勾选账号都发出了请求
    const byToken = new Map();
    for (const e of events) {
      if (!byToken.has(e.tokenId)) byToken.set(e.tokenId, []);
      byToken.get(e.tokenId).push(e);
    }
    assert.deepEqual(
      [...byToken.keys()].sort(),
      ["tokA", "tokB", "tokC"],
      "3 个勾选账号都必须执行",
    );

    // 同一账号的请求连续出现（账号串行、不交错）
    const blocks = [];
    for (const e of events) {
      if (blocks.length === 0 || blocks[blocks.length - 1] !== e.tokenId)
        blocks.push(e.tokenId);
    }
    assert.deepEqual(blocks, ["tokA", "tokB", "tokC"], "账号请求必须分块串行");

    assert.ok(
      toasts.some((m) => m.includes(c.expected)),
      `最终提示应包含「${c.expected}」，实际：${toasts.join(" | ")}`,
    );
    assert.ok(
      scope.logs.some((l) => l.message.includes(c.expected)),
      "账号完成日志应显示统计数量",
    );
    assert.equal(scope.isRunning.value, false, "结束后 isRunning 应复位");
  });
}

test("限频中止当前账号后继续其它账号，并在末尾补跑", async () => {
  const events = [];
  const succeeded = new Set();
  const tokenStore = {
    async sendMessageWithPromise(tokenId, cmd, params) {
      events.push({ tokenId, heroId: params?.heroId });
      if (tokenId === "tokA") {
        throw new Error("服务器错误: 400340 - 操作太快");
      }
      const key = `${tokenId}:${params?.heroId}`;
      if (params?.heroId === 101 && !succeeded.has(key)) {
        succeeded.add(key);
        return { role: {} };
      }
      throw new Error("服务器错误: 400010 - 物品数量不足");
    },
    closeWebSocketConnection: () => {},
    getWebSocketStatus: () => "connected",
  };

  const toasts = [];
  const { fn, scope } = buildTaskFn("batchHeroUpgrade", {
    selectedTokens: { value: ["tokA", "tokB"] },
    tokenStore,
    message: {
      success: (m) => toasts.push(m),
      error: () => {},
      warning: () => {},
    },
  });

  await fn();

  // tokA 限频后停止该账号剩余武将，tokB 继续；最后 tokA 被补跑一次
  const sequence = events.map((e) => e.tokenId);
  assert.deepEqual(sequence, ["tokA", "tokB", "tokB", "tokB", "tokA"]);

  const logs = scope.logs.map((l) => l.message);
  assert.ok(logs.some((m) => m.includes("将在最后补跑")));
  assert.ok(logs.some((m) => m.includes("补跑仍被限频")));
  assert.ok(
    toasts.some((m) => m.includes("成功升星 1 个英雄（共 1 次）")),
    `最终统计应包含 tokB 的战果，实际：${toasts.join(" | ")}`,
  );
});
