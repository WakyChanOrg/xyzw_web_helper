import { HERO_DICT } from "@/utils/HeroList";
import { PEACH_TASKS } from "@/utils/PeachTaskIds";
import { runStarAction, starEstMs } from "@/utils/starRateLimit";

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

  /**
   * 武将满星星级。实测（8181 号 107 吕布）star=30 即满星，服务端对满星武将的升星请求
   * 一律回 20002「参数缺失或武将状态不符合条件」，所以拉 role 时直接按这个阈值滤掉，
   * 连请求都不发——既省一次必然失败的请求，也不再刷「升星异常」的红字。
   */
  const HERO_MAX_STAR = 30;

  /**
   * 升星类请求的节奏**全部**由 `utils/starRateLimit.js` 的跨账号闸门负责，循环里不再
   * 额外 sleep。历史坑：闸门 800ms + 本账号 300ms 两次等待是叠加的，单账号一轮 60 多个
   * 武将白白多花约 20 秒，且业务性失败还会把自适应间隔锁死在 800ms。
   * UI 里的「操作延迟」没有丢，它作为 `minGap` 传给闸门，成为全局间隔的下限。
   */

  /**
   * 限频类错误码：400340 实测为限频（参考 PeachInfoV2 的 RATE_LIMIT_CODE），
   * 400312 / 200400 同样是「操作太快」，都属于「等一会儿再来」而非业务失败。
   */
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
   * 把升星类错误翻译成人话。
   *
   * 400010 / 400000 / 400160 属于**正常终止**：碎片或本体不够、已满星，
   * 升星到这一步本来就该停，不是代码故障；只有剩下的未知码才算真异常。
   *
   * `kind` 用来区分「为什么停」，供调用方决定要不要提示：
   *   material=材料不足 / full=已满星 / state=该武将状态不接受升星 / rate=限频 / unknown=其它
   *
   * @param {Error} error 捕获到的错误
   * @returns {{ reason: string, expected: boolean, kind: string }}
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
    // 600010 出现在图鉴模块：空参数报 20002（缺字段），带 heroId 后报 600010，
    // 说明字段被接受、是「图鉴条件不满足」，按正常跳过处理
    if (msg.includes("600010"))
      return { reason: "图鉴材料/点数不足", expected: true, kind: "material" };
    /**
     * 600020 出现在「领取图鉴奖励」：与 600010 同属图鉴模块的业务码，出现在领奖被拒时，
     * 语义按「这一档没有可领的奖励」处理（客户端已把点数能领的都领完了）。
     * 归入正常跳过，不再当「未知错误」刷红字；若某账号一次都没领到，完成行会带上这个原因，
     * 便于区分「真的没奖励」和「接口变了」。
     */
    if (msg.includes("600020"))
      return { reason: "图鉴暂无可领取的奖励", expected: true, kind: "empty" };
    // 注意 200020 是另一个码，必须先排除，否则会被下面的 20002 误吞
    if (msg.includes("200020"))
      return { reason: msg, expected: false, kind: "unknown" };
    /**
     * 20002 = 「参数缺失或武将状态不符合条件」。
     *
     * 判据：同一批请求里其它武将能正常升星（或报 400010 碎片不足），说明 `{heroId}` 这个
     * 参数是对的；只有个别武将报 20002，就是**该武将当前状态不接受升星**（典型如星级/进阶
     * 已顶格、或已进入觉醒分支），不是代码故障。实测例：8181 号 107(吕布) star=30、
     * level=6000、order=19 全满，报 20002，而其它武将正常。
     * 因此归入「正常跳过」，不再当异常刷警告——但调用方会统计数量，全部被拒时单独告警。
     */
    if (msg.includes("20002"))
      return { reason: "该武将状态不支持升星", expected: true, kind: "state" };
    if (isRateLimitError(error))
      return { reason: "重试后仍被限频", expected: false, kind: "rate" };
    return { reason: msg, expected: false, kind: "unknown" };
  };

  /**
   * 发送升星类命令。
   *
   * 限频退避交给 `utils/starRateLimit.js` 的**跨账号全局闸门**：所有账号的升星请求排在
   * 同一条串行链上，间隔按服务端反馈自适应。原先这里只有「本账号 sleep + 被打回后
   * 2s/4s/6s 硬退避」——多账号并行时全局速率仍随账号数线性放大，后面的账号一上来
   * 就被限流，正是「勾多个账号时部分账号实际没执行」的来源。
   *
   * @param {string} tokenId 账号连接
   * @param {string} cmd 协议命令
   * @param {object} params 命令参数
   * @param {string} label 日志前缀（如「角色名 武将ID:314」）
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
        // 把 UI 里的「操作延迟」并进闸门，作为全局间隔的下限：
        // 保留用户可调的节奏，同时避免「全局 800ms + 本账号 300ms」两次等待叠加。
        minGap: delayConfig.action || 0,
        // 只在排到较长冷却时才提示，避免每个请求刷一行日志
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
   * 从失败响应体里挑出「数字型」字段，用来还原服务端说的「差多少 / 有多少」。
   * `_handlePromiseResponse` 现在会把失败响应体挂在 `error.payload` 上（以前直接丢弃）。
   * @param {Error} error 捕获到的异常
   * @returns {string} 形如 `need=3 have=1` 的摘要；无可用字段时返回空串
   */
  const payloadHint = (error) => {
    const p = error?.payload;
    if (!p || typeof p !== "object" || Array.isArray(p)) return "";
    const parts = [];
    for (const [k, v] of Object.entries(p)) {
      if (typeof v !== "number") continue;
      parts.push(`${k}=${v}`);
      if (parts.length >= 6) break;
    }
    return parts.join(" ");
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
   */
  const batchHeroUpgrade = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    // 每个账号本次的真实战果，用于结束时给出与执行情况一致的提示
    const summary = { upgraded: 0, idleAccounts: 0, failedAccounts: 0 };

    const runAccount = async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      const tokenName = token?.name || tokenId;
      let upgraded = 0;
      let blocked = 0;
      // 因「武将状态不支持升星」(20002) 被服务端挡下的个数，用于全部被拒时的诊断
      let stateSkips = 0;
      // 只有本次任务真正占用了连接槽位才允许归还，否则会把别的账号的配额“透掉”
      let ownsSlot = false;

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始英雄升星: ${tokenName} ===`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        /**
         * 只用「账号已拥有且未满星」的英雄做目标：
         * - 未拥有的英雄发升星必定被拒，白跑请求还会触发「操作太快」限流；
         * - 星级已顶格（star >= HERO_MAX_STAR，实测满星为 30）的武将再发必被 20002 拒绝，
         *   干脆不发，省掉每个满星武将一次白请求。
         * 拉取失败时退回完整字典，保证功能仍可执行（此时满星保护失效，靠 20002 静默跳过兜底）。
         */
        let targets = heroIds;
        let heroStates = {};
        let maxedCount = 0;
        try {
          const roleRes = await tokenStore.sendMessageWithPromise(
            tokenId,
            "role_getroleinfo",
            {},
            15000,
          );
          const role = getResponseRole(roleRes);
          heroStates = role?.heroes || {};
          const owned = Object.keys(heroStates)
            .map(Number)
            .filter((id) => Number.isFinite(id) && id > 0);
          if (owned.length > 0) {
            const upgradable = owned.filter((id) => {
              const h = heroStates[id] ?? heroStates[String(id)];
              const star = Number(h?.star);
              return !(Number.isFinite(star) && star >= HERO_MAX_STAR);
            });
            maxedCount = owned.length - upgradable.length;
            targets = upgradable;
          }
        } catch (error) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${tokenName} 获取角色英雄失败，改为遍历全部英雄: ${error.message}`,
            type: "warning",
          });
        }

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} 待升星英雄 ${targets.length} 个${
            maxedCount > 0 ? `（${maxedCount} 个已满星，跳过）` : ""
          }`,
          type: "info",
        });

        // 不再需要每请求 sleep：节奏由 starRateLimit 的全局闸门统一控制
        for (const heroId of targets) {
          if (shouldStop.value) break;

          // 每个英雄最多尝试 10 次升星：成功就继续，服务器拒绝（碎片不足/满星）就换下一个
          for (let i = 1; i <= 10; i++) {
            if (shouldStop.value) break;

            try {
              await sendStarCmdWithRetry(
                tokenId,
                "hero_heroupgradestar",
                { heroId },
                `${tokenName} 英雄ID:${heroId}`,
              );

              // 成功不逐条提示：结束时由完成行统一报「成功 N 次」
              upgraded++;
            } catch (err) {
              // 碎片不足 / 已满星 / 该武将状态不支持升星：都属正常终止，静默跳过该武将
              const stop = describeStarStop(err);
              if (!stop.expected) {
                blocked++;
                // 附上该武将当前状态，便于判断异常是满星、未进阶还是未拥有
                const h = heroStates[heroId] || heroStates[String(heroId)];
                const stateText = h
                  ? `｜star=${h.star ?? "?"} level=${h.level ?? "?"} order=${h.order ?? "?"}`
                  : "｜角色数据中找不到该武将";
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${tokenName} 英雄ID:${heroId} 升星异常（${stop.reason}）${stateText}`,
                  type: "warning",
                });
              } else if (stop.kind === "state") {
                // 状态不支持升星（例如星级/进阶已顶格的吕布）：按正常跳过处理，只计数不刷日志
                stateSkips++;
              }
              break;
            }
          }
        }

        // 刷新角色数据，让界面上的星级同步
        await tokenStore.sendMessage(tokenId, "role_getroleinfo");

        tokenStatus.value[tokenId] = "completed";
        summary.upgraded += upgraded;
        if (upgraded === 0) summary.idleAccounts += 1;

        /**
         * 全部候选都被 20002 挡住 = 大概率是协议/参数层面的问题（不是个别武将状态），
         * 必须显式告警，否则会被「正常跳过」静默掉，看起来就像什么都没做。
         */
        if (upgraded === 0 && stateSkips > 0 && stateSkips >= targets.length) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${tokenName} 全部 ${targets.length} 个武将都被服务端拒绝（20002 状态不符），疑似升星协议/参数变化，请反馈`,
            type: "error",
          });
        }

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} === 英雄升星完成：成功 ${upgraded} 次${
            blocked > 0 ? `，${blocked} 个异常` : ""
          }${stateSkips > 0 ? `，${stateSkips} 个武将状态不支持升星已跳过` : ""}${
            maxedCount > 0 ? `，${maxedCount} 个已满星未尝试` : ""
          } ===`,
          // 全部武将都已满星时「成功 0 次」是正常结论，不该标黄告警
          type:
            upgraded > 0 || (targets.length === 0 && maxedCount > 0)
              ? "success"
              : "warning",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        summary.failedAccounts += 1;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} 英雄升星失败: ${error.message}`,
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
    };

    /**
     * 账号之间**串行**：一个账号跑完再跑下一个。
     * 并发模型曾是「账号并行、账号内靠固定间隔控速」，全局请求速率会随勾选数线性放大，
     * 服务端按来源限频（400340/200400）就把后面的账号全挡了——这正是「勾多个号只有第一个
     * 真在跑」的根因。串行之后全局压力恒等于单账号，而单账号本来就能正常出结果。
     */
    for (const tokenId of [...selectedTokens.value]) {
      if (shouldStop.value) break;
      await runAccount(tokenId);
    }
    isRunning.value = false;
    currentRunningTokenId.value = null;
    // 提示必须反映真实战果：原来无论成败都弹 success，是「提示成功但账号没执行」的假象来源
    if (summary.failedAccounts > 0) {
      message.warning(
        `批量英雄升星结束：${selectedTokens.value.length - summary.failedAccounts}/${selectedTokens.value.length} 个账号完成，共升星 ${summary.upgraded} 次，${summary.failedAccounts} 个账号失败（详见日志）`,
      );
    } else if (summary.upgraded === 0) {
      message.warning(
        `批量英雄升星结束：${selectedTokens.value.length} 个账号均无可升星武将（共 0 次成功）`,
      );
    } else {
      message.success(
        `批量英雄升星结束：${selectedTokens.value.length} 个账号共升星 ${summary.upgraded} 次${
          summary.idleAccounts > 0
            ? `，其中 ${summary.idleAccounts} 个账号无可升星武将`
            : ""
        }`,
      );
    }
  };

  /**
   * 批量鱼灵升星
   *
   * 协议：artifact_upgradestar，body 为 { heroId }
   *   - 实测服务端只认 heroId，itemId 传什么都被忽略；
   *     缺 heroId 返回 400080，武将没装备鱼灵返回 400150。
   *
   * 星级来源：itemId 末位（1~5，5 为满星；实测 16041 升一级变 16042）。
   *   注意 artifactBooks 里的 claimedStar 是图鉴领取等级，与当前星级不一致
   *   （实测 claimedStar=4 时 itemId 已末位 5），不能用来判星级。
   *
   * 两阶段：
   *   A. 武将已装备的鱼灵 —— 直接 artifact_upgradestar { heroId }
   *   B. 仓库未装备的鱼灵 —— 协议只认 heroId，必须先 artifact_load 到空槽武将，
   *      升完立即 artifact_unload 还原
   *
   * 省请求：
   *   - 满星（末位 5）与库存不足的直接跳过，不发任何请求；
   *   - 循环次数按当前星级收敛（3星最多再升2级），避免升满后多打一次 400160；
   *   - 同 itemId 的多把鱼灵共用库存池，避免重复消耗。
   *   高频请求若返回 400340/400312/200400「操作太快」，由 sendStarCmdWithRetry 退避重试。
   *
   * 服务端错误码（均视为“正常跳过”，不中断任务、不打日志）：
   *   400000 材料不足 / 400150 该武将未装备鱼灵 / 400160 已满星
   */
  const ARTIFACT_MAX_STAR = 5;

  /** 鱼灵操作最小间隔：服务端对高频请求会返回 200400「操作太快」 */
  const ARTIFACT_MIN_DELAY = 600;

  /**
   * 各图鉴系列的升星消耗（每升一级需要的同星本体数量）。
   * 依据游戏品质规则：红/专属 1、橙 2、紫 5、蓝 20；
   * 实测 16xx（蓝）升一级库存 65→44，扣掉装备占用的 1 个正好消耗 20，与表一致。
   *
   * 作用：装备到武将之前先判断库存，不够就直接跳过，
   * 避免「装备→必然失败→卸下」这三次无谓请求。
   */
  const ARTIFACT_UPGRADE_COST = {
    11: 1,
    12: 1,
    13: 1,
    14: 2,
    15: 5,
    16: 20,
  };
  /** 未知系列按中位值保守处理，宁可少跑也不白跑 */
  const ARTIFACT_DEFAULT_COST = 5;

  const upgradeCostOf = (itemId) => {
    const prefix = String(itemId).slice(0, 2);
    return ARTIFACT_UPGRADE_COST[prefix] ?? ARTIFACT_DEFAULT_COST;
  };

  /**
   * 从 itemId 末位取当前星级（1~5，5 为满星）。
   * 实测 16041 升一级后变 16042，即末位就是星级。
   * 末位不在 1~5 时返回 0，表示无法识别，调用方退回“交给服务端判定”的老逻辑。
   */
  const artifactStarOf = (itemId) => {
    const star = Number(String(itemId).slice(-1));
    return star >= 1 && star <= ARTIFACT_MAX_STAR ? star : 0;
  };

  const batchArtifactUpgrade = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const runAccount = async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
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

        /** 收集全部「已装备鱼灵」的武将
         *  星级一律取 itemId 末位（实测可靠），不用 artifactBooks 的 claimedStar
         *  —— claimedStar 是图鉴领取等级，与当前星级可能不一致。 */
        const collectTargets = (role) => {
          const items = role?.items || {};
          const list = [];
          for (const [heroId, hero] of Object.entries(role?.heroes || {})) {
            const itemId = hero?.artifactId;
            if (!itemId || itemId <= 0) continue;
            list.push({
              heroId: Number(heroId),
              itemId,
              star: artifactStarOf(itemId),
              quantity: items[String(itemId)]?.quantity ?? 0,
              cost: upgradeCostOf(itemId),
            });
          }
          return list;
        };

        let role = await fetchRole();
        if (!role?.heroes) {
          throw new Error("未能获取角色数据");
        }

        const targets = collectTargets(role);
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 装备中鱼灵: ${targets.length} 个`,
          type: "info",
        });

        let upgradedCount = 0;
        let blockedCount = 0;
        const actionDelay = Math.max(
          Number(delayConfig.action) || 0,
          ARTIFACT_MIN_DELAY,
        );

        // 库存池：itemId -> 剩余可用本体数。
        // 多个武将可能装备了同 itemId 的鱼灵，它们共用同一批材料，
        // 若各自按完整库存计算会重复消耗，第二个武将必然撞上 400000。
        const stockPool = new Map();

        for (const target of targets) {
          if (shouldStop.value) break;

          const poolKey = String(target.itemId);
          if (!stockPool.has(poolKey)) {
            stockPool.set(poolKey, target.quantity);
          }

          // 满星（末位 5）不可能再升，直接跳过，省掉那次必然 400160 的请求
          const star = artifactStarOf(target.itemId);
          if (star === ARTIFACT_MAX_STAR) continue;

          // 库存不够就直接跳过，不白发一次必然失败的请求
          let remaining = stockPool.get(poolKey);
          if (remaining < target.cost) continue;

          // 末位可识别时按星级收敛循环次数（1星最多升4级，4星最多升1级），
          // 避免升到满星后还多打一次必然 400160 的请求。
          const maxSteps =
            star > 0 ? ARTIFACT_MAX_STAR - star : ARTIFACT_MAX_STAR - 1;

          // itemId 会被服务端忽略，只需 heroId；
          // 也不必每升一级就重拉 role 去更新 itemId，省掉一半请求量。
          for (let step = 0; step < maxSteps; step++) {
            if (shouldStop.value) break;
            if (remaining < target.cost) break;

            try {
              await sendStarCmdWithRetry(
                tokenId,
                "artifact_upgradestar",
                { heroId: target.heroId },
                `${token.name} 武将${target.heroId}`,
              );

              upgradedCount++;
              remaining -= target.cost;
              stockPool.set(poolKey, remaining);
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 武将${target.heroId} 鱼灵升星成功（剩余本体${remaining}）`,
                type: "success",
              });
            } catch (err) {
              // 材料不足 / 已满星 / 未装备属于正常终止：静默跳过，只在异常时提示
              const stop = describeStarStop(err);
              if (!stop.expected) {
                blockedCount++;
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 武将${target.heroId} 鱼灵升星异常（${stop.reason}）`,
                  type: "warning",
                });
              }
              break;
            }

            await new Promise((r) => setTimeout(r, actionDelay));
          }

          await new Promise((r) => setTimeout(r, actionDelay));
        }

        // ===== 阶段 B：仓库（未装备）鱼灵 =====
        // 协议只认 heroId，库存鱼灵必须先临时装备到空槽武将才能升星，
        // 升完立即 artifact_unload 卸下还原，不影响武将原有装备。
        role = await fetchRole();

        /** 判定某个 itemId 是否为鱼灵：其前 4 位能在 artifactBooks 中找到 */
        const bookKeys = new Set(Object.keys(role?.artifactBooks || {}));
        const isArtifactItem = (id) => {
          const s = String(id);
          return s.length === 5 && bookKeys.has(s.slice(0, 4));
        };

        // 已被武将装备的鱼灵（阶段 A 已经处理过）
        const equippedIds = new Set(
          Object.values(role?.heroes || {})
            .map((h) => h?.artifactId)
            .filter((id) => id > 0)
            .map((id) => String(id)),
        );

        // 可升星的库存鱼灵：itemId 末位是星级，1~4 才可升
        const stockCandidates = [];
        for (const [idStr, item] of Object.entries(role?.items || {})) {
          const quantity = item?.quantity ?? 0;
          if (quantity <= 0) continue;
          if (equippedIds.has(idStr)) continue;
          if (!isArtifactItem(idStr)) continue;

          const itemId = Number(idStr);
          const star = artifactStarOf(itemId);
          if (star < 1 || star >= ARTIFACT_MAX_STAR) continue;

          const cost = upgradeCostOf(itemId);
          // 装备本身要占用 1 个本体，所以至少需要 cost + 1 才值得装备
          if (quantity < cost + 1) continue;
          stockCandidates.push({ itemId, star, quantity, cost });
        }

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 仓库可升星鱼灵: ${stockCandidates.length} 个`,
          type: "info",
        });

        // 只找一次空槽武将，整个仓库阶段复用：
        // 每个鱼灵处理完都会 artifact_unload，槽位随即释放。
        let holderHeroId = 0;
        {
          const emptyEntry = Object.entries(role?.heroes || {}).find(
            ([, h]) => !h?.artifactId || h.artifactId <= 0,
          );
          if (emptyEntry) holderHeroId = Number(emptyEntry[0]);
        }
        if (!holderHeroId) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 没有空闲武将可临时装备，跳过仓库鱼灵`,
            type: "warning",
          });
        }

        for (const candidate of stockCandidates) {
          if (shouldStop.value || !holderHeroId) break;

          // 装备会先占用 1 个本体，剩下的才是可消耗材料
          let remaining = candidate.quantity - 1;
          let equipped = false;
          try {
            await sendStarCmdWithRetry(
              tokenId,
              "artifact_load",
              { heroId: holderHeroId, itemId: candidate.itemId, pearlId: 0 },
              `${token.name} 装备鱼灵${candidate.itemId}`,
            );
            equipped = true;

            // 按候选星级收敛循环次数：3星最多再升2级，4星最多再升1级，
            // 不会升到满星后还多打一次必然 400160 的请求。
            const maxSteps = ARTIFACT_MAX_STAR - candidate.star;
            for (let step = 0; step < maxSteps; step++) {
              if (shouldStop.value) break;
              if (remaining < candidate.cost) break;

              await sendStarCmdWithRetry(
                tokenId,
                "artifact_upgradestar",
                { heroId: holderHeroId },
                `${token.name} 仓库鱼灵${candidate.itemId}`,
              );

              upgradedCount++;
              remaining -= candidate.cost;
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 仓库鱼灵${candidate.itemId} 升星成功（临时装备于武将${holderHeroId}，剩余本体${remaining}）`,
                type: "success",
              });

              await new Promise((r) => setTimeout(r, actionDelay));
            }
          } catch (err) {
            // 材料不足等业务拒绝：静默跳过，只在异常时提示
            const stop = describeStarStop(err);
            if (!stop.expected) {
              blockedCount++;
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 仓库鱼灵${candidate.itemId} 升星异常（${stop.reason}）`,
                type: "warning",
              });
            }
          } finally {
            // 无论成功失败都必须卸下，避免鱼灵遗留在武将身上
            if (equipped) {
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
                // 槽位可能已被占用，停止后续以免继续往同一武将上塞
                holderHeroId = 0;
              }
              await new Promise((r) => setTimeout(r, actionDelay));
            }
          }
        }

        tokenStatus.value[tokenId] = "completed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} === 鱼灵升星完成：成功 ${upgradedCount} 次${
            blockedCount > 0 ? `，${blockedCount} 个异常` : ""
          } ===`,
          type: upgradedCount > 0 ? "success" : "warning",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 鱼灵升星失败: ${error.message}`,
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
    };

    /**
     * 账号之间**串行**：一个账号跑完再跑下一个。
     * 并发模型曾是「账号并行、账号内靠固定间隔控速」，全局请求速率会随勾选数线性放大，
     * 服务端按来源限频（400340/200400）就把后面的账号全挡了——这正是「勾多个号只有第一个
     * 真在跑」的根因。串行之后全局压力恒等于单账号，而单账号本来就能正常出结果。
     */
    for (const tokenId of [...selectedTokens.value]) {
      if (shouldStop.value) break;
      await runAccount(tokenId);
    }
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量鱼灵升星结束");
  };

  /**
   * 批量图鉴升星
   */
  const batchBookUpgrade = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    // 每个账号本次的真实战果，用于结束时给出与执行情况一致的提示
    const summary = { upgraded: 0, idleAccounts: 0, failedAccounts: 0 };

    const runAccount = async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      const tokenName = token?.name || tokenId;
      let upgraded = 0;
      let blocked = 0;
      // 因「状态不支持升星」(20002) 被服务端挡下的条目数，用于全部被拒时的诊断
      let stateSkips = 0;
      // 只有本次任务真正占用了连接槽位才允许归还，否则会把别的账号的配额“透掉”
      let ownsSlot = false;

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始图鉴升星: ${tokenName} ===`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        /**
         * 图鉴升星有**两套条目**，ID 空间不同、但都走 `book_upgrade`：
         *   1) 武将图鉴 —— 键是武将ID（`role.heroes`，3 位，如 107）
         *   2) 鱼灵图鉴 —— 键是鱼灵ID（`role.artifactBooks`，4 位，如 1604），
         *      值为 `{ artifactId, claimedStar }`
         * 3 位 / 4 位不会撞号，服务端按 ID 自己落到对应的图鉴条目上。
         *
         * 历史坑：原始代码与 `StarUpgradeCard.vue` 只遍历武将ID，鱼灵图鉴整段漏掉；
         * 中间版本又只跑鱼灵、把武将图鉴漏掉。两段必须都跑。
         */
        const segments = [];
        let bookStates = {};
        try {
          const roleRes = await tokenStore.sendMessageWithPromise(
            tokenId,
            "role_getroleinfo",
            {},
            15000,
          );
          const role = getResponseRole(roleRes);
          bookStates = role?.artifactBooks || {};
          const heroBookIds = Object.keys(role?.heroes || {})
            .map(Number)
            .filter((id) => Number.isFinite(id) && id > 0)
            .sort((a, b) => a - b);
          const fishBookIds = Object.keys(bookStates)
            .map(Number)
            .filter((id) => Number.isFinite(id) && id > 0)
            .sort((a, b) => a - b);
          if (heroBookIds.length > 0) {
            segments.push({ name: "武将图鉴", ids: heroBookIds });
          }
          if (fishBookIds.length > 0) {
            segments.push({ name: "鱼灵图鉴", ids: fishBookIds });
          }
        } catch (error) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${tokenName} 获取角色图鉴失败: ${error.message}`,
            type: "warning",
          });
        }

        // 兜底：图鉴列表拿不到时按英雄字典试一遍，至少不会整轮空跑（正常情况下不会走到）
        if (segments.length === 0) {
          segments.push({ name: "武将图鉴", ids: heroIds });
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${tokenName} 未取到图鉴列表，暂按英雄字典兜底（结果可能无效）`,
            type: "warning",
          });
        }

        const totalTargets = segments.reduce((n, s) => n + s.ids.length, 0);

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} 待升星图鉴 ${totalTargets} 条（${segments
            .map((s) => `${s.name} ${s.ids.length}`)
            .join(" + ")}）`,
          type: "info",
        });

        for (const segment of segments) {
          /**
           * 连续多少条「材料/点数不足」就判定该段点数已用尽。
           * 图鉴升星消耗的是账号级的图鉴点数（点数由 `book_claimpointreward` 领），
           * 一旦见底，后面的每一条都会回 600010。挨个白跑 60 多条既慢又毫无意义。
           * 只在本段内提前结束，不影响下一段——两套图鉴可能各用各的点数。
           */
          const MATERIAL_STREAK_LIMIT = 8;
          let materialStreak = 0;

          for (const bookId of segment.ids) {
            if (shouldStop.value) break;

            let upgradedThisBook = 0;
            let stopKind = null;

            // 每条图鉴最多连升 10 级（成功就继续，服务端拒绝就换下一条）
            for (let i = 1; i <= 10; i++) {
              if (shouldStop.value) break;

              try {
                await sendStarCmdWithRetry(
                  tokenId,
                  "book_upgrade",
                  { heroId: bookId },
                  `${tokenName} ${segment.name}${bookId}`,
                );

                // 成功不逐条提示：结束时由完成行统一报「成功 N 次」
                upgraded++;
                upgradedThisBook++;
              } catch (err) {
                // 点数/材料不足、已满星、状态不支持：都属正常终止，静默跳过该条图鉴
                const stop = describeStarStop(err);
                stopKind = stop.kind;
                if (!stop.expected) {
                  blocked++;
                  const b =
                    bookStates[bookId] || bookStates[String(bookId)] || null;
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${tokenName} ${segment.name}${bookId} 升星异常（${stop.reason}）${
                      b ? `｜claimedStar=${b.claimedStar ?? "?"}` : ""
                    }`,
                    type: "warning",
                  });
                } else if (stop.kind === "state") {
                  stateSkips++;
                } else if (materialStreak === 0) {
                  /**
                   * 该段第一次因「材料/点数不足」停下时，把服务端回带的数字字段打一次。
                   * 这是目前唯一能拿到「还差多少 / 有多少」的渠道，也是后续做真正数量预检的
                   * 依据；只在每段首条出现，不会刷屏。
                   */
                  const hint = payloadHint(err);
                  if (hint) {
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${tokenName} 服务端返回详情（${segment.name}${bookId}）：${hint}`,
                      type: "info",
                    });
                  }
                }
                break;
              }
            }

            if (upgradedThisBook > 0) {
              materialStreak = 0;
            } else if (stopKind === "material" || stopKind === "empty") {
              materialStreak += 1;
            } else {
              materialStreak = 0;
            }

            if (materialStreak >= MATERIAL_STREAK_LIMIT) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${tokenName} ${segment.name} 连续 ${materialStreak} 条均提示材料/点数不足，判定点数已用尽，本段提前结束`,
                type: "info",
              });
              break;
            }
          }
        }

        // 刷新角色数据，让界面上的图鉴星级同步
        await tokenStore.sendMessage(tokenId, "role_getroleinfo");

        tokenStatus.value[tokenId] = "completed";
        summary.upgraded += upgraded;
        if (upgraded === 0) summary.idleAccounts += 1;

        // 全部候选都被 20002 挡住，多半是协议/参数问题，必须显式告警，不能被「静默跳过」吞掉
        if (upgraded === 0 && stateSkips > 0 && stateSkips >= totalTargets) {
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${tokenName} 全部 ${totalTargets} 条图鉴都被服务端拒绝（20002 状态不符），疑似图鉴升星协议/参数变化，请反馈`,
            type: "error",
          });
        }

        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} === 图鉴升星完成：成功 ${upgraded} 次${
            blocked > 0 ? `，${blocked} 个异常` : ""
          } ===`,
          type: upgraded > 0 ? "success" : "warning",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        summary.failedAccounts += 1;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} 图鉴升星失败: ${error.message}`,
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
    };

    /**
     * 账号之间**串行**：一个账号跑完再跑下一个。
     * 并发模型曾是「账号并行、账号内靠固定间隔控速」，全局请求速率会随勾选数线性放大，
     * 服务端按来源限频（400340/200400）就把后面的账号全挡了——这正是「勾多个号只有第一个
     * 真在跑」的根因。串行之后全局压力恒等于单账号，而单账号本来就能正常出结果。
     */
    for (const tokenId of [...selectedTokens.value]) {
      if (shouldStop.value) break;
      await runAccount(tokenId);
    }
    isRunning.value = false;
    currentRunningTokenId.value = null;
    if (summary.failedAccounts > 0) {
      message.warning(
        `批量图鉴升星结束：${selectedTokens.value.length - summary.failedAccounts}/${selectedTokens.value.length} 个账号完成，共升星 ${summary.upgraded} 次，${summary.failedAccounts} 个账号失败（详见日志）`,
      );
    } else if (summary.upgraded === 0) {
      message.warning(
        `批量图鉴升星结束：${selectedTokens.value.length} 个账号均无可升星图鉴（共 0 次成功）`,
      );
    } else {
      message.success(
        `批量图鉴升星结束：${selectedTokens.value.length} 个账号共升星 ${summary.upgraded} 次${
          summary.idleAccounts > 0
            ? `，其中 ${summary.idleAccounts} 个账号无可升星图鉴`
            : ""
        }`,
      );
    }
  };

  /**
   * 批量领取图鉴奖励
   */
  const batchClaimStarRewards = async () => {
    if (selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    // 每个账号本次的真实战果，用于结束时给出与执行情况一致的提示
    const summary = { claimed: 0, idleAccounts: 0, failedAccounts: 0 };

    const runAccount = async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      const tokenName = token?.name || tokenId;
      let claimed = 0;
      // 停下来的原因（服务端业务码），只在一次都没领到时写进完成行，便于区分「真没奖励」和「接口变了」
      let stopReason = null;
      // 只有本次任务真正占用了连接槽位才允许归还，否则会把别的账号的配额“透掉”
      let ownsSlot = false;

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始领取图鉴奖励: ${tokenName} ===`,
          type: "info",
        });

        await ensureConnection(tokenId, 2, (owned) => {
          ownsSlot = owned;
        });

        for (let i = 1; i <= 10; i++) {
          if (shouldStop.value) break;
          try {
            await sendStarCmdWithRetry(
              tokenId,
              "book_claimpointreward",
              {},
              `${tokenName} 领取图鉴奖励`,
            );

            // 成功不逐条提示：结束时由完成行统一报「成功 N 次」
            claimed++;
          } catch (err) {
            // 没有可领奖励（600020 / 3500020 等）属正常终止：静默结束，只在真异常时提示
            const stop = describeStarStop(err);
            stopReason = stop.reason;
            if (!stop.expected) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${tokenName} 领取图鉴奖励异常（${stop.reason}）`,
                type: "warning",
              });
            }
            break;
          }
        }

        // 刷新角色数据，让界面上的图鉴奖励状态同步
        await tokenStore.sendMessage(tokenId, "role_getroleinfo");

        tokenStatus.value[tokenId] = "completed";
        summary.claimed += claimed;
        if (claimed === 0) summary.idleAccounts += 1;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} === 领取图鉴奖励完成：成功 ${claimed} 次${
            claimed === 0 && stopReason ? `（${stopReason}）` : ""
          } ===`,
          type: claimed > 0 ? "success" : "warning",
        });
      } catch (error) {
        console.error(error);
        tokenStatus.value[tokenId] = "failed";
        summary.failedAccounts += 1;
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${tokenName} 领取图鉴奖励失败: ${error.message}`,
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
    };

    /**
     * 账号之间**串行**：一个账号跑完再跑下一个。
     * 并发模型曾是「账号并行、账号内靠固定间隔控速」，全局请求速率会随勾选数线性放大，
     * 服务端按来源限频（400340/200400）就把后面的账号全挡了——这正是「勾多个号只有第一个
     * 真在跑」的根因。串行之后全局压力恒等于单账号，而单账号本来就能正常出结果。
     */
    for (const tokenId of [...selectedTokens.value]) {
      if (shouldStop.value) break;
      await runAccount(tokenId);
    }
    isRunning.value = false;
    currentRunningTokenId.value = null;
    if (summary.failedAccounts > 0) {
      message.warning(
        `批量领取图鉴奖励结束：${selectedTokens.value.length - summary.failedAccounts}/${selectedTokens.value.length} 个账号完成，共领取 ${summary.claimed} 次，${summary.failedAccounts} 个账号失败（详见日志）`,
      );
    } else if (summary.claimed === 0) {
      message.warning(
        `批量领取图鉴奖励结束：${selectedTokens.value.length} 个账号均无可领奖励（共 0 次成功）`,
      );
    } else {
      message.success(
        `批量领取图鉴奖励结束：${selectedTokens.value.length} 个账号共领取 ${summary.claimed} 次${
          summary.idleAccounts > 0
            ? `，其中 ${summary.idleAccounts} 个账号无可领奖励`
            : ""
        }`,
      );
    }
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
          try {
            const progressMapres = await tokenStore.sendMessageWithPromise(
              tokenId,
              "legion_getpayloadtask",
              {},
              5000,
            );

            if (progressMapres && progressMapres.payloadTask) {
              const legionPoint = progressMapres.payloadTask.legionPoint || 0;
              const selfPoint = progressMapres.payloadTask.selfPoint || 0;
              // progressMap key might be string or number, handle both safely
              const progressMap = progressMapres.payloadTask.progressMap || {};
              const taskGroupprogressMap =
                progressMap[1] || progressMap["1"] || 0;
              const selfPointprogressMap =
                progressMap[2] || progressMap["2"] || 0;

              // Club Rewards - Claim all if progress is greater than claimed progress
              if (
                legionPoint > taskGroupprogressMap &&
                taskGroupprogressMap < 25
              ) {
                try {
                  await tokenStore.sendMessageWithPromise(
                    tokenId,
                    "legion_claimpayloadtaskprogress",
                    { taskGroup: 1 },
                    5000,
                  );
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 领取俱乐部任务奖励 (当前积分: ${legionPoint})`,
                    type: "success",
                  });
                  await new Promise((r) => setTimeout(r, 1000));
                } catch (e) {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 领取俱乐部任务奖励失败: ${e.message}`,
                    type: "error",
                  });
                }
              }

              // Personal Rewards - Claim all if progress is greater than claimed progress
              if (
                selfPoint > selfPointprogressMap &&
                selfPointprogressMap < 25
              ) {
                try {
                  await tokenStore.sendMessageWithPromise(
                    tokenId,
                    "legion_claimpayloadtaskprogress",
                    { taskGroup: 2 },
                    5000,
                  );
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 领取个人任务奖励 (当前积分: ${selfPoint})`,
                    type: "success",
                  });
                  await new Promise((r) => setTimeout(r, 1000));
                } catch (e) {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 领取个人任务奖励失败: ${e.message}`,
                    type: "error",
                  });
                }
              }
            }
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
    const totalCount = isScheduledTask
      ? batchSettings.boxCount
      : helperSettings.count;
    const batches = Math.floor(totalCount / 10);
    const remainder = totalCount % 10;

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
          message: `=== 开始批量开箱: ${token.name} ===`,
          type: "info",
        });
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 宝箱类型: ${boxNames[boxType]}, 数量: ${totalCount}`,
          type: "info",
        });

        await ensureConnection(tokenId);

        for (let i = 0; i < batches && !shouldStop.value; i++) {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "item_openbox",
            { itemId: boxType, number: 10 },
            5000,
          );
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 开箱进度: ${(i + 1) * 10}/${totalCount}`,
            type: "info",
          });
          await new Promise((r) => setTimeout(r, delayConfig.action));
        }

        if (remainder > 0 && !shouldStop.value) {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "item_openbox",
            { itemId: boxType, number: remainder },
            5000,
          );
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 开箱进度: ${totalCount}/${totalCount}`,
            type: "info",
          });
        }
        await tokenStore.sendMessageWithPromise(
          tokenId,
          "item_batchclaimboxpointreward",
        );
        await new Promise((r) => setTimeout(r, delayConfig.action));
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
      : helperSettings.count;
    const batches = Math.floor(totalCount / 10);
    const remainder = totalCount % 10;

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
          message: `=== 开始批量招募: ${token.name} ===`,
          type: "info",
        });
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `${token.name} 招募数量: ${totalCount}`,
          type: "info",
        });

        await ensureConnection(tokenId);

        for (let i = 0; i < batches && !shouldStop.value; i++) {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "hero_recruit",
            { recruitType: 1, recruitNumber: 10 },
            5000,
          );
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `招募进度: ${(i + 1) * 10}/${totalCount}`,
            type: "info",
          });
          await new Promise((r) => setTimeout(r, delayConfig.action));
        }

        if (remainder > 0 && !shouldStop.value) {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "hero_recruit",
            { recruitType: 1, recruitNumber: remainder },
            5000,
          );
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

        await ensureConnection(tokenId);

        const roleInfoRes = await tokenStore.sendMessageWithPromise(
          tokenId,
          "role_getroleinfo",
          {},
          5000,
        );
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
        if (woodenAvailable >= 10) {
          const woodenPoints = woodenAvailable * 1;
          const pointsNeeded = Math.min(woodenPoints, remainingPoints);
          let woodenToOpen = Math.min(pointsNeeded, woodenAvailable);
          woodenToOpen = Math.floor(woodenToOpen / 10) * 10;
          if (woodenToOpen === 0 && woodenAvailable >= 10 && pointsNeeded > 0) {
            woodenToOpen = 10;
          }

          if (woodenToOpen >= 10) {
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
          const bronzeAvailable = Math.floor(boxInventory[2002] / 10) * 10;
          const goldAvailable = Math.floor(boxInventory[2003] / 10) * 10;
          const platinumAvailable = Math.floor(boxInventory[2004] / 10) * 10;
          const woodenTotal = Math.floor(boxInventory[2001] / 10) * 10;

          let bestResult = null;
          let minWaste = Infinity;

          for (let bronze = 0; bronze <= bronzeAvailable; bronze += 10) {
            const bronzePoints = bronze * 10;
            if (bronzePoints > remainingPoints) break;

            for (let gold = 0; gold <= goldAvailable; gold += 10) {
              const goldPoints = gold * 20;
              if (bronzePoints + goldPoints > remainingPoints) break;

              const afterBronzeGold =
                remainingPoints - bronzePoints - goldPoints;

              for (
                let platinum = 0;
                platinum <= platinumAvailable;
                platinum += 10
              ) {
                const platinumPoints = platinum * 50;
                if (platinumPoints > afterBronzeGold) break;

                const afterPlatinum = afterBronzeGold - platinumPoints;

                let wooden = 0;
                if (afterPlatinum > 0) {
                  wooden = Math.ceil(afterPlatinum / 10) * 10;
                  if (wooden > woodenTotal || wooden > 100) continue;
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

          const batches = Math.floor(count / 10);
          const remainder = count % 10;

          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 开始开 ${box.name}: ${count} 个`,
            type: "info",
          });

          for (let i = 0; i < batches && !shouldStop.value; i++) {
            await tokenStore.sendMessageWithPromise(
              tokenId,
              "item_openbox",
              { itemId: box.id, number: 10 },
              5000,
            );
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} ${box.name} 开箱进度: ${(i + 1) * 10}/${count}`,
              type: "info",
            });
            await new Promise((r) => setTimeout(r, delayConfig.action));
          }

          if (remainder > 0 && !shouldStop.value) {
            await tokenStore.sendMessageWithPromise(
              tokenId,
              "item_openbox",
              { itemId: box.id, number: remainder },
              5000,
            );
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
