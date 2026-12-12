#!/usr/bin/env node
/**
 * labelbudget CLI —— 有限标注预算下的策略选择
 *
 * 退出码（全项目统一）：
 *   0 已确定（置信度达标、比较图连通、样本量够）
 *   1 未确定（预算烧完或置信度不足）—— 这是**正常的中间状态**，不是错误
 *   2 用法错误
 *   3 证据不足（比较图不连通 / 样本量低于门槛）—— 拒绝下结论
 *
 * 3 与 1 必须分开：1 是"比了但没分出胜负"，3 是"根本没比全，连胜负都谈不上"。
 * 合成一个会让 CI 把"数据没准备好"当成"策略变差了"。
 *
 * 不用 process.exit()：管道里会丢未 flush 的 stdout。只用 process.exitCode。
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { fitBradleyTerry, rankOrder, bootstrapRanking } from './bt.mjs';
import { pickNextPair, shouldStop, estimateRemaining, STOP_REASONS, pairCounts, scorePairs, budgetAdequacy } from './design.mjs';
import { comparePolicies, calibration, syntheticTruth, runPolicy, POLICIES, ALL_POLICIES } from './simulate.mjs';
import { wilsonInterval } from './stats.mjs';

const VERSION = '0.1.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 参数解析：`--k v` / `--flag` / 重复的 `--code x --code y` 聚成数组。 */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (!tok.startsWith('--')) {
      out._.push(tok);
      continue;
    }
    const key = tok.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      if (out[key] === undefined) out[key] = true;
      else if (Array.isArray(out[key])) out[key].push(true);
      else out[key] = [out[key], true];
      continue;
    }
    i += 1;
    if (out[key] === undefined) out[key] = next;
    else if (Array.isArray(out[key])) out[key].push(next);
    else out[key] = [out[key], next];
  }
  return out;
}

/**
 * 字符串数字先转数字再用。`Number.isFinite('2')` 是 false，直接用会让参数被静默忽略。
 *
 * 必须挡掉布尔值：`--budget` 后面没跟值时，parseArgs 会把它设成 `true`，
 * 而 `Number(true) === 1` —— 预算会静默变成 1，跑出来"1 条标注就 100% 置信度"。
 * 这个坑实测踩到过，看起来像算法出错，其实是参数解析。
 */
function intArg(v, dflt) {
  if (typeof v !== 'string' && typeof v !== 'number') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : dflt;
}

