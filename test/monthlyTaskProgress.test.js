import assert from "node:assert/strict";
import { test } from "node:test";

import {
  calculateMonthProgress,
  calculateMonthTarget,
} from "../src/utils/batch/connectionManager.js";
import {
  ARENA_TARGET,
  FISH_TARGET,
  MONTHLY_EARLY_DAYS,
} from "../src/utils/batch/constants.js";

test("monthly tasks are paced to finish 5 days early", () => {
  assert.equal(MONTHLY_EARLY_DAYS, 5);

  // 2026-01 共 31 天，有效分配天数 26 天，最后 5 天为缓冲期
  assert.equal(calculateMonthProgress(new Date(2026, 0, 1)), 1 / 26);
  assert.equal(calculateMonthProgress(new Date(2026, 0, 13)), 13 / 26);
  assert.equal(calculateMonthProgress(new Date(2026, 0, 26)), 1);
  // 缓冲期（27~31 日）保持 1，不超上限
  assert.equal(calculateMonthProgress(new Date(2026, 0, 27)), 1);
  assert.equal(calculateMonthProgress(new Date(2026, 0, 31)), 1);
});

test("monthly target reaches full amount once the buffer period starts", () => {
  // 1 月 26 日（最后 5 天缓冲期首日）即按满额计算
  assert.equal(calculateMonthTarget(FISH_TARGET, new Date(2026, 0, 25)), 308);
  assert.equal(calculateMonthTarget(FISH_TARGET, new Date(2026, 0, 26)), 320);
  assert.equal(calculateMonthTarget(ARENA_TARGET, new Date(2026, 0, 26)), 240);
  assert.equal(calculateMonthTarget(ARENA_TARGET, new Date(2026, 0, 31)), 240);

  // 2 月 28 天 -> 有效分配 23 天，23 日起满额
  assert.equal(calculateMonthTarget(FISH_TARGET, new Date(2026, 1, 22)), 307);
  assert.equal(calculateMonthTarget(FISH_TARGET, new Date(2026, 1, 23)), 320);

  // 小额目标不会因提前推进而超过总目标
  assert.equal(calculateMonthTarget(10, new Date(2026, 0, 31)), 10);
});
