import { HERO_DICT } from "@/utils/HeroList";
import { PEACH_TASKS } from "@/utils/PeachTaskIds";
import { runStarAction, starEstMs } from "@/utils/starRateLimit";

/**
 * 单次招募批量：本周为活动周，系统临时由 10 调整为 30
 * （活动结束后改回 10 即可）
 */
const RECRUIT_BATCH_SIZE = 30;

/** 招募请求间隔下限：实测 300ms 连发会立刻触发 400312「操作太快」 */
const RECRUIT_ACTION_DELAY_MS = 1200;

/** 招募被限频（400312/400340/200400）时的最大重试次数与退避基数（线性放大） */
const RECRUIT_RATE_MAX_RETRY = 4;
const RECRUIT_RATE_RETRY_DELAY_MS = 1500;

/**
 * 单次开箱批量：本周为活动周，系统临时调整——木质宝箱(2001) 100，
 * 青铜(2002)/黄金(2003)/铂金(2004) 30（活动结束后改回 10 即可）
 */
const WOODEN_BOX_BATCH_SIZE = 100;
const BOX_BATCH_SIZE = 30;

/** 开箱请求间隔下限与限频重试（与招募同策略） */
const BOX_ACTION_DELAY_MS = 1200;
const BOX_RATE_MAX_RETRY = 4;
const BOX_RATE_RETRY_DELAY_MS = 1500;

/**
 * 开箱、钓鱼、招募类任务
 * 包含: batchOpenBox, batchClaimBoxPointReward, batchFish, batchRecruit
 */

/**
 * 创建物品类任务执行器
 * @param {object} deps - 依赖项
 * @returns {object} 任务函数集合
 */
