#!/usr/bin/env node
// `_shell` 组的正/负验证：直接跑生产 structure.mjs + 生产 structure.json，组名不改。
//   正例：真实 AppShell.tsx → 退出码 0，stdout 出现 `PASS _shell`；
//   负例：只改临时仓库里的 AppShell.tsx 副本（删一个 required 类）→ 退出码 1，
//         且 FAIL 行同时点名 `_shell` 与该类名。
// 脚本和清单都原样复制、不做任何 key 替换，避免“改个 key 就绿”的假测试。
//
// 用法：node tools/ui-parity/structure-shell.test.mjs
import {
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const shell = JSON.parse(readFileSync(join(here, 'structure.json'), 'utf8'))._shell;
if (!shell) throw new Error('structure.json 缺少 _shell 组');
if (!shell.file || !Array.isArray(shell.required) || shell.required.length === 0) {
  throw new Error('_shell 必须有 file 和非空 required');
}
if (shell.enforce !== true || !Array.isArray(shell.baseline) || shell.baseline.length !== 0) {
  throw new Error('_shell 必须 enforce=true 且 baseline=[]，否则 PASS 会被 baseline 兜住');
}

/** 在临时仓库跑原版 structure.mjs + 原版 structure.json；mutate 只改 AppShell 副本。 */
function run(mutate = (source) => source) {
  const root = mkdtempSync(join(tmpdir(), 'structure-shell-'));
  try {
    mkdirSync(join(root, 'tools/ui-parity'), { recursive: true });
    mkdirSync(dirname(join(root, shell.file)), { recursive: true });
    cpSync(join(here, 'structure.mjs'), join(root, 'tools/ui-parity/structure.mjs'));
    cpSync(join(here, 'structure.json'), join(root, 'tools/ui-parity/structure.json'));
    writeFileSync(
      join(root, shell.file),
      mutate(readFileSync(resolve(repo, shell.file), 'utf8')),
      'utf8',
    );
    // 沙箱里子进程不能用管道 stdio（EPERM），输出落临时文件再读；退出码照常拿。
    const log = join(root, 'out.log');
    const fd = openSync(log, 'w');
    let status;
    try {
      ({ status } = spawnSync(process.execPath, [join(root, 'tools/ui-parity/structure.mjs'), '_shell'], {
        stdio: ['ignore', fd, fd],
      }));
    } finally {
      closeSync(fd);
    }
    return { status, out: readFileSync(log, 'utf8') };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const positive = run();
if (positive.status !== 0 || !positive.out.includes('PASS _shell')) {
  throw new Error(
    `_shell 正例应退出 0 且打印 PASS _shell，实际 ${positive.status}：\n${positive.out}`,
  );
}

const removed = shell.required[0];
const pattern = new RegExp(
  `(?<![A-Za-z0-9-])${removed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9-])`,
  'g',
);
const negative = run((source) => source.replace(pattern, ''));
const failLine = negative.out.split(/\r?\n/).find((line) => line.startsWith('FAIL ')) ?? '';
if (negative.status !== 1) {
  throw new Error(`_shell 负例应退出 1，实际 ${negative.status}：\n${negative.out}`);
}
if (!failLine.includes('_shell') || !failLine.includes(removed)) {
  throw new Error(
    `_shell 负例的 FAIL 行应点名 _shell 和 ${removed}，实际：${failLine || '(无 FAIL 行)'}\n${negative.out}`,
  );
}

console.log(`PASS _shell 正例（${shell.required.length} 项全部命中真实 AppShell.tsx）`);
console.log(`PASS _shell 负例（副本删 ${removed} → 退出 1：${failLine}）`);
