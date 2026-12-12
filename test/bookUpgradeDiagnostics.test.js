/**
 * 验证「一键图鉴升星」的诊断计数：把每个账号的请求结果归类到
 *   - 具体错误码（服务端拒绝，如 600010）
 *   - `已受理`（请求 resolve 了，但客户端原判定认为失败）
 *   - 一次都没发出（连接/调度异常）
 *
 * 同样用 with(scope) + new Function 直接执行 tasksItem.js 里的真实函数源码，
 * 不启动 Vue、不连服务器。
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
    if (/^  \};?\s*$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  assert.ok(end > start, `未找到 ${name} 结尾`);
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

function runBookUpgrade({ send, heroIds = [101, 102, 103] }) {
  const logs = [];
  const defaults = {
    selectedTokens: { value: ["tokA"] },
    isRunning: { value: false },
    shouldStop: { value: false },
    tokenStatus: { value: {} },
    currentRunningTokenId: { value: null },
    tokens: { value: [{ id: "tokA", name: "账号A" }] },
    heroIds,
    delayConfig: { action: 1 },
    addLog: (entry) => logs.push(entry),
    message: { success: () => {}, error: () => {}, warning: () => {} },
    ensureConnection: async () => {},
    releaseConnectionSlot: () => {},
    tokenStore: {
      sendMessageWithPromise: send,
      closeWebSocketConnection: () => {},
      getWebSocketStatus: () => "connected",
    },
    getResponseRole: (res) => res?.role,
  };

  const proxy = new Proxy(defaults, {
    has: () => true,
    get(target, key) {
      if (typeof key === "symbol") return undefined;
      if (key in target) return target[key];
      if (key in REAL_GLOBALS) return REAL_GLOBALS[key];
      return () => {};
    },
  });

  const code = `with (__scope) {\n${extractFnSource("batchBookUpgrade")};\nreturn batchBookUpgrade;\n}`;
  const fn = new Function("__scope", code)(proxy);
  return fn().then(() => logs);
}

const doneLine = (logs) => logs.find((l) => l.message.includes("图鉴升星完成"));

test("全部被服务端以 600010 拒绝时，统计里能看到 600010×N", async () => {
  const logs = await runBookUpgrade({
    send: async () => {
      throw new Error("服务器错误: 600010 - 图鉴条件不满足（材料/点数不足）");
    },
  });
  const line = doneLine(logs);
  assert.ok(line, "应有完成行");
  assert.match(line.message, /发出 3 次/);
  assert.match(line.message, /600010×3/);
});

test("请求都 resolve 但响应体没有 code 时，归类为「已受理」", async () => {
  const logs = await runBookUpgrade({
    // 服务端成功时 resolve 的就是响应体，book_upgrade 这里是空对象
    send: async () => ({}),
  });
  const line = doneLine(logs);
  assert.match(line.message, /已受理×3/);
});

test("限频码 400340 也能被单独统计", async () => {
  const logs = await runBookUpgrade({
    send: async () => {
      throw new Error("服务器错误: 400340 - 操作太快");
    },
  });
  assert.match(doneLine(logs).message, /400340×3/);
});

test("一次请求都没发出时给出明确警告，而不是假装完成", async () => {
  const logs = await runBookUpgrade({ send: async () => ({}), heroIds: [] });
  const line = doneLine(logs);
  assert.match(line.message, /一次请求都没发出/);
  assert.equal(line.type, "warning");
});

test("ensureConnection 抛错时记录「图鉴升星失败」", async () => {
  const logs = [];
  const src = extractFnSource("batchBookUpgrade");
  const defaults = {
    selectedTokens: { value: ["tokA"] },
    isRunning: { value: false },
    shouldStop: { value: false },
    tokenStatus: { value: {} },
    currentRunningTokenId: { value: null },
    tokens: { value: [{ id: "tokA", name: "账号A" }] },
    heroIds: [101],
    delayConfig: { action: 1 },
    addLog: (e) => logs.push(e),
    message: { success: () => {} },
    ensureConnection: async () => {
      throw new Error("连接失败 (重试后仍超时)");
    },
    releaseConnectionSlot: () => {},
    tokenStore: {
      sendMessageWithPromise: async () => ({}),
      closeWebSocketConnection: () => {},
    },
  };
  const proxy = new Proxy(defaults, {
    has: () => true,
    get(t, k) {
      if (typeof k === "symbol") return undefined;
      if (k in t) return t[k];
      if (k in REAL_GLOBALS) return REAL_GLOBALS[k];
      return () => {};
    },
  });
  const fn = new Function(
    "__scope",
    `with (__scope) {\n${src};\nreturn batchBookUpgrade;\n}`,
  )(proxy);
  await fn();

  const errLine = logs.find((l) => l.message.includes("图鉴升星失败"));
  assert.ok(errLine, "应有一行失败日志");
  assert.equal(errLine.type, "error");
  assert.equal(defaults.tokenStatus.value.tokA, "failed");
});
