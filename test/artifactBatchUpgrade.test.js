/**
 * 验证「鱼灵一键升星」batchArtifactUpgrade：
 *   1. 满星 / 库存不足的鱼灵一次请求都不发；
 *   2. 多个武将装备同 itemId 的鱼灵共用库存池，不重复消耗；
 *   3. 仓库鱼灵走 load → upgradestar → unload，卸下一定会执行；
 *   4. 限频时中止当前账号并补跑，且不会把鱼灵遗留在临时武将身上。
 *
 * 做法与 starBatchTasks.test.js 一致：从源码抽取单个函数体，用 `with(scope)` 注入依赖。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = readFileSync(
  new URL("../src/utils/batch/tasksItem.js", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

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

function buildTaskFn(overrides = {}) {
  const defaults = {
    selectedTokens: { value: ["tokA"] },
    isRunning: { value: false },
    shouldStop: { value: false },
    tokenStatus: { value: {} },
    currentRunningTokenId: { value: null },
    tokens: { value: [{ id: "tokA", name: "账号A" }] },
    delayConfig: { action: 0, accountCooldown: 0 },
    logs: [],
    addLog: (entry) => defaults.logs.push(entry),
    message: { success: () => {}, error: () => {}, warning: () => {} },
    ensureConnection: async (tokenId, retries, onSlotChange) => {
      onSlotChange?.(true);
    },
    releaseConnectionSlot: () => {},
    getResponseRole: (res) => res?.role || res?.data?.role || res,
    describeStarStop: (error) => {
      const msg = error?.message || String(error || "");
      if (msg.includes("400000"))
        return { reason: "没有可消耗的本体", expected: true, kind: "material" };
      if (msg.includes("400160"))
        return { reason: "已满星", expected: true, kind: "full" };
      if (msg.includes("400150"))
        return { reason: "该武将未装备鱼灵", expected: true, kind: "state" };
      if (/400340|400312|200400|操作太快/.test(msg))
        return { reason: "重试后仍被限频", expected: false, kind: "rate" };
      return { reason: msg, expected: false, kind: "unknown" };
    },
  };
  const scope = { ...defaults, ...overrides };
  if (!scope.sendStarCmdWithRetry) {
    scope.sendStarCmdWithRetry = async (tokenId, cmd, params) =>
      scope.tokenStore.sendMessageWithPromise(tokenId, cmd, params, 8000);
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
  const code = `with (__scope) {\n${extractFnSource("runAccountsSerial")}\n${extractFnSource("batchArtifactUpgrade")}\nreturn batchArtifactUpgrade;\n}`;
  // eslint-disable-next-line no-new-func
  return { fn: new Function("__scope", code)(proxy), scope };
}

/** 构造一份角色数据：两个武将装备 4 星 14044，另有多个仓库鱼灵 */
function makeRole() {
  return {
    heroes: {
      101: { artifactId: 16045 }, // 5 星满星
      102: { artifactId: 14044 }, // 4 星，可升 1 级
      103: { artifactId: 14044 }, // 同 itemId，共享库存
      104: {}, // 空槽，用于临时装备仓库鱼灵
    },
    items: {
      "16045": { quantity: 30 },
      "14044": { quantity: 10 },
      "14061": { quantity: 5 }, // 仓库 1 星，cost 2：装备 1 + 升 2 级
      "14062": { quantity: 1 }, // 仓库 2 星，cost 2：不够装备+升星
      "15052": { quantity: 1 }, // 仓库 2 星，cost 5：不够
      "99991": { quantity: 99 }, // 不是鱼灵（artifactBooks 无 9999）
    },
    artifactBooks: {
      1404: { artifactId: 14044 },
      1406: { artifactId: 14061 },
      1505: { artifactId: 15051 },
      1604: { artifactId: 16045 },
    },
  };
}

test("满星与库存不足的鱼灵零请求；同 itemId 共享库存池；仓库走 load→升星→unload", async () => {
  const calls = [];
  const tokenStore = {
    async sendMessageWithPromise(tokenId, cmd, params) {
      if (cmd === "role_getroleinfo") return { role: makeRole() };
      calls.push({ cmd, heroId: params?.heroId, itemId: params?.itemId });
      return {};
    },
    closeWebSocketConnection: () => {},
  };
  const toasts = [];
  const { fn, scope } = buildTaskFn({
    tokenStore,
    message: { success: (m) => toasts.push(m), error: () => {}, warning: () => {} },
  });

  await fn();

  const upgradeCalls = calls.filter((c) => c.cmd === "artifact_upgradestar");
  // 102、103 各升 1 级（4→5），104 临时装备 14061 后升 2 级
  assert.deepEqual(
    upgradeCalls.map((c) => c.heroId),
    [102, 103, 104, 104],
    "满星 101 与不满足库存的仓库鱼灵都不应产生请求",
  );
  // 101 是满星直接跳过；仓库不够料的 14062 / 15052 不装备
  assert.deepEqual(
    calls.filter((c) => c.cmd === "artifact_load").map((c) => c.itemId),
    [14061],
  );
  // 只能有一条 load，且必须成对 unload
  assert.equal(
    calls.filter((c) => c.cmd === "artifact_unload").length,
    1,
    "临时装备的鱼灵必须卸下",
  );

  const logs = scope.logs.map((l) => l.message);
  assert.ok(
    logs.some((m) => m.includes("另有 2 个库存不足已跳过")),
    `应提示跳过 2 个库存不足的仓库鱼灵，实际：${logs.join(" | ")}`,
  );
  // 14044 共享库存池：10 -> 8 -> 6（两次各消耗 2）
  const remainLogs = logs.filter((m) => m.includes("武将103 鱼灵升星成功"));
  assert.ok(remainLogs.some((m) => m.includes("剩余本体6")), logs.join(" | "));
  assert.ok(
    toasts.some((m) => m.includes("成功升星 4 次（涉及 2 种鱼灵）")),
    `最终统计应含 4 次 / 2 种，实际：${toasts.join(" | ")}`,
  );
  assert.equal(scope.isRunning.value, false, "结束后 isRunning 应复位");
});