export function createTasksItem(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    releaseConnectionSlot,
    connectionQueue,
    batchSettings,
    tokenStore,
    addLog,
    message,
    currentRunningTokenId,
    helperSettings,
    delayConfig,
  } = deps;

  const boxNames = {
    2001: "木质宝箱",
    2002: "青铜宝箱",
    2003: "黄金宝箱",
    2004: "铂金宝箱",
  };

  const fishNames = { 1: "普通鱼竿", 2: "黄金鱼竿" };

  const heroIds = Object.keys(HERO_DICT).map(Number);

  /**
   * 判断一条已 resolve 的协议响应是否成功。
   *
   * `sendMessageWithPromise` 的实现是：业务失败（信封 code !== 0）直接 reject，
   * 成功时 resolve 出来的是**响应体**（如 `{ role: {...} }`），信封里的 code 根本
   * 不在这个对象上。所以「resolve 即成功」，绝不能再用 `res.code === 0` 判定，
   * 否则每次成功的升星都会被当成失败。
   */
  const isCmdSuccess = (res) =>
    !(res && typeof res.code === "number" && res.code !== 0);

  /** 限频类错误码：400340 实测为限频；400312 / 200400 同为「操作太快」 */
  const RATE_LIMIT_CODES = ["400340", "400312", "200400"];
  const isRateLimitError = (error) => {
    const msg = error?.message || String(error || "");
    return (
      RATE_LIMIT_CODES.some((code) => msg.includes(code)) ||
      msg.includes("操作太快") ||
      msg.includes("操作过快")
    );
  };

  /** 限频后的最大自动重试次数（退避节奏由全局闸门的自适应间隔决定） */
  const STAR_MAX_RATE_RETRY = 4;

  /**
   * 把升星类错误翻译成人话并区分是否属于正常终止。
   *
   * 400010 / 400000 / 400160 属于正常终止：碎片或本体不够、已满星，
   * 升星到这一步本来就该停，不应算作异常刷警告。
   * kind: material=材料不足 / full=已满星 / state=武将状态不支持 / rate=限频 / unknown=其它
   */
  const describeStarStop = (error) => {
    const msg = error?.message || String(error || "");
    if (msg.includes("400010"))
      return { reason: "碎片/本体不足", expected: true, kind: "material" };
    if (msg.includes("400000"))
      return { reason: "没有可消耗的本体", expected: true, kind: "material" };
    if (msg.includes("400160"))
      return { reason: "已满星", expected: true, kind: "full" };
    if (msg.includes("400150"))
      return { reason: "该武将未装备鱼灵", expected: true, kind: "state" };
    if (msg.includes("600010"))
      return { reason: "图鉴材料/点数不足", expected: true, kind: "material" };
    if (msg.includes("600020"))
      return { reason: "图鉴暂无可领取的奖励", expected: true, kind: "empty" };
    // 注意 200020 是另一个码，必须先排除，否则会被下面的 20002 误吞
    if (msg.includes("200020"))
      return { reason: msg, expected: false, kind: "unknown" };
    if (msg.includes("20002"))
      return { reason: "该武将状态不支持升星", expected: true, kind: "state" };
    if (isRateLimitError(error))
      return { reason: "重试后仍被限频", expected: false, kind: "rate" };
    return { reason: msg, expected: false, kind: "unknown" };
  };

  /**
   * 发送一条升星类命令：resolve 即成功 + 全局闸门排队 + 限频退避重试。
   *
   * @param {string} tokenId 账号连接
   * @param {string} cmd 协议命令
   * @param {object} params 命令参数
   * @param {string} label 日志前缀（如「角色名 英雄ID:314」）
   */
  const sendStarCmdWithRetry = async (tokenId, cmd, params, label) => {
    return runStarAction(
      async () => {
        const res = await tokenStore.sendMessageWithPromise(
          tokenId,
          cmd,
          params,
          8000,
        );
        if (!isCmdSuccess(res)) throw new Error("响应返回失败状态");
        return res;
      },
      {
        label,
        // 把 UI 里的「操作延迟」作为全局间隔下限，失败请求同样受此节奏保护
        minGap: delayConfig.action || 0,
        onWait: (wait) => {
          if (wait < 1500) return;
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${label} 排队等待 ${(wait / 1000).toFixed(1)}s（全局间隔 ${(starEstMs() / 1000).toFixed(1)}s）`,
            type: "info",
          });
        },
        onRetry: ({ attempt, waitMs }) => {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${label} 触发限频（400340/200400），间隔放大到 ${(starEstMs() / 1000).toFixed(1)}s，${(waitMs / 1000).toFixed(1)}s 后重试（${attempt}/${STAR_MAX_RATE_RETRY}）`,
            type: "warning",
          });
        },
        maxRetry: STAR_MAX_RATE_RETRY,
      },
    );
  };

  /**
   * 账号串行执行器：一个账号跑完再跑下一个；账号间默认冷却 30s；
   * 因限频被中止的账号在全部门跑完后补跑一轮。
   *
   * @param {Function} runAccount 单账号执行体，返回 true 表示因限频需补跑
   */
  const runAccountsSerial = async (runAccount) => {
    const accountCooldownMs = Number.isFinite(
      Number(delayConfig?.accountCooldown),
    )
      ? Number(delayConfig.accountCooldown)
      : 30000;
    let isFirstAccount = true;
    /** 因限频被中止的账号，全部账号跑完后补跑一轮 */
    const deferredTokens = [];

    for (const tokenId of [...selectedTokens.value]) {
      if (shouldStop.value) break;
      if (!isFirstAccount && accountCooldownMs > 0) {
        await new Promise((r) => setTimeout(r, accountCooldownMs));
        if (shouldStop.value) break;
      }
      isFirstAccount = false;
      if (await runAccount(tokenId)) deferredTokens.push(tokenId);
    }

    if (deferredTokens.length > 0 && !shouldStop.value) {
      const names = deferredTokens
        .map((id) => tokens.value.find((t) => t.id === id)?.name || id)
        .join("、");
      addLog({
        time: new Date().toLocaleTimeString(),
        message: `以下账号因限频中止，将在最后补跑：${names}`,
        type: "info",
      });

      for (const tokenId of deferredTokens) {
        if (shouldStop.value) break;
        if (accountCooldownMs > 0) {
          await new Promise((r) => setTimeout(r, accountCooldownMs));
          if (shouldStop.value) break;
        }
        const abortedAgain = await runAccount(tokenId);
        if (abortedAgain) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${tokens.value.find((t) => t.id === tokenId)?.name || tokenId} 补跑仍被限频，本轮放弃，可稍后单独再跑`,
            type: "warning",
          });
        }
      }
    }
  };

  const normalizeRedeemCodes = (codes) => {
    const rawCodes = Array.isArray(codes)
      ? codes
      : String(codes || "").split(/[\s,，;；]+/);

    return [
      ...new Set(rawCodes.map((code) => String(code).trim()).filter(Boolean)),
    ];
  };

  const getResponseRole = (res) =>
    res?.role || res?.body?.role || res?.data?.role || res;

  const hasRedeemedCode = (role, code) => {
    const statistics = role?.statistics || {};
    return Boolean(statistics[`cdk:${code}_0`]);
  };

  const getRewardCount = (res) => {
    const reward = res?.reward || res?.body?.reward || res?.data?.reward;
    return Array.isArray(reward) ? reward.length : 0;
  };

  /**
   * 批量使用兑换码
   */
  const batchRedeemCodes = async () => {
    const redeemCodes = normalizeRedeemCodes(batchSettings.cdkCodes);
    const platformType =
      String(batchSettings.cdkPlatformType || "h5").trim() || "h5";

    if (selectedTokens.value.length === 0) return;

    if (redeemCodes.length === 0) {
      message.warning("请先配置兑换码");
      return;
    }

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      const tokenName = token?.name || tokenId;

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始使用兑换码 ${tokenName}，共 ${redeemCodes.length} 个 ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        let role = null;
        try {
          const roleInfo = await tokenStore.sendMessageWithPromise(
            tokenId,
            "role_getroleinfo",
            {},
            8000,
          );
          role = getResponseRole(roleInfo);
        } catch (error) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${tokenName} 获取已兑换记录失败，将直接尝试兑换: ${error.message}`,
            type: "warning",
          });
        }

        let successCount = 0;
        let skippedCount = 0;
        let failedCount = 0;

        for (const code of redeemCodes) {
          if (shouldStop.value) break;

          if (role && hasRedeemedCode(role, code)) {
            skippedCount++;
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${tokenName} 兑换码 ${code} 已使用，跳过`,
              type: "info",
            });
            continue;
          }

          try {
            const res = await tokenStore.sendMessageWithPromise(
              tokenId,
              "system_claimcdkreward",
              { key: code, platformType },
              8000,
            );
            successCount++;
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${tokenName} 兑换码 ${code} 使用成功，奖励 ${getRewardCount(res)} 项`,
              type: "success",
            });

            const responseRole = getResponseRole(res);
            if (responseRole?.statistics) {
              role = responseRole;
            }
          } catch (error) {
            failedCount++;
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${tokenName} 兑换码 ${code} 使用失败: ${error.message}`,
              type: "warning",
            });
          }

          await new Promise((r) => setTimeout(r, delayConfig.action));
        }

        await tokenStore.sendMessage(tokenId, "role_getroleinfo");
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} === 兑换码处理完成：成功 ${successCount}，跳过 ${skippedCount}，失败 ${failedCount} ===`,
          type: failedCount > 0 ? "warning" : "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} 兑换码任务失败: ${error.message}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量使用兑换码结束");
  };

  /**
   * 批量英雄升星
   *
   * 账号串行 + 升星全局闸门：避免多账号并发触发 400340 导致后面账号没执行。
   * 成功判定 resolve 即成功（isCmdSuccess），失败请求也经过闸门间隔，不再零延迟连发；
   * 重试后仍限频则中止本账号、末尾补跑；按账号统计成功升星的英雄数（去重）与升星次数。
   */
  const batchHeroUpgrade = async () => {
    if (selectedTokens.value.length === 0) return;
    if (isRunning.value) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    /** 每个账号累计：成功升星的英雄集合（去重）与升星成功总次数 */
    const accountStats = new Map();
    const getStats = (tokenId) => {
      let stats = accountStats.get(tokenId);
      if (!stats) {
        stats = { heroIds: new Set(), successes: 0 };
        accountStats.set(tokenId, stats);
      }
      return stats;
    };

    const runAccount = async (tokenId) => {
      if (shouldStop.value) return false;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      const stats = getStats(tokenId);
      const heroesBefore = stats.heroIds.size;
      const successesBefore = stats.successes;
      let rateAborted = false;
      let ownsSlot = false;

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始英雄升星: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        for (const heroId of heroIds) {
          if (shouldStop.value || rateAborted) break;

          // 每个英雄最多尝试 10 次：成功继续下一级，业务性拒绝则换下一个英雄
          for (let i = 1; i <= 10; i++) {
            if (shouldStop.value) break;

            try {
              await sendStarCmdWithRetry(
                tokenId,
                "hero_heroupgradestar",
                { heroId },
                `${token.name} 英雄ID:${heroId}`,
              );
              stats.heroIds.add(heroId);
              stats.successes++;
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 英雄ID:${heroId} 升星成功 (第${i}次)`,
                type: "success",
              });
            } catch (err) {
              const stop = describeStarStop(err);
              if (stop.kind === "rate") {
                rateAborted = true;
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 触发限频（操作太快），停止本账号剩余武将，切换到下一个账号`,
                  type: "warning",
                });
              } else if (!stop.expected) {
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 英雄ID:${heroId} 升星异常（${stop.reason}）`,
                  type: "warning",
                });
              }
              // 该英雄无法继续升星（材料不足/满星/状态不符/异常），换下一个英雄
              break;
            }
          }
        }

        tokenStatus.value[tokenId] = rateAborted ? "pending" : "completed";
        const gainedHeroes = stats.heroIds.size - heroesBefore;
        const gainedSuccesses = stats.successes - successesBefore;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: rateAborted
            ? `${token.name} === 英雄升星因限频提前结束：本次成功升星 ${gainedHeroes} 个英雄（共 ${gainedSuccesses} 次），本账号累计 ${stats.heroIds.size} 个英雄（共 ${stats.successes} 次） ===`
            : `${token.name} === 英雄升星完成：成功升星 ${stats.heroIds.size} 个英雄（共 ${stats.successes} 次） ===`,
          type: rateAborted
            ? "warning"
            : stats.heroIds.size > 0
              ? "success"
              : "warning",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `英雄升星失败: ${error.message}`,
          type: "error",
        });
      } finally {
        // 只有真正占用过连接槽位才关闭连接并归还，避免把别的任务槽位减掉
        if (ownsSlot) {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot();
          }
        }
      }

      return rateAborted;
    };

    await runAccountsSerial(runAccount);

    isRunning.value = false;
    currentRunningTokenId.value = null;

    let totalHeroes = 0;
    let totalSuccesses = 0;
    for (const stats of accountStats.values()) {
      totalHeroes += stats.heroIds.size;
      totalSuccesses += stats.successes;
    }
    message.success(
      `批量英雄升星结束：成功升星 ${totalHeroes} 个英雄（共 ${totalSuccesses} 次）`,
    );
  };

  /**
   * 批量鱼灵升星
   *
   * 协议：
   *   - artifact_upgradestar { heroId } —— 服务端只认 heroId，itemId 传什么都会被忽略；
   *     缺 heroId 返回 400080，武将没装备鱼灵返回 400150。
   *   - artifact_load { heroId, itemId, pearlId: 0 } / artifact_unload { heroId }
   *     仓库里的鱼灵没装备在武将身上就升不了星，必须先临时装备到空槽武将、升完立即卸下。
   *
   * 星级判定：itemId 末位即星级（实测 16041 升一级变 16042），5 星为满星。
   *   artifactBooks 里的 claimedStar 是图鉴领取等级，与当前星级无关
   *   （实测 claimedStar=4 时 itemId 末位已是 5），不能拿它判星级。
   *
   * 省请求：
   *   - 已满星 / 库存不足的鱼灵直接跳过，一次请求都不发；
   *   - 升星循环次数按当前星级收敛（3 星最多再升 2 级），不会升满后还多打一次 400160；
   *   - 多个武将装备同 itemId 的鱼灵共用库存池，避免重复消耗。
   *
   * 与英雄/图鉴升星共用账号串行 + 全局闸门 + 限频补跑机制。
   */
  const batchArtifactUpgrade = async () => {
    if (selectedTokens.value.length === 0) return;
    if (isRunning.value) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const ARTIFACT_MAX_STAR = 5;

    /**
     * 每升一级要消耗的同星本体数量，按 itemId 前两位的系列取。
     * 依据品质规则：红/专属 1、橙 2、紫 5、蓝 20；
     * 实测 16xx（蓝）升一级库存 65→44，扣掉装备占用的 1 个正好消耗 20，与表一致。
     */
    const ARTIFACT_UPGRADE_COST = {
      11: 1,
      12: 1,
      13: 1,
      14: 2,
      15: 5,
      16: 20,
    };
    const ARTIFACT_DEFAULT_COST = 5;

    const upgradeCostOf = (itemId) =>
      ARTIFACT_UPGRADE_COST[String(itemId).slice(0, 2)] ??
      ARTIFACT_DEFAULT_COST;

    /** itemId 末位即星级（1~5）；末位不在 1~5 时返回 0 表示识别不了 */
    const artifactStarOf = (itemId) => {
      const star = Number(String(itemId).slice(-1));
      return star >= 1 && star <= ARTIFACT_MAX_STAR ? star : 0;
    };

    /** 每个账号累计：成功升星总次数、涉及的鱼灵种类（按 itemId 去重） */
    const accountStats = new Map();
    const getStats = (tokenId) => {
      let stats = accountStats.get(tokenId);
      if (!stats) {
        stats = { itemIds: new Set(), successes: 0 };
        accountStats.set(tokenId, stats);
      }
      return stats;
    };

    const runAccount = async (tokenId) => {
      if (shouldStop.value) return false;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      const stats = getStats(tokenId);
      const itemsBefore = stats.itemIds.size;
      const successesBefore = stats.successes;
      let rateAborted = false;
      let ownsSlot = false;

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始鱼灵升星: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        const fetchRole = async () => {
          const res = await tokenStore.sendMessageWithPromise(
            tokenId,
            "role_getroleinfo",
            {},
            8000,
          );
          return getResponseRole(res);
        };

        let role = await fetchRole();
        if (!role?.heroes) throw new Error("未能获取角色数据");

        // ===== 阶段 A：武将身上已装备的鱼灵 =====
        const equipped = [];
        for (const [heroId, hero] of Object.entries(role.heroes || {})) {
          const itemId = hero?.artifactId;
          if (!itemId || itemId <= 0) continue;
          equipped.push({
            heroId: Number(heroId),
            itemId,
            star: artifactStarOf(itemId),
            quantity: role.items?.[String(itemId)]?.quantity ?? 0,
            cost: upgradeCostOf(itemId),
          });
        }

        const maxStarCount = equipped.filter(
          (t) => t.star === ARTIFACT_MAX_STAR,
        ).length;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 装备中鱼灵: ${equipped.length} 个${
            maxStarCount > 0 ? `（其中 ${maxStarCount} 个已满星）` : ""
          }`,
          type: "info",
        });

        // 多个武将可能装备同 itemId 的鱼灵，它们共用同一批材料：
        // 各自按完整库存算会重复消耗，第二个武将必然撞上 400000。
        const stockPool = new Map();

        for (const target of equipped) {
          if (shouldStop.value || rateAborted) break;

          const label = `${token.name} 武将${target.heroId}`;

          // 满星不可能再升，直接跳过，省掉那次必然 400160 的请求
          if (target.star === ARTIFACT_MAX_STAR) continue;

          const poolKey = String(target.itemId);
          if (!stockPool.has(poolKey)) {
            stockPool.set(poolKey, target.quantity);
          }

          // 库存不够就直接跳过，不白发一次必然失败的请求
          let remaining = stockPool.get(poolKey);
          if (remaining < target.cost) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${label} 鱼灵${target.itemId} 库存不足(需${target.cost}，有${remaining})，跳过`,
              type: "info",
            });
            continue;
          }

          // 末位可识别时按星级收敛循环次数（1 星最多升 4 级，4 星最多升 1 级）
          const maxSteps =
            target.star > 0
              ? ARTIFACT_MAX_STAR - target.star
              : ARTIFACT_MAX_STAR - 1;

          for (let step = 0; step < maxSteps; step++) {
            if (shouldStop.value || rateAborted) break;
            if (remaining < target.cost) break;

            try {
              await sendStarCmdWithRetry(
                tokenId,
                "artifact_upgradestar",
                { heroId: target.heroId },
                label,
              );
              stats.successes++;
              stats.itemIds.add(target.itemId);
              remaining -= target.cost;
              stockPool.set(poolKey, remaining);
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${label} 鱼灵升星成功（剩余本体${remaining}）`,
                type: "success",
              });
            } catch (err) {
              const stop = describeStarStop(err);
              if (stop.kind === "rate") {
                rateAborted = true;
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 触发限频（操作太快），停止本账号剩余鱼灵，切换到下一个账号`,
                  type: "warning",
                });
              } else if (!stop.expected) {
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${label} 鱼灵升星异常（${stop.reason}）`,
                  type: "warning",
                });
              }
              break;
            }
          }
        }

        // ===== 阶段 B：仓库（未装备）的鱼灵 =====
        // 协议只认 heroId，库存鱼灵必须先临时装备到空槽武将，升完立即 artifact_unload 还原。
        if (!shouldStop.value && !rateAborted) {
          // 重新拉一次：阶段 A 已经消耗掉一部分库存
          role = await fetchRole();

          /** 判定某个 itemId 是否为鱼灵：前 4 位能在 artifactBooks 里找到 */
          const bookKeys = new Set(Object.keys(role?.artifactBooks || {}));
          const isArtifactItem = (id) => {
            const s = String(id);
            return s.length === 5 && bookKeys.has(s.slice(0, 4));
          };

          // 已被武将装备的鱼灵（阶段 A 已处理）
          const equippedIds = new Set(
            Object.values(role?.heroes || {})
              .map((h) => h?.artifactId)
              .filter((id) => id > 0)
              .map((id) => String(id)),
          );

          const candidates = [];
          let insufficient = 0;
          for (const [idStr, item] of Object.entries(role?.items || {})) {
            const quantity = item?.quantity ?? 0;
            if (quantity <= 0) continue;
            if (equippedIds.has(idStr)) continue;
            if (!isArtifactItem(idStr)) continue;

            const itemId = Number(idStr);
            const star = artifactStarOf(itemId);
            // 末位是 1~4 星的鱼灵才还能升；5 星满星、认不出来的都不碰
            if (star < 1 || star >= ARTIFACT_MAX_STAR) continue;

            const cost = upgradeCostOf(itemId);
            // 装备本身要占用 1 个本体，至少需要 cost + 1 才值得装备
            if (quantity < cost + 1) {
              insufficient++;
              continue;
            }
            candidates.push({ itemId, star, quantity, cost });
          }

          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 仓库可升星鱼灵: ${candidates.length} 个${
              insufficient > 0
                ? `（另有 ${insufficient} 个库存不足已跳过）`
                : ""
            }`,
            type: "info",
          });

          // 只找一次空槽武将，整个仓库阶段复用：每个鱼灵处理完都会卸下，槽位随即释放
          let holderHeroId = 0;
          const emptyEntry = Object.entries(role?.heroes || {}).find(
            ([, h]) => !h?.artifactId || h.artifactId <= 0,
          );
          if (emptyEntry) holderHeroId = Number(emptyEntry[0]);
          if (!holderHeroId && candidates.length > 0) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 没有空闲武将可临时装备，跳过仓库鱼灵`,
              type: "warning",
            });
          }

          for (const candidate of candidates) {
            if (shouldStop.value || rateAborted || !holderHeroId) break;

            // 装备会先占用 1 个本体，剩下的才是可消耗材料
            let remaining = candidate.quantity - 1;
            let loaded = false;
            try {
              await sendStarCmdWithRetry(
                tokenId,
                "artifact_load",
                {
                  heroId: holderHeroId,
                  itemId: candidate.itemId,
                  pearlId: 0,
                },
                `${token.name} 装备鱼灵${candidate.itemId}`,
              );
              loaded = true;

              const maxSteps = ARTIFACT_MAX_STAR - candidate.star;
              for (let step = 0; step < maxSteps; step++) {
                if (shouldStop.value || rateAborted) break;
                if (remaining < candidate.cost) break;

                await sendStarCmdWithRetry(
                  tokenId,
                  "artifact_upgradestar",
                  { heroId: holderHeroId },
                  `${token.name} 仓库鱼灵${candidate.itemId}`,
                );
                stats.successes++;
                stats.itemIds.add(candidate.itemId);
                remaining -= candidate.cost;
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 仓库鱼灵${candidate.itemId} 升星成功（临时装备于武将${holderHeroId}，剩余本体${remaining}）`,
                  type: "success",
                });
              }
            } catch (err) {
              const stop = describeStarStop(err);
              if (stop.kind === "rate") {
                rateAborted = true;
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 触发限频（操作太快），停止本账号剩余鱼灵，切换到下一个账号`,
                  type: "warning",
                });
              } else if (!stop.expected) {
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 鱼灵${candidate.itemId} 处理异常（${stop.reason}）`,
                  type: "warning",
                });
              }
            } finally {
              // 无论成功失败都必须卸下，避免鱼灵遗留在临时武将身上
              if (loaded) {
                try {
                  await sendStarCmdWithRetry(
                    tokenId,
                    "artifact_unload",
                    { heroId: holderHeroId },
                    `${token.name} 卸下鱼灵${candidate.itemId}`,
                  );
                } catch (err) {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 武将${holderHeroId} 鱼灵卸下失败，请手动检查`,
                    type: "error",
                  });
                  // 槽位可能仍被占用，停止后续以免继续往同一武将上塞
                  holderHeroId = 0;
                }
              }
            }
          }
        }

        tokenStatus.value[tokenId] = rateAborted ? "pending" : "completed";
        const gainedItems = stats.itemIds.size - itemsBefore;
        const gainedSuccesses = stats.successes - successesBefore;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: rateAborted
            ? `${token.name} === 鱼灵升星因限频提前结束：本次成功升星 ${gainedSuccesses} 次（涉及 ${gainedItems} 种鱼灵），本账号累计 ${stats.successes} 次（${stats.itemIds.size} 种） ===`
            : `${token.name} === 鱼灵升星完成：成功升星 ${stats.successes} 次（涉及 ${stats.itemIds.size} 种鱼灵） ===`,
          type: rateAborted
            ? "warning"
            : stats.successes > 0
              ? "success"
              : "warning",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `鱼灵升星失败: ${error.message}`,
          type: "error",
        });
      } finally {
        // 只有真正占用过连接槽位才关闭连接并归还
        if (ownsSlot) {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot();
          }
        }
      }

      return rateAborted;
    };

    await runAccountsSerial(runAccount);

    isRunning.value = false;
    currentRunningTokenId.value = null;

    let totalItems = 0;
    let totalSuccesses = 0;
    for (const stats of accountStats.values()) {
      totalItems += stats.itemIds.size;
      totalSuccesses += stats.successes;
    }
    message.success(
      `批量鱼灵升星结束：成功升星 ${totalSuccesses} 次（涉及 ${totalItems} 种鱼灵）`,
    );
  };

  /**
   * 批量图鉴升星
   *
   * 与英雄升星同一套账号串行 + 全局闸门 + 限频补跑机制；
   * 统计成功升星次数及涉及的英雄数（去重）。
   */
  const batchBookUpgrade = async () => {
    if (selectedTokens.value.length === 0) return;
    if (isRunning.value) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    /** 每个账号累计：成功升星的英雄集合（去重）与升星成功总次数 */
    const accountStats = new Map();
    const getStats = (tokenId) => {
      let stats = accountStats.get(tokenId);
      if (!stats) {
        stats = { heroIds: new Set(), successes: 0 };
        accountStats.set(tokenId, stats);
      }
      return stats;
    };

    const runAccount = async (tokenId) => {
      if (shouldStop.value) return false;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      const stats = getStats(tokenId);
      const heroesBefore = stats.heroIds.size;
      const successesBefore = stats.successes;
      let rateAborted = false;
      let ownsSlot = false;

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始图鉴升星: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        for (const heroId of heroIds) {
          if (shouldStop.value || rateAborted) break;

          // 每个英雄最多尝试 10 次图鉴升星：成功继续下一级，业务性拒绝则换下一个
          for (let i = 1; i <= 10; i++) {
            if (shouldStop.value) break;

            try {
              await sendStarCmdWithRetry(
                tokenId,
                "book_upgrade",
                { heroId },
                `${token.name} 英雄ID:${heroId}`,
              );
              stats.heroIds.add(heroId);
              stats.successes++;
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 英雄ID:${heroId} 图鉴升星成功 (第${i}次)`,
                type: "success",
              });
            } catch (err) {
              const stop = describeStarStop(err);
              if (stop.kind === "rate") {
                rateAborted = true;
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 触发限频（操作太快），停止本账号剩余武将，切换到下一个账号`,
                  type: "warning",
                });
              } else if (!stop.expected) {
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 英雄ID:${heroId} 图鉴升星异常（${stop.reason}）`,
                  type: "warning",
                });
              }
              break;
            }
          }
        }

        tokenStatus.value[tokenId] = rateAborted ? "pending" : "completed";
        const gainedHeroes = stats.heroIds.size - heroesBefore;
        const gainedSuccesses = stats.successes - successesBefore;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: rateAborted
            ? `${token.name} === 图鉴升星因限频提前结束：本次成功升星 ${gainedSuccesses} 次（涉及 ${gainedHeroes} 个英雄），本账号累计 ${stats.successes} 次（${stats.heroIds.size} 个英雄） ===`
            : `${token.name} === 图鉴升星完成：成功升星 ${stats.successes} 次（涉及 ${stats.heroIds.size} 个英雄） ===`,
          type: rateAborted
            ? "warning"
            : stats.successes > 0
              ? "success"
              : "warning",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `图鉴升星失败: ${error.message}`,
          type: "error",
        });
      } finally {
        if (ownsSlot) {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot();
          }
        }
      }

      return rateAborted;
    };

    await runAccountsSerial(runAccount);

    isRunning.value = false;
    currentRunningTokenId.value = null;

    let totalHeroes = 0;
    let totalSuccesses = 0;
    for (const stats of accountStats.values()) {
      totalHeroes += stats.heroIds.size;
      totalSuccesses += stats.successes;
    }
    message.success(
      `批量图鉴升星结束：成功升星 ${totalSuccesses} 次（涉及 ${totalHeroes} 个英雄）`,
    );
  };

  /**
   * 批量领取图鉴奖励
   *
   * 同样走账号串行 + 全局闸门 + 限频补跑；统计每次成功领取次数。
   */
  const batchClaimStarRewards = async () => {
    if (selectedTokens.value.length === 0) return;
    if (isRunning.value) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    /** 每个账号累计：成功领取奖励次数 */
    const accountStats = new Map();
    const getStats = (tokenId) => {
      let stats = accountStats.get(tokenId);
      if (!stats) {
        stats = { successes: 0 };
        accountStats.set(tokenId, stats);
      }
      return stats;
    };

    const runAccount = async (tokenId) => {
      if (shouldStop.value) return false;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      const stats = getStats(tokenId);
      const successesBefore = stats.successes;
      let rateAborted = false;
      let ownsSlot = false;

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始领取图鉴奖励: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        for (let i = 1; i <= 10; i++) {
          if (shouldStop.value || rateAborted) break;

          try {
            await sendStarCmdWithRetry(
              tokenId,
              "book_claimpointreward",
              {},
              `${token.name} 领取图鉴奖励`,
            );
            stats.successes++;
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 领取图鉴奖励成功`,
              type: "success",
            });
          } catch (err) {
            const stop = describeStarStop(err);
            if (stop.kind === "rate") {
              rateAborted = true;
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 触发限频（操作太快），停止本账号剩余领取，切换到下一个账号`,
                type: "warning",
              });
            } else if (!stop.expected) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 领取图鉴奖励异常（${stop.reason}）`,
                type: "warning",
              });
            }
            // 领取失败（奖励已领完/限频/异常）停止本账号领取
            break;
          }
        }

        tokenStatus.value[tokenId] = rateAborted ? "pending" : "completed";
        const gained = stats.successes - successesBefore;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: rateAborted
            ? `${token.name} === 领取图鉴奖励因限频提前结束：本次成功领取 ${gained} 次，本账号累计 ${stats.successes} 次 ===`
            : `${token.name} === 领取图鉴奖励完成：成功领取 ${stats.successes} 次 ===`,
          type: rateAborted
            ? "warning"
            : stats.successes > 0
              ? "success"
              : "warning",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `领取图鉴奖励失败: ${error.message}`,
          type: "error",
        });
      } finally {
        if (ownsSlot) {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot();
          }
        }
      }

      return rateAborted;
    };

    await runAccountsSerial(runAccount);

    isRunning.value = false;
    currentRunningTokenId.value = null;

    let totalSuccesses = 0;
    for (const stats of accountStats.values()) {
      totalSuccesses += stats.successes;
    }
    message.success(`批量领取图鉴奖励结束：成功领取 ${totalSuccesses} 次`);
  };

  /**
   * 领取宝箱积分
   */
  const batchClaimBoxPointReward = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始领取宝箱积分: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        await tokenStore.sendMessageWithPromise(
          tokenId,
          "item_batchclaimboxpointreward",
          {},
          5000,
        );
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 宝箱积分领取成功`,
          type: "success",
        });

        await tokenStore.sendMessage(tokenId, "role_getroleinfo");
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 领取完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `领取失败: ${error.message}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量领取宝箱积分结束");
  };

  /**
   * 批量领取蟠桃园任务
   */
  const batchClaimPeachTasks = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始领取蟠桃园任务奖励: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        const res = await tokenStore.sendMessageWithPromise(
          tokenId,
          "legion_getpayloadtask",
          {},
          5000,
        );

        const payloadTask = res?.payloadTask || res?.data?.payloadTask;

        if (payloadTask && payloadTask.taskMap) {
          const taskMap = payloadTask.taskMap;
          const tasks = [];
          Object.values(taskMap).forEach((item) => {
            const availableTasks = PEACH_TASKS.filter(
              (t) =>
                t.type === item.typ &&
                item.progress >= t.target &&
                item.claimedProgress < t.target,
            );
            tasks.push(...availableTasks);
          });

          let claimedCount = 0;

          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 获取到 ${tasks.length} 个任务奖励`,
            type: "info",
          });

          for (const task of tasks) {
            if (shouldStop.value) break;
            // status not reliable or not present, try claim all
            try {
              const claimRes = await tokenStore.sendMessageWithPromise(
                tokenId,
                "legion_claimpayloadtask",
                { taskId: task.id },
                5000,
              );
              const ok = claimRes && claimRes.payloadTask;
              if (ok) {
                claimedCount++;
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 领取${task.desc}任务奖励成功`,
                  type: "success",
                });
              }
            } catch (err) {
              // ignore
            }
            await new Promise((r) => setTimeout(r, delayConfig.action));
          }

          // Check and claim point rewards (Moved out of loop to ensure execution)
          // 进度奖励档位为 5/10/15/20/25/30/35（俱乐部/个人最高均为 35 档）。
          // 服务端每次领取可能只推进一档，因此这里循环领取直到积分领完；
          // 每次领取前重新拉取 progressMap，避免使用过期进度。
          try {
            const MAX_PROGRESS_TIER = 35;
            const claimGroupProgress = async (group, label) => {
              let lastClaimed = -1;
              // 最多尝试若干轮，防止服务端异常时死循环
              for (let i = 0; i < 10; i++) {
                const progressMapres = await tokenStore.sendMessageWithPromise(
                  tokenId,
                  "legion_getpayloadtask",
                  {},
                  5000,
                );
                const payloadTask =
                  progressMapres?.payloadTask ||
                  progressMapres?.data?.payloadTask;
                if (!payloadTask) return;

                const point =
                  (group === 1
                    ? payloadTask.legionPoint
                    : payloadTask.selfPoint) || 0;
                const progressMap = payloadTask.progressMap || {};
                const claimed = Number(
                  progressMap[group] ?? progressMap[String(group)] ?? 0,
                );

                // 积分已全部领取，或已达最高 35 档
                if (point <= claimed || claimed >= MAX_PROGRESS_TIER) return;
                // 上一次领取后服务端进度没有推进，避免重复请求
                if (claimed === lastClaimed) return;
                lastClaimed = claimed;

                try {
                  await tokenStore.sendMessageWithPromise(
                    tokenId,
                    "legion_claimpayloadtaskprogress",
                    { taskGroup: group },
                    5000,
                  );
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 领取${label}任务奖励 (当前积分: ${point}, 已领取进度: ${claimed})`,
                    type: "success",
                  });
                  await new Promise((r) => setTimeout(r, 1000));
                } catch (e) {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 领取${label}任务奖励失败: ${e.message}`,
                    type: "error",
                  });
                  return;
                }
              }
            };

            // 俱乐部任务进度奖励 (taskGroup: 1)，最高 35 档
            await claimGroupProgress(1, "俱乐部");
            // 个人任务进度奖励 (taskGroup: 2)，最高 35 档
            await claimGroupProgress(2, "个人");
          } catch (err) {
            console.error("领取蟠桃园积分奖励异常:", err);
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 领取积分奖励异常: ${err.message}`,
              type: "error",
            });
          }

          if (claimedCount === 0) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 没有可领取的任务奖励`,
              type: "info",
            });
          }
        } else {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 未获取到任务奖励列表`,
            type: "warning",
          });
        }

        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 领取蟠桃园任务奖励完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 领取蟠桃园任务奖励失败: ${error.message}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量领取蟠桃园任务奖励结束");
  };

  /**
   * 一键灯神扫荡
   */
  const batchGenieSweep = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始灯神扫荡: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        // 获取最新角色信息
        const roleInfoRes = await tokenStore.sendMessageWithPromise(
          tokenId,
          "role_getroleinfo",
          {},
          5000,
        );

        // 解析灯神进度和扫荡券
        const role = roleInfoRes?.role || roleInfoRes?.data?.role || {};
        const genieData = role.genie || {};
        // 扫荡券 ID 1021
        const sweepTicketCount = role.items?.[1021]?.quantity || 0;

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 当前扫荡券数量: ${sweepTicketCount}`,
          type: "info",
        });

        if (sweepTicketCount <= 0) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 扫荡券不足，停止扫荡`,
            type: "warning",
          });
          tokenStatus.value[tokenId] = "completed";
          return;
        }

        // 计算最高层数
        // 1-4: 魏蜀吴群 (0-16 -> 1-17层)
        // 5: 深海 (0-9 -> 1-10层)
        let maxLayer = -1;
        let bestGenieId = -1;

        // 检查魏蜀吴群 (1-4)
        for (let i = 1; i <= 4; i++) {
          if (genieData[i] !== undefined) {
            // 数据值 0 代表 1 层? 用户说 0-16 代表 1-17 层
            // 假设 genieData[i] 是已通过的层数索引
            const currentLayer = genieData[i] + 1;
            if (currentLayer > maxLayer) {
              maxLayer = currentLayer;
              bestGenieId = i;
            }
          }
        }

        if (bestGenieId === -1) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 未找到可扫荡的灯神关卡`,
            type: "warning",
          });
          tokenStatus.value[tokenId] = "completed";
          return;
        }

        const genieNames = {
          1: "魏国",
          2: "蜀国",
          3: "吴国",
          4: "群雄",
          5: "深海",
        };
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 扫荡: ${genieNames[bestGenieId]}灯神 (第${maxLayer}层)`,
          type: "info",
        });

        // 开始扫荡
        let remainingTickets = sweepTicketCount;

        while (remainingTickets > 0 && !shouldStop.value) {
          const sweepCnt = Math.min(remainingTickets, 20);

          try {
            const res = await tokenStore.sendMessageWithPromise(
              tokenId,
              "genie_sweep",
              {
                genieId: bestGenieId,
                sweepCnt,
              },
              5000,
            );

            const ok = res && (res.role || res.role.items);

            if (ok) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 扫荡成功 ${sweepCnt} 次`,
                type: "success",
              });
              remainingTickets = res.role.items?.[1021]?.quantity || 0;
            } else {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 扫荡失败: ${res.hint || "未知错误"}`,
                type: "error",
              });
              break; // 失败则停止
            }
          } catch (err) {
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 扫荡请求异常: ${err.message}`,
              type: "error",
            });
            break;
          }

          if (remainingTickets > 0) {
            await new Promise((r) => setTimeout(r, delayConfig.action));
          }
        }

        // 刷新信息
        await tokenStore.sendMessage(tokenId, "role_getroleinfo");
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 灯神扫荡完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `灯神扫荡失败: ${error.message}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("一键灯神扫荡结束");
  };

  const batchOpenBox = async (isScheduledTask = false) => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    const boxType = isScheduledTask
      ? batchSettings.defaultBoxType
      : helperSettings.boxType;
    // 木质宝箱 100 个一档，其余宝箱 30 个一档
    const boxStep =
      Number(boxType) === 2001 ? WOODEN_BOX_BATCH_SIZE : BOX_BATCH_SIZE;
    const totalCount = isScheduledTask
      ? batchSettings.boxCount
      : (helperSettings.boxCount ?? helperSettings.count);
    const batches = Math.floor(totalCount / boxStep);
    const remainder = totalCount % boxStep;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      /** 是否真正占用连接槽位（由 ensureConnection 回调告知），决定 finally 里是否归还 */
      let ownsSlot = false;

      /**
       * 发送一条开箱相关命令，遇到限频（400312/400340/200400 操作太快）时退避重试；
       * 非限频错误（如 400010 物品不足）立即抛出。
       */
      const sendOpenBoxCmd = async (cmd, params) => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await tokenStore.sendMessageWithPromise(
              tokenId,
              cmd,
              params,
              5000,
            );
          } catch (error) {
            if (
              attempt >= BOX_RATE_MAX_RETRY ||
              !isRateLimitError(error)
            ) {
              throw error;
            }
            const waitMs = BOX_RATE_RETRY_DELAY_MS * (attempt + 1);
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 开箱触发限频（${error.message}），${(waitMs / 1000).toFixed(1)}s 后重试 (${attempt + 1}/${BOX_RATE_MAX_RETRY})`,
              type: "warning",
            });
            await new Promise((r) => setTimeout(r, waitMs));
          }
        }
      };

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始批量开箱: ${token.name} ===`,
          type: "info",
        });
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 宝箱类型: ${boxNames[boxType]}, 数量: ${totalCount}`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        for (let i = 0; i < batches && !shouldStop.value; i++) {
          await sendOpenBoxCmd("item_openbox", {
            itemId: boxType,
            number: boxStep,
          });
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 开箱进度: ${(i + 1) * boxStep}/${totalCount}`,
            type: "info",
          });
          await new Promise((r) =>
            setTimeout(
              r,
              Math.max(delayConfig.action || 0, BOX_ACTION_DELAY_MS),
            ),
          );
        }

        if (remainder > 0 && !shouldStop.value) {
          await sendOpenBoxCmd("item_openbox", {
            itemId: boxType,
            number: remainder,
          });
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 开箱进度: ${totalCount}/${totalCount}`,
            type: "info",
          });
        }
        await sendOpenBoxCmd("item_batchclaimboxpointreward", {});
        await new Promise((r) =>
          setTimeout(
            r,
            Math.max(delayConfig.action || 0, BOX_ACTION_DELAY_MS),
          ),
        );
        await tokenStore.sendMessage(tokenId, "role_getroleinfo");
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== ${token.name} 开箱完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `开箱失败: ${error.message}`,
          type: "error",
        });
      } finally {
        // 只有真正占用过连接槽位才关闭连接并归还，避免把别的任务槽位减掉
        if (ownsSlot) {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot();
          }
        }
        addLog({
          time: new Date().toLocaleTimeString(),
          message: ownsSlot
            ? `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`
            : `${token.name} 复用已有连接，未占用新槽位  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量开箱结束");
  };

  /**
   * 批量钓鱼
   */
  const batchFish = async (isScheduledTask = false) => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    const fishType = isScheduledTask
      ? batchSettings.defaultFishType
      : helperSettings.fishType;
    const totalCount = isScheduledTask
      ? batchSettings.fishCount
      : helperSettings.count;
    Math.floor(totalCount / 10);

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始批量钓鱼: ${token.name} ===`,
          type: "info",
        });

        await ensureConnection(tokenId);

        // 检查鱼竿数量
        let role = tokenStore.gameData?.roleInfo?.role;
        if (!role) {
          try {
            const roleInfo = await tokenStore.sendGetRoleInfo(tokenId);
            role = roleInfo?.role;
          } catch {}
        }
        // 普通鱼竿: 1011, 黄金鱼竿: 1012
        const rodId = fishType === 1 ? 1011 : 1012;
        const rodCount = role?.items?.[rodId]?.quantity || 0;

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 鱼竿类型: ${fishNames[fishType]}, 目标数量: ${totalCount}, 当前库存: ${rodCount}`,
          type: "info",
        });

        let availableCount = totalCount;
        if (rodCount < totalCount) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 库存不足 (${rodCount} < ${totalCount})，将仅消耗现有库存`,
            type: "warning",
          });
          availableCount = rodCount;
        }

        if (availableCount <= 0) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 没有可用的鱼竿，停止任务`,
            type: "warning",
          });
          tokenStatus.value[tokenId] = "completed";
          return;
        }

        const batches = Math.floor(availableCount / 10);
        const remainder = availableCount % 10;

        for (let i = 0; i < batches && !shouldStop.value; i++) {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "artifact_lottery",
            { type: fishType, lotteryNumber: 10, newFree: true },
            5000,
          );
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 钓鱼进度: ${(i + 1) * 10}/${availableCount}`,
            type: "info",
          });

          // 每5轮（50次）后，重新校验鱼竿数量
          if ((i + 1) % 5 === 0 && i < batches - 1) {
            try {
              const roleRes = await tokenStore.sendMessageWithPromise(
                tokenId,
                "role_getroleinfo",
                {},
                5000,
              );
              const currentRole = roleRes?.role || roleRes?.data?.role;
              if (currentRole) {
                const currentRodCount =
                  currentRole.items?.[rodId]?.quantity || 0;

                // 剩余需要的次数 (不包括当前这轮，因为i已经执行完了，所以剩余次数是 (batches - 1 - i) * 10 + remainder)
                // 但实际上我们只需要知道下一轮是否有足够的鱼竿
                // 如果当前库存少于10，说明下一轮可能不够，或者整个任务不够
                // 重新计算 availableCount 可能会比较复杂，因为循环是基于 batches

                if (currentRodCount < 10) {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 同步后发现鱼竿不足 (${currentRodCount} < 10)，停止后续批量任务`,
                    type: "warning",
                  });
                  // 强制停止
                  break;
                }
              }
            } catch (e) {
              // ignore
            }
          }

          await new Promise((r) => setTimeout(r, delayConfig.action));
        }

        if (remainder > 0 && !shouldStop.value) {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "artifact_lottery",
            { type: fishType, lotteryNumber: remainder, newFree: true },
            5000,
          );
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 钓鱼进度: ${availableCount}/${availableCount}`,
            type: "info",
          });
        }
        // 自动领取鱼竿累计奖励
        try {
          const roleRes = await tokenStore.sendMessageWithPromise(
            tokenId,
            "role_getroleinfo",
            {},
            5000,
          );
          const currentRole = roleRes?.role || roleRes?.data?.role;
          if (currentRole) {
            const points = currentRole.statistics?.["artifact:point"] || 0;
            const exchangeCount = Math.floor(points / 20);

            if (exchangeCount > 0) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 检测到鱼竿累计使用 ${points}，开始领取 ${exchangeCount} 次累计奖励`,
                type: "info",
              });

              for (let k = 0; k < exchangeCount && !shouldStop.value; k++) {
                try {
                  await tokenStore.sendMessageWithPromise(
                    tokenId,
                    "artifact_exchange",
                    {},
                    3000,
                  );
                  // 稍微延迟，避免请求过快
                  await new Promise((r) => setTimeout(r, 500));
                } catch (err) {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 领取累计奖励失败 (第${k + 1}次): ${err.message}`,
                    type: "warning",
                  });
                  break; // 如果出错可能是不满足条件，停止领取
                }
              }
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 累计奖励领取结束`,
                type: "success",
              });
            }
          }
        } catch (e) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 检查累计奖励失败: ${e.message}`,
            type: "warning",
          });
        }

        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 钓鱼完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `钓鱼失败: ${error.message}`,
          type: "error",
        });
      } finally {
        tokenStore.closeWebSocketConnection(tokenId);
        releaseConnectionSlot();
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量钓鱼结束");
  };

  /**
   * 批量招募
   */
  const batchRecruit = async (isScheduledTask = false) => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    const totalCount = isScheduledTask
      ? batchSettings.recruitCount
      : (helperSettings.recruitCount ?? helperSettings.count);
    const batches = Math.floor(totalCount / RECRUIT_BATCH_SIZE);
    const remainder = totalCount % RECRUIT_BATCH_SIZE;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);

      /** 是否真正占用连接槽位（由 ensureConnection 回调告知），决定 finally 里是否归还 */
      let ownsSlot = false;

      /**
       * 发送一次招募，遇到限频（400312/400340/200400 操作太快）时退避重试；
       * 非限频错误（如 400010 物品不足）立即抛出。
       */
      const sendRecruit = async (amount) => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await tokenStore.sendMessageWithPromise(
              tokenId,
              "hero_recruit",
              { recruitType: 1, recruitNumber: amount },
              5000,
            );
          } catch (error) {
            if (
              attempt >= RECRUIT_RATE_MAX_RETRY ||
              !isRateLimitError(error)
            ) {
              throw error;
            }
            const waitMs = RECRUIT_RATE_RETRY_DELAY_MS * (attempt + 1);
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 招募触发限频（${error.message}），${(waitMs / 1000).toFixed(1)}s 后重试 (${attempt + 1}/${RECRUIT_RATE_MAX_RETRY})`,
              type: "warning",
            });
            await new Promise((r) => setTimeout(r, waitMs));
          }
        }
      };

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始批量招募: ${token.name} ===`,
          type: "info",
        });
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 招募数量: ${totalCount}`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        for (let i = 0; i < batches && !shouldStop.value; i++) {
          await sendRecruit(RECRUIT_BATCH_SIZE);
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `招募进度: ${(i + 1) * RECRUIT_BATCH_SIZE}/${totalCount}`,
            type: "info",
          });
          await new Promise((r) =>
            setTimeout(
              r,
              Math.max(delayConfig.action || 0, RECRUIT_ACTION_DELAY_MS),
            ),
          );
        }

        if (remainder > 0 && !shouldStop.value) {
          await sendRecruit(remainder);
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `招募进度: ${totalCount}/${totalCount}`,
            type: "info",
          });
        }

        await tokenStore.sendMessage(tokenId, "role_getroleinfo");
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== ${token.name} 招募完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `招募失败: ${error.message}`,
          type: "error",
        });
      } finally {
        // 只有真正占用过连接槽位才关闭连接并归还，避免把别的任务槽位减掉
        if (ownsSlot) {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot();
          }
        }
        addLog({
          time: new Date().toLocaleTimeString(),
          message: ownsSlot
            ? `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`
            : `${token.name} 复用已有连接，未占用新槽位  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量招募结束");
  };

  const batchOpenBoxByPoints = async (isScheduledTask = false) => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    const targetPoints = isScheduledTask
      ? batchSettings.targetBoxPoints
      : helperSettings.targetPoints;

    const boxPriority = [
      { id: 2001, name: "木质宝箱", points: 1, reserve: 200 },
      { id: 2002, name: "青铜宝箱", points: 10, reserve: 0 },
      { id: 2003, name: "黄金宝箱", points: 20, reserve: 0 },
      { id: 2004, name: "铂金宝箱", points: 50, reserve: 0 },
    ];

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);

      /** 是否真正占用连接槽位（由 ensureConnection 回调告知），决定 finally 里是否归还 */
      let ownsSlot = false;

      /** 发送一条开箱相关命令，限频（400312/400340/200400）时退避重试，其它错误立即抛出 */
      const sendOpenBoxCmd = async (cmd, params) => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await tokenStore.sendMessageWithPromise(
              tokenId,
              cmd,
              params,
              5000,
            );
          } catch (error) {
            if (attempt >= BOX_RATE_MAX_RETRY || !isRateLimitError(error)) {
              throw error;
            }
            const waitMs = BOX_RATE_RETRY_DELAY_MS * (attempt + 1);
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 按积分开箱触发限频（${error.message}），${(waitMs / 1000).toFixed(1)}s 后重试 (${attempt + 1}/${BOX_RATE_MAX_RETRY})`,
              type: "warning",
            });
            await new Promise((r) => setTimeout(r, waitMs));
          }
        }
      };

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始按积分开箱: ${token.name} ===`,
          type: "info",
        });
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 目标积分: ${targetPoints}`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        const roleInfoRes = await sendOpenBoxCmd("role_getroleinfo", {});
        const role = roleInfoRes?.role || roleInfoRes?.data?.role || {};
        const items = role.items || {};

        const boxInventory = {};
        let totalAvailablePoints = 0;

        for (const box of boxPriority) {
          const count = items[box.id]?.quantity || 0;
          boxInventory[box.id] = count;
          totalAvailablePoints += count * box.points;
        }

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 箱子库存: 木质=${boxInventory[2001]}, 青铜=${boxInventory[2002]}, 黄金=${boxInventory[2003]}, 铂金=${boxInventory[2004]}`,
          type: "info",
        });
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 可获得总积分: ${totalAvailablePoints}`,
          type: "info",
        });

        if (totalAvailablePoints < targetPoints) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 积分不足! 需要 ${targetPoints}, 可获得 ${totalAvailablePoints}`,
            type: "error",
          });
          tokenStatus.value[tokenId] = "failed";
          return;
        }

        const boxToOpen = {};
        let remainingPoints = targetPoints;

        const woodenAvailable = boxInventory[2001] - 200;
        if (woodenAvailable >= WOODEN_BOX_BATCH_SIZE) {
          const woodenPoints = woodenAvailable * 1;
          const pointsNeeded = Math.min(woodenPoints, remainingPoints);
          let woodenToOpen = Math.min(pointsNeeded, woodenAvailable);
          woodenToOpen =
            Math.floor(woodenToOpen / WOODEN_BOX_BATCH_SIZE) *
            WOODEN_BOX_BATCH_SIZE;
          if (
            woodenToOpen === 0 &&
            woodenAvailable >= WOODEN_BOX_BATCH_SIZE &&
            pointsNeeded > 0
          ) {
            woodenToOpen = WOODEN_BOX_BATCH_SIZE;
          }

          if (woodenToOpen >= WOODEN_BOX_BATCH_SIZE) {
            boxToOpen[2001] = woodenToOpen;
            remainingPoints -= woodenToOpen * 1;
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 计划开 木质宝箱: ${woodenToOpen} 个 (积分: ${woodenToOpen})`,
              type: "info",
            });
          }
        }

        if (remainingPoints > 0) {
          const bronzeAvailable =
            Math.floor(boxInventory[2002] / BOX_BATCH_SIZE) * BOX_BATCH_SIZE;
          const goldAvailable =
            Math.floor(boxInventory[2003] / BOX_BATCH_SIZE) * BOX_BATCH_SIZE;
          const platinumAvailable =
            Math.floor(boxInventory[2004] / BOX_BATCH_SIZE) * BOX_BATCH_SIZE;
          // 木质补差同样要保留 200 个底仓，且每档为 100 的整数倍
          const woodenReserveAvailable = Math.max(0, woodenAvailable);

          let bestResult = null;
          let minWaste = Infinity;

          for (
            let bronze = 0;
            bronze <= bronzeAvailable;
            bronze += BOX_BATCH_SIZE
          ) {
            const bronzePoints = bronze * 10;
            if (bronzePoints > remainingPoints) break;

            for (
              let gold = 0;
              gold <= goldAvailable;
              gold += BOX_BATCH_SIZE
            ) {
              const goldPoints = gold * 20;
              if (bronzePoints + goldPoints > remainingPoints) break;

              const afterBronzeGold =
                remainingPoints - bronzePoints - goldPoints;

              for (
                let platinum = 0;
                platinum <= platinumAvailable;
                platinum += BOX_BATCH_SIZE
              ) {
                const platinumPoints = platinum * 50;
                if (platinumPoints > afterBronzeGold) break;

                const afterPlatinum = afterBronzeGold - platinumPoints;

                let wooden = 0;
                if (afterPlatinum > 0) {
                  wooden =
                    Math.ceil(afterPlatinum / WOODEN_BOX_BATCH_SIZE) *
                    WOODEN_BOX_BATCH_SIZE;
                  if (wooden > woodenReserveAvailable || wooden > 100) continue;
                }

                const totalPoints =
                  bronzePoints + goldPoints + platinumPoints + wooden;
                const waste = totalPoints - targetPoints;

                if (waste >= 0 && waste < minWaste) {
                  minWaste = waste;
                  bestResult = { bronze, gold, platinum, wooden, totalPoints };
                  if (waste === 0) break;
                }
              }
              if (minWaste === 0) break;
            }
            if (minWaste === 0) break;
          }

          if (bestResult) {
            if (bestResult.bronze > 0) {
              boxToOpen[2002] = bestResult.bronze;
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 计划开 青铜宝箱: ${bestResult.bronze} 个 (积分: ${bestResult.bronze * 10})`,
                type: "info",
              });
            }
            if (bestResult.gold > 0) {
              boxToOpen[2003] = bestResult.gold;
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 计划开 黄金宝箱: ${bestResult.gold} 个 (积分: ${bestResult.gold * 20})`,
                type: "info",
              });
            }
            if (bestResult.platinum > 0) {
              boxToOpen[2004] = bestResult.platinum;
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 计划开 铂金宝箱: ${bestResult.platinum} 个 (积分: ${bestResult.platinum * 50})`,
                type: "info",
              });
            }
            if (bestResult.wooden > 0) {
              boxToOpen[2001] = (boxToOpen[2001] || 0) + bestResult.wooden;
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 计划开 木质宝箱: ${bestResult.wooden} 个 (积分: ${bestResult.wooden})`,
                type: "info",
              });
            }
            remainingPoints = 0;
          }
        }

        for (const box of boxPriority) {
          if (shouldStop.value) break;

          const count = boxToOpen[box.id] || 0;
          if (count <= 0) continue;

          // 木质宝箱 100 个一档，其余宝箱 30 个一档
          const step =
            Number(box.id) === 2001 ? WOODEN_BOX_BATCH_SIZE : BOX_BATCH_SIZE;
          const batches = Math.floor(count / step);
          const remainder = count % step;

          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 开始开 ${box.name}: ${count} 个`,
            type: "info",
          });

          for (let i = 0; i < batches && !shouldStop.value; i++) {
            await sendOpenBoxCmd("item_openbox", {
              itemId: box.id,
              number: step,
            });
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} ${box.name} 开箱进度: ${(i + 1) * step}/${count}`,
              type: "info",
            });
            await new Promise((r) =>
              setTimeout(
                r,
                Math.max(delayConfig.action || 0, BOX_ACTION_DELAY_MS),
              ),
            );
          }

          if (remainder > 0 && !shouldStop.value) {
            await sendOpenBoxCmd("item_openbox", {
              itemId: box.id,
              number: remainder,
            });
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} ${box.name} 开箱进度: ${count}/${count}`,
              type: "info",
            });
          }
        }

        await tokenStore.sendMessage(tokenId, "role_getroleinfo");
        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== ${token.name} 按积分开箱完成 ===`,
          type: "success",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `按积分开箱失败: ${error.message}`,
          type: "error",
        });
      } finally {
        // 只有真正占用过连接槽位才关闭连接并归还，避免把别的任务槽位减掉
        if (ownsSlot) {
          try {
            tokenStore.closeWebSocketConnection(tokenId);
          } finally {
            releaseConnectionSlot();
          }
        }
        addLog({
          time: new Date().toLocaleTimeString(),
          message: ownsSlot
            ? `${token.name} 连接已关闭  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`
            : `${token.name} 复用已有连接，未占用新槽位  (队列: ${connectionQueue.active}/${batchSettings.maxActive})`,
          type: "info",
        });
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("按积分开箱结束");
  };

  return {
    batchOpenBox,
    batchOpenBoxByPoints,
    batchClaimBoxPointReward,
    batchFish,
    batchRecruit,
    batchHeroUpgrade,
    batchArtifactUpgrade,
    batchBookUpgrade,
    batchClaimStarRewards,
    batchClaimPeachTasks,
    batchGenieSweep,
    batchRedeemCodes,
  };
}
