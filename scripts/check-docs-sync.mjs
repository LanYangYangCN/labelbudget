#!/usr/bin/env node
/**
 * check-docs-sync.mjs —— 文档与实现自动对账
 *
 * 六项检查，**一个统一的问题列表**：全部打印、全部影响退出码。
 * 分「硬失败 / 软问题」两个数组、只打印前者的写法，会让
 * 「README 写了代码里不存在的退出码」这种错误查得出但看不见。
 *
 * 每条检查都必须"实跑"或"读真实源码"，不能拿文档里的另一个数字当基准。
 *
 * 运行：npm run sync
 * 退出码：0 一致 · 1 不一致
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const checked = [];

const ok = (name, detail) => checked.push({ name, detail });
const bad = (name, detail) => problems.push({ name, detail });
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

function srcFiles(dir = path.join(ROOT, 'src')) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...srcFiles(p));
    else if (name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

// ── 1. 用例数：实跑 node --test，解析 TAP ─────────────────────────────────
{
  const r = spawnSync(process.execPath, ['--test'], { cwd: ROOT, encoding: 'utf8' });
  const m = /^# tests (\d+)$/m.exec(r.stdout ?? '');
  const actual = m ? Number(m[1]) : NaN;
  const declared = /当前用例\s+\*\*(\d+)\*\*\s+个/.exec(read('README.md'));
  if (!Number.isFinite(actual)) bad('用例数', '实跑 node --test 没解析出 "# tests N"');
  else if (!declared) bad('用例数', 'README 里找不到「当前用例 **N** 个」（文档缺失）');
  else if (Number(declared[1]) !== actual) bad('用例数', `README 写 ${declared[1]}，实跑 ${actual}`);
  else ok('用例数', `${actual} 个（实跑）`);
}

// ── 2. 公开导出数：实跑 import ───────────────────────────────────────────
{
  const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);
  const actual = Object.keys(mod).length;
  const declared = /当前公开导出\s+\*\*(\d+)\*\*\s+个/.exec(read('README.md'));
  if (!declared) bad('导出数', 'README 里找不到「当前公开导出 **N** 个」（文档缺失）');
  else if (Number(declared[1]) !== actual) bad('导出数', `README 写 ${declared[1]}，实跑 import 得 ${actual}`);
  else ok('导出数', `${actual} 个（实跑 import）`);
}

// ── 3. 退出码集合：README 表格 ↔ 源码里 process.exitCode 的取值 ──────────
{
  /** 取从 openIdx 处的 `{` 开始的整段花括号内容（简单配平）。 */
  function braceBlock(text, openIdx) {
    let depth = 0;
    for (let i = openIdx; i < text.length; i += 1) {
      if (text[i] === '{') depth += 1;
      else if (text[i] === '}') {
        depth -= 1;
        if (depth === 0) return text.slice(openIdx, i + 1);
      }
    }
    return '';
  }

  const texts = srcFiles().map((f) => readFileSync(f, 'utf8'));

  // 退出码不一定以字面量出现（`process.exitCode = refetchExitCode(x)` 这种）。
  // 先把 `xxxExitCode()` 的 `return N` 收成映射，再按引用展开。
  const fnReturns = new Map();
  for (const text of texts) {
    for (const m of text.matchAll(/function\s+([A-Za-z_$][\w$]*ExitCode)\s*\([^)]*\)\s*\{/g)) {
      const body = braceBlock(text, m.index + m[0].length - 1);
      const set = new Set();
      for (const r of body.matchAll(/return\s+([0-3])\s*;/g)) set.add(Number(r[1]));
      fnReturns.set(m[1], set);
    }
  }

  const codes = new Set();
  for (const text of texts) {
    // 抓整条语句而不是一个字面量：三元式 `cond ? 0 : 1` 用 `= (\d+)` 会漏掉。
    // 用 `[^;]+` 而不是 `[^;\n]+`：赋值表达式可能跨行（`rankExitCode({\n  ...\n})`）。
    for (const m of text.matchAll(/process\.exitCode\s*=\s*([^;]+);/g)) {
      const expr = m[1];
      for (const n of expr.matchAll(/\b([0-3])\b/g)) codes.add(Number(n[1]));
      for (const ref of expr.matchAll(/\b([A-Za-z_$][\w$]*ExitCode)\b/g)) {
        for (const c of fnReturns.get(ref[1]) ?? []) codes.add(c);
      }
    }
    // 上面只覆盖「赋值语句里直接写了函数名」。但常见写法是
    //   const exit = rankExitCode({...});  ...  process.exitCode = exit;
    // ——赋值语句里只有一个局部变量名，函数名早就不见了。
    // 所以再补一条：只要 `*ExitCode(` 在源码里被**调用**过，它的返回码就可达。
    // 漏收集会让对账少一个码，而少的那一头正好是文档写对了、代码被误判成没写。
    for (const call of text.matchAll(/\b([A-Za-z_$][\w$]*ExitCode)\s*\(/g)) {
      for (const c of fnReturns.get(call[1]) ?? []) codes.add(c);
    }
  }

  const readme = read('README.md');
  const start = readme.indexOf('### 5.2 退出码');
  const end = readme.indexOf('### 5.3', start);
  const block = start >= 0 && end > start ? readme.slice(start, end) : '';
  const docCodes = new Set(
    block
      .split('\n')
      .map((l) => /^\|\s*`([0-3])`/.exec(l))
      .filter(Boolean)
      .map((m) => Number(m[1])),
  );

  if (docCodes.size === 0) bad('退出码', 'README 里找不到退出码表（文档缺失）');
  else {
    const missing = [...codes].filter((c) => !docCodes.has(c));
    const extra = [...docCodes].filter((c) => !codes.has(c));
    if (missing.length || extra.length)
      bad('退出码', `代码有文档没写: [${missing.join(', ')}]；文档有代码没有: [${extra.join(', ')}]`);
    else ok('退出码', `${[...codes].sort().join('/')} 一致`);
  }
}

