/**
 * 升星类命令（英雄升星 / 图鉴升星 / 图鉴领奖 / 鱼灵升星）的**跨账号**请求闸门。
 *
 * ## 为什么需要它
 * 批量页面的并发模型是「一个账号一条 WebSocket，账号之间并行，账号内部靠
 * `delayConfig.action` 固定 sleep 控速」。这个模型对单账号够用，但**多账号时全局
 * 请求速率 = 账号数 × (1 / 单账号间隔)**，随勾选账号数线性放大：默认 actionDelay
 * 300ms 时，两个账号就是 6.7 次/秒。服务端的频控（400340 / 400312 / 200400
 * 「操作太快」）看的是这个全局速率，于是排在后面的账号第一个请求就被打回。
 *
 * 这类命令又恰好是全站请求量最大的：每个账号要遍历几十个武将、每个武将最多连升
 * 10 次，量级是「开箱 / 钓鱼 / 招募」那类任务的几十倍。别的按钮用同一套并发模型
 * 没事，只有升星这几个按钮多账号必翻车，根因就在这里。
 *
 * ## 做法
 * 沿用仓库既有的 AIMD 自适应冷却思路（与 `utils/apexRateLimit.js` 同源）：
 *   · 所有账号的升星请求进入**同一条全局串行链**，同一时刻只有一条在途；
 *   · 任意两条之间保持一个**全局最小间隔** `est`，这个间隔不是凭感觉写死的常量，
 *     而是按服务端反馈学习：被限流就乘性放大，连续成功就加性下调；
 *   · 学习结果写 localStorage，跨会话沿用，下次不用重新撞限流。
 *
 * 效果：总速率被封顶在 1/est，与勾选的账号数**无关**——勾 1 个和勾 8 个，打给服务端
 * 的瞬时压力一样。多账号不再是「抢带宽」，而是排队依次执行，因此不会再出现
 * 「提示成功但一半账号没执行」。
 */

/** 全局最小间隔下限（ms）：实测单账号 300ms 就会撞限频，800ms 稳定，故地板取 400 不给更快 */
const EST_FLOOR = 400;

/** 全局最小间隔上限（ms）：超过 5s 多半是全局限流/异常，再拉长没有意义 */
const EST_CEIL = 5000;

/** 初始间隔（ms）：与历史实测「单账号 800ms 稳定」对齐 */
const EST_DEFAULT = 800;

/**
 * 排期余量（ms）：贴边发送容易正好落在服务端冷却窗口上。
 * 原来 150ms 偏保守——撞上了也会被 400340 打回并按 1.8 倍回退，所以余量只需够躲开
 * 定时器抖动（setTimeout 实测误差 30~60ms），60ms 足够。
 */
const EST_MARGIN = 60;

/** 被限流后的乘性放大系数 */
const EST_GROW = 1.8;

/**
 * 连续成功后每次下调的步长（ms）。
 * 一轮图鉴要发几十发，步长太小 + 每 5 发才调一次，会白白在 800ms 上磨掉前 20 发。
 */
const EST_SHRINK = 120;

/**
 * 连续多少次「健康响应」才下调一次。
 * 3 次即可：真撞限频会以 1.8 倍回退，试探的代价（一次重试）远小于保守爬升的代价。
 */
const OK_BEFORE_SHRINK = 3;

/** 单条命令被限流后的最大自动重试次数 */
const MAX_RETRY = 4;

/** 学习结果持久化键 */
const STORE_KEY = "star:estInterval:v1";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 限流类错误码：400340 实测为限频；400312 / 200400 同为「操作太快」 */
const RATE_LIMIT_CODES = ["400340", "400312", "200400"];

/**
 * 判断错误是否为服务端限流（而不是业务拒绝）。
 * @param {unknown} error 捕获到的异常
 * @returns {boolean} 属于限流时为 true
 */
export const isStarRateLimited = (error) => {
  const msg = error && error.message ? error.message : String(error || "");
  return (
    RATE_LIMIT_CODES.some((code) => msg.includes(code)) ||
    msg.includes("操作太快") ||
    msg.includes("操作过快")
  );
};

const clampEst = (val) =>
  Math.min(EST_CEIL, Math.max(EST_FLOOR, Math.round(val)));

const loadEst = () => {
  try {
    if (typeof localStorage === "undefined") return EST_DEFAULT;
    const saved = Number(localStorage.getItem(STORE_KEY));
    return Number.isFinite(saved) && saved > 0 ? clampEst(saved) : EST_DEFAULT;
  } catch {
    return EST_DEFAULT;
  }
};

/** 当前学习到的全局最小间隔（ms） */
let est = loadEst();
/** 下一条允许发送的时刻（ms 时间戳） */
let nextAllowedAt = 0;
/** 连续成功次数 */
let okStreak = 0;

const persistEst = () => {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORE_KEY, String(est));
    }
  } catch {
    /* localStorage 不可用时忽略，下次会话用初始值 */
  }
};

