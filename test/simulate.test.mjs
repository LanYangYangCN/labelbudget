import test from 'node:test';
import assert from 'node:assert/strict';

import {
  runPolicy,
  comparePolicies,
  calibration,
  syntheticTruth,
  truthOrder,
  topKAgreement,
  POLICIES,
  ALL_POLICIES,
} from '../src/simulate.mjs';
import { STOP_REASONS } from '../src/design.mjs';

const IDS = ['a', 'b', 'c', 'd'];
const TRUTH = syntheticTruth(IDS, 2);

test('syntheticTruth 严格递减且最弱为 1', () => {
  assert.deepEqual(truthOrder(TRUTH), IDS);
  assert.equal(TRUTH.get('d'), 1);
});

test('runPolicy 同种子完全可复现', () => {
  const a = runPolicy({ ids: IDS, truth: TRUTH, budget: 30, target: 0.9, seed: 3, resamples: 20 });
  const b = runPolicy({ ids: IDS, truth: TRUTH, budget: 30, target: 0.9, seed: 3, resamples: 20 });
  assert.equal(a.labels, b.labels);
  assert.equal(a.confidence, b.confidence);
  assert.deepEqual(a.order, b.order);
  assert.deepEqual(a.comparisons, b.comparisons);
});

test('runPolicy 在样本量低于 2×候选数前不允许 confirmed', () => {
  // 预算刚好给到门槛以下：绝不该出现 confirmed
  const r = runPolicy({
    ids: IDS,
    truth: TRUTH,
    budget: IDS.length * 2 - 1,
    target: 0.5, // 故意设一个很容易达到的目标
    seed: 1,
    resamples: 20,
  });
  assert.notEqual(r.stopReason, STOP_REASONS.CONFIRMED);
  assert.equal(r.ok, false);
});

test('runPolicy 比较图始终连通（有连通性修复）', () => {
  const r = runPolicy({ ids: IDS, truth: TRUTH, budget: 20, target: 0.9, seed: 9, resamples: 20 });
  const seen = new Set();
  for (const c of r.comparisons) {
    seen.add(c.a);
    seen.add(c.b);
  }
  assert.equal(seen.size, IDS.length, '所有候选都必须至少被比较过一次');
});

test('runPolicy 记录正确率（合成环境有真值）', () => {
  const r = runPolicy({ ids: IDS, truth: TRUTH, budget: 60, target: 0.99, seed: 2, resamples: 30 });
  assert.equal(typeof r.correctTop1, 'boolean');
  assert.equal(r.trueTop1, 'a');
  assert.equal(r.estimatedTop1, r.order[0]);
  assert.ok(r.correctTop2 >= 0 && r.correctTop2 <= 1);
});

test('comparePolicies 三种策略都有完整汇总', () => {
  const r = comparePolicies({
    ids: IDS,
    truth: TRUTH,
    budget: 30,
    target: 0.9,
    replicates: 2,
    seed: 5,
    resamples: 20,
    policies: ALL_POLICIES,
  });
  assert.equal(r.synthetic, true);
  for (const p of ALL_POLICIES) {
    const s = r.byPolicy[p];
    assert.ok(s, `缺少策略 ${p} 的汇总`);
    assert.equal(s.runs, 2);
    assert.ok(s.meanConfidence >= 0 && s.meanConfidence <= 1);
    assert.ok(s.accuracyTop1 >= 0 && s.accuracyTop1 <= 1);
    assert.ok(Object.keys(s.stopReasons).length > 0);
  }
  // active 与 random 的别名必须指向同一对象
  assert.equal(r.active, r.byPolicy[POLICIES.ACTIVE]);
  assert.equal(r.random, r.byPolicy[POLICIES.RANDOM]);
});

test('comparePolicies 的 savingPct 只在两边都有达标样本时给出', () => {
  const r = comparePolicies({
    ids: IDS,
    truth: TRUTH,
    budget: 5, // 远不够达标
    target: 0.99,
    replicates: 2,
    seed: 5,
    resamples: 10,
  });
  assert.equal(r.savingPct, null);
  assert.equal(r.comparable, false);
  // 但 confidenceGain 仍然给出（固定预算下永远可比）
  assert.equal(typeof r.confidenceGain, 'number');
});

test('calibration 桶覆盖所有 run，且空桶保留', () => {
  const runs = [];
  for (const p of ALL_POLICIES) {
    runs.push(runPolicy({ ids: IDS, truth: TRUTH, budget: 25, target: 0.9, policy: p, seed: 4, resamples: 15 }));
  }
  const cal = calibration(runs);
  assert.equal(cal.runs, runs.length);
  const bucketTotal = cal.buckets.reduce((s, b) => s + b.runs, 0);
  assert.equal(bucketTotal, runs.length, '每个 run 必须落进且只落进一个桶');
  assert.equal(cal.buckets.length, 5);
  for (const b of cal.buckets) {
    if (b.runs === 0) {
      assert.equal(b.meanConfidence, null);
      assert.equal(b.accuracy, null);
    } else {
      assert.ok(b.accuracy >= 0 && b.accuracy <= 1);
    }
  }
});

test('calibration 的 overconfidence = 平均置信度 − 正确率', () => {
  const fake = [
    { confidence: 0.9, correctTop1: true },
    { confidence: 0.9, correctTop1: false },
  ];
  const cal = calibration(fake);
  assert.equal(cal.meanConfidence, 0.9);
  assert.equal(cal.accuracy, 0.5);
  assert.ok(Math.abs(cal.overconfidence - 0.4) < 1e-12);
});

test('topKAgreement 只比前 k 名集合', () => {
  assert.equal(topKAgreement(['a', 'b', 'c'], ['a', 'c', 'b'], 1), 1);
  assert.equal(topKAgreement(['a', 'b', 'c'], ['a', 'c', 'b'], 2), 0.5);
  assert.equal(topKAgreement(['x', 'y'], ['a', 'b'], 2), 0);
});