function numArg(v, dflt) {
  if (typeof v !== 'string' && typeof v !== 'number') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

/** 需要数值的开关如果只给了名字没给值，直接报用法错误，不要静默用默认值。 */
function requireValues(args, names) {
  for (const name of names) {
    if (args[name] === true) return `--${name} 需要一个值`;
  }
  return null;
}

function fail(msg) {
  process.stderr.write(`labelbudget: ${msg}\n`);
  process.exitCode = 2;
  return null;
}

/** 读比较记录：支持 JSONL（默认）与 JSON 数组。 */
function readComparisons(file) {
  const text = readFileSync(file, 'utf8');
  const trimmed = text.trim();
  if (trimmed === '') return { comparisons: [], malformed: 0 };
  if (trimmed.startsWith('[')) {
    const arr = JSON.parse(trimmed);
    return { comparisons: arr, malformed: 0 };
  }
  const comparisons = [];
  let malformed = 0;
  for (const line of trimmed.split('\n')) {
    const s = line.trim();
    if (s === '' || s.startsWith('#')) continue;
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj.a === 'string' && typeof obj.b === 'string') comparisons.push(obj);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return { comparisons, malformed };
}

/** 置信度是否可信：每个配置至少要比 2 次。见 simulate.mjs 里的同名门槛。 */
function confidenceReliable(labels, ids) {
  return labels >= 2 * ids.length;
}

function rankExitCode({ connected, labels, ids, confidence, target }) {
  // 显式分支而不是三元式：对账脚本按 `return <数字>;` 收集"代码用到的退出码集合"，
  // 写成 `return cond ? 0 : 1;` 会让 1 收不到 —— 检查口径漏掉一个码，锁就给了虚假绿灯。
  if (!connected) return 3;
  if (!confidenceReliable(labels, ids)) return 3;
  if (confidence >= target) return 0;
  return 1;
}

// ── rank ──────────────────────────────────────────────────────────────────
function cmdRank(args) {
  const file = args.in;
  if (typeof file !== 'string') return fail('rank 需要 --in <comparisons.jsonl>');
  const target = numArg(args.target, 0.9);
  const resamples = intArg(args.resamples, 200);
  const json = args.json === true;

  let loaded;
  try {
    loaded = readComparisons(file);
  } catch (err) {
    return fail(`读不了 ${file}: ${err.message}`);
  }
  const { comparisons, malformed } = loaded;

  if (comparisons.length === 0) {
    process.stderr.write('labelbudget: 没有任何比较记录，无法排名\n');
    process.exitCode = 3;
    return;
  }

  const bs = bootstrapRanking(comparisons, { resamples });
  const order = bs.topOrder.map((id, i) => {
    const r = rankOrder(bs.fit).find((x) => x.id === id);
    return { rank: i + 1, id, strength: Number((r?.strength ?? 0).toFixed(6)) };
  });

  const ids = order.map((o) => o.id);
  const labels = comparisons.length;
  const reliable = confidenceReliable(labels, ids);
  const exit = rankExitCode({
    connected: bs.fit.connected,
    labels,
    ids,
    confidence: bs.confidence,
    target,
  });

  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: exit === 0,
          exitCode: exit,
          labels,
          malformed,
          confidence: Number(bs.confidence.toFixed(4)),
          pairConfidence: Number((bs.pairConfidence ?? 0).toFixed(4)),
          confidenceReliable: reliable,
          resamples: bs.resamples,
          connected: bs.fit.connected,
          components: bs.fit.components ?? [],
          target,
          stopReason: exit === 0 ? STOP_REASONS.CONFIRMED : exit === 3 ? STOP_REASONS.INSUFFICIENT : STOP_REASONS.BUDGET,
          ranking: order,
          estimateRemaining: estimateRemaining({ confidence: bs.confidence, labels, target }).remaining,
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    const lines = [];
    lines.push('[labelbudget rank] 排名与置信度');
    lines.push('');
    lines.push(`  比较记录      : ${labels} 条${malformed > 0 ? `（另有 ${malformed} 条无法解析）` : ''}`);
    lines.push(`  候选配置      : ${ids.length} 个`);
    lines.push(`  bootstrap     : ${bs.resamples} 次重采样（种子固定，可复现）`);
    lines.push('');
    lines.push('  排名');
    for (const r of order) {
      lines.push(`    ${String(r.rank).padStart(2)}. ${r.id.padEnd(16)} 强度 ${r.strength.toFixed(4)}`);
    }
    lines.push('');
    lines.push('  判定');
    if (!bs.fit.connected) {
      lines.push(`    比较图不连通：${(bs.fit.components ?? []).length} 个独立分量`);
      lines.push('    各分量之间没有任何比较记录，跨分量的排名是任意的 —— 拒绝下结论。');
    } else if (!reliable) {
      lines.push(`    样本不足：${labels} 条 < 门槛 ${2 * ids.length} 条（每配置至少 2 次）`);
      lines.push('    bootstrap 在小样本下会系统性高估置信度，所以这里不采信它。');
    } else if (exit === 0) {
      lines.push(`    已确定：top-1 置信度 ${(bs.confidence * 100).toFixed(1)}% ≥ 目标 ${(target * 100).toFixed(0)}%`);
    } else {
      const rem = estimateRemaining({ confidence: bs.confidence, labels, target }).remaining;
      lines.push(`    未确定：top-1 置信度 ${(bs.confidence * 100).toFixed(1)}% < 目标 ${(target * 100).toFixed(0)}%`);
      lines.push(`    按当前选点策略估计还需约 ${rem} 条标注（估算，非实测）`);
    }
    process.stdout.write(lines.join('\n') + '\n');
  }

  process.exitCode = exit;
}

