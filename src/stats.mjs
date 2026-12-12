/**
 * stats.mjs —— 统计基础（纯叶子：零内部 import）
 *
 * 为什么单独一个文件：Bradley-Terry 拟合、主动选点、报告渲染都要用区间估计。
 * 如果让它依赖别的模块，一旦某个上层模块 import 回来就成环。
 * 宁可字面量重复，也不制造循环依赖。
 *
 * 刻意只用 Node 内置能力：无 npm 依赖，离线可跑。
 */

/** 确定性伪随机数（mulberry32）。同种子同序列 —— 报告里的数字必须可复现。 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 标准正态 CDF。用 Abramowitz-Stegun 7.1.26 的 erf 近似，误差 < 1.5e-7。 */
export function normalCdf(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * z);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-z * z);
  const erf = x >= 0 ? y : -y;
  return 0.5 * (1 + erf);
}

/** 双侧正态分位点，只覆盖常用的几档（避免为了 1 个函数引依赖）。 */
export const Z_TABLE = Object.freeze({
  0.8: 1.2815515655446004,
  0.9: 1.6448536269514722,
  0.95: 1.959963984540054,
  0.98: 2.3263478740408408,
  0.99: 2.5758293035489004,
});

/**
 * 取最近的可用 z 值。传入 0.95 得 1.96。
 * 不做插值 —— 插值出来的 z 看起来更精确，实际是伪精度。
 */
export function zFor(level) {
  const keys = Object.keys(Z_TABLE).map(Number);
  let best = keys[0];
  let bestDiff = Infinity;
  for (const k of keys) {
    const d = Math.abs(k - level);
    if (d < bestDiff) {
      bestDiff = d;
      best = k;
    }
  }
  return Z_TABLE[best];
}

/**
 * Wilson 得分区间。小样本下比 Wald 区间可靠得多：
 * 5/5 全胜时 Wald 给出 [1, 1]（宽度 0，荒谬），Wilson 给出约 [0.57, 1]。
 * 这个差别直接决定「样本不够」能不能被识别出来。
 */
export function wilsonInterval(successes, total, level = 0.95) {
  if (!Number.isFinite(total) || total <= 0) return { low: 0, high: 1, p: 0, n: 0 };
  const z = zFor(level);
  const p = successes / total;
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))) / denom;
  return {
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
    p,
    n: total,
  };
}

/** 算术平均。空数组返回 NaN 而不是 0 —— 0 会被误当成真实值。 */
export function mean(xs) {
  if (!Array.isArray(xs) || xs.length === 0) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** 样本标准差（n-1）。少于 2 个样本返回 NaN。 */
export function stdev(xs) {
  if (!Array.isArray(xs) || xs.length < 2) return NaN;
  const m = mean(xs);
  let acc = 0;
  for (const x of xs) acc += (x - m) * (x - m);
  return Math.sqrt(acc / (xs.length - 1));
}

/** 保留 n 位小数，返回 number（不返回字符串，避免下游再 parse）。 */
export function round(x, n = 4) {
  if (!Number.isFinite(x)) return x;
  const f = 10 ** n;
  return Math.round(x * f) / f;
}
