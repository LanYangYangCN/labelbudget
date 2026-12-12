/**
 * bt.mjs —— Bradley-Terry 强度拟合 + 排名置信度（纯叶子：零内部 import）
 *
 * 模型：P(i 胜 j) = s_i / (s_i + s_j)，s_i = exp(theta_i) > 0。
 * 用 MM（minorization-maximization）迭代求解，即经典的
 *
 *     s_i ← w_i / Σ_j ( n_ij / (s_i + s_j) )
 *
 * 为什么不用梯度下降：MM 单调收敛、不需要调学习率、不需要外部优化库。
 * 代价是收敛到局部最优 —— 但 BT 的对数似然是凹的，所以这个"局部"就是全局。
 *
 * 一条必须写明的处理：w_i 加了 0.5 的拉普拉斯平滑。
 * 不加的话全败选手 s_i = 0 → theta = -Infinity → 后续所有相对比较都出 NaN。
 * 平滑会轻微压缩强弱差距，这是**有意的**：宁可保守，不要给出 -Inf 这种假精度。
 */

const EPS = 1e-12;

/**
 * @typedef {{ a: string, b: string, winner: 'a'|'b' }} Comparison
 */

/** 把比较记录整理成计数表。 */
export function tally(comparisons) {
  const ids = new Set();
  const wins = new Map();
  const games = new Map(); // key: `${a}\u0000${b}`（a<b 归一化）→ 次数
  let malformed = 0;

  for (const c of comparisons ?? []) {
    if (!c || typeof c.a !== 'string' || typeof c.b !== 'string') {
      malformed += 1;
      continue;
    }
    if (c.a === c.b) {
      malformed += 1;
      continue;
    }
    if (c.winner !== 'a' && c.winner !== 'b') {
      malformed += 1;
      continue;
    }
    ids.add(c.a);
    ids.add(c.b);
    if (!wins.has(c.a)) wins.set(c.a, 0);
    if (!wins.has(c.b)) wins.set(c.b, 0);
    const w = c.winner === 'a' ? c.a : c.b;
    wins.set(w, wins.get(w) + 1);
    const key = c.a < c.b ? `${c.a}\u0000${c.b}` : `${c.b}\u0000${c.a}`;
    games.set(key, (games.get(key) ?? 0) + 1);
  }

  return { ids: [...ids], wins, games, malformed };
}

/**
 * 比较图是否连通。不连通时 BT 的强度只在各连通分量内可比，
 * 跨分量的排名是**任意**的 —— 必须拒绝下结论，而不是给一个看起来正常的排名。
 */
export function connectivity(comparisons) {
  const { ids } = tally(comparisons);
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (x) => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(x) !== r) {
      const nx = parent.get(x);
      parent.set(x, r);
      x = nx;
    }
    return r;
  };
  const union = (x, y) => {
    const rx = find(x);
    const ry = find(y);
    if (rx !== ry) parent.set(rx, ry);
  };
  for (const c of comparisons ?? []) {
    if (!c || typeof c.a !== 'string' || typeof c.b !== 'string') continue;
    if (!parent.has(c.a) || !parent.has(c.b)) continue;
    union(c.a, c.b);
  }
  const roots = new Map();
  for (const id of ids) {
    const r = find(id);
    if (!roots.has(r)) roots.set(r, []);
    roots.get(r).push(id);
  }
  const components = [...roots.values()].map((g) => g.sort());
  return { connected: components.length <= 1, components };
}

/**
 * 拟合 BT 强度。
 * @returns {{strengths: Map<string, number>, theta: Map<string, number>,
 *            iterations: number, converged: boolean, wins: Map, games: Map,
 *            malformed: number, connected: boolean}}
 */