// ── next ──────────────────────────────────────────────────────────────────
function cmdNext(args) {
  const file = args.in;
  if (typeof file !== 'string') return fail('next 需要 --in <comparisons.jsonl>');
  const idsArg = args.ids;
  if (typeof idsArg !== 'string') return fail('next 需要 --ids a,b,c（候选全集，不能只给出现过的）');
  const strategy = typeof args.strategy === 'string' ? args.strategy : POLICIES.ACTIVE;
  if (!ALL_POLICIES.includes(strategy)) {
    return fail(`--strategy 只能是 ${ALL_POLICIES.join(' / ')}，收到 ${strategy}`);
  }

  let loaded;
  try {
    loaded = readComparisons(file);
  } catch (err) {
    return fail(`读不了 ${file}: ${err.message}`);
  }
  const ids = idsArg.split(',').map((s) => s.trim()).filter(Boolean);
  if (ids.length < 2) return fail('--ids 至少要两个候选');

  const fit = fitBradleyTerry(loaded.comparisons);
  const pick = pickNextPair({ ids, comparisons: loaded.comparisons, fit, strategy });
  if (!pick) return fail('无法给出建议：候选不足或数据异常');

  const counts = pairCounts(loaded.comparisons);
  const n = counts.get(pick.a < pick.b ? `${pick.a}\u0000${pick.b}` : `${pick.b}\u0000${pick.a}`) ?? 0;

  if (args.json === true) {
    process.stdout.write(
      JSON.stringify({ strategy, a: pick.a, b: pick.b, timesCompared: n, reason: pick.reason }, null, 2) + '\n',
    );
  } else {
    const lines = [];
    lines.push('[labelbudget next] 下一次该比哪一对');
    lines.push('');
    lines.push(`  策略          : ${strategy}`);
    lines.push(`  建议比较      : ${pick.a}  vs  ${pick.b}`);
    lines.push(`  这一对已比过  : ${n} 次`);
    lines.push(`  理由          : ${pick.reason}`);
    if (loaded.comparisons.length === 0) {
      lines.push('');
      lines.push('  还没有任何比较记录，先从覆盖面开始。');
    }
    process.stdout.write(lines.join('\n') + '\n');
  }
  process.exitCode = 0;
}

