/**
 * 验证「一键英雄升星 / 一键图鉴升星 / 一键领取图鉴奖励」三个按钮的账号调度是**串行**的。
 *
 * 做法：直接从 `src/utils/batch/tasksItem.js` 抽出这三个函数源码，用 `with(scope)` +
 * `new Function` 注入全部依赖（不需要跑 Vue、不需要连服务器），再用假 tokenStore
 * 记录每个请求属于哪个账号、发生的顺序。
 *
 * 断言：
 *   1. 每个勾选账号都真的发出了请求（这正是「提示成功但部分账号没执行」的反面）；
 *   2. 同一时刻只有一个账号在跑（不重叠）；
 *   3. 账号 B 的第一个请求晚于账号 A 的最后一个请求；
 *   4. 收尾 logo（complete 日志）在每个账号里都出现，且 B 的 begin 晚于 A 的 complete。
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
    if (/^  \};?\s*$/.test(lines[i])) {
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

/**
 * 用真实源码 + 假依赖构造一个可执行的函数。
 * @param {string} name 函数名
 * @param {object} overrides 需要覆盖的依赖（覆盖默认 mock）
 */
function buildFn(name, overrides = {}) {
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
    // action/accountCooldown 压到 1ms/0，避免单测因 30s 账号冷却跑很久
    delayConfig: { action: 1, accountCooldown: 0 },
    logs: [],
    addLog: (entry) => defaults.logs.push(entry),
    message: { success: () => {}, error: () => {}, warning: () => {} },
    ensureConnection: async () => {},
    releaseConnectionSlot: () => {},
    tokenStore: {
      sendMessageWithPromise: async () => ({ code: 0 }),
      closeWebSocketConnection: () => {},
      getWebSocketStatus: () => "connected",
    },
    getResponseRole: (res) => res?.role,
    isCmdSuccess: (res) =>
      !(res && typeof res.code === "number" && res.code !== 0),
  };
  const scope = { ...defaults, ...overrides };

  // 真实代码里的升星请求封装依赖全局闸门；单测只抽出单个函数，这里用等价的最薄包装，
  // 关键是走 scope.tokenStore（测试覆盖 tokenStore 时也能生效）。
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
  if (!scope.describeStarStop) {
    scope.describeStarStop = (error) => {
      const msg = error?.message || String(error || "");
      if (msg.includes("400010"))
        return { reason: "碎片/本体不足", expected: true, kind: "material" };
      if (/400340|400312|200400|操作太快|操作过快/.test(msg))
        return { reason: "重试后仍被限频", expected: false, kind: "rate" };
      return { reason: msg, expected: false, kind: "unknown" };
    };
  }

  const proxy = new Proxy(scope, {
    has: () => true,
    get(target, key) {
      if (typeof key === "symbol") return undefined;
      if (key in target) return target[key];
      if (key in REAL_GLOBALS) return REAL_GLOBALS[key];
      // 其它未声明标识符：给个安全空实现，避免测试因无关依赖报错
      return () => {};
    },
  });

  const code = `with (__scope) {\n${extractFnSource(name)};\nreturn ${name};\n}`;
  // eslint-disable-next-line no-new-func
  return { fn: new Function("__scope", code)(proxy), scope };
}

/** 构造一个会记录「谁在什么时候发了什么」的假 tokenStore */
function makeRecorder() {
  const events = [];
  const open = new Set();
  const overlaps = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const tokenStore = {
    async sendMessageWithPromise(tokenId, cmd) {
      if (open.size > 0 && !open.has(tokenId)) {
        overlaps.push([...open, tokenId]);
      }
      open.add(tokenId);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push({ tokenId, cmd });
      await new Promise((r) => setTimeout(r, 3));
      inFlight--;
      open.delete(tokenId);
      return { code: 0, success: true };
    },
    closeWebSocketConnection: () => {},
    getWebSocketStatus: () => "connected",
  };
  return { tokenStore, events, overlaps, getMaxInFlight: () => maxInFlight };
}

const CASES = [
  { name: "batchHeroUpgrade", cmd: "hero_heroupgradestar" },
  { name: "batchBookUpgrade", cmd: "book_upgrade" },
  { name: "batchClaimStarRewards", cmd: "book_claimpointreward" },
];

