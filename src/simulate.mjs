/**
 * simulate.mjs —— 合成实验：同样预算下，主动选点比随机选点省多少标注（纯叶子）
 *
 * 为什么需要合成实验：真实标注数据拿不到（这正是本工具存在的理由）。
 * 所以先用已知真值的合成环境，把「主动 vs 随机」的差距量出来。
 *
 * **这是合成实验，不是真实数据。** 真实收益取决于真实的难度分布：
 * 如果所有候选差距极大，随机选点也能很快分出来，主动策略的收益接近 0。
 * 这个前提写在 README 的边界里，也写在输出里（`synthetic: true`）。
 */

import { fitBradleyTerry, rankOrder, bootstrapRanking } from './bt.mjs';
import { pickNextPair, shouldStop, STOP_REASONS } from './design.mjs';

export const POLICIES = Object.freeze({
  RANDOM: 'random',
  COVERAGE: 'coverage',
  ACTIVE: 'active',
});

export const ALL_POLICIES = Object.freeze([POLICIES.ACTIVE, POLICIES.COVERAGE, POLICIES.RANDOM]);

/** 本地 PRNG（mulberry32），不污染全局，同种子可复现。 */
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 跑一次实验。
 * @param {{ids: string[], truth: Map<string, number>, budget: number,
 *          target: number, policy: string, seed: number,
 *          resamples?: number, checkEvery?: number, minLabels?: number}} opts
 */
export function runPolicy(opts) {
  const {
    ids,
    truth,
    budget = 60,
    target = 0.95,
    policy = POLICIES.ACTIVE,
    seed = 7,
    resamples = 60,
    checkEvery = 3,
  } = opts ?? {};

  // 置信度门槛：**每个配置至少要比 2 次**才允许下结论。
  //
  // 不加这条会出真问题：8 个配置只比了 10 次时，bootstrap 的重采样几乎
  // 就是原样本，稳定性自然很高 → 报出 0.9+ 的"置信度"，而排名基本是随机的。
  // 这是 bootstrap 在小样本下**系统性高估**，不是随机波动。
  // 实测：不加门槛时主动策略出现"4.2 次标注达标"，明显不合理。
  const minLabels = Number.isFinite(opts?.minLabels) ? opts.minLabels : 2 * ids.length;

  const rnd = makeRng(seed);
  const comparisons = [];
  const history = [];
  let labels = 0;
  let lastConfidence = 0;
  let stopReason = STOP_REASONS.INSUFFICIENT;
  let ok = false;
  let order = [];
  let disconnected = false;

  // 合成环境里我们**知道真值**，所以可以测正确率 —— 这是 bootstrap 给不了的。
  // 真实使用中没有真值，只能测稳定性；两者之差（见 calibration）是本项目
  // 最需要说清楚的一件事。
  const trueTop = truthOrder(truth);
  const attach = (p) => {
    p.trueTop1 = trueTop[0] ?? null;
    p.estimatedTop1 = p.order?.[0] ?? null;
    p.correctTop1 = p.estimatedTop1 != null && p.estimatedTop1 === p.trueTop1;
    p.correctTop2 = topKAgreement(p.order ?? [], trueTop, 2);
    return p;
  };

  for (let step = 0; step < budget; step += 1) {
    // 先评估一次（初版没有比较记录时 confidence 恒为 0，正好不满足停止条件）
    const shouldEvaluate = labels === 0 || labels % checkEvery === 0;
    if (shouldEvaluate && comparisons.length > 0) {
      const bs = bootstrapRanking(comparisons, { resamples, seed: seed + labels });
      lastConfidence = bs.confidence;
      order = bs.topOrder;
      disconnected = !bs.fit.connected;
      // 关键：比较图不连通时**不能中止实验**，只能中止结论。
      // 图不连通恰恰说明「还有配置一次都没被比过」，正确动作是继续采样去连它，
      // 而不是收工。初版在这里 return，导致随机策略 3 次标注就"结束"了 ——
      // 那不是随机策略差，是我的语义写错了。
      if (disconnected) {
        history.push({ labels, confidence: 0, reason: STOP_REASONS.UNCONNECTED, note: '继续采样以连通比较图' });
      } else {
        const st = shouldStop({
          confidence: lastConfidence,
          labels,
          budget,
          target,
          connected: true,
          minLabels,
        });
        history.push({ labels, confidence: Number(lastConfidence.toFixed(4)), reason: st.reason });
        if (st.stop) {
          stopReason = st.reason;
          ok = st.ok;
          return attach({
            policy,
            synthetic: true,
            labels,
            confidence: lastConfidence,
            stopReason,
            ok,
            order,
            comparisons,
            history,
          });
        }
      }
    }

    const fit = fitBradleyTerry(comparisons);
    const pick = pickNextPair({ ids, comparisons, fit, strategy: policy, seed: seed + step * 977 });
    if (!pick) break;

    // 真值决定胜负：P(a 胜 b) = s_a / (s_a + s_b)
    const sa = truth.get(pick.a) ?? 1;
    const sb = truth.get(pick.b) ?? 1;
    const pa = sa / (sa + sb);
    const winner = rnd() < pa ? 'a' : 'b';
    comparisons.push({ a: pick.a, b: pick.b, winner });
    labels += 1;
  }

  // 预算烧完，最后一次评估
  if (comparisons.length > 0) {
    const bs = bootstrapRanking(comparisons, { resamples, seed: seed + 99991 });
    lastConfidence = bs.confidence;
    order = bs.topOrder;
    disconnected = !bs.fit.connected;
    if (disconnected) {
      // 预算烧完仍然不连通 → 弃权。这时**不能**报 budget-exhausted，
      // 因为那会被读成"比够了但没分出胜负"，而实际是"根本没比全"。
      stopReason = STOP_REASONS.UNCONNECTED;
      ok = false;
    } else {
      const st = shouldStop({
        confidence: lastConfidence,
        labels,
        budget,
        target,
        connected: true,
        minLabels,
      });
      stopReason = st.reason;
      ok = st.ok;
    }
    history.push({ labels, confidence: Number(lastConfidence.toFixed(4)), reason: stopReason });
  }

  return attach({
    policy,
    synthetic: true,
    labels,
    confidence: lastConfidence,
    stopReason,
    ok,
    order,
    comparisons,
    history,
  });
}

