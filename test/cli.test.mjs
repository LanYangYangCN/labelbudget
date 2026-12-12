import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const CLI = path.join(ROOT, 'src', 'cli.mjs');

function run(args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function withFile(lines, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), 'lb-'));
  const file = path.join(dir, 'c.jsonl');
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const C = (a, b, w) => ({ a, b, winner: w });

test('rank：强信号数据 → 退出码 0（已确定）', () => {
  const lines = [];
  // a 压倒性最强，样本量远超 2×候选数
  for (let i = 0; i < 24; i += 1) lines.push(C('a', 'b', 'a'));
  for (let i = 0; i < 16; i += 1) lines.push(C('a', 'c', 'a'));
  for (let i = 0; i < 16; i += 1) lines.push(C('b', 'c', 'a'));
  withFile(lines, (file) => {
    const r = run(['rank', '--in', file, '--target', '0.9']);
    assert.equal(r.code, 0, `期望 0，实际 ${r.code}\n${r.out}${r.err}`);
    assert.match(r.out, /已确定/);
  });
});

test('rank：弱信号数据 → 退出码 1（未确定，不是错误）', () => {
  const lines = [];
  for (let i = 0; i < 6; i += 1) lines.push(C('a', 'b', i % 2 === 0 ? 'a' : 'b'));
  for (let i = 0; i < 6; i += 1) lines.push(C('a', 'c', i % 2 === 0 ? 'a' : 'b'));
  for (let i = 0; i < 6; i += 1) lines.push(C('b', 'c', i % 2 === 0 ? 'a' : 'b'));
  withFile(lines, (file) => {
    const r = run(['rank', '--in', file, '--target', '0.95']);
    assert.equal(r.code, 1, `期望 1，实际 ${r.code}\n${r.out}${r.err}`);
    assert.match(r.out, /未确定/);
  });
});

test('rank：比较图不连通 → 退出码 3（证据不足）', () => {
  withFile([C('x', 'y', 'a'), C('p', 'q', 'b')], (file) => {
    const r = run(['rank', '--in', file]);
    assert.equal(r.code, 3, `期望 3，实际 ${r.code}\n${r.out}${r.err}`);
    assert.match(r.out, /不连通/);
    // 排名区不能是空的：候选数必须是 4
    assert.match(r.out, /候选配置\s+:\s+4 个/);
  });
});

test('rank：样本量低于 2×候选数 → 退出码 3，即使置信度看起来很高', () => {
  // 3 个候选 → 门槛 6 条，这里只给 3 条
  withFile([C('a', 'b', 'a'), C('a', 'c', 'a'), C('b', 'c', 'a')], (file) => {
    const r = run(['rank', '--in', file, '--target', '0.5']);
    assert.equal(r.code, 3, `期望 3，实际 ${r.code}\n${r.out}${r.err}`);
    assert.match(r.out, /样本不足/);
  });
});

test('rank：--json 输出可解析且带退出码字段', () => {
  withFile([C('a', 'b', 'a'), C('a', 'b', 'a'), C('a', 'c', 'a'), C('b', 'c', 'b')], (file) => {
    const r = run(['rank', '--in', file, '--json']);
    const j = JSON.parse(r.out);
    assert.equal(typeof j.exitCode, 'number');
    assert.equal(j.exitCode, r.code);
    assert.equal(j.connected, true);
    assert.equal(j.labels, 4);
    assert.equal(j.ranking.length, 3);
    assert.equal(j.ranking[0].rank, 1);
  });
});

test('rank：文件不存在 → 退出码 2（用法错误，不是数据问题）', () => {
  const r = run(['rank', '--in', '/nonexistent/nope.jsonl']);
  assert.equal(r.code, 2);
  assert.match(r.err, /读不了/);
});

test('next：给出建议比较且包含两个候选', () => {
  withFile([C('a', 'b', 'a'), C('a', 'b', 'b')], (file) => {
    const r = run(['next', '--in', file, '--ids', 'a,b,c']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /建议比较\s+:\s+\S+\s+vs\s+\S+/);
    // c 还没出现过，必须被接进来
    assert.match(r.out, /c/);
  });
});

test('next：非法 --strategy → 退出码 2', () => {
  withFile([C('a', 'b', 'a')], (file) => {
    const r = run(['next', '--in', file, '--ids', 'a,b', '--strategy', 'bogus']);
    assert.equal(r.code, 2);
    assert.match(r.err, /--strategy/);
  });
});

test('数值开关缺值 → 退出码 2（不能静默退化成 1）', () => {
  const r = run(['simulate', '--configs', '6', '--budget']);
  assert.equal(r.code, 2, `期望 2，实际 ${r.code}\n${r.out}${r.err}`);
  assert.match(r.err, /--budget 需要一个值/);
});

test('simulate --json：三种策略齐全且 synthetic 为 true', () => {
  const r = run(['simulate', '--configs', '4', '--budget', '20', '--replicates', '1', '--resamples', '10', '--json']);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.equal(j.synthetic, true);
  assert.equal(j.configs, 4);
  for (const p of ['active', 'coverage', 'random']) {
    assert.ok(j.byPolicy[p], `缺少 ${p}`);
    assert.equal(j.byPolicy[p].runs, 1);
  }
});

test('simulate 文本输出包含预算充足度判定', () => {
  const r = run(['simulate', '--configs', '5', '--budget', '60', '--replicates', '1', '--resamples', '10']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /预算 \/ 对数/);
  assert.match(r.out, /saturated|balanced|starved/);
});

test('calibrate 文本输出含置信度区间表与结论', () => {
  const r = run(['calibrate', '--configs', '4', '--budget', '20', '--replicates', '1', '--resamples', '10']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /置信度区间/);
  assert.match(r.out, /过度自信/);
  assert.match(r.out, /结论/);
});

test('version 与 help 都是退出码 0', () => {
  assert.equal(run(['version']).code, 0);
  const h = run(['help']);
  assert.equal(h.code, 0);
  assert.match(h.out, /退出码/);
});

test('未知命令 → 退出码 2', () => {
  const r = run(['nonsense']);
  assert.equal(r.code, 2);
  assert.match(r.err, /未知命令/);
});

test('坏行被计数而不是静默丢弃', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lb-bad-'));
  const file = path.join(dir, 'c.jsonl');
  writeFileSync(
    file,
    [
      JSON.stringify(C('a', 'b', 'a')),
      '{ this is not json',
      JSON.stringify({ a: 'a' }), // 缺 b
      JSON.stringify(C('a', 'b', 'a')),
    ].join('\n') + '\n',
    'utf8',
  );
  try {
    const r = run(['rank', '--in', file, '--json']);
    const j = JSON.parse(r.out);
    assert.equal(j.malformed, 2);
    assert.equal(j.labels, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
