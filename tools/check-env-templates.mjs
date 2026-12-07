#!/usr/bin/env node
/**
 * 环境变量模板守卫（issue #560）。
 *
 * 为什么需要：`.env.example` 曾经同时写着 `NODE_ENV=production` 和
 * `PUBLIC_BASE_URL=http://localhost:5173`，照抄模板起服务必然被 config.ts 的
 * `assertPublicBaseUrl` 拒绝。模板是「照着抄就能起来」的承诺，必须在 CI 里守住。
 *
 * 校验分两层：
 * 1. 静态：dev / prod 两个模板的关键键齐全，`NODE_ENV + PUBLIC_BASE_URL` 组合符合
 *    `apps/api/src/platform/config.ts` 的规则（这里镜像同一套判定，不 import TS 源码）；
 * 2. 真实：如果 `apps/api/dist/platform/config.js` 存在（本地或构建后的 CI），
 *    用子进程跑真正的 `loadConfig(模板值)`，确认模板 + schema 默认值能被解析。
 *    CI 会先构建 apps/api，所以 CI 里缺 dist 一律算失败（不允许静默 SKIP）；
 *    只有在本地未构建时才跳过，并提示先 `pnpm -C apps/api build`。
 *
 * 用法：node tools/check-env-templates.mjs（退出码 0 = 全部通过）
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEV_TEMPLATE = '.env.dev.example';
const PROD_TEMPLATE = '.env.example';

let passed = 0;
let failed = 0;

function check(condition, message) {
  if (condition) {
    passed += 1;
    console.log(`PASS  ${message}`);
  } else {
    failed += 1;
    console.error(`FAIL  ${message}`);
  }
}

/** 与 config.ts 一致：这些主机名在 production 下不可能提供公网同源 Cookie 写操作。 */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);

/**
 * 镜像 `assertPublicBaseUrl`（apps/api/src/platform/config.ts:156-177）的判定。
 * config.ts 是冻结区且需要构建，模板守卫不 import 它，规则保持一致即可。
 */
function checkPublicBaseUrl(value, nodeEnv, label) {
  if (value === '') return;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    check(false, `${label}：PUBLIC_BASE_URL 不是合法 URL（${value}）`);
    return;
  }
  check(
    parsed.protocol === 'http:' || parsed.protocol === 'https:',
    `${label}：PUBLIC_BASE_URL 只支持 http/https（${value}）`,
  );
  if (nodeEnv === 'production') {
    check(
      !LOOPBACK_HOSTNAMES.has(parsed.hostname),
      `${label}：NODE_ENV=production 下 PUBLIC_BASE_URL 不能指向本机（${value}）`,
    );
  }
}

/** 读模板：忽略空行与 # 注释；任何看起来像配置却不符合 KEY=VALUE 的行都算失败。 */
function readTemplate(rel) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  check(!text.includes('\r'), `${rel} 用 LF 行尾（无 CR）`);
  check(text.charCodeAt(0) !== 0xfeff, `${rel} 无 BOM`);

  const env = new Map();
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) return;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(trimmed);
    if (!match) {
      check(false, `${rel}:${index + 1} 不是 KEY=VALUE 行（dotenv 会静默忽略）：${trimmed}`);
      return;
    }
    if (env.has(match[1])) {
      check(false, `${rel}:${index + 1} 重复定义 ${match[1]}（dotenv 后值覆盖前值）`);
    }
    env.set(match[1], match[2]);
  });
  return { env, text };
}

// config.ts 的环境变量清单：静态扫描与 tests/deploy-config.test.ps1 同一套正则。
const configSource = readFileSync(join(ROOT, 'apps/api/src/platform/config.ts'), 'utf8');
const configKeys = [
  ...new Set(
    [
      ...configSource.matchAll(/^ {2}([A-Z][A-Z0-9_]*):\s/gm),
      ...configSource.matchAll(/^ {2}([A-Z][A-Z0-9_]*),\s*$/gm),
    ].map((match) => match[1]),
  ),
].sort();
check(configKeys.length >= 10, `config.ts 解析到 ${configKeys.length} 个环境变量`);

const dev = readTemplate(DEV_TEMPLATE);
const prod = readTemplate(PROD_TEMPLATE);

// 1) 两个模板都必须覆盖 config.ts 的全部键（缺键 = 照抄后靠 schema 默认值，行为不可预期）。
for (const [label, template] of [
  [DEV_TEMPLATE, dev],
  [PROD_TEMPLATE, prod],
]) {
  const missing = configKeys.filter((key) => !template.env.has(key));
  check(missing.length === 0, `${label} 覆盖 config.ts 全部 ${configKeys.length} 个键（缺：${missing.join(', ') || '无'}）`);
}

