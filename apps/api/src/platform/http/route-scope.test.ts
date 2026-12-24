import { ROUTES, type RouteDef } from '@qingdan/contracts';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 契约 scope ↔ handler 源码的动作敏感对账（#562）。
 *
 * 判定散在各用例的 `requireScope` / `requireScopeOrHandler` / `allowsScope` /
 * `requireAdminScope` / `requirePaymentScope` 里，契约 `route.domain/action` 与实现没有
 * 编译期绑定。这个测试用读源码的笨办法兜住最低线：
 *   - 每条非 publicAccess 路由 → 在模块 `routes.ts` 的 handlers 里找到该 operationId 的
 *     handler 表达式，沿 import / 本地 helper 进入真实用例函数；
 *   - 沿着调用链（含本地 `requireScope` 包装、`requireAdminScope` 的
 *     `domain.action` 字符串、同文件 helper 与字面量参数绑定）收集 scope 闸门，
 *     必须存在与 `route.domain` 和 `route.action` 同时配对的一条检查；
 *   - 不是「文件里出现 domain 字面量就算过」：只看该路由可达的闸门，且
 *     `view_price` / `view_handler` / `export` 等相邻动作不能顶替契约动作；
 *   - 只挡明显错配（例如把 `ship` 写成 `update`、把 `export` 写成 `view_price`、
 *     漏掉 scope 校验），不做完整 AST 数据流分析。
 *
 * 架构上必须排除的合理情况在 EXEMPT_ROUTES 逐条写明理由；
 * 动态派发（按 loop / kind 生成 handler）在 HANDLER_OVERRIDES / DYNAMIC_SCOPE_DOMAIN
 * 里写明真实实现文件与动态域理由。
 */

const API_SRC = fileURLToPath(new URL('../../', import.meta.url));
const MODULES_ROOT = path.join(API_SRC, 'modules');

/** handler 确实不按 scope 判定的合理例外；每条都必须写明为什么。 */
const EXEMPT_ROUTES: ReadonlyArray<{ readonly test: RegExp; readonly reason: string }> = [
  {
    test: /^platform\.(code\.send|auth\.(login|logout|me|password_login|password_change))$/,
    reason:
      '认证 / 会话端点：建立或恢复会话、首次改密或返回本人身份；不设业务 scope 闸门（password_login / password_change 为候选新增的同口径端点）',
  },
  {
    test: /^platform\.settings\.(update_profile|request_phone_change|confirm_phone_change|sessions|revoke_session)$/,
    reason:
      '本人自助端点：只按 principal.employeeId 操作本人资料 / 手机号 / 会话；update_profile 中的公司字段另由 company.update 把关，不要求 employee.update scope',
  },
  {
    test: /^api_integration\.admin_auth\.logout$/,
    reason: '开发者登出端点：只撤销当前 admin_session，不要求业务 scope',
  },
  {
    test: /^developer_business\./,
    reason:
      '开发者业务只读：授权在 SQL 函数 developer_read_dispatch 内按 admin_session 校验，TS handler 不写 scope 字面量',
  },
];

/**
 * 无法从注册表键名直接解析到单个用例函数的路由：显式指向它们共享的实现文件与函数，
 * 并在该函数内继续做 scope 动作校验。
 */
const HANDLER_OVERRIDES: ReadonlyArray<{
  readonly test: RegExp;
  readonly reason: string;
  readonly files: readonly string[];
  readonly target: (route: RouteDef) => { readonly file: string; readonly fn: string; readonly bindings?: Readonly<Record<string, string>> };
}> = [
  {
    test: /^(customer|supplier|processor)\.(contact\.|summary\.)/,
    reason:
      'masterdata/routes.ts 按 CONTACT_KINDS 循环生成 `${kind}.contact.*` / `${kind}.summary.read` handler，键名不是字面量；用例在 contacts.ts 内按 kind 参数（即路由域）校验对应域 scope',
    files: ['modules/masterdata/usecases/contacts.ts'],
    target: (route) => {
      const suffix = route.operationId.split('.').slice(1).join('.');
      const fn =
        suffix === 'contact.list'
          ? 'listContacts'
          : suffix === 'contact.create'
            ? 'createContact'
            : suffix === 'contact.update'
              ? 'updateContact'
              : suffix === 'contact.delete'
                ? 'deleteContact'
                : suffix === 'summary.read'
                  ? 'getSummary'
                  : '';
      return {
        file: 'modules/masterdata/usecases/contacts.ts',
        fn,
        bindings: { kind: route.domain },
      };
    },
  },
];