/** 截至此刻还在排队的请求数（用于日志文案，判断是不是在排队） */
let pending = 0;

/** 全局串行链：同一时刻只允许一条升星命令在途 */
let chain = Promise.resolve();

/**
 * 当前学习到的全局请求间隔（ms），供日志/调试展示。
 * @returns {number} 间隔毫秒数
 */
export const starEstMs = () => est;

/**
 * 还有多少请求排在当前这条后面。
 * @returns {number} 排队数
 */
export const starQueueDepth = () => pending;

/** 距离下一次允许发送还要等多久（ms） */
const cooldownLeft = () => Math.max(0, nextAllowedAt - Date.now());

/**
 * 有效间隔 = 学习到的间隔 与 调用方要求的下限 中较大者。
 * @param {number} minGap 调用方下限（例如 UI 里的「操作延迟」），0 表示不额外要求
 * @returns {number} 毫秒
 */
const gapMs = (minGap) => Math.max(est, minGap || 0);

/**
 * 记一次「健康」响应。
 *
 * 不仅是成功，**业务性拒绝（碎片不足 / 已满星 / 状态不符）同样算健康**：服务端明明受理了
 * 请求并给了明确业务答复，说明这一发没有撞上限频。若把它当失败清零，一次「60 多个武将
 * 大多没材料」的遍历里连续成功数永远攒不起来，间隔就永远停在初始的 800ms，白白慢一倍。
 */
const noteHealthy = () => {
  okStreak += 1;
  if (okStreak >= OK_BEFORE_SHRINK) {
    okStreak = 0;
    est = clampEst(est - EST_SHRINK);
    persistEst();
  }
  // 发送时已按「发出时刻 + 间隔」占好位，这里不动 nextAllowedAt：
  // 响应比间隔先回来就继续等那个占位时刻，比间隔晚回来则已经可以立即发下一条。
};

/**
 * 记一次「被限流」：乘性放大间隔，并自被打回的时刻重新排期。
 * @param {number} minGap 调用方下限
 */
const noteRateLimited = (minGap) => {
  okStreak = 0;
  est = clampEst(est * EST_GROW);
  persistEst();
  nextAllowedAt = Date.now() + gapMs(minGap) + EST_MARGIN;
};

/**
 * 发送一条升星命令。
 *
 * 请求会进入全局串行链：先等全局冷却，再发送，收到响应后才放行下一条。
 * 被限流（400340/400312/200400）时按学习到的间隔放大并自动重试；其它业务拒绝
 * （碎片不足、已满星……）原样抛出，由调用方决定是否换下一个目标。
 *
 * 排期基准是**发送时刻**而不是响应时刻：`nextAllowedAt` 在发出去那一刻就按间隔占好位，
 * 于是 RTT 与间隔是重叠的，不会变成「间隔 + 一个来回」。这是图鉴那类一跑几十上百发
 * 的任务能快一倍的关键。
 *
 * @param {Function} task 实际发送函数，返回 Promise
 * @param {object} [opt] 选项
 * @param {string} [opt.label] 日志前缀（如「角色名 英雄ID:314」）
 * @param {number} [opt.minGap] 间隔下限（ms），用于把 UI 里的「操作延迟」折进来，0 为不设
 * @param {Function} [opt.onWait] 因全局冷却等待时的回调，参数为等待毫秒数
 * @param {Function} [opt.onRetry] 命中限流准备重试时的回调，参数为 { attempt, waitMs }
 * @param {number} [opt.maxRetry] 限流最大重试次数
 * @returns {Promise<*>} task 的返回值
 * @throws {Error} 重试耗尽或非限流错误时抛出原始异常
 */
export const runStarAction = async (
  task,
  { label = "", minGap = 0, onWait, onRetry, maxRetry = MAX_RETRY } = {},
) => {
  const run = async () => {
    for (let attempt = 0; ; attempt += 1) {
      const wait = cooldownLeft();
      if (wait > 0) {
        onWait?.(wait, label);
        await sleep(wait);
      }
      // 发送即占位：下一发从「这一发的发出时刻」起算，RTT 不叠加到间隔上
      nextAllowedAt = Date.now() + gapMs(minGap) + EST_MARGIN;
      try {
        const res = await task();
        noteHealthy();
        return res;
      } catch (error) {
        // 业务拒绝（材料不足/满星/状态不符）说明没被限频，按健康响应处理，原样抛出
        if (!isStarRateLimited(error)) {
          noteHealthy();
          throw error;
        }
        noteRateLimited(minGap);
        if (attempt >= maxRetry) throw error;
        onRetry?.({ attempt: attempt + 1, waitMs: cooldownLeft(), label });
      }
    }
  };

  pending += 1;
  const queued = chain.then(run, run);
  chain = queued.then(
    () => {
      pending = Math.max(0, pending - 1);
    },
    () => {
      pending = Math.max(0, pending - 1);
    },
  );
  return queued;
};