/**
 * 在同一组真值上对比多种策略。
 *
 * 两个指标，口径不同，**不能混用**：
 *
 * 1. `meanConfidence`：固定预算下平均能达到的 top-1 置信度。
 *    **永远可比**（同一预算、同一真值、同一种子族），是主指标。
 * 2. `meanLabelsToTarget`：达到 target 平均花多少标注。
 *    **只在 `reached` 比例够高时有意义**：没达标的那些记为 null 而不是 budget，
 *    否则"提前达标"和"预算烧完仍未达标"会被混成同一个数。
 */
export function comparePolicies(opts) {
  const { replicates = 5, policies = [POLICIES.ACTIVE, POLICIES.RANDOM], ...rest } = opts ?? {};
  const runs = new Map(policies.map((p) => [p, []]));

  for (let r = 0; r < replicates; r += 1) {
    const seed = (rest.seed ?? 7) + r * 1013;
    for (const p of policies) {
      runs.get(p).push(runPolicy({ ...rest, policy: p, seed }));
    }
  }

  const summarize = (list) => {
    const reached = list.filter((x) => x.stopReason === STOP_REASONS.CONFIRMED);
    const labels = reached.map((x) => x.labels);
    return {
      runs: list.length,
      reached: reached.length,
      reachRate: list.length > 0 ? reached.length / list.length : 0,
      meanLabelsToTarget: labels.length > 0 ? labels.reduce((s, v) => s + v, 0) / labels.length : null,
      meanLabelsUsed: list.reduce((s, v) => s + v.labels, 0) / list.length,
      meanConfidence: list.reduce((s, v) => s + v.confidence, 0) / list.length,
      // 正确率：只在合成环境里可得（有真值）。真实使用中没有这个数。
      accuracyTop1: list.length > 0 ? list.filter((x) => x.correctTop1).length / list.length : 0,
      accuracyTop2:
        list.length > 0 ? list.reduce((s, v) => s + (v.correctTop2 ?? 0), 0) / list.length : 0,
      stopReasons: list.reduce((m, v) => {
        m[v.stopReason] = (m[v.stopReason] ?? 0) + 1;
        return m;
      }, {}),
    };
  };

  const byPolicy = {};
  for (const p of policies) byPolicy[p] = summarize(runs.get(p));

  const base = byPolicy[POLICIES.RANDOM] ?? null;
  const best = byPolicy[POLICIES.ACTIVE] ?? null;

  let savingPct = null;
  if (
    base &&
    best &&
    base.meanLabelsToTarget != null &&
    best.meanLabelsToTarget != null &&
    base.meanLabelsToTarget > 0
  ) {
    savingPct = (1 - best.meanLabelsToTarget / base.meanLabelsToTarget) * 100;
  }

  // 主指标：固定预算下的置信度提升。与"是否达标"无关，永远可比。
  let confidenceGain = null;
  if (base && best) confidenceGain = best.meanConfidence - base.meanConfidence;

  return {
    synthetic: true,
    policies,
    byPolicy,
    active: byPolicy[POLICIES.ACTIVE] ?? null,
    random: byPolicy[POLICIES.RANDOM] ?? null,
    coverage: byPolicy[POLICIES.COVERAGE] ?? null,
    savingPct,
    confidenceGain,
    comparable: savingPct != null,
  };
}