// ── simulate ──────────────────────────────────────────────────────────────
function cmdSimulate(args) {
  const n = intArg(args.configs, 8);
  if (n < 2) return fail('--configs 至少为 2');
  const budget = intArg(args.budget, 60);
  const target = numArg(args.target, 0.9);
  const replicates = intArg(args.replicates, 5);
  const seed = intArg(args.seed, 7);
  const resamples = intArg(args.resamples, 40);
  const spread = numArg(args.spread, 1.6);
  const json = args.json === true;

  const ids = Array.from({ length: n }, (_, i) => `C${String(i + 1).padStart(2, '0')}`);
  const truth = syntheticTruth(ids, spread);

  const r = comparePolicies({
    ids,
    truth,
    budget,
    target,
    replicates,
    seed,
    resamples,
    checkEvery: 4,
    policies: ALL_POLICIES,
  });

  if (json) {
    process.stdout.write(
      JSON.stringify(
        {
          synthetic: true,
          configs: n,
          budget,
          target,
          spread,
          replicates,
          seed,
          ...r,
        },
        null,
        2,
      ) + '\n',
    );
    process.exitCode = 0;
    return;
  }

  const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(1)}%`);
  const lines = [];
  lines.push('[labelbudget simulate] 同样预算下，选点策略值不值');
  lines.push('');
  lines.push(`  环境          : ${n} 个候选，预算 ${budget} 条标注，目标置信度 ${pct(target)}`);
  lines.push(`  真值          : 等比强度（最强/最弱 = ${spread}^${n - 1}），合成数据，非真实标注`);
  lines.push(`  重复          : ${replicates} 次，种子 ${seed}（同种子结果可复现）`);
  lines.push('');
  lines.push('  策略              top-1 置信度   top-1 正确率   平均用掉标注');
  for (const p of ALL_POLICIES) {
    const s = r.byPolicy[p];
    lines.push(
      `  ${p.padEnd(16)}  ${pct(s.meanConfidence).padStart(12)}  ${pct(s.accuracyTop1).padStart(12)}  ${s.meanLabelsUsed.toFixed(1).padStart(12)}`,
    );
  }
  lines.push('');
  lines.push('  结论');
  if (r.confidenceGain != null) {
    lines.push(`    置信度提升    : ${(r.confidenceGain * 100).toFixed(1)} 个百分点（主动 − 随机）`);
  }
  const accGain = r.active && r.random ? r.active.accuracyTop1 - r.random.accuracyTop1 : null;
  if (accGain != null) {
    lines.push(`    正确率提升    : ${(accGain * 100).toFixed(1)} 个百分点（主动 − 随机）`);
  }
  lines.push('');
  const ad = budgetAdequacy(n, budget);
  lines.push('  预算充足度');
  lines.push(`    对数          : ${ad.pairs} 对（${n} 个候选两两组合）`);
  lines.push(`    预算 / 对数   : ${ad.ratio}（${ad.regime}）`);
  lines.push(`    建议          : ${ad.advice}`);
  lines.push('');
  lines.push('  注意：置信度与正确率**不是一回事**，两者可能反向变动。');
  lines.push('        要看清这个偏差，跑 `labelbudget calibrate`。');

  process.stdout.write(lines.join('\n') + '\n');
  process.exitCode = 0;
}

// ── calibrate ─────────────────────────────────────────────────────────────
function cmdCalibrate(args) {
  const n = intArg(args.configs, 8);
  if (n < 2) return fail('--configs 至少为 2');
  const budget = intArg(args.budget, 60);
  const target = numArg(args.target, 0.9);
  const replicates = intArg(args.replicates, 5);
  const seed = intArg(args.seed, 11);
  const resamples = intArg(args.resamples, 40);
  const spread = numArg(args.spread, 1.6);
  const json = args.json === true;

  const ids = Array.from({ length: n }, (_, i) => `C${String(i + 1).padStart(2, '0')}`);
  const truth = syntheticTruth(ids, spread);

  const runs = [];
  for (let r = 0; r < replicates; r += 1) {
    for (const p of ALL_POLICIES) {
      runs.push(runPolicy({ ids, truth, budget, target, policy: p, seed: seed + r * 1013, resamples, checkEvery: 4 }));
    }
  }
  const cal = calibration(runs);

  if (json) {
    process.stdout.write(JSON.stringify({ synthetic: true, configs: n, budget, target, spread, replicates, seed, ...cal }, null, 2) + '\n');
    process.exitCode = 0;
    return;
  }

  const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(1)}%`);
  const lines = [];
  lines.push('[labelbudget calibrate] bootstrap 置信度到底值多少');
  lines.push('');
  lines.push(`  样本          : ${cal.runs} 次独立实验（${n} 个候选 × 预算 ${budget} × ${replicates} 重复 × 3 策略）`);
  lines.push('');
  lines.push('  置信度区间        实验数   平均置信度   实际正确率   偏差');
  for (const b of cal.buckets) {
    const label = `[${b.low.toFixed(1)}, ${b.high.toFixed(1)})`;
    if (b.runs === 0) {
      lines.push(`  ${label.padEnd(16)}  ${String(0).padStart(6)}    ${'—'.padStart(10)}   ${'—'.padStart(10)}   ${'—'.padStart(6)}`);
      continue;
    }
    const bias = b.meanConfidence - b.accuracy;
    lines.push(
      `  ${label.padEnd(16)}  ${String(b.runs).padStart(6)}    ${pct(b.meanConfidence).padStart(10)}   ${pct(b.accuracy).padStart(10)}   ${(bias >= 0 ? '+' : '') + (bias * 100).toFixed(1)}pp`,
    );
  }
  lines.push('');
  lines.push('  整体');
  lines.push(`    平均置信度    : ${pct(cal.meanConfidence)}`);
  lines.push(`    实际正确率    : ${pct(cal.accuracy)}`);
  lines.push(
    `    过度自信      : ${cal.overconfidence == null ? '—' : (cal.overconfidence >= 0 ? '+' : '') + (cal.overconfidence * 100).toFixed(1) + 'pp'}`,
  );
  lines.push('');
  if (cal.overconfidence != null && cal.overconfidence > 0.05) {
    lines.push('    结论：置信度**高于**实际正确率。不要拿它当"答案对不对"的保证。');
  } else if (cal.overconfidence != null && cal.overconfidence < -0.05) {
    lines.push('    结论：置信度**低于**实际正确率（保守）。它会让你多花标注，但不会误导。');
  } else {
    lines.push('    结论：置信度与实际正确率基本对齐（偏差在 ±5pp 内）。');
  }
  lines.push('    提醒：这是合成环境的结果。真实数据没有真值，这个校准值本身也要重新估。');

  process.stdout.write(lines.join('\n') + '\n');
  process.exitCode = 0;
}

