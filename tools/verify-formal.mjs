#!/usr/bin/env node
/**
 * dsh-rpc-fix / tools/verify-formal.mjs — 一键形式化验证入口
 *
 * 用法（在本包根目录或任意目录执行均可）：
 *   node tools/verify-formal.mjs               # Verus proofs/*.rs + tests/formal-exhaustive.mjs
 *   node tools/verify-formal.mjs --negative    # 追加负向对照（默认对照修复前提交 b164d7a:lib/index.js，或 --neg-ref=<commit|rev:path>）
 *
 * 可选环境变量：
 *   VERUS_BIN   Verus 可执行文件路径（默认 PATH 中的 verus）
 *   NODE_BIN    Node 可执行文件路径（默认 process.execPath）
 *
 * 负向对照会把旧版 index.js 写到 lib/.formal-negative-<pid>.mjs（保证 ./compat.cjs 相对解析），
 * 跑完在 finally 中强制删除，不留临时文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const args = process.argv.slice(2);
const wantNegative = args.includes('--negative');
const negRefArg = args.find((a) => a.startsWith('--neg-ref='));
const negRefRaw = negRefArg ? negRefArg.slice('--neg-ref='.length) : 'b164d7a:lib/index.js';
// 只给 commit 号/分支名时自动补 :lib/index.js，避免 git show 输出 commit patch 文本
const negRef = negRefRaw.includes(':') ? negRefRaw : `${negRefRaw}:lib/index.js`;

const VERUS_BIN = process.env.VERUS_BIN || 'verus';
const NODE_BIN = process.env.NODE_BIN || process.execPath;

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', windowsHide: true, ...opts });
  return { code: r.status ?? (r.error ? 1 : 0), stdout: r.stdout || '', stderr: r.stderr || '', error: r.error };
}

let allOk = true;
let verusTotal = 0;
const proofsDir = path.join(ROOT, 'proofs');
const proofFiles = fs.readdirSync(proofsDir).filter((f) => f.endsWith('.rs')).sort();

console.log('== Verus proofs ==');
for (const f of proofFiles) {
  const full = path.join(proofsDir, f);
  const r = run(VERUS_BIN, [full, '--triggers-mode', 'silent']);
  const m = /verification results::\s*(\d+)\s+verified,\s*(\d+)\s+errors/.exec(r.stdout + r.stderr);
  const n = m ? Number(m[1]) : 0;
  const errs = m ? Number(m[2]) : -1;
  const pass = r.code === 0 && errs === 0;
  if (!pass) allOk = false;
  verusTotal += n;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${f}: ${n} verified, ${errs} errors (exit=${r.code})`);
  if (!pass) console.log((r.stdout + '\n' + r.stderr).slice(-4000));
}
console.log(`Verus total: ${verusTotal} verified across ${proofFiles.length} files`);

console.log('\n== Bounded exhaustive (real JS) ==');
const pos = run(NODE_BIN, [path.join(ROOT, 'tests', 'formal-exhaustive.mjs')], {
  env: { ...process.env, RPC_FIX_FORMAL_REPORT: '-' },
});
const posLine = pos.stdout.trim().split(/\r?\n/).filter((l) => l.includes('formal-exhaustive:')).pop() || '(no summary line)';
console.log(`${pos.code === 0 ? 'PASS' : 'FAIL'} ${posLine}`);
for (const l of pos.stdout.trim().split(/\r?\n/)) if (/^(PASS|FAIL) G\d/.test(l)) console.log('  ' + l);
if (pos.code !== 0) {
  allOk = false;
  const fm = /"sampleFailures":\s*\[([\s\S]*?)\]/.exec(pos.stdout);
  if (fm) console.log(fm[1].slice(0, 2000));
}

if (wantNegative) {
  console.log(`\n== Negative control (${negRef}) ==`);
  const g = run('git', ['show', negRef], { maxBuffer: 16 * 1024 * 1024 });
  if (g.code !== 0) {
    allOk = false;
    console.log(`FAIL git show ${negRef}: ${g.stderr.trim()}`);
  } else {
    const tmpModule = path.join(ROOT, 'lib', `.formal-negative-${process.pid}.mjs`);
    try {
      fs.writeFileSync(tmpModule, g.stdout, 'utf8');
      const neg = run(NODE_BIN, [path.join(ROOT, 'tests', 'formal-exhaustive.mjs')], {
        env: {
          ...process.env,
          RPC_FIX_FORMAL_INDEX: tmpModule,
          RPC_FIX_FORMAL_REPORT: '-',
          DSH_RPC_FIX_LOG: process.platform === 'win32' ? 'NUL' : '/dev/null',
        },
      });
      const m = /formal-exhaustive:\s*(\d+)\/(\d+)\s+invariant checks ok,\s*(\d+)\s+failed/.exec(neg.stdout);
      const failed = m ? Number(m[3]) : 0;
      // 负向对照的预期是旧实现确实被抓出失败（exit != 0 且 failed > 0）
      const pass = neg.code !== 0 && failed > 0;
      console.log(`${pass ? 'PASS' : 'FAIL'} negative control caught ${failed} failing checks (exit=${neg.code}) — expected non-zero failures on pre-fix code`);
      for (const l of neg.stdout.trim().split(/\r?\n/)) if (/^FAIL G\d/.test(l)) console.log('  ' + l);
      if (!pass) {
        allOk = false;
        console.log('Negative control tail:\n' + neg.stdout.slice(-1500) + neg.stderr.slice(-1500));
      }
    } finally {
      try { fs.rmSync(tmpModule, { force: true }); } catch {}
    }
  }
}

console.log(`\n===== verify-formal: ${allOk ? 'ALL PASS' : 'FAILED'} =====`);
process.exit(allOk ? 0 : 1);