/**
 * 路由域只作入口域、实际闸门按动态 kind / row.kind 判定 read / merge 的合法动态派发：
 * 只放行动作仍必须与契约 route.action 完全一致，域表达式必须是 kind 变量。
 */
const DYNAMIC_SCOPE_DOMAIN: ReadonlyArray<{ readonly test: RegExp; readonly reason: string; readonly domainPattern: RegExp }> = [
  {
    test: /^customer\.dedupe\./,
    reason:
      '去重审核台共用 customer.dedupe.* 路由（D102/D103），队列行 / 筛选 kind 可为 customer / supplier / processor / product；gate 按该 kind 动态校验对应域的 read / merge，路由域 customer 只是入口域',
    domainPattern: /(?:kind|domain)/,
  },
];

const SCOPE_CALL_RE = /\ballowsScope\s*\(/g;
const SCOPE_INCLUDES_RE = /\.scopes\.includes\s*\(/g;
const SKIP_CALLEES = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'typeof',
  'await',
  'function',
]);

interface FunctionDef {
  readonly params: readonly string[];
  readonly body: string;
}

interface ScopeGate {
  readonly domain: string;
  readonly action: string;
  readonly file: string;
  readonly via: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readSource(file: string): string {
  return readFileSync(file, 'utf8');
}

/** 从 open 处的开括号扫到匹配闭括号；尊重字符串、模板串与注释。 */
function findMatching(source: string, open: number, openChar: string, closeChar: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote !== null) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '`' && ch === '$' && next === '{') {
        let brace = 1;
        i += 2;
        while (i < source.length && brace > 0) {
          if (source[i] === '{') brace++;
          else if (source[i] === '}') brace--;
          i++;
        }
        i--;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      const newline = source.indexOf('\n', i + 2);
      i = newline === -1 ? source.length : newline;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === `'` || ch === `"` || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote !== null) {
      current += ch;
      if (ch === '\\') {
        current += text[i + 1] ?? '';
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === `'` || ch === `"` || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '}' || ch === '>') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseParamNames(raw: string): string[] {
  return splitTopLevel(raw)
    .map((part) => {
      const match = /^(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(part.trim());
      return match?.[1] ?? '';
    })
    .filter((name) => name.length > 0);
}

/** 跳过函数返回类型注解里的对象字面量类型，定位真正的函数体 `{`。 */
function findBodyOpen(source: string, from: number): number {
  let angle = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = from; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '<') angle++;
    else if (ch === '>') angle = Math.max(0, angle - 1);
    else if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === ';' && angle === 0 && paren === 0 && bracket === 0) return -1;
    else if (ch === '{' && angle === 0 && paren === 0 && bracket === 0) {
      const close = findMatching(source, i, '{', '}');
      if (close === -1) return -1;
      let j = close + 1;
      while (/\s/.test(source[j] ?? '')) j++;
      const after = source[j];
      // `): { a: string } {` / `): { a: string } | undefined {` 的 `{` 是类型而非函数体。
      if (after === '{' || after === '|' || after === '&') {
        i = close;
        continue;
      }
      return i;
    }
  }
  return -1;
}

const functionCache = new Map<string, Map<string, FunctionDef>>();

function topLevelFunctions(file: string): Map<string, FunctionDef> {
  const cached = functionCache.get(file);
  if (cached) return cached;
  const source = readSource(file);
  const map = new Map<string, FunctionDef>();
  const headRe = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/gm;
  let match: RegExpExecArray | null;
  while ((match = headRe.exec(source)) !== null) {
    const name = match[1]!;
    const parenStart = source.indexOf('(', match.index);
    const parenEnd = findMatching(source, parenStart, '(', ')');
    if (parenEnd === -1) continue;
    const params = parseParamNames(source.slice(parenStart + 1, parenEnd));
    const bodyOpen = findBodyOpen(source, parenEnd + 1);
    if (bodyOpen === -1) continue;
    const bodyEnd = findMatching(source, bodyOpen, '{', '}');
    if (bodyEnd === -1) continue;
    map.set(name, { params, body: source.slice(bodyOpen, bodyEnd + 1) });
  }
  functionCache.set(file, map);
  return map;
}