test("限频中止当前账号：停止后续升星，账号标记 pending 并末尾补跑", async () => {
  const calls = [];
  let tokAAttempts = 0;
  const tokenStore = {
    async sendMessageWithPromise(tokenId, cmd, params) {
      if (cmd === "role_getroleinfo") return { role: makeRole() };
      calls.push({ tokenId, cmd, heroId: params?.heroId });
      if (tokenId === "tokA") {
        tokAAttempts++;
        throw new Error("服务器错误: 400340 - 操作太快");
      }
      if (params?.heroId === 102) return {};
      throw new Error("服务器错误: 400160 - 已满星");
    },
    closeWebSocketConnection: () => {},
  };
  const { fn, scope } = buildTaskFn({
    selectedTokens: { value: ["tokA", "tokB"] },
    tokens: {
      value: [
        { id: "tokA", name: "账号A" },
        { id: "tokB", name: "账号B" },
      ],
    },
    tokenStore,
  });

  await fn();

  // tokA 第一次限频即中止（不继续 103/104），tokB 正常跑完，最后补跑 tokA 一次
  const tokAEvents = calls.filter((c) => c.tokenId === "tokA");
  assert.equal(tokAEvents.length, 2, "tokA 首次 + 补跑各 1 次请求");
  assert.equal(tokAAttempts, 2);
  const sequence = [...new Set(calls.map((c) => c.tokenId))];
  assert.deepEqual(sequence, ["tokA", "tokB"], "账号必须串行");
  assert.ok(
    scope.logs.some((l) => l.message.includes("将在最后补跑")),
    "限频账号应排队补跑",
  );
});

test("仓库鱼灵升星失败也必须卸下，不能遗留在临时武将身上", async () => {
  const calls = [];
  const tokenStore = {
    async sendMessageWithPromise(tokenId, cmd, params) {
      if (cmd === "role_getroleinfo") {
        // 只保留仓库 14061 与空槽 104，排除阶段 A 干扰
        return {
          role: {
            heroes: { 104: {} },
            items: { "14061": { quantity: 5 } },
            artifactBooks: { 1406: { artifactId: 14061 } },
          },
        };
      }
      calls.push({ cmd, heroId: params?.heroId, itemId: params?.itemId });
      if (cmd === "artifact_upgradestar") {
        throw new Error("服务器错误: 400000 - 没有可消耗的本体");
      }
      return {};
    },
    closeWebSocketConnection: () => {},
  };
  const { fn } = buildTaskFn({ tokenStore });

  await fn();

  assert.deepEqual(
    calls.map((c) => c.cmd),
    ["artifact_load", "artifact_upgradestar", "artifact_unload"],
    "升星失败后仍必须卸下鱼灵",
  );
});

test("卸下失败：记错误日志并停止后续仓库鱼灵", async () => {
  const calls = [];
  const tokenStore = {
    async sendMessageWithPromise(tokenId, cmd, params) {
      if (cmd === "role_getroleinfo") {
        return {
          role: {
            heroes: { 104: {}, 105: {} },
            items: {
              "14061": { quantity: 5 },
              "14062": { quantity: 5 },
            },
            artifactBooks: { "1406": { artifactId: 14061 } },
          },
        };
      }
      calls.push({ cmd, itemId: params?.itemId });
      if (cmd === "artifact_unload") {
        throw new Error("服务器错误: 500000 - 未知错误");
      }
      if (cmd === "artifact_upgradestar") {
        throw new Error("服务器错误: 400000 - 没有可消耗的本体");
      }
      return {};
    },
    closeWebSocketConnection: () => {},
  };
  const { fn, scope } = buildTaskFn({ tokenStore });

  await fn();

  // 只处理了第一个候选：卸下失败后不应再往同一武将身上塞第二个
  assert.equal(
    calls.filter((c) => c.cmd === "artifact_load").length,
    1,
    "卸下失败后应停止后续候选",
  );
  assert.ok(
    scope.logs.some((l) => l.message.includes("鱼灵卸下失败，请手动检查")),
    scope.logs.map((l) => l.message).join(" | "),
  );
});
