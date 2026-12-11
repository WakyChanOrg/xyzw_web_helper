import assert from "node:assert/strict";
import test from "node:test";

import {
  isStarRateLimited,
  runStarAction,
  starEstMs,
} from "../src/utils/starRateLimit.js";

test("识别限流错误码", () => {
  assert.equal(isStarRateLimited(new Error("400340 - 未知错误")), true);
  assert.equal(isStarRateLimited(new Error("操作太快，请稍后再试")), true);
  assert.equal(isStarRateLimited(new Error("400010 物品数量不足")), false);
});

test("多个账号的请求被串行化，不会同时在途", async () => {
  let active = 0;
  let maxActive = 0;

  const makeTask = () => async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    active -= 1;
    return "ok";
  };

  // 模拟 3 个账号同时发起（多账号并行的最典型形态）
  const results = await Promise.all([
    runStarAction(makeTask(), { label: "A" }),
    runStarAction(makeTask(), { label: "B" }),
    runStarAction(makeTask(), { label: "C" }),
  ]);

  assert.deepEqual(results, ["ok", "ok", "ok"]);
  assert.equal(maxActive, 1, "同一时刻只允许一条升星请求在途");
});

test("命中限流时放大全局间隔并重试，最终成功", async () => {
  const before = starEstMs();
  let attempt = 0;

  const res = await runStarAction(
    async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("400340 操作太快");
      return "done";
    },
    { label: "限流用例", maxRetry: 2 },
  );

  assert.equal(res, "done");
  assert.equal(attempt, 2, "限流后应自动重试一次");
  assert.ok(
    starEstMs() > before,
    `限流后间隔应放大：${before} -> ${starEstMs()}`,
  );
});

test("业务拒绝原样抛出且不重试", async () => {
  let attempt = 0;
  await assert.rejects(
    runStarAction(
      async () => {
        attempt += 1;
        throw new Error("400010 物品数量不足");
      },
      { label: "碎片不足" },
    ),
    /400010/,
  );
  assert.equal(attempt, 1, "材料不足属于正常终止，不应重试");
});

test("业务性拒绝也算健康响应，间隔会向下收敛", async () => {
  const before = starEstMs();
  // 连续的业务拒绝（材料不足）说明服务端正常受理，不应拖慢节奏
  for (let i = 0; i < 6; i++) {
    await assert.rejects(
      runStarAction(async () => {
        throw new Error("600010 图鉴材料/点数不足");
      }, {}),
      /600010/,
    );
  }
  assert.ok(
    starEstMs() <= before,
    `业务拒绝不应拉长间隔：${before} -> ${starEstMs()}`,
  );
});