// ── 4. 命令表：README ↔ cli.mjs 的 switch case ───────────────────────────
{
  const cli = read('src/cli.mjs');
  const codeCmds = new Set();
  // 必须以字母开头：`--version` / `--help` / `-h` 是全局开关，不是子命令
  for (const m of cli.matchAll(/case '([a-z][a-z-]*)':/g)) codeCmds.add(m[1]);
  for (const skip of ['version', 'help']) codeCmds.delete(skip);

  const readme = read('README.md');
  const start = readme.indexOf('## 4. 命令');
  const end = readme.indexOf('## 5.', start);
  const block = start >= 0 && end > start ? readme.slice(start, end) : '';
  const docCmds = new Set(
    block
      .split('\n')
      .filter((l) => l.startsWith('| `'))
      .map((l) => /^\|\s*`([a-z][a-z-]*)/.exec(l))
      .filter(Boolean)
      .map((m) => m[1]),
  );
  // 代码侧已经去掉了 version/help，文档侧必须同步去掉，
  // 否则会报「文档有代码没有」——而它们本来就不是子命令，只是别名。
  for (const skip of ['version', 'help']) docCmds.delete(skip);

  const missing = [...codeCmds].filter((c) => !docCmds.has(c));
  const extra = [...docCmds].filter((c) => !codeCmds.has(c));
  if (docCmds.size === 0) bad('命令表', 'README 里找不到命令表（文档缺失）');
  else if (missing.length || extra.length)
    bad('命令表', `代码有文档没写: [${missing.join(', ')}]；文档有代码没有: [${extra.join(', ')}]`);
  else ok('命令表', `${docCmds.size} 个子命令一致`);
}

// ── 5. 停止原因：README 表格 ↔ STOP_REASONS ──────────────────────────────
{
  const { STOP_REASONS } = await import(pathToFileURL(path.join(ROOT, 'src', 'design.mjs')).href);
  const codeSet = new Set(Object.values(STOP_REASONS));
  const readme = read('README.md');
  const start = readme.indexOf('### 5.3 停止原因');
  const end = readme.indexOf('## 6.', start);
  const block = start >= 0 && end > start ? readme.slice(start, end) : '';
  const docSet = new Set(
    block
      .split('\n')
      .map((l) => /^\|\s*`([a-z-]+)`/.exec(l))
      .filter(Boolean)
      .map((m) => m[1]),
  );

  const missing = [...codeSet].filter((v) => !docSet.has(v));
  const extra = [...docSet].filter((v) => !codeSet.has(v));
  if (docSet.size === 0) bad('停止原因', 'README 里找不到停止原因表（文档缺失）');
  else if (missing.length || extra.length)
    bad('停止原因', `代码有文档没写: [${missing.join(', ')}]；文档有代码没有: [${extra.join(', ')}]`);
  else ok('停止原因', `${docSet.size} 种原因一致`);
}

// ── 6. 零运行时依赖：两个依赖段都必须为空 ────────────────────────────────
{
  const pkg = JSON.parse(read('package.json'));
  const deps = Object.keys(pkg.dependencies ?? {});
  const dev = Object.keys(pkg.devDependencies ?? {});
  if (deps.length || dev.length)
    bad('零依赖', `dependencies=[${deps.join(', ')}] devDependencies=[${dev.join(', ')}]`);
  else ok('零依赖', '运行时与开发依赖均为 0');
}

// ── 输出 ─────────────────────────────────────────────────────────────────
for (const c of checked) console.log(`  ✓ ${c.name.padEnd(10)} ${c.detail}`);
if (problems.length > 0) {
  console.log('');
  for (const p of problems) console.log(`  ✗ ${p.name.padEnd(10)} ${p.detail}`);
  console.log(`\n${checked.length}/${checked.length + problems.length} 项一致，${problems.length} 项不一致`);
  process.exitCode = 1;
} else {
  console.log(`\n${checked.length}/${checked.length} 项一致`);
}