interface ImportInfo {
  readonly file: string;
  readonly orig: string;
}

const importCache = new Map<string, Map<string, ImportInfo>>();

/** 解析相对 import：本地标识符 → 源码绝对路径与导出名。 */
function parseImports(file: string, source: string): Map<string, ImportInfo> {
  const cached = importCache.get(file);
  if (cached) return cached;
  const map = new Map<string, ImportInfo>();
  for (const match of source.matchAll(/import\s*\{([\s\S]*?)\}\s*from\s*'([^']+)'/g)) {
    const specifier = match[2]!;
    if (!specifier.startsWith('.')) continue;
    const target = path.resolve(path.dirname(file), specifier.replace(/\.js$/, '.ts'));
    if (!existsSync(target)) continue;
    for (const part of match[1]!.split(',')) {
      const clean = part.trim().replace(/^type\s+/, '');
      const names = clean.split(/\s+as\s+/);
      const orig = (names[0] ?? '').trim();
      const local = (names[1] ?? names[0] ?? '').trim();
      if (/^[A-Za-z_$][\w$]*$/.test(local)) map.set(local, { file: target, orig });
    }
  }
  importCache.set(file, map);
  return map;
}

function importsOf(file: string): Map<string, ImportInfo> {
  return parseImports(file, readSource(file));
}

interface CallSite {
  readonly name: string;
  readonly args: readonly string[];
}

function calledSites(text: string): CallSite[] {
  const sites: CallSite[] = [];
  const callRe = /\b([A-Za-z_$][\w$]*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(text)) !== null) {
    const name = match[1]!;
    if (SKIP_CALLEES.has(name)) continue;
    const open = match.index + match[0].length - 1;
    const close = findMatching(text, open, '(', ')');
    if (close === -1) continue;
    const inner = text.slice(open + 1, close);
    sites.push({ name, args: splitTopLevel(inner) });
  }
  return sites;
}

function unwrapLiteral(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith(`'`) && trimmed.endsWith(`'`)) return trimmed.slice(1, -1);
  if (trimmed.length >= 2 && trimmed.startsWith(`"`) && trimmed.endsWith(`"`)) return trimmed.slice(1, -1);
  return undefined;
}

/** 解析字面量、已绑定的标识符 / 属性、可完全求值的模板串；求不出返回 undefined。 */
function resolveValue(expr: string, binding: Readonly<Record<string, string>>): string | undefined {
  const trimmed = expr.trim();
  const literal = unwrapLiteral(trimmed);
  if (literal !== undefined) return literal;
  if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
    const inner = trimmed.slice(1, -1);
    let resolved = '';
    let ok = true;
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\') {
        resolved += inner[i + 1] ?? '';
        i++;
        continue;
      }
      if (inner[i] === '$' && inner[i + 1] === '{') {
        const open = i + 1;
        const close = findMatching(inner, open, '{', '}');
        if (close === -1) {
          ok = false;
          break;
        }
        const value = resolveValue(inner.slice(open + 1, close), binding);
        if (value === undefined) {
          ok = false;
          break;
        }
        resolved += value;
        i = close;
        continue;
      }
      resolved += inner[i]!;
    }
    return ok ? resolved : undefined;
  }
  if (binding[trimmed] !== undefined) return binding[trimmed];
  return undefined;
}

function resolveExpr(expr: string, binding: Readonly<Record<string, string>>): string {
  return resolveValue(expr, binding) ?? expr.trim();
}

function parseObjectLiteralProperties(expr: string): Array<[string, string]> {
  const trimmed = expr.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return [];
  const inner = trimmed.slice(1, -1);
  const props: Array<[string, string]> = [];
  for (const part of splitTopLevel(inner)) {
    const match = /^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]+)$/.exec(part.trim());
    if (match) props.push([match[1]!, match[2]!]);
  }
  return props;
}

