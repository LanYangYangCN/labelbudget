import test from 'node:test';
import assert from 'node:assert/strict';

import {
  tally,
  connectivity,
  fitBradleyTerry,
  rankOrder,
  bootstrapRanking,
} from '../src/bt.mjs';

const C = (a, b, w) => ({ a, b, winner: w });

test('tally 统计胜场与对局次数', () => {
  const t = tally([C('x', 'y', 'a'), C('x', 'y', 'a'), C('y', 'x', 'b')]);
  // 第三条 a='y' b='x' winner='b' → x 赢。所以 x 共 3 胜。
  assert.equal(t.wins.get('x'), 3);
  assert.equal(t.wins.get('y'), 0);
  assert.equal(t.games.get('x\u0000y'), 3);
  assert.equal(t.malformed, 0);
});

test('tally 把坏记录计入 malformed 而不是静默丢弃', () => {
  const t = tally([
    C('x', 'y', 'a'),
    { a: 'x', b: 'y', winner: 'z' }, // 非法 winner
    { a: 'x', b: 'x', winner: 'a' }, // 自己比自己
    { a: 'x' }, // 缺字段
    null,
  ]);
  assert.equal(t.malformed, 4);
  assert.equal(t.wins.get('x'), 1);
});

test('connectivity 识别独立分量', () => {
  const conn = connectivity([C('x', 'y', 'a'), C('p', 'q', 'b')]);
  assert.equal(conn.connected, false);
  assert.equal(conn.components.length, 2);
  assert.deepEqual(conn.components.map((g) => g.join(',')).sort(), ['p,q', 'x,y']);
});

test('connectivity 链式连接算连通', () => {
  const conn = connectivity([C('a', 'b', 'a'), C('b', 'c', 'b'), C('c', 'd', 'a')]);
  assert.equal(conn.connected, true);
  assert.equal(conn.components.length, 1);
});

test('fitBradleyTerry 恢复强弱顺序', () => {
  const comps = [];
  const truth = { a: 8, b: 4, c: 2, d: 1 };
  const ids = Object.keys(truth);
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const p = truth[ids[i]] / (truth[ids[i]] + truth[ids[j]]);
      // 用确定性的次数而非随机：强的一方赢 round(p*20) 次
      const wins = Math.round(p * 20);
      for (let k = 0; k < 20; k += 1) {
        comps.push(C(ids[i], ids[j], k < wins ? 'a' : 'b'));
      }
    }
  }
  const fit = fitBradleyTerry(comps);
  const order = rankOrder(fit).map((r) => r.id);
  assert.deepEqual(order, ['a', 'b', 'c', 'd']);
  assert.equal(fit.connected, true);
  assert.equal(fit.converged, true);
});

test('fitBradleyTerry 对全败选手仍给出有限强度（拉普拉斯平滑）', () => {
  const fit = fitBradleyTerry([C('win', 'lose', 'a'), C('win', 'lose', 'a')]);
  const lose = fit.strengths.get('lose');
  assert.ok(Number.isFinite(lose), '强度必须是有限数，不能是 0 或 -Infinity');
  assert.ok(lose > 0);
  assert.ok(Number.isFinite(fit.theta.get('lose')));
});

test('fitBradleyTerry 空输入不抛异常', () => {
  const fit = fitBradleyTerry([]);
  assert.equal(fit.strengths.size, 0);
  assert.equal(fit.connected, false);
  assert.equal(fit.converged, false);
});

test('bootstrapRanking 在强弱悬殊时给高置信度', () => {
  const comps = [];
  for (let i = 0; i < 30; i += 1) comps.push(C('strong', 'weak', 'a'));
  for (let i = 0; i < 10; i += 1) comps.push(C('strong', 'mid', 'a'));
  for (let i = 0; i < 10; i += 1) comps.push(C('mid', 'weak', 'a'));
  const bs = bootstrapRanking(comps, { resamples: 100, seed: 1 });
  assert.equal(bs.top1, 'strong');
  assert.equal(bs.top2, 'mid');
  assert.ok(bs.confidence >= 0.95, `置信度应接近 1，实际 ${bs.confidence}`);
  assert.equal(bs.resamples, 100);
});

test('bootstrapRanking 不连通时返回 0 置信度但仍给分量内排名', () => {
  const bs = bootstrapRanking([C('x', 'y', 'a'), C('p', 'q', 'b')], { resamples: 50 });
  assert.equal(bs.confidence, 0);
  assert.equal(bs.resamples, 0);
  assert.equal(bs.fit.connected, false);
  // 关键：不能是空数组。空数组会让 CLI 显示「候选 0 个」。
  assert.equal(bs.topOrder.length, 4);
});

test('bootstrapRanking 同种子可复现', () => {
  const comps = [];
  for (let i = 0; i < 12; i += 1) comps.push(C('a', 'b', i % 3 === 0 ? 'b' : 'a'));
  for (let i = 0; i < 6; i += 1) comps.push(C('a', 'c', 'a'));
  for (let i = 0; i < 6; i += 1) comps.push(C('b', 'c', 'a'));
  const x = bootstrapRanking(comps, { resamples: 60, seed: 42 });
  const y = bootstrapRanking(comps, { resamples: 60, seed: 42 });
  assert.equal(x.confidence, y.confidence);
  assert.deepEqual(x.topOrder, y.topOrder);
});

test('rankOrder 完全平局时不崩，且同输入同输出（确定性）', () => {
  // 1:1 平局在 BT 里是退化情形：强度可以任意接近，先后没有意义。
  // 所以这里**不**断言具体顺序，只断言两件事：
  //   1) 不抛异常、两个都在
  //   2) 同一份输入跑两次结果完全一致（不依赖 Map 插入顺序或浮点抖动）
  const comps = [C('b', 'a', 'a'), C('a', 'b', 'b')];
  const x = rankOrder(fitBradleyTerry(comps)).map((r) => r.id);
  const y = rankOrder(fitBradleyTerry(comps)).map((r) => r.id);
  assert.equal(x.length, 2);
  assert.deepEqual(x, y);
  assert.deepEqual([...x].sort(), ['a', 'b']);
});