for (const c of CASES) {
  test(`${c.name}: 多个账号串行执行，不重叠且全部真的发出请求`, async () => {
    const rec = makeRecorder();
    const { fn, scope } = buildFn(c.name, { tokenStore: rec.tokenStore });

    await fn();

    const accounts = rec.events.map((e) => e.tokenId);
    const uniq = [...new Set(accounts)];
    assert.equal(uniq.length, 3, "3 个勾选账号都应发出请求");
    assert.deepEqual(
      uniq.sort(),
      ["tokA", "tokB", "tokC"],
      "每个勾选账号都必须被执行到",
    );

    // 不重叠：同一时刻只有一个账号在发请求
    assert.equal(
      rec.overlaps.length,
      0,
      `出现账号重叠: ${JSON.stringify(rec.overlaps)}`,
    );
    assert.equal(rec.getMaxInFlight(), 1, "同一时刻最多 1 个请求在飞");

    // 严格按勾选顺序分块：A 的请求全部结束才开始 B
    const blocks = [];
    for (const id of accounts) {
      if (blocks.length === 0 || blocks[blocks.length - 1] !== id)
        blocks.push(id);
    }
    assert.deepEqual(
      blocks,
      ["tokA", "tokB", "tokC"],
      "账号请求必须分块，不能交错",
    );

    // 日志层面同样串行：B 的开始晚于 A 的完成
    const msgs = scope.logs.map((l) => l.message);
    const idxBeginA = msgs.findIndex(
      (m) => m.includes("账号A") && m.includes("===") && m.includes("开始"),
    );
    const idxDoneA = msgs.findIndex(
      (m) => m.includes("账号A") && m.includes("===") && m.includes("完成"),
    );
    const idxBeginB = msgs.findIndex(
      (m) => m.includes("账号B") && m.includes("===") && m.includes("开始"),
    );
    assert.ok(
      idxBeginA >= 0 && idxDoneA > idxBeginA,
      "账号A 应有开始与完成日志",
    );
    assert.ok(idxBeginB > idxDoneA, "账号B 必须等账号A 完成后再开始");
  });
}

test("串行下 shouldStop 能中断后续账号", async () => {
  const rec = makeRecorder();
  const { fn, scope } = buildFn("batchHeroUpgrade", {
    tokenStore: {
      ...rec.tokenStore,
      async sendMessageWithPromise(tokenId, cmd) {
        // 第一个账号跑完就把停止开关打开
        if (tokenId === "tokA") scope.shouldStop.value = true;
        return rec.tokenStore.sendMessageWithPromise(tokenId, cmd);
      },
    },
  });

  await fn();

  const ids = [...new Set(rec.events.map((e) => e.tokenId))];
  assert.deepEqual(ids, ["tokA"], "停止后不应再执行后续账号");
});

test("只勾 1 个账号时行为与原版一致（正常跑完）", async () => {
  const rec = makeRecorder();
  const { fn, scope } = buildFn("batchHeroUpgrade", {
    tokenStore: rec.tokenStore,
    selectedTokens: { value: ["tokA"] },
  });

  await fn();

  assert.ok(rec.events.length > 0, "应发出升星请求");
  assert.equal(scope.isRunning.value, false, "结束后 isRunning 应复位");
  assert.equal(scope.tokenStatus.value.tokA, "completed", "账号应标记完成");
});

test("batchHeroUpgrade: 成功响应体不含 code 时也能正确统计升星英雄数", async () => {
  const succeeded = new Set();
  const messages = [];
  const { fn, scope } = buildFn("batchHeroUpgrade", {
    selectedTokens: { value: ["tokA"] },
    tokenStore: {
      async sendMessageWithPromise(tokenId, cmd, params) {
        const key = `${tokenId}:${params.heroId}`;
        if (!succeeded.has(key)) {
          succeeded.add(key);
          // 真实实现成功时 resolve 的是响应体，不含信封 code
          return { role: {} };
        }
        throw new Error("服务器错误: 400010 - 物品数量不足");
      },
      closeWebSocketConnection: () => {},
      getWebSocketStatus: () => "connected",
    },
    message: {
      success: (m) => messages.push(m),
      error: () => {},
      warning: () => {},
    },
  });

  await fn();

  const summary = "成功升星 2 个英雄（共 2 次）";
  assert.ok(
    scope.logs.some((l) => l.message.includes(summary)),
    "账号完成日志应显示升星英雄数",
  );
  assert.ok(messages[0]?.includes(summary), "最终提示应显示升星英雄数");
});