// 2) dev 模板：development + localhost 组合是允许的，且必须真的是本地值。
check(dev.env.get('NODE_ENV') === 'development', `${DEV_TEMPLATE} 的 NODE_ENV=development（实际 ${dev.env.get('NODE_ENV')}）`);
check(
  dev.env.get('PUBLIC_BASE_URL') === 'http://localhost:5173',
  `${DEV_TEMPLATE} 的 PUBLIC_BASE_URL=http://localhost:5173（实际 ${dev.env.get('PUBLIC_BASE_URL')}）`,
);
checkPublicBaseUrl(dev.env.get('PUBLIC_BASE_URL'), dev.env.get('NODE_ENV'), DEV_TEMPLATE);
check(/^postgres:\/\/[^@]+@(?:127\.0\.0\.1|localhost):\d+\//.test(dev.env.get('DATABASE_URL') ?? ''), `${DEV_TEMPLATE} 的 DATABASE_URL 指向本机 PostgreSQL`);

// 3) 生产模板：production + 非本机 https 组合必须能通过 assertPublicBaseUrl。
const prodBaseUrl = prod.env.get('PUBLIC_BASE_URL') ?? '';
check(prod.env.get('NODE_ENV') === 'production', `${PROD_TEMPLATE} 的 NODE_ENV=production（实际 ${prod.env.get('NODE_ENV')}）`);
check(prodBaseUrl.startsWith('https://'), `${PROD_TEMPLATE} 的 PUBLIC_BASE_URL 用 https 占位（实际 ${prodBaseUrl}）`);
checkPublicBaseUrl(prodBaseUrl, prod.env.get('NODE_ENV'), PROD_TEMPLATE);
check(
  prod.text.includes('.env.dev.example'),
  `${PROD_TEMPLATE} 在注释里指向 .env.dev.example（避免开发者也照抄生产模板）`,
);
check(dev.text.includes(PROD_TEMPLATE), `${DEV_TEMPLATE} 在注释里指向 ${PROD_TEMPLATE}`);

check(prod.env.get('QINGDAN_PAYMENT_MODE') === 'off', '生产模板显式关闭在线支付（不能默认 mock 或 live）');
check(dev.env.get('QINGDAN_PAYMENT_MODE') === 'mock', '开发模板保留模拟支付');

// 生产模板是 docker compose 的 env_file：数据库主机必须是 compose 服务名，不能是 localhost。
let prodDbHost = '';
try {
  prodDbHost = new URL(prod.env.get('DATABASE_URL') ?? '').hostname;
} catch {
  // 下面统一断言
}
check(prodDbHost === 'postgres', `${PROD_TEMPLATE} 的 DATABASE_URL 指向 compose 服务名 postgres（实际 ${prodDbHost || '无法解析'}）`);
for (const key of ['POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB', 'SITE_ADDRESS']) {
  check(prod.env.has(key), `${PROD_TEMPLATE} 有 compose 需要的 ${key}`);
}

// 4) 真实 parseConfig：只有构建产物存在时才跑（不 import 冻结区的 TS 源码）。
const distConfig = join(ROOT, 'apps/api/dist/platform/config.js');
if (existsSync(distConfig)) {
  const childCode = `
    const { loadConfig } = await import(process.env.CHECK_CONFIG_MODULE);
    const config = loadConfig(JSON.parse(process.env.CHECK_ENV_JSON));
    console.log(JSON.stringify({ nodeEnv: config.nodeEnv, publicBaseUrl: config.publicBaseUrl }));
  `;
  for (const [label, template] of [
    [DEV_TEMPLATE, dev],
    [PROD_TEMPLATE, prod],
  ]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
      cwd: ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        CHECK_CONFIG_MODULE: pathToFileURL(distConfig).href,
        CHECK_ENV_JSON: JSON.stringify(Object.fromEntries(template.env)),
      },
    });
    check(result.status === 0, `${label} 经 dist 的 loadConfig 解析通过（退出码 ${result.status}）`);
    if (result.status === 0) {
      console.log(`      ${label} → ${result.stdout.trim()}`);
    } else {
      console.error(result.stderr.trim());
    }
  }
} else {
  // #560 的根因就是这个分支在 CI 里静默跳过：没有 dist 时守卫永远绿。
  check(!process.env.CI, 'dist 真实 parseConfig：apps/api/dist/platform/config.js 存在（CI 不允许 SKIP）');
  if (!process.env.CI) {
    console.log('SKIP  dist 真实 parseConfig：apps/api/dist/platform/config.js 不存在');
    console.log('      静态层已按 assertPublicBaseUrl 同款规则校验；本地验收先 pnpm -C apps/api build 再跑本脚本');
  } else {
    console.error('      CI 必须先构建 apps/api：pnpm --filter "@qingdan/api..." build');
  }
}

if (failed > 0) {
  console.error(`FAILED ${failed} / ${passed + failed}`);
  process.exit(1);
}
console.log(`OK ${passed} checks`);