function bindArguments(
  params: readonly string[],
  args: readonly string[],
  callerBinding: Readonly<Record<string, string>>,
): Record<string, string> {
  const binding: Record<string, string> = {};
  params.forEach((param, index) => {
    const arg = args[index];
    if (arg === undefined) return;
    const value = resolveValue(arg, callerBinding);
    if (value !== undefined) {
      binding[param] = value;
      return;
    }
    for (const [key, raw] of parseObjectLiteralProperties(arg)) {
      const propValue = resolveValue(raw, callerBinding);
      if (propValue !== undefined) binding[`${param}.${key}`] = propValue;
    }
  });
  return binding;
}

function extractHandlerSnippet(source: string, operationId: string): string | null {
  const keyRe = new RegExp(`(['"])${escapeRegExp(operationId)}\\1\\s*:`, 'g');
  let match: RegExpExecArray | null;
  while ((match = keyRe.exec(source)) !== null) {
    let i = match.index + match[0].length;
    while (i < source.length && /\s/.test(source[i]!)) i++;
    if (source[i] === `'` || source[i] === `"`) continue; // failureObjectTypes 等字符串映射
    return sliceValue(source, i);
  }
  return null;
}

/** 从 value 起点扫到顶层逗号（尊重字符串、模板串、注释与括号嵌套）。 */
function sliceValue(source: string, start: number): string {
  let i = start;
  let depth = 0;
  let quote: string | null = null;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (quote !== null) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      } else if (quote === '`' && ch === '$' && next === '{') {
        let brace = 1;
        i += 2;
        while (i < source.length && brace > 0) {
          if (source[i] === '{') brace++;
          else if (source[i] === '}') brace--;
          i++;
        }
        continue;
      }
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      const newline = source.indexOf('\n', i + 2);
      i = newline === -1 ? source.length : newline + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === `'` || ch === `"` || ch === '`') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) break;
    i++;
  }
  return source.slice(start, i);
}

interface AnalysisResult {
  readonly gates: ScopeGate[];
  readonly files: string[];
}

/**
 * 从 handler 表达式（或 override 指定的用例函数）出发，沿调用链收集 scope 闸门。
 * 参数按字面量 / 对象字面量 / 模板串绑定，覆盖本地 `requireScope(principal, 'ship')`、
 * `requireScopeOrHandler(principal, 'ship', handlerId)`、`requireKindMerge`、
 * `requirePaymentScope`、`requireAdminScope(..., '<domain>.<action>')` 等形态。
 */
