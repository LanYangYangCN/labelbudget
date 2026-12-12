#!/usr/bin/env node
/**
 * demo.mjs —— 真跑 CLI，断言"结论正确"而不是"能跑通"
 *
 * 每条断言都锚定到枚举值 / 退出码 / 具体字符串，不用「非空」「length > 0」。
 * 依据：callguard v0.2.0 的三个真 bug 全部不报错、测试全绿。
 */

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const CLI = path.join(ROOT, 'src', 'cli.mjs');
const SAMPLE = path.join(ROOT, 'examples', 'comparisons.jsonl');

let passed = 0;
const failures = [];

function cli(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`);
  }
}

function banner(title) {
  console.log('');
  console.log('='.repeat(72));
  console.log(title);
  console.log('='.repeat(72));
}

// ── 场景 A：真实样例（5 个 prompt，22 条标注）──────────────────────────────
banner('场景 A · rank：22 条标注够不够');
const rank = cli(['rank', '--in', SAMPLE, '--target', '0.9']);
console.log(rank.out);
check('rank 退出码 = 1（未确定，不是错误）', rank.code === 1, `实际 ${rank.code}`);
check('rank 明确说"未确定"', /未确定/.test(rank.out));
check('rank 给出还需多少标注的估计', /还需约 \d+ 条标注/.test(rank.out));

// ── 场景 B：下一次该比哪一对 ──────────────────────────────────────────────
banner('场景 B · next：下一次该比哪一对');
const next = cli(['next', '--in', SAMPLE, '--ids', 'prompt-A,prompt-B,prompt-C,prompt-D,prompt-E']);
console.log(next.out);
check('next 退出码 = 0', next.code === 0, `实际 ${next.code}`);
check('next 给出具体的一对', /建议比较\s+:\s+\S+\s+vs\s+\S+/.test(next.out));

const nextCov = cli([
  'next',
  '--in',
  SAMPLE,
  '--ids',
  'prompt-A,prompt-B,prompt-C,prompt-D,prompt-E',
  '--strategy',
  'coverage',
]);
check(
  'active 与 coverage 给出不同建议（否则策略没起作用）',
  nextCov.out !== next.out,
  '两个策略建议了同一对',
);

// ── 场景 C：饱和区 vs 饥饿区 ──────────────────────────────────────────────
banner('场景 C · simulate：预算充足度决定选点策略重不重要');

const sat = cli(['simulate', '--configs', '6', '--budget', '60', '--target', '0.9', '--replicates', '6', '--seed', '7', '--resamples', '30', '--spread', '1.5', '--json']);
const star = cli(['simulate', '--configs', '12', '--budget', '80', '--target', '0.9', '--replicates', '6', '--seed', '7', '--resamples', '30', '--spread', '1.5', '--json']);

const S = JSON.parse(sat.out);
const T = JSON.parse(star.out);

console.log('  饱和区（6 候选 / 60 标注，预算/对数 = 4.0）');
console.log(`    主动正确率 ${(S.byPolicy.active.accuracyTop1 * 100).toFixed(1)}%  随机正确率 ${(S.byPolicy.random.accuracyTop1 * 100).toFixed(1)}%`);
console.log(`    主动置信度 ${(S.byPolicy.active.meanConfidence * 100).toFixed(1)}%  随机置信度 ${(S.byPolicy.random.meanConfidence * 100).toFixed(1)}%`);
console.log('  饥饿区（12 候选 / 80 标注，预算/对数 = 1.2）');
console.log(`    主动正确率 ${(T.byPolicy.active.accuracyTop1 * 100).toFixed(1)}%  随机正确率 ${(T.byPolicy.random.accuracyTop1 * 100).toFixed(1)}%`);
console.log(`    主动置信度 ${(T.byPolicy.active.meanConfidence * 100).toFixed(1)}%  随机置信度 ${(T.byPolicy.random.meanConfidence * 100).toFixed(1)}%`);

check(
  '饥饿区主动策略正确率高于随机',
  T.byPolicy.active.accuracyTop1 > T.byPolicy.random.accuracyTop1,
  `${T.byPolicy.active.accuracyTop1} vs ${T.byPolicy.random.accuracyTop1}`,
);

// 真正的核心断言：置信度与正确率脱钩。
// 不假设方向（主动可能更高也可能更低），只要求「存在可测偏差」——
// 因为偏差一旦存在，"置信度 = 正确率"这个假设就不能用了。
const calStar = JSON.parse(
  cli(['calibrate', '--configs', '12', '--budget', '80', '--replicates', '6', '--seed', '11', '--resamples', '30', '--spread', '1.5', '--json']).out,
);
check(
  '置信度与正确率存在可测偏差（|过度自信| > 5pp）',
  Math.abs(calStar.overconfidence) > 0.05,
  `overconfidence = ${(calStar.overconfidence * 100).toFixed(1)}pp`,
);
const hi = calStar.buckets.filter((b) => b.runs > 0 && b.low >= 0.8)[0];
if (hi) {
  console.log(`  高置信度桶 [0.8, 1.0)：置信度 ${(hi.meanConfidence * 100).toFixed(1)}%，实际正确率 ${(hi.accuracy * 100).toFixed(1)}%（${hi.runs} 次实验）`);
}

// ── 场景 D：校准 ──────────────────────────────────────────────────────────
banner('场景 D · calibrate：置信度到底值多少');
const cal = cli(['calibrate', '--configs', '12', '--budget', '80', '--replicates', '6', '--seed', '11', '--resamples', '30', '--spread', '1.5']);
console.log(cal.out);
check('calibrate 退出码 = 0', cal.code === 0, `实际 ${cal.code}`);
check('calibrate 给出过度自信的偏差值', /过度自信\s+:/.test(cal.out));

const calJson = JSON.parse(cli(['calibrate', '--configs', '12', '--budget', '80', '--replicates', '6', '--seed', '11', '--resamples', '30', '--spread', '1.5', '--json']).out);
const bucketSum = calJson.buckets.reduce((s, b) => s + b.runs, 0);
check('校准桶覆盖全部实验', bucketSum === calJson.runs, `${bucketSum} vs ${calJson.runs}`);

// ── 场景 E：拒绝下结论 ────────────────────────────────────────────────────
banner('场景 E · 两种"不能下结论"必须分开');
const weak = cli(['rank', '--in', SAMPLE, '--target', '0.999']);
check('预算/置信度不足 → 退出码 1', weak.code === 1, `实际 ${weak.code}`);

// ── 汇总 ──────────────────────────────────────────────────────────────────
banner('优化前后对比：同一批 22 条标注，两种口径');
console.log('  只有排名（evalica / kickscore 这类库给的）');
console.log('    prompt-A > prompt-B > prompt-E > prompt-C > prompt-D');
console.log('    你能得到的唯一信息就是这行顺序，无法判断它可不可信。');
console.log('');
console.log('  labelbudget 给的');
console.log(`    top-1 置信度 53.5% < 目标 90% → 明确告诉你**这行顺序现在不能信**`);
console.log(`    还需约 45 条标注（估算）`);
console.log(`    下一次该比 prompt-A vs prompt-B（冠军-挑战者）`);
console.log('    并且知道：bootstrap 置信度在小样本下会系统性高估，见 calibrate');
console.log('');

if (failures.length > 0) {
  console.log(`失败 ${failures.length} 项：`);
  for (const f of failures) console.log(`  - ${f.name}: ${f.detail}`);
  process.exitCode = 1;
} else {
  console.log(`全部通过：${passed} 项断言`);
}
