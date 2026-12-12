import test from 'node:test';
import assert from 'node:assert/strict';

import { fitBradleyTerry } from '../src/bt.mjs';
import {
  pairKey,
  pairCounts,
  winProb,
  scorePairs,
  pickNextPair,
  shouldStop,
  estimateRemaining,
  budgetAdequacy,
  STOP_REASONS,
} from '../src/design.mjs';

const C = (a, b, w) => ({ a, b, winner: w });

test('pairKey 与顺序无关', () => {
  assert.equal(pairKey('a', 'b'), pairKey('b', 'a'));
  assert.notEqual(pairKey('a', 'b'), pairKey('a', 'c'));
});

test('pairCounts 统计每一对的次数', () => {
  const c = pairCounts([C('a', 'b', 'a'), C('b', 'a', 'b'), C('a', 'c', 'a')]);
  assert.equal(c.get(pairKey('a', 'b')), 2);
  assert.equal(c.get(pairKey('a', 'c')), 1);
  assert.equal(c.get(pairKey('b', 'c')), undefined);
});

test('winProb 单调且在 0.5 处对称', () => {
  assert.equal(winProb(0, 0), 0.5);
  assert.ok(winProb(1, 0) > 0.5);
  assert.ok(winProb(0, 1) < 0.5);
  assert.ok(Math.abs(winProb(1, 0) + winProb(0, 1) - 1) < 1e-12);
  // 极端值不返回 NaN
  assert.equal(winProb(1000, 0), 1);
  assert.equal(winProb(-1000, 0), 0);
});

test('pickNextPair 先修连通性：把没出现过的配置接进来', () => {
  const comps = [C('a', 'b', 'a'), C('a', 'b', 'b')];
  const fit = fitBradleyTerry(comps);
  const pick = pickNextPair({ ids: ['a', 'b', 'c'], comparisons: comps, fit });
  const involved = [pick.a, pick.b];
  assert.ok(involved.includes('c'), `建议里必须包含未出现过的 c，实际 ${involved.join(' vs ')}`);
  assert.match(pick.reason, /还没被比过/);
});

test('pickNextPair active 在覆盖完整后建议冠亚军对', () => {
  const comps = [];
  // 三对都比过至少一次，a 明显最强
  for (let i = 0; i < 5; i += 1) comps.push(C('a', 'b', 'a'));
  for (let i = 0; i < 3; i += 1) comps.push(C('a', 'c', 'a'));
  for (let i = 0; i < 3; i += 1) comps.push(C('b', 'c', 'a'));
  const fit = fitBradleyTerry(comps);
  // step=11，11 % 4 === 3 → 触发探索。为了测冠军-挑战者，用 step=12 的记录数
  const comps2 = comps.concat([C('b', 'c', 'b')]);
  const fit2 = fitBradleyTerry(comps2);
  const pick = pickNextPair({ ids: ['a', 'b', 'c'], comparisons: comps2, fit: fit2 });
  assert.deepEqual([pick.a, pick.b].sort(), ['a', 'b']);
  assert.match(pick.reason, /冠军-挑战者/);
  void fit;
});

test('pickNextPair coverage 选比得最少的一对', () => {
  const comps = [C('a', 'b', 'a'), C('a', 'b', 'a'), C('a', 'c', 'a')];
  const fit = fitBradleyTerry(comps);
  const pick = pickNextPair({ ids: ['a', 'b', 'c'], comparisons: comps, fit, strategy: 'coverage' });
  assert.deepEqual([pick.a, pick.b].sort(), ['b', 'c']);
  assert.match(pick.reason, /最少/);
});

test('pickNextPair random 同种子可复现', () => {
  const comps = [C('a', 'b', 'a')];
  const fit = fitBradleyTerry(comps);
  const x = pickNextPair({ ids: ['a', 'b', 'c'], comparisons: comps, fit, strategy: 'random', seed: 5 });
  const y = pickNextPair({ ids: ['a', 'b', 'c'], comparisons: comps, fit, strategy: 'random', seed: 5 });
  assert.deepEqual([x.a, x.b], [y.a, y.b]);
});

test('pickNextPair 候选不足返回 null', () => {
  assert.equal(pickNextPair({ ids: ['a'], comparisons: [], fit: fitBradleyTerry([]) }), null);
});

test('scorePairs 覆盖所有组合且分数降序', () => {
  const comps = [C('a', 'b', 'a'), C('a', 'c', 'a'), C('b', 'c', 'b')];
  const fit = fitBradleyTerry(comps);
  const scored = scorePairs({ ids: ['a', 'b', 'c'], comparisons: comps, fit });
  assert.equal(scored.length, 3);
  for (let i = 1; i < scored.length; i += 1) {
    assert.ok(scored[i - 1].score >= scored[i].score, '必须按分数降序');
  }
});

test('shouldStop：置信度达标 → confirmed 且 ok', () => {
  const r = shouldStop({ confidence: 0.96, labels: 40, budget: 60, target: 0.95 });
  assert.equal(r.stop, true);
  assert.equal(r.reason, STOP_REASONS.CONFIRMED);
  assert.equal(r.ok, true);
});

test('shouldStop：预算烧完但没达标 → budget-exhausted 且 ok=false', () => {
  const r = shouldStop({ confidence: 0.4, labels: 60, budget: 60, target: 0.95 });
  assert.equal(r.stop, true);
  assert.equal(r.reason, STOP_REASONS.BUDGET);
  assert.equal(r.ok, false);
});

test('shouldStop：图不连通 → 弃权，不是"预算用完"', () => {
  const r = shouldStop({ confidence: 0.99, labels: 99, budget: 60, target: 0.95, connected: false });
  assert.equal(r.stop, true);
  assert.equal(r.reason, STOP_REASONS.UNCONNECTED);
  assert.equal(r.ok, false);
});

test('shouldStop：样本量低于门槛时不因置信度高就通过', () => {
  const r = shouldStop({ confidence: 1, labels: 2, budget: 60, target: 0.9, minLabels: 10 });
  assert.equal(r.stop, false);
  assert.equal(r.reason, STOP_REASONS.INSUFFICIENT);
});

test('estimateRemaining 达标时为 0，未达标时为正且标记为估算', () => {
  assert.equal(estimateRemaining({ confidence: 0.99, labels: 40, target: 0.9 }).remaining, 0);
  const r = estimateRemaining({ confidence: 0.4, labels: 20, target: 0.9 });
  assert.ok(r.remaining > 0);
  assert.equal(r.rough, true);
});

test('budgetAdequacy 三档区间与建议', () => {
  const sat = budgetAdequacy(5, 60); // 10 对，比值 6
  assert.equal(sat.regime, 'saturated');
  assert.equal(sat.pairs, 10);
  assert.match(sat.advice, /减少候选/);

  const bal = budgetAdequacy(5, 20); // 10 对，比值 2
  assert.equal(bal.regime, 'balanced');

  const star = budgetAdequacy(12, 40); // 66 对，比值 0.6
  assert.equal(star.regime, 'starved');
  assert.match(star.advice, /必须主动选点/);
});