export function fitBradleyTerry(comparisons, opts = {}) {
  const maxIter = Number.isFinite(opts.maxIterations) ? opts.maxIterations : 500;
  const tol = Number.isFinite(opts.tolerance) ? opts.tolerance : 1e-9;
  const smoothing = Number.isFinite(opts.smoothing) ? opts.smoothing : 0.5;

  const { ids, wins, games, malformed } = tally(comparisons);
  const conn = connectivity(comparisons);

  if (ids.length === 0) {
    return {
      strengths: new Map(),
      theta: new Map(),
      iterations: 0,
      converged: false,
      wins,
      games,
      malformed,
      connected: false,
    };
  }

  // 邻接：id → [{other, n}]。n 加 1 是伪计数，理由见下面平滑那段。
  const adj = new Map(ids.map((id) => [id, []]));
  const oppCount = new Map(ids.map((id) => [id, 0]));
  for (const [key, n] of games) {
    const [x, y] = key.split('\u0000');
    adj.get(x).push({ other: y, n: n + 1 });
    adj.get(y).push({ other: x, n: n + 1 });
    oppCount.set(x, oppCount.get(x) + 1);
    oppCount.set(y, oppCount.get(y) + 1);
  }

  // 平滑必须**守恒**：每一对选手加 1 场虚拟对局，双方各得 0.5 胜。
  // 只给胜场加 0.5 而不动对局数会破坏 Σ胜场 = Σ对局数，
  // 于是 MM 迭代根本没有不动点 —— 实测 20000 轮仍不收敛，
  // 而 smoothing=0 时 46 轮就收敛。这是测试反过来救实现的典型案例。
  const w = new Map();
  for (const id of ids) w.set(id, (wins.get(id) ?? 0) + smoothing * oppCount.get(id));

  // 初值：胜率比例。不用全 1，能少迭代很多轮。
  const s = new Map();
  const totalGames = new Map(ids.map((id) => [id, 0]));
  for (const id of ids) {
    let t = 0;
    for (const e of adj.get(id)) t += e.n;
    totalGames.set(id, t);
  }
  for (const id of ids) {
    const t = totalGames.get(id) || 1;
    s.set(id, Math.max(w.get(id) / t, EPS));
  }

  let iterations = 0;
  let converged = false;
  for (let it = 0; it < maxIter; it += 1) {
    iterations = it + 1;
    let maxRel = 0;
    const next = new Map();
    for (const id of ids) {
      let denom = 0;
      for (const e of adj.get(id)) {
        denom += e.n / (s.get(id) + s.get(e.other));
      }
      const val = denom > 0 ? w.get(id) / denom : s.get(id);
      next.set(id, val > 0 ? val : EPS);
      const rel = Math.abs(val - s.get(id)) / Math.max(Math.abs(s.get(id)), EPS);
      if (rel > maxRel) maxRel = rel;
    }
    for (const [k, v] of next) s.set(k, v);
    // 注意：**不能**在循环里做归一化。
    // BT 的 MM 迭代在尺度上是等变的（s 是解，c·s 也是解），归一化会移动不动点，
    // 于是"相对变化 < tol"这个判据永远达不到 —— 实测 10000 轮仍不收敛。
    // 归一化只在最后做一次，仅用于让不同次拟合的强度可比。
    if (maxRel < tol) {
      converged = true;
      break;
    }
  }

  // 统一尺度：几何均值归 1（BT 只定义相对强度）
  let logSum = 0;
  for (const id of ids) logSum += Math.log(s.get(id));
  const shift = Math.exp(-logSum / ids.length);
  for (const id of ids) s.set(id, s.get(id) * shift);

  const theta = new Map();
  for (const id of ids) theta.set(id, Math.log(s.get(id)));

  return {
    strengths: s,
    theta,
    iterations,
    converged,
    wins,
    games,
    malformed,
    connected: conn.connected,
    components: conn.components,
  };
}

/** 按强度降序排名；同强度按 id 字典序（保证确定性，不靠 Map 插入顺序）。 */
export function rankOrder(fit) {
  return [...fit.strengths.entries()]
    .sort((x, y) => (y[1] !== x[1] ? y[1] - x[1] : x[0] < y[0] ? -1 : 1))
    .map(([id, strength]) => ({ id, strength, theta: fit.theta.get(id) }));
}

/**
 * 用 bootstrap 估计「排名是否可信」。
 *
 * 为什么是 bootstrap 而不是正态近似：BT 的 theta 标准误没有简单闭式，
 * 而 delta 方法在样本很少（这正是本工具的适用场景）时表现很差。
 * bootstrap 重采样比较记录，天然覆盖"某对选手只比过 1 次"这种情况。
 *
 * 返回的 confidence 是**点估计第一名在重采样里仍是第一名的比例**。
 * 注意这是「稳定性」不是「正确性」—— 真实第一名错了，bootstrap 也会稳定地错。
 * 这一点写在 README 的边界里，不藏。
 */
export function bootstrapRanking(comparisons, opts = {}) {
  const resamples = Number.isFinite(opts.resamples) ? opts.resamples : 200;
  const seed = Number.isFinite(opts.seed) ? opts.seed : 20261212;

  const base = fitBradleyTerry(comparisons, opts);
  if (!base.connected || base.strengths.size < 2) {
    return {
      fit: base,
      resamples: 0,
      confidence: 0,
      pairConfidence: 0,
      // 仍然给出**分量内**的排名：不连通时跨分量不可比，但分量内是可比的。
      // 初版这里返回空数组，导致 CLI 的排名区整段空白、候选数显示 0 个 ——
      // 用户看到的是"什么都没有"，而实际是"有 4 个配置，只是分成了两组"。
      topOrder: rankOrder(base).map((r) => r.id),
      top1: undefined,
      top2: undefined,
      top1Counts: new Map(),
      orderCounts: new Map(),
    };
  }

  const truthOrder = rankOrder(base).map((r) => r.id);
  const top1 = truthOrder[0];
  const top2 = truthOrder[1];

  // 本地 PRNG，不污染全局
  let a = seed >>> 0;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const n = comparisons.length;
  const top1Counts = new Map();
  const orderCounts = new Map();
  let done = 0;

  for (let r = 0; r < resamples; r += 1) {
    const sample = new Array(n);
    for (let i = 0; i < n; i += 1) sample[i] = comparisons[Math.floor(rnd() * n)];
    const f = fitBradleyTerry(sample, { ...opts, maxIterations: 200 });
    if (!f.connected) continue; // 重采样把图拆散了 → 这一轮弃权，不投负票
    const ord = rankOrder(f).map((x) => x.id);
    top1Counts.set(ord[0], (top1Counts.get(ord[0]) ?? 0) + 1);
    orderCounts.set(`${ord[0]}>${ord[1]}`, (orderCounts.get(`${ord[0]}>${ord[1]}`) ?? 0) + 1);
    done += 1;
  }

  const confidence = done > 0 ? (top1Counts.get(top1) ?? 0) / done : 0;
  const pairConfidence = done > 0 ? (orderCounts.get(`${top1}>${top2}`) ?? 0) / done : 0;

  return {
    fit: base,
    resamples: done,
    confidence,
    pairConfidence,
    top1,
    top2,
    topOrder: truthOrder,
    top1Counts,
    orderCounts,
  };
}