// ── 入口 ──────────────────────────────────────────────────────────────────
const USAGE = `labelbudget ${VERSION} —— 有限标注预算下的策略选择

用法：
  labelbudget rank      --in <comparisons.jsonl> [--target 0.9] [--resamples 200] [--json]
  labelbudget next      --in <comparisons.jsonl> --ids a,b,c [--strategy active|coverage|random] [--json]
  labelbudget simulate  [--configs 8] [--budget 60] [--target 0.9] [--replicates 5] [--seed 7] [--json]
  labelbudget calibrate [--configs 8] [--budget 60] [--target 0.9] [--replicates 5] [--seed 11] [--json]
  labelbudget version | help

输入格式（--in）：JSONL，一行一条
  {"a":"prompt-A","b":"prompt-B","winner":"a"}

退出码：
  0  已确定（置信度达标、比较图连通、样本量够）
  1  未确定（预算烧完或置信度不足）—— 正常中间状态，不是错误
  2  用法错误
  3  证据不足（比较图不连通 / 样本量低于门槛）—— 拒绝下结论

  1 与 3 分开是刻意的：1 是"比了但没分出胜负"，3 是"根本没比全"。
`;

/** 各子命令里必须是数值的开关。集中声明，避免每处各写一遍漏掉一个。 */
const NUMERIC_FLAGS = {
  rank: ['target', 'resamples'],
  next: [],
  simulate: ['configs', 'budget', 'target', 'replicates', 'seed', 'resamples', 'spread'],
  calibrate: ['configs', 'budget', 'target', 'replicates', 'seed', 'resamples', 'spread'],
};

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];

  const numeric = NUMERIC_FLAGS[cmd];
  if (numeric) {
    const bad = requireValues(args, numeric);
    if (bad) {
      process.stderr.write(`labelbudget: ${bad}\n`);
      process.exitCode = 2;
      return;
    }
  }

  switch (cmd) {
    case 'rank':
      return cmdRank(args);
    case 'next':
      return cmdNext(args);
    case 'simulate':
      return cmdSimulate(args);
    case 'calibrate':
      return cmdCalibrate(args);
    case 'version':
    case '--version':
      process.stdout.write(`labelbudget ${VERSION}\n`);
      return;
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      process.stdout.write(USAGE);
      return;
    default:
      process.stderr.write(`labelbudget: 未知命令 ${cmd}\n\n${USAGE}`);
      process.exitCode = 2;
  }
}

// 只有作为入口执行时才跑 main()。
// 直接调用 main() 会让 `import './cli.mjs'` 在测试里触发真实的参数解析与退出码，
// 测试结果就取决于谁先 import —— 这类"测试互相污染"极难定位。
const invokedDirectly =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) main();

export { parseArgs, intArg, numArg, readComparisons, confidenceReliable, rankExitCode };