function collectScopeGates(
  routeFile: string,
  snippet: string | null,
  start: { readonly file: string; readonly fn: string; readonly bindings?: Readonly<Record<string, string>> } | null,
): AnalysisResult {
  const gates: ScopeGate[] = [];
  const files = new Set<string>();
  const visited = new Set<string>();

  function scanGates(text: string, file: string, binding: Readonly<Record<string, string>>): void {
    for (const match of text.matchAll(SCOPE_CALL_RE)) {
      const open = match.index + match[0].length - 1;
      const close = findMatching(text, open, '(', ')');
      if (close === -1) continue;
      const args = splitTopLevel(text.slice(open + 1, close));
      if (args.length < 3) continue;
      gates.push({
        domain: resolveExpr(args[1]!, binding),
        action: resolveExpr(args[2]!, binding),
        file,
        via: 'allowsScope',
      });
    }
    for (const match of text.matchAll(SCOPE_INCLUDES_RE)) {
      const open = match.index + match[0].length - 1;
      const close = findMatching(text, open, '(', ')');
      if (close === -1) continue;
      const arg = resolveExpr(text.slice(open + 1, close), binding);
      const parsed = /^([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)$/.exec(arg);
      if (parsed) {
        gates.push({
          domain: parsed[1]!,
          action: parsed[2]!,
          file,
          via: 'scopes.includes',
        });
      }
    }
  }

  function walkFunction(file: string, fnName: string, binding: Readonly<Record<string, string>>): void {
    const key = `${file}#${fnName}#${JSON.stringify(binding)}`;
    if (visited.has(key)) return;
    visited.add(key);
    const fn = topLevelFunctions(file).get(fnName);
    if (!fn) return;
    files.add(file);
    scanGates(fn.body, file, binding);
    const imports = importsOf(file);
    for (const site of calledSites(fn.body)) {
      if (site.name === 'allowsScope') continue;
      const imported = imports.get(site.name);
      let targetFile: string | null = null;
      let targetName = site.name;
      if (imported) {
        targetFile = imported.file;
        targetName = imported.orig;
      } else if (topLevelFunctions(file).has(site.name)) {
        targetFile = file;
      }
      if (targetFile === null) continue;
      const targetFn = topLevelFunctions(targetFile).get(targetName);
      if (!targetFn) continue;
      walkFunction(targetFile, targetName, bindArguments(targetFn.params, site.args, binding));
    }
  }

  if (start !== null) {
    walkFunction(start.file, start.fn, start.bindings ?? {});
  } else if (snippet !== null) {
    files.add(routeFile);
    scanGates(snippet, routeFile, {});
    const imports = importsOf(routeFile);
    for (const site of calledSites(snippet)) {
      if (site.name === 'allowsScope') continue;
      const imported = imports.get(site.name);
      let targetFile: string | null = null;
      let targetName = site.name;
      if (imported) {
        targetFile = imported.file;
        targetName = imported.orig;
      } else if (topLevelFunctions(routeFile).has(site.name)) {
        targetFile = routeFile;
      }
      if (targetFile === null) continue;
      const targetFn = topLevelFunctions(targetFile).get(targetName);
      if (!targetFn) continue;
      walkFunction(targetFile, targetName, bindArguments(targetFn.params, site.args, {}));
    }
  }

  return { gates, files: [...files] };
}

function rel(file: string): string {
  return path.relative(API_SRC, file);
}

/** 判定一组 scope 闸门里是否存在与契约配对的 domain + action；实际对账与负向自检共用。 */
function gateMatchesRoute(
  route: RouteDef,
  gate: ScopeGate,
  dynamicDomain?: (typeof DYNAMIC_SCOPE_DOMAIN)[number],
): boolean {
  if (gate.action !== route.action) return false;
  if (gate.domain === route.domain) return true;
  return dynamicDomain !== undefined && dynamicDomain.domainPattern.test(gate.domain);
}

function hasMatchingScopeGate(
  route: RouteDef,
  gates: readonly ScopeGate[],
  dynamicDomain?: (typeof DYNAMIC_SCOPE_DOMAIN)[number],
): boolean {
  return gates.some((gate) => gateMatchesRoute(route, gate, dynamicDomain));
}

function analyzeRoute(route: RouteDef): string[] {
  const routeFile = path.join(MODULES_ROOT, route.module, 'routes.ts');
  if (!existsSync(routeFile)) return [`${route.operationId}: 模块路由文件不存在（${rel(routeFile)}）`];

  const override = HANDLER_OVERRIDES.find((entry) => entry.test.test(route.operationId));
  const dynamicDomain = DYNAMIC_SCOPE_DOMAIN.find((entry) => entry.test.test(route.operationId));

  let result: AnalysisResult;
  let sourceFile = routeFile;

  if (override) {
    const target = override.target(route);
    if (!target.fn) return [`${route.operationId}: HANDLER_OVERRIDES 未映射到实现函数`];
    const files = override.files.map((entry) => path.join(API_SRC, entry));
    const missing = files.filter((file) => !existsSync(file));
    if (missing.length > 0) {
      return [`${route.operationId}: override 实现文件不存在（${missing.map(rel).join(', ')}）`];
    }
    const targetFile = path.join(API_SRC, target.file);
    if (!existsSync(targetFile)) return [`${route.operationId}: handler 实现文件不存在（${target.file}）`];
    sourceFile = targetFile;
    result = collectScopeGates(routeFile, null, {
      file: targetFile,
      fn: target.fn,
      ...(target.bindings ? { bindings: target.bindings } : {}),
    });
  } else {
    const routeSource = readSource(routeFile);
    const snippet = extractHandlerSnippet(routeSource, route.operationId);
    if (snippet === null) {
      return [`${route.operationId}: 在 ${rel(routeFile)} 找不到对应的 handler 调用（且未登记 HANDLER_OVERRIDES）`];
    }
    result = collectScopeGates(routeFile, snippet, null);
  }

  if (result.files.length === 0) {
    return [`${route.operationId}: handler 调用未解析到任何实现文件`];
  }

  if (hasMatchingScopeGate(route, result.gates, dynamicDomain)) return [];

  const observed = result.gates.length === 0
    ? '未发现任何 scope 闸门'
    : result.gates.map((gate) => `${gate.domain}.${gate.action}（${gate.via}, ${rel(gate.file)}）`).join('、');
  return [
    `${route.operationId}: 契约要求 ${route.domain}.${route.action}，handler 可达闸门为：${observed}`,
  ];
}

describe('契约 scope 与 handler 源码绑定（#562）', () => {
  const nonPublicRoutes = ROUTES.filter((route) => !route.publicAccess);

  it('例外清单都对应真实存在的非 publicAccess 路由，避免白名单腐烂', () => {
    for (const exempt of EXEMPT_ROUTES) {
      expect(
        nonPublicRoutes.some((route) => exempt.test.test(route.operationId)),
        exempt.reason,
      ).toBe(true);
    }
  });

  it('handler 覆盖 / 动态域清单都对应真实存在的非 publicAccess 路由', () => {
    for (const override of HANDLER_OVERRIDES) {
      expect(
        nonPublicRoutes.some((route) => override.test.test(route.operationId)),
        override.reason,
      ).toBe(true);
      for (const file of override.files) {
        expect(existsSync(path.join(API_SRC, file)), override.reason).toBe(true);
      }
    }
    for (const dynamic of DYNAMIC_SCOPE_DOMAIN) {
      expect(
        nonPublicRoutes.some((route) => dynamic.test.test(route.operationId)),
        dynamic.reason,
      ).toBe(true);
    }
  });

  it('每条非 publicAccess 路由的 handler 都必须校验与契约配对的 domain + action', () => {
    const problems: string[] = [];
    for (const route of nonPublicRoutes) {
      if (EXEMPT_ROUTES.some((exempt) => exempt.test.test(route.operationId))) continue;
      problems.push(...analyzeRoute(route));
    }
    expect(problems).toEqual([]);
  });

  it('相邻动作不能顶替本动作：走实际对账判定函数的负向自检', () => {
    // 与 analyzeRoute 共用 hasMatchingScopeGate / gateMatchesRoute，防止测试退化成独立的假断言。
    const shipRoute = ROUTES.find((route) => route.operationId === 'sales.order.ship');
    expect(shipRoute).toBeDefined();
    const wrongActions: ScopeGate[] = [
      { domain: 'sales', action: 'update', file: 'x.ts', via: 'allowsScope' },
      { domain: 'sales', action: 'view_price', file: 'x.ts', via: 'allowsScope' },
      { domain: 'sales', action: 'view_handler', file: 'x.ts', via: 'allowsScope' },
    ];
    expect(hasMatchingScopeGate(shipRoute!, wrongActions)).toBe(false);
    expect(hasMatchingScopeGate(shipRoute!, [{ domain: 'purchase', action: 'ship', file: 'x.ts', via: 'allowsScope' }])).toBe(false);
    expect(hasMatchingScopeGate(shipRoute!, [{ domain: 'sales', action: 'ship', file: 'x.ts', via: 'allowsScope' }])).toBe(true);
    // 同样走同一判定：导出动作不能用 view_price 顶替。
    const exportRoute = ROUTES.find((route) => route.operationId === 'inventory.batch.export');
    expect(exportRoute).toBeDefined();
    expect(hasMatchingScopeGate(exportRoute!, [{ domain: 'inventory_qty', action: 'view_price', file: 'x.ts', via: 'allowsScope' }])).toBe(false);
    expect(hasMatchingScopeGate(exportRoute!, [{ domain: 'inventory_qty', action: 'export', file: 'x.ts', via: 'allowsScope' }])).toBe(true);
  });
});
