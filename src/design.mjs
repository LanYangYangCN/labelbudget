/**
 * design.mjs —— 主动实验设计：下一次比哪一对、什么时候可以停（纯叶子）
 *
 * 这是本工具与「排名库」的分界线。
 * evalica / kickscore / elote 这类库解决的是「给定比较集合，算出排名」；
 * 这里解决的是「比较集合还没产生，下一次该产生哪一条」。
 *
 * 选点目标很具体：**让 top-1 与 top-2 的先后关系尽快确定**。
 * 不是"让整个排名最准"—— 那需要给每一对都足够样本，预算根本不够。
 */

import { fitBradleyTerry, rankOrder } from './bt.mjs';

/** 无序对键。 */
export function pairKey(a, b) {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

/** 每一对已经比过几次。 */
export function pairCounts(comparisons) {
  const counts = new Map();
  for (const c of comparisons ?? []) {
    if (!c || typeof c.a !== 'string' || typeof c.b !== 'string') continue;
    const k = pairKey(c.a, c.b);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return counts;
}

/** 预测 a 胜 b 的概率（BT 形式）。 */
export function winProb(thetaA, thetaB) {
  if (!Number.isFinite(thetaA) || !Number.isFinite(thetaB)) return 0.5;
  const d = thetaA - thetaB;
  if (d > 700) return 1;
  if (d < -700) return 0;
  return 1 / (1 + Math.exp(-d));
}

/**
 * 枚举所有候选对并打分。
 *
 * 打分 = 不确定性 × 相关性，两项都写在返回值里，便于 CLI 解释「为什么选这一对」。
 *
 * - 不确定性：预测胜率越接近 50/50，这一场提供的信息越多。
 *   一边倒的对局（99% 会赢）即使赢了也不改变任何排序。
 * - 相关性：决定 top-1 vs top-2 的是**排名相邻**的对。比第 5 名和第 6 名
 *   一万次也不会让第一名更确定。
 * - 未比过的对给一个额外加成：BT 对没出现过的对没有任何信息，
 *   而 bootstrap 会因此把它们的相对位置当成随机的。
 */
export function scorePairs({ ids, comparisons, fit, opts = {} }) {
  const counts = pairCounts(comparisons);
  const order = rankOrder(fit);
  const rankOf = new Map(order.map((r, i) => [r.id, i]));
  const top1 = order[0]?.id;
  const top2 = order[1]?.id;

  const unexploredBonus = Number.isFinite(opts.unexploredBonus) ? opts.unexploredBonus : 1.5;
  const out = [];

  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = ids[i];
      const b = ids[j];
      const ta = fit.theta.get(a);
      const tb = fit.theta.get(b);
      const p = winProb(ta, tb);
      // p=0.5 → 1；p=0 或 1 → 0
      const uncertainty = 1 - Math.abs(p - 0.5) * 2;

      const ra = rankOf.get(a);
      const rb = rankOf.get(b);
      const adjacent = Number.isFinite(ra) && Number.isFinite(rb) && Math.abs(ra - rb) === 1;
      const touchesTop = a === top1 || b === top1 || a === top2 || b === top2;

      let relevance = 0.2;
      if (adjacent) relevance = 1;
      else if (touchesTop) relevance = 0.6;

      const n = counts.get(pairKey(a, b)) ?? 0;
      const novelty = n === 0 ? unexploredBonus : 1 / (1 + n);

      out.push({
        a,
        b,
        n,
        p: Number(p.toFixed(4)),
        uncertainty: Number(uncertainty.toFixed(4)),
        relevance,
        novelty: Number(novelty.toFixed(4)),
        score: Number((uncertainty * relevance * novelty).toFixed(6)),
      });
    }
  }

  // 确定性排序：分数降序 → a → b
  out.sort((x, y) => {
    if (y.score !== x.score) return y.score - x.score;
    if (x.a !== y.a) return x.a < y.a ? -1 : 1;
    return x.b < y.b ? -1 : 1;
  });
  return out;
}