/** 生成一组有区分度的合成真值（等比强度，最弱的 = 1）。 */
export function syntheticTruth(ids, spread = 1.8) {
  const m = new Map();
  ids.forEach((id, i) => {
    m.set(id, Number((spread ** (ids.length - 1 - i)).toFixed(6)));
  });
  return m;
}

/** 便捷：把真值换成排序后的 id 列表，用于和估计排名对比。 */
export function truthOrder(truth) {
  return [...truth.entries()].sort((x, y) => y[1] - x[1]).map(([id]) => id);
}

/** 估计排名与真值排名是否一致（Kendall tau 的简化：只看前 k 名集合）。 */
export function topKAgreement(estimated, truthList, k = 2) {
  const a = new Set(estimated.slice(0, k));
  let hit = 0;
  for (const id of truthList.slice(0, k)) if (a.has(id)) hit += 1;
  return hit / Math.min(k, truthList.length);
}

/** 重导出，方便上层只 import 一个模块。 */
export { rankOrder, fitBradleyTerry, bootstrapRanking };

/**
 * 校准曲线：bootstrap 置信度 vs 真实正确率。
 *
 * 这是本项目最重要的一个输出，因为它回答了一个 bootstrap 自己回答不了的问题：
 * **「置信度 0.9」到底意味着多少概率是对的？**
 *
 * 已知 bootstrap 稳定性的系统性问题：它衡量的是「重采样会不会给出同样的排名」，
 * 而不是「排名对不对」。配置数多、每个配置比得少时，重采样结果高度一致，
 * 稳定性虚高。校准曲线把这个偏差量化出来。
 *
 * 返回的每个桶：{ low, high, runs, meanConfidence, accuracy }
 * 空桶保留（runs=0），不要过滤掉 —— 过滤会让人以为每个区间都有样本。
 */
export function calibration(runs, buckets = [0, 0.2, 0.4, 0.6, 0.8, 1.0001]) {
  const out = [];
  for (let i = 0; i < buckets.length - 1; i += 1) {
    const low = buckets[i];
    const high = buckets[i + 1];
    const inBucket = (runs ?? []).filter((r) => r.confidence >= low && r.confidence < high);
    const hits = inBucket.filter((r) => r.correctTop1).length;
    out.push({
      low,
      high: Math.min(high, 1),
      runs: inBucket.length,
      meanConfidence:
        inBucket.length > 0 ? inBucket.reduce((s, r) => s + r.confidence, 0) / inBucket.length : null,
      accuracy: inBucket.length > 0 ? hits / inBucket.length : null,
    });
  }
  const total = (runs ?? []).length;
  const hits = (runs ?? []).filter((r) => r.correctTop1).length;
  return {
    buckets: out,
    runs: total,
    accuracy: total > 0 ? hits / total : null,
    meanConfidence: total > 0 ? (runs ?? []).reduce((s, r) => s + r.confidence, 0) / total : null,
    // 正数 = 过度自信（置信度高于实际正确率）
    overconfidence:
      total > 0
        ? (runs ?? []).reduce((s, r) => s + r.confidence, 0) / total - hits / total
        : null,
  };
}