/**
 * 下一次该比哪一对。
 *
 * 三种策略，刻意都保留 —— 因为「主动」不是一个策略，是一族：
 *
 * - `random`：对照组。均匀随机选一对。
 * - `coverage`：只比"比得最少的那一对"。看起来合理，实际会把预算摊薄到
 *   所有 15 对上都比 4 次，而决定名次的那一对永远不够。
 * - `active`（默认）：冠军-挑战者为主 + 周期性探索。
 *   - 比较图不连通 → 优先把"一次都没比过"的配置接进来（连通性修复）。
 *   - 否则每 4 次里有 1 次做探索（比排名相邻且比得最少的那一对），
 *     其余 3 次比「当前第一名 vs 第二名」—— 这是唯一能改变答案的比较。
 *
 * 为什么不是"信息量最大"的纯贪心：实测（见 README §4）纯不确定性最大化
 * 会在"所有对都没比过"时退化成随机，收益接近 0；而纯冠军-挑战者
 * 会在早期噪声把某个弱配置顶到第一时把预算全烧在它身上。
 * 混合策略是这两种失败模式的折中，代价是需要一个探索比例参数。
 *
 * @returns {{a: string, b: string, score: number, reason: string} | null}
 */
export function pickNextPair({ ids, comparisons, fit, strategy = 'active', seed = 1 }) {
  if (!ids || ids.length < 2) return null;

  const counts = pairCounts(comparisons);
  const order = rankOrder(fit);

  if (strategy === 'random') {
    let a0 = seed >>> 0;
    const rnd = () => {
      a0 = (a0 + 0x6d2b79f5) >>> 0;
      let t = a0;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const i = Math.floor(rnd() * ids.length);
    let j = Math.floor(rnd() * (ids.length - 1));
    if (j >= i) j += 1;
    return { a: ids[i], b: ids[j], score: 0, reason: '随机策略（对照组）' };
  }

  // ── 连通性修复：优先照顾一次都没出现过的配置 ────────────────────────────
  const seen = new Set();
  for (const c of comparisons ?? []) {
    if (c && typeof c.a === 'string') seen.add(c.a);
    if (c && typeof c.b === 'string') seen.add(c.b);
  }
  const unseen = ids.filter((id) => !seen.has(id));
  if (unseen.length > 0) {
    // 把它接到"出现次数最多"的配置上，最省后续标注
    const appear = new Map(ids.map((id) => [id, 0]));
    for (const c of comparisons ?? []) {
      if (c && appear.has(c.a)) appear.set(c.a, appear.get(c.a) + 1);
      if (c && appear.has(c.b)) appear.set(c.b, appear.get(c.b) + 1);
    }
    const anchor = ids
      .filter((id) => seen.has(id))
      .sort((x, y) => (appear.get(y) !== appear.get(x) ? appear.get(y) - appear.get(x) : x < y ? -1 : 1))[0];
    const target = anchor ?? ids.find((id) => id !== unseen[0]);
    return {
      a: unseen[0],
      b: target ?? ids[0],
      score: 0,
      reason: `${unseen[0]} 还没被比过，先把它接进比较图`,
    };
  }

  // ── coverage：永远选比得最少的一对 ────────────────────────────────────────
  if (strategy === 'coverage') {
    let best = null;
    for (let i = 0; i < ids.length; i += 1) {
      for (let j = i + 1; j < ids.length; j += 1) {
        const n = counts.get(pairKey(ids[i], ids[j])) ?? 0;
        if (
          best === null ||
          n < best.n ||
          (n === best.n && (ids[i] < best.a || (ids[i] === best.a && ids[j] < best.b)))
        ) {
          best = { a: ids[i], b: ids[j], n };
        }
      }
    }
    return best
      ? { a: best.a, b: best.b, score: 0, reason: `这一对比过 ${best.n} 次，是全场最少` }
      : null;
  }

  // ── active：冠军-挑战者 + 周期性探索 ─────────────────────────────────────
  const exploreEvery = 4;
  const step = (comparisons ?? []).length;
  const top1 = order[0]?.id;
  const top2 = order[1]?.id;

  const isExplore = step % exploreEvery === exploreEvery - 1;
  if (isExplore || !top1 || !top2) {
    // 探索：排名相邻的对里挑比得最少的（相邻对才决定名次）
    const rankOf = new Map(order.map((r, i) => [r.id, i]));
    let best = null;
    for (const r of order) {
      for (const q of order) {
        const dr = Math.abs(rankOf.get(r.id) - rankOf.get(q.id));
        if (dr !== 1) continue;
        const key = pairKey(r.id, q.id);
        const n = counts.get(key) ?? 0;
        const a = r.id < q.id ? r.id : q.id;
        const b = r.id < q.id ? q.id : r.id;
        if (best === null || n < best.n || (n === best.n && (a < best.a || (a === best.a && b < best.b)))) {
          best = { a, b, n };
        }
      }
    }
    if (best) {
      return {
        a: best.a,
        b: best.b,
        score: 0,
        reason: `探索：排名相邻且只比过 ${best.n} 次`,
      };
    }
  }

  return {
    a: top1,
    b: top2,
    score: 0,
    reason: `冠军-挑战者：当前第 1 名 vs 第 2 名（唯一能改变答案的比较）`,
  };
}

export const STOP_REASONS = Object.freeze({
  CONFIRMED: 'confirmed',
  BUDGET: 'budget-exhausted',
  UNCONNECTED: 'graph-disconnected',
  INSUFFICIENT: 'insufficient-evidence',
});

/**
 * 停止规则。
 *
 * 三条都要有，少一条就会给出错结论：
 * - 置信度够了 → 停（confirmed）
 * - 预算烧完 → 停，但**结论是"未确定"而不是"第一名是 X"**（budget-exhausted）
 * - 比较图不连通 → 停，且**弃权**（graph-disconnected）
 *
 * 最后一条最容易漏：不连通时 BT 仍然会输出一个排名，看起来完全正常。
 */
export function shouldStop({ confidence, labels, budget, target, connected = true, minLabels = 1 }) {
  if (!connected) {
    return { stop: true, reason: STOP_REASONS.UNCONNECTED, ok: false };
  }
  if (labels < minLabels) {
    return { stop: false, reason: STOP_REASONS.INSUFFICIENT, ok: false };
  }
  if (Number.isFinite(target) && confidence >= target) {
    return { stop: true, reason: STOP_REASONS.CONFIRMED, ok: true };
  }
  if (Number.isFinite(budget) && labels >= budget) {
    return { stop: true, reason: STOP_REASONS.BUDGET, ok: false };
  }
  return { stop: false, reason: STOP_REASONS.INSUFFICIENT, ok: false };
}

/**
 * 给"还差多少"一个具体估计：按当前选点策略，还要多少条标注才能到 target。
 * 用当前置信度与已用标注做线性外推 —— 粗，但比"不知道"有用，
 * 所以返回值带 `rough: true`，CLI 会把它标成估算。
 */
export function estimateRemaining({ confidence, labels, target }) {
  if (!Number.isFinite(confidence) || !Number.isFinite(target) || labels <= 0) {
    return { remaining: null, rough: true };
  }
  if (confidence >= target) return { remaining: 0, rough: true };
  // 置信度随标注的典型曲线是饱和型，用对数外推比线性更接近实测
  const need = Math.ceil(labels * Math.log(1 - target) / Math.log(Math.max(1 - confidence, 0.02)));
  return { remaining: Math.max(1, need - labels), rough: true };
}

/** 便捷封装：拟合 + 排名 + 置信度，给 CLI 和测试共用。 */
export function analyze(comparisons, opts = {}) {
  const fit = fitBradleyTerry(comparisons, opts);
  return { fit, order: rankOrder(fit) };
}

/**
 * 预算充足度：预算 / 对数。
 *
 * 这是本工具最实用的一条判断，因为它决定了「选点策略到底重不重要」。
 *
 * 实测（README §4，n 与预算共 3 组）：
 * - 比值 ≥ 3（饱和）：所有策略的置信度几乎一样，主动策略只在正确率上略优。
 *   这时候继续加预算的边际收益很低，真正该做的是**减少候选**。
 * - 比值 < 1.5（饥饿）：主动策略的正确率显著更高（实测 +33 ~ +50 个百分点），
 *   但 bootstrap 置信度**反而更低** —— 因为集中比较会让没比过的配置方差变大。
 *
 * 所以这个函数的输出不是"好/坏"，而是"你处在哪个区间、该做什么"。
 */
export function budgetAdequacy(configs, budget) {
  const pairs = (configs * (configs - 1)) / 2;
  const ratio = pairs > 0 ? budget / pairs : 0;
  let regime;
  let advice;
  if (ratio >= 3) {
    regime = 'saturated';
    advice = '预算已足够覆盖所有对，选点策略影响很小。想再提升就减少候选，而不是加预算。';
  } else if (ratio >= 1.5) {
    regime = 'balanced';
    advice = '预算与对数相当，主动选点开始有明显收益。';
  } else {
    regime = 'starved';
    advice = '预算远少于对数，必须主动选点；随机选点会有一半配置几乎没被比较过。';
  }
  return { configs, budget, pairs, ratio: Number(ratio.toFixed(3)), regime, advice };
}
