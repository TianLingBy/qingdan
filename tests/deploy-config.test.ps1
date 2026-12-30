# 部署配置漂移守卫：容器/编排/环境变量/运维脚本的关键约定不能被悄悄改坏。
# 本文件只做静态检查（不启动 docker）：CI 机器上也没有 docker，运行验证在目标服务器上做。
. (Join-Path $PSScriptRoot 'assert.ps1')

$root = Split-Path -Parent $PSScriptRoot
function Read-Text([string]$rel) {
  $path = Join-Path $root $rel
  if (-not (Test-Path $path)) { return '' }
  return [System.IO.File]::ReadAllText($path)
}

# 1) 部署相关文件必须齐全（缺一个就等于部署路径断了）。
$required = @(
  'Dockerfile',
  'docker-compose.yml',
  '.dockerignore',
  '.env.example',
  '.env.dev.example',
  'deploy/Caddyfile',
  'docs/deploy.md',
  'ops/backup.ps1',
  'ops/restore.ps1'
)
foreach ($rel in $required) {
  Assert-True (Test-Path (Join-Path $root $rel)) "存在 $rel"
}

# 2) Dockerfile：两阶段 + 非 root + 入口路径必须与 apps/api/package.json 的 main 一致。
$dockerfile = Read-Text 'Dockerfile'
Assert-True ($dockerfile -match '(?m)^FROM\s+node:24-bookworm-slim\s+AS\s+builder') 'Dockerfile 有 builder 阶段（node:24）'
Assert-True ($dockerfile -match '(?m)^FROM\s+node:24-bookworm-slim\s+AS\s+runtime') 'Dockerfile 有 runtime 阶段（node:24）'
Assert-True ($dockerfile -match '(?m)^USER\s+qingdan') 'Dockerfile 以非 root 用户运行'
Assert-True ($dockerfile -match 'dumb-init') 'Dockerfile 用 dumb-init 转发信号（优雅关闭依赖它）'
Assert-True ($dockerfile -match 'pnpm\s+--filter\s+@qingdan/api\s+deploy\s+--prod') 'Dockerfile 用 pnpm deploy 只产生产依赖'

$apiMain = ''
$apiPkgPath = Join-Path $root 'apps/api/package.json'
if (Test-Path $apiPkgPath) {
  $apiMain = (Get-Content $apiPkgPath -Raw | ConvertFrom-Json).main
}
Assert-True ($apiMain -eq './dist/main.js') "apps/api/package.json 的 main 是 ./dist/main.js（实际 [$apiMain]）"
$cmdPath = ($apiMain -replace '^\./', '')
Assert-True ($dockerfile -match [regex]::Escape("apps/api/$cmdPath")) "Dockerfile 的 CMD 指向 apps/api/$cmdPath"

# 3) compose：数据库版本、健康依赖、迁移不随应用自启、健康检查打真实端点。
$compose = Read-Text 'docker-compose.yml'
foreach ($svc in @('postgres:', 'api:', 'caddy:', 'migrate:')) {
  Assert-True ($compose -match "(?m)^\s{2}$([regex]::Escape($svc))") "compose 有服务 $($svc.TrimEnd(':'))"
}
Assert-True ($compose -match 'postgres:18-alpine') 'compose 使用 postgres:18-alpine'
Assert-True ($compose -match 'condition:\s*service_healthy') 'compose 用 service_healthy 串起启动顺序'
Assert-True ($compose -match 'profiles:\s*\["tools"\]') 'migrate 在 tools profile 里（不随应用自启）'
Assert-True ($compose -match '/api/v1/health') 'api 健康检查打 /api/v1/health'
Assert-True ($compose -match 'pgdata:/var/lib/postgresql\b') 'PG18 数据卷挂到 /var/lib/postgresql（不是 .../data）'
Assert-True ($compose -notmatch "`t") 'compose 不含 tab 缩进'

# 4) 环境变量漂移：config.ts 里每一项都必须能在两个模板里找到（#560：dev / prod 二选一，各管一段）。
$configText = Read-Text 'apps/api/src/platform/config.ts'
# 两种写法都要认：`KEY: schema`（内联）与 `KEY,`（上面用 const 定义、这里简写）。
$configKeys = @(
  [regex]::Matches($configText, '(?m)^\s{2}([A-Z][A-Z0-9_]*):\s') | ForEach-Object { $_.Groups[1].Value }
  [regex]::Matches($configText, '(?m)^\s{2}([A-Z][A-Z0-9_]*),\s*$') | ForEach-Object { $_.Groups[1].Value }
) | Sort-Object -Unique
Assert-True ($configKeys.Count -ge 10) "config.ts 解析到 $($configKeys.Count) 个环境变量"

foreach ($template in @('.env.example', '.env.dev.example')) {
  $templateText = Read-Text $template
  $templateKeys = [regex]::Matches($templateText, '(?m)^([A-Z][A-Z0-9_]*)\s*=') |
    ForEach-Object { $_.Groups[1].Value } |
    Sort-Object -Unique
  $missing = @($configKeys | Where-Object { $templateKeys -notcontains $_ })
  Assert-True ($missing.Count -eq 0) "$template 覆盖 config.ts 全部环境变量（缺：$($missing -join ', ')）"
}

$envText = Read-Text '.env.example'
$envKeys = [regex]::Matches($envText, '(?m)^([A-Z][A-Z0-9_]*)\s*=') |
  ForEach-Object { $_.Groups[1].Value } |
  Sort-Object -Unique

Assert-True ($envKeys -contains 'DATABASE_URL') '.env.example 有 DATABASE_URL'
Assert-True ($envKeys -contains 'SITE_ADDRESS') '.env.example 有 SITE_ADDRESS（Caddy 站点地址）'

# .env 绝不入库：被 gitignore 忽略，且两个模板被放行。
$gitignore = Read-Text '.gitignore'
Assert-True ($gitignore -match '(?m)^\.env\r?$') '.gitignore 忽略 .env'
Assert-True ((Read-Text '.gitignore') -match '!\.env\*\.example') '.gitignore 放行 .env*.example（dev / prod 模板要入库）'

# 5) 运维脚本：带 BOM（否则 Windows PowerShell 5.1 按 GBK 解码中文会炸）+ 语法解析通过。
foreach ($rel in @('ops/backup.ps1', 'ops/restore.ps1')) {
  $path = Join-Path $root $rel
  if (-not (Test-Path $path)) { continue }
  $bytes = [System.IO.File]::ReadAllBytes($path)
  $hasBom = ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF)
  $first3 = if ($bytes.Length -ge 3) { ($bytes[0..2] | ForEach-Object { $_.ToString('X2') }) -join ' ' } else { '(不足 3 字节)' }
  Assert-True $hasBom "$rel 带 UTF-8 BOM（前3字节=$first3）"

  $tokens = $null
  $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$errors)
  Assert-True ($errors.Count -eq 0) "$rel 语法解析 0 错误（实际 $($errors.Count)）"
}

# 6) 迁移只能由 migrate 服务跑：应用入口不应内联执行迁移（防止「启动即改库」）。
$mainText = Read-Text 'apps/api/src/main.ts'
Assert-True ($mainText -notmatch 'runMigrations') 'apps/api/src/main.ts 启动时不跑迁移'

# 7) 模板自检（#560）：dev / prod 模板能通过 config.ts 的 NODE_ENV + PUBLIC_BASE_URL 组合校验。
#    脚本在 dist 存在时会额外跑真实 loadConfig；CI 的 tests job 会先构建，缺 dist 直接判失败。
$templatesTool = Join-Path $root 'tools/check-env-templates.mjs'
Assert-True (Test-Path $templatesTool) '存在 tools/check-env-templates.mjs'
& node $templatesTool
Assert-True ($LASTEXITCODE -eq 0) "tools/check-env-templates.mjs 通过（退出码 $LASTEXITCODE）"

# 8) #659 阶段 7：公网运维网关模板边界（deploy/Caddyfile）。
#    不是只搜关键字：从 Caddyfile 解析 matcher / handle 顺序，重建最小网关路由模型，
#    对真实 contracts ROUTES 与 Web router 的开发者页面做合成请求判定，并校验日志脱敏字段。
function Get-CaddyBlockBody {
  param([string[]]$Lines, [int]$OpenIndex)
  $body = New-Object System.Collections.Generic.List[string]
  $depth = 0
  for ($i = $OpenIndex; $i -lt $Lines.Length; $i++) {
    $line = $Lines[$i]
    if ($i -eq $OpenIndex) { $depth = 1; continue }
    if ($line -match '\{\s*$') { $depth++ }
    if ($line -match '^\s*\}\s*$') {
      $depth--
      if ($depth -eq 0) { return ,$body.ToArray() }
    }
    $body.Add($line)
  }
  throw "Caddyfile 块未闭合（行 $($OpenIndex + 1)）"
}

function Get-CaddyHandleBlocks {
  param([string[]]$Lines, [string]$Indent)
  $blocks = @()
  for ($i = 0; $i -lt $Lines.Count; $i++) {
    $line = $Lines[$i]
    if ($line -match ('^' + [regex]::Escape($Indent) + 'handle(?:\s+(\S+))?\s*\{\s*$')) {
      $token = if ($matches[1]) { $matches[1] } else { $null }
      $closePattern = '^' + [regex]::Escape($Indent) + '\}\s*$'
      $close = -1
      for ($j = $i + 1; $j -lt $Lines.Count; $j++) {
        if ($Lines[$j] -match $closePattern) { $close = $j; break }
      }
      if ($close -lt 0) { throw "handle 块未闭合：$line" }
      $body = @()
      for ($k = $i + 1; $k -lt $close; $k++) { $body += $Lines[$k] }
      $blocks += [pscustomobject]@{ Token = $token; Body = $body; Index = $i }
      $i = $close
    }
  }
  return $blocks
}

function Get-TrimmedBlockBody {
  param($Block)
  return @($Block.Body | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
}

function Test-CaddyPathList {
  param([string[]]$Patterns, [string]$Path)
  $lowerPath = $Path.ToLowerInvariant()
  foreach ($pattern in $Patterns) {
    $lowerPattern = $pattern.ToLowerInvariant()
    if ($lowerPattern.EndsWith('*')) {
      if ($lowerPath.StartsWith($lowerPattern.Substring(0, $lowerPattern.Length - 1))) { return $true }
    } elseif ($lowerPath -eq $lowerPattern) {
      return $true
    }
  }
  return $false
}

function Test-GatewaySwitch {
  param([string]$DefaultValue, $SwitchValue)
  $value = if ($null -eq $SwitchValue) { $DefaultValue } else { [string]$SwitchValue }
  return ($value -ceq 'true')
}

function Resolve-ContractPath {
  param(
    [string]$Template,
    [string]$TenantId = '11111111-1111-4111-8111-111111111111',
    [string]$EmployeeId = '22222222-2222-4222-8222-222222222222',
    [string]$Id = '33333333-3333-4333-8333-333333333333'
  )
  return $Template.Replace('{tenantId}', $TenantId).Replace('{employeeId}', $EmployeeId).Replace('{id}', $Id)
}

$caddyfileRaw = Read-Text 'deploy/Caddyfile'
$caddyLines = @($caddyfileRaw -split "\r?\n")
$siteOpenIndex = -1
for ($i = 0; $i -lt $caddyLines.Length; $i++) {
  if ($caddyLines[$i] -match '^\{\$SITE_ADDRESS::80\}\s*\{\s*$') { $siteOpenIndex = $i; break }
}
Assert-True ($siteOpenIndex -ge 0) 'Caddyfile 仍由 SITE_ADDRESS 决定站点地址（默认 :80，无新端口）'
Assert-True (([regex]::Matches($caddyfileRaw, '(?m)^\S[^\r\n]*\{\s*$')).Count -eq 1) 'Caddyfile 只有一个站点块（不新增端口/站点）'
Assert-True ($caddyfileRaw -notmatch '(?m)^\s*(tls|bind)\b') 'Caddyfile 不新增证书 tls 配置或 bind 端口'
$siteBody = Get-CaddyBlockBody -Lines $caddyLines -OpenIndex $siteOpenIndex

$matchers = @{}
for ($i = 0; $i -lt $siteBody.Count; $i++) {
  if ($siteBody[$i] -match '^\t(@[A-Za-z0-9_]+)\s*\{\s*$') {
    $name = $matches[1]
    $close = -1
    for ($j = $i + 1; $j -lt $siteBody.Count; $j++) {
      if ($siteBody[$j] -match '^\t\}\s*$') { $close = $j; break }
    }
    if ($close -lt 0) { throw "Caddyfile matcher 未闭合：$name" }
    $bodyLines = @()
    for ($k = $i + 1; $k -lt $close; $k++) { $bodyLines += $siteBody[$k].Trim() }
    $info = [ordered]@{
      Expression = $null
      Protocol = $null
      Paths = @()
      Methods = @()
      Regexps = @()
    }
    foreach ($bl in $bodyLines) {
      if ($bl -match '^expression\s+(.+)$') { $info.Expression = $matches[1].Trim() }
      elseif ($bl -match '^protocol\s+(.+)$') { $info.Protocol = $matches[1].Trim() }
      elseif ($bl -match '^path\s+(.+)$') { $info.Paths = @($matches[1].Trim() -split '\s+') }
      elseif ($bl -match '^method\s+(.+)$') { $info.Methods = @($matches[1].Trim().ToUpperInvariant() -split '\s+') }
      elseif ($bl -match '^path_regexp\s+(.+)$') {
        $token = $matches[1].Trim()
        if (($token.StartsWith('"') -and $token.EndsWith('"')) -or ($token.StartsWith("'") -and $token.EndsWith("'"))) {
          $token = $token.Substring(1, $token.Length - 2)
        }
        $info.Regexps += $token
      }
    }
    $matchers[$name] = [pscustomobject]$info
    $i = $close
  }
}

$gatewayMatcher = $matchers['@developerGatewayNamespace']
$pageMatcher = $matchers['@developerPageAllowed']
$denyPageMatcher = $matchers['@developerDeniedPage']
$denyApiMatcher = $matchers['@developerDeniedApi']
Assert-True ($null -ne $gatewayMatcher) '存在运维网关总 matcher @developerGatewayNamespace'
Assert-True ($null -ne $pageMatcher -and $null -ne $denyPageMatcher -and $null -ne $denyApiMatcher) '存在运维页面/API 放行与拒绝 matcher'
if ($null -eq $gatewayMatcher -or $null -eq $pageMatcher -or $null -eq $denyPageMatcher -or $null -eq $denyApiMatcher) {
  Exit-Test
}
Assert-True ($gatewayMatcher.Protocol -eq 'https') '运维网关 matcher 要求 protocol https（非 HTTPS 不放行）'
$gatewayDefault = $null
if ($gatewayMatcher.Expression -match '^`"\{\$DEVELOPER_GATEWAY_ENABLED:([^}]*)\}" == "true"`$') {
  $gatewayDefault = $matches[1]
}
Assert-True ($gatewayDefault -ceq 'false') '运维网关默认关闭：DEVELOPER_GATEWAY_ENABLED 缺失/非 true 时表达式为 false'
Assert-True ($gatewayMatcher.Paths.Count -eq 3 -and $gatewayMatcher.Paths -contains '/developer*' -and $gatewayMatcher.Paths -contains '/api/v1/developer*' -and $gatewayMatcher.Paths -contains '/api/v1/admin-accounts*') '运维网关 matcher 只覆盖 developer 页面与运维 API 命名空间'

$topHandles = @(Get-CaddyHandleBlocks -Lines $siteBody -Indent "`t")
Assert-True ($topHandles.Count -eq 5) "Caddyfile 顶层 handle 顺序固定为 5 个（实际 $($topHandles.Count)）"
if ($topHandles.Count -eq 5) {
  Assert-True ($topHandles[0].Token -eq '@developerGatewayNamespace') '第 1 个顶层 handle 是运维网关（先判开关与 HTTPS）'
  Assert-True ($topHandles[1].Token -eq '@developerDeniedPage') '第 2 个顶层 handle 默认拒绝未知运维页面'
  Assert-True ($topHandles[2].Token -eq '@developerDeniedApi') '第 3 个顶层 handle 默认拒绝未知/禁用运维 API'
  Assert-True ($topHandles[3].Token -eq '/api/*') '第 4 个顶层 handle 保留员工 /api/* 反代'
  Assert-True ($null -eq $topHandles[4].Token) '第 5 个顶层 handle 保留 SPA/静态回退'
  Assert-True (@(Get-TrimmedBlockBody $topHandles[1]) -contains 'respond "Not Found" 404') '未知运维页面返回 404，不落入 SPA'
  Assert-True (@(Get-TrimmedBlockBody $topHandles[2]) -contains 'respond "Not Found" 404') '未知/禁用运维 API 返回 404，不落入员工反代'
  Assert-True (@(Get-TrimmedBlockBody $topHandles[3]) -contains 'reverse_proxy {$QD_UPSTREAM:api:3000}') '员工 /api/* 仍反代 QD_UPSTREAM'
  $baselineBody = @(Get-TrimmedBlockBody $topHandles[4])
  Assert-True (($baselineBody -contains 'root * /srv') -and ($baselineBody -contains 'try_files {path} /index.html') -and ($baselineBody -contains 'file_server')) 'SPA/静态回退保留 /srv + try_files + file_server'
}

$innerHandles = @(Get-CaddyHandleBlocks -Lines $topHandles[0].Body -Indent "`t`t")
$pageHandle = $innerHandles | Where-Object { $_.Token -eq '@developerPageAllowed' } | Select-Object -First 1
$fallbackHandle = $innerHandles | Where-Object { $null -eq $_.Token } | Select-Object -First 1
Assert-True ($null -ne $pageHandle) '运维网关放行 6 条页面 handle 存在'
Assert-True ($null -ne $fallbackHandle -and $innerHandles[$innerHandles.Count - 1].Token -eq $null) '运维网关内未知页面/API 回退 404 位于末尾'
if ($null -ne $pageHandle) {
  $pageBody = @(Get-TrimmedBlockBody $pageHandle)
  Assert-True (($pageBody -contains 'root * /srv') -and ($pageBody -contains 'try_files {path} /index.html') -and ($pageBody -contains 'file_server')) '放行页面只返回 SPA shell（/srv + index.html）'
}
if ($null -ne $fallbackHandle) {
  Assert-True (@(Get-TrimmedBlockBody $fallbackHandle) -contains 'respond "Not Found" 404') '运维网关内未知页面/API/非契约方法返回 404'
}

$apiRules = @()
$devApiMatcherNames = @($matchers.Keys | Where-Object { $_ -like '@dev_api_*' } | Sort-Object)
foreach ($inner in $innerHandles) {
  if ($null -eq $inner.Token -or $inner.Token -eq '@developerPageAllowed') { continue }
  Assert-True ($inner.Token -like '@dev_api_*') "运维网关内只允许页面或显式 API matcher（发现 $($inner.Token)）"
  $ruleMatcher = $matchers[$inner.Token]
  $ruleBody = @(Get-TrimmedBlockBody $inner)
  Assert-True ($null -ne $ruleMatcher -and $ruleMatcher.Methods.Count -ge 1 -and $ruleMatcher.Regexps.Count -eq 1 -and $ruleBody.Count -eq 1 -and $ruleBody[0] -eq 'reverse_proxy {$QD_UPSTREAM:api:3000}') "API 规则 $($inner.Token) 方法与路径唯一且精确反代 QD_UPSTREAM"
  if ($null -ne $ruleMatcher -and $ruleMatcher.Regexps.Count -eq 1) {
    $apiRules += [pscustomobject]@{ Name = $inner.Token; Methods = @($ruleMatcher.Methods); Regex = $ruleMatcher.Regexps[0] }
  }
}
Assert-True ($devApiMatcherNames.Count -eq $apiRules.Count -and $apiRules.Count -eq 41) "41 条不同路径（45 个操作）的 developer API matcher 全部被 handle 使用（实际 matcher=$($devApiMatcherNames.Count), handle=$($apiRules.Count)）"

$pageRegex = if ($pageMatcher.Regexps.Count -eq 1) { $pageMatcher.Regexps[0] } else { '' }
$denyPageRegex = if ($denyPageMatcher.Regexps.Count -eq 1) { $denyPageMatcher.Regexps[0] } else { '' }
$denyApiRegex = if ($denyApiMatcher.Regexps.Count -eq 1) { $denyApiMatcher.Regexps[0] } else { '' }
Assert-True ($pageRegex -ceq '^/(developer|developer/login|developer/customers|developer/overview|developer/audit-logs|developer/business)$') '页面 matcher 精确列出 6 条运维页面（大小写敏感）'
Assert-True ($denyPageRegex -ceq '(?i)^/developer') '拒绝 matcher 覆盖整个 developer 页面命名空间'
Assert-True ($denyApiRegex -ceq '(?i)^/api/v1/(developer|admin-accounts)') '拒绝 matcher 覆盖 developer 与 admin-accounts API 命名空间'

$contractJs = @'
import { ROUTES } from './packages/contracts/dist/routes.js';
const routes = ROUTES.filter((r) => r.module === 'developer').map((r) => ({ method: r.method, path: r.path, operationId: r.operationId }));
console.log(JSON.stringify(routes));
'@
$contractJson = ''
Push-Location $root
try {
  $contractJson = (& node --input-type=module -e $contractJs 2>&1 | Out-String).Trim()
  $contractExit = $LASTEXITCODE
} finally {
  Pop-Location
}
Assert-True ($contractExit -eq 0) "读取真实 developer 契约 ROUTES（退出码 $contractExit）"
$contractRoutes = @()
if ($contractExit -eq 0 -and $contractJson) {
  $contractRoutes = @($contractJson | ConvertFrom-Json)
}
Assert-True ($contractRoutes.Count -eq 47) "真实 developer 契约操作共 47 个（实际 $($contractRoutes.Count)）"
$smsContract = @($contractRoutes | Where-Object { $_.path -eq '/api/v1/developer/auth/code' -or $_.path -eq '/api/v1/developer/auth/login' })
$allowedContract = @($contractRoutes | Where-Object { $_.path -ne '/api/v1/developer/auth/code' -and $_.path -ne '/api/v1/developer/auth/login' })
Assert-True ($smsContract.Count -eq 2 -and @($smsContract | Where-Object { $_.method -eq 'POST' }).Count -eq 2) '短信两入口确实是 POST /auth/code 与 POST /auth/login'
Assert-True ($allowedContract.Count -eq 45) "排除短信两入口后应精确放行 45 个非短信操作（实际 $($allowedContract.Count)）"

$uuidPattern = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
$expectedMethodsByPath = @{}
foreach ($route in $allowedContract) {
  if (-not $expectedMethodsByPath.ContainsKey($route.path)) { $expectedMethodsByPath[$route.path] = @() }
  $expectedMethodsByPath[$route.path] += $route.method
}
$expectedRuleSignatures = @()
foreach ($path in $expectedMethodsByPath.Keys) {
  $expectedRegex = '^' + (Resolve-ContractPath -Template $path -TenantId $uuidPattern -EmployeeId $uuidPattern -Id $uuidPattern) + '$'
  $expectedMethods = (@($expectedMethodsByPath[$path] | Sort-Object -Unique) -join ',')
  $expectedRuleSignatures += "$expectedMethods|$expectedRegex"
}
$actualRuleSignatures = @($apiRules | ForEach-Object {
  ((@($_.Methods | Sort-Object -Unique) -join ',')) + '|' + $_.Regex
} | Sort-Object)
$expectedRuleSignatures = @($expectedRuleSignatures | Sort-Object)
Assert-True (($actualRuleSignatures -join "`n") -ceq ($expectedRuleSignatures -join "`n")) 'Caddyfile 41 条路径规则的方法集合与 UUID 正则逐条等于真实 contracts ROUTES（无多余/缺失/放宽）'

$pageRoutesTs = Read-Text 'apps/web/src/router/routes.ts'
$routerTsx = Read-Text 'apps/web/src/router/router.tsx'
$routerPages = @()
if ($pageRoutesTs -match "DEVELOPER_ROUTE\s*=\s*\{[^}]*?path:\s*'([^']+)'") { $routerPages += $matches[1] }
$routerPages += @([regex]::Matches($routerTsx, "path:\s*'([^']+)'") | ForEach-Object { $_.Groups[1].Value } | Where-Object { $_ -like '/developer*' })
$routerPages = @($routerPages | Sort-Object -Unique)
$expectedPages = @('/developer', '/developer/audit-logs', '/developer/business', '/developer/customers', '/developer/login', '/developer/overview')
Assert-True (($routerPages -join '|') -ceq ($expectedPages -join '|')) "前端 router 的 developer 页面精确为 6 条（实际 $($routerPages -join ', ')）"

function Get-RouteOutcome {
  param([string]$Method, [string]$Path, [bool]$Https, $SwitchValue)
  $methodUpper = $Method.ToUpperInvariant()
  $isDeveloperNamespace = Test-CaddyPathList -Patterns $gatewayMatcher.Paths -Path $Path
  $gatewayOpen = (Test-GatewaySwitch -DefaultValue $gatewayDefault -SwitchValue $SwitchValue) -and $Https -and ($gatewayMatcher.Protocol -eq 'https') -and $isDeveloperNamespace
  if ($gatewayOpen) {
    if ([regex]::IsMatch($Path, $pageRegex)) { return 'spa-page' }
    foreach ($rule in $apiRules) {
      if ($rule.Methods -contains $methodUpper -and [regex]::IsMatch($Path, $rule.Regex)) { return 'proxy' }
    }
    return 'deny404'
  }
  if ([regex]::IsMatch($Path, $denyPageRegex) -or [regex]::IsMatch($Path, $denyApiRegex)) { return 'deny404' }
  if ($Path.ToLowerInvariant().StartsWith('/api/')) { return 'employee-proxy' }
  return 'spa-static'
}

$allowedTestFailures = @()
foreach ($route in $allowedContract) {
  $samplePath = Resolve-ContractPath -Template $route.path
  $outcome = Get-RouteOutcome -Method $route.method -Path $samplePath -Https $true -SwitchValue 'true'
  if ($outcome -ne 'proxy') { $allowedTestFailures += "$($route.method) $($route.path) -> $outcome" }
}
Assert-True ($allowedTestFailures.Count -eq 0) "合成请求：45 个非短信契约操作在 HTTPS + 显式开关 true 时全部放行（失败：$($allowedTestFailures -join '; ')）"

$methodFailures = @()
foreach ($path in $expectedMethodsByPath.Keys) {
  $samplePath = Resolve-ContractPath -Template $path
  foreach ($method in @('GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS')) {
    if ($expectedMethodsByPath[$path] -notcontains $method) {
      $outcome = Get-RouteOutcome -Method $method -Path $samplePath -Https $true -SwitchValue 'true'
      if ($outcome -ne 'deny404') { $methodFailures += "$method $samplePath -> $outcome" }
    }
  }
}
Assert-True ($methodFailures.Count -eq 0) "合成请求：非契约方法一律 404，不落入代理/SPA（失败：$($methodFailures -join '; ')）"

$badUuidValues = @('not-a-uuid', '11111111-1111-4111-8111-11111111111', '11111111-1111-4111-8111-11111111111g', '11111111-1111-4111-8111-111111111111-extra')
$uuidFailures = @()
foreach ($route in @($allowedContract | Where-Object { $_.path -match '\{' })) {
  foreach ($placeholder in @('{tenantId}', '{employeeId}', '{id}')) {
    if (-not $route.path.Contains($placeholder)) { continue }
    foreach ($bad in $badUuidValues) {
      $resolved = if ($placeholder -eq '{tenantId}') {
        Resolve-ContractPath -Template $route.path -TenantId $bad
      } elseif ($placeholder -eq '{employeeId}') {
        Resolve-ContractPath -Template $route.path -EmployeeId $bad
      } else {
        Resolve-ContractPath -Template $route.path -Id $bad
      }
      $outcome = Get-RouteOutcome -Method $route.method -Path $resolved -Https $true -SwitchValue 'true'
      if ($outcome -ne 'deny404') { $uuidFailures += "$placeholder=$bad $($route.method) $($route.path) -> $outcome" }
    }
    $validPath = Resolve-ContractPath -Template $route.path
    foreach ($suffix in @('/', '/extra')) {
      $outcome = Get-RouteOutcome -Method $route.method -Path ($validPath + $suffix) -Https $true -SwitchValue 'true'
      if ($outcome -ne 'deny404') { $uuidFailures += "尾缀 $suffix $($route.method) $($route.path) -> $outcome" }
    }
  }
}
Assert-True ($uuidFailures.Count -eq 0) "合成请求：UUID 参数非法/尾缀多余一律 404（失败：$($uuidFailures -join '; ')）"

$forbiddenApiCases = @(
  @{ m = 'GET'; p = '/api/v1/developer' },
  @{ m = 'GET'; p = '/api/v1/developer/' },
  @{ m = 'GET'; p = '/api/v1/developer/unknown' },
  @{ m = 'GET'; p = '/api/v1/developer/auth/unknown' },
  @{ m = 'POST'; p = '/api/v1/developer/auth/code' },
  @{ m = 'GET'; p = '/api/v1/developer/auth/code' },
  @{ m = 'POST'; p = '/api/v1/developer/auth/login' },
  @{ m = 'GET'; p = '/api/v1/developer/auth/login' },
  @{ m = 'GET'; p = '/api/v1/admin-accounts/not-a-uuid' },
  @{ m = 'GET'; p = '/api/v1/admin-accounts/11111111-1111-4111-8111-111111111111/unknown' },
  @{ m = 'GET'; p = '/api/v1/developer/customers/11111111-1111-4111-8111-111111111111/employees/22222222-2222-4222-8222-222222222222/unknown' },
  @{ m = 'GET'; p = '/api/v1/developerX' },
  @{ m = 'GET'; p = '/api/v1/admin-accountsX' }
)
$forbiddenApiFailures = @()
foreach ($case in $forbiddenApiCases) {
  foreach ($combo in @(
    @{ https = $true; sw = 'true'; label = 'open+https' },
    @{ https = $true; sw = 'false'; label = 'closed+https' },
    @{ https = $true; sw = $null; label = 'missing+https' },
    @{ https = $false; sw = 'true'; label = 'open+http' }
  )) {
    $outcome = Get-RouteOutcome -Method $case.m -Path $case.p -Https $combo.https -SwitchValue $combo.sw
    if ($outcome -ne 'deny404') { $forbiddenApiFailures += "$($combo.label) $($case.m) $($case.p) -> $outcome" }
  }
}
Assert-True ($forbiddenApiFailures.Count -eq 0) "合成请求：SMS 两入口、未知/非法运维接口、非 HTTPS/关闭/缺失开关一律 404（失败：$($forbiddenApiFailures -join '; ')）"

$pageFailures = @()
foreach ($page in $expectedPages) {
  if ((Get-RouteOutcome -Method 'GET' -Path $page -Https $true -SwitchValue 'true') -ne 'spa-page') {
    $pageFailures += "open+https $page 未放行"
  }
  foreach ($combo in @(
    @{ https = $true; sw = 'false'; label = 'closed+https' },
    @{ https = $true; sw = $null; label = 'missing+https' },
    @{ https = $false; sw = 'true'; label = 'open+http' }
  )) {
    if ((Get-RouteOutcome -Method 'GET' -Path $page -Https $combo.https -SwitchValue $combo.sw) -ne 'deny404') {
      $pageFailures += "$($combo.label) $page 未拒绝"
    }
  }
}
foreach ($unknownPage in @('/developer/', '/developer/login/', '/developer/login/extra', '/developer/unknown', '/developer/overview/extra', '/developer/audit-logs/', '/developer/business/', '/developerx', '/developer/Login', '/Developer/login')) {
  foreach ($combo in @(
    @{ https = $true; sw = 'true'; label = 'open+https' },
    @{ https = $true; sw = 'false'; label = 'closed+https' },
    @{ https = $false; sw = 'true'; label = 'open+http' }
  )) {
    if ((Get-RouteOutcome -Method 'GET' -Path $unknownPage -Https $combo.https -SwitchValue $combo.sw) -ne 'deny404') {
      $pageFailures += "$($combo.label) $unknownPage 未拒绝"
    }
  }
}
Assert-True ($pageFailures.Count -eq 0) "合成请求：仅 6 条页面在 HTTPS + 显式开关 true 时放行，未知页面/大小写变体/关闭/非 HTTPS 一律 404（失败：$($pageFailures -join '; ')）"

$switchValueFailures = @()
foreach ($blockedSwitch in @('', 'false', 'FALSE', '0', 'TRUE', '1')) {
  if ((Get-RouteOutcome -Method 'GET' -Path '/developer/login' -Https $true -SwitchValue $blockedSwitch) -ne 'deny404') {
    $switchValueFailures += "开关 [$blockedSwitch] 放行了页面"
  }
  if ((Get-RouteOutcome -Method 'GET' -Path '/api/v1/developer/auth/me' -Https $true -SwitchValue $blockedSwitch) -ne 'deny404') {
    $switchValueFailures += "开关 [$blockedSwitch] 放行了 API"
  }
}
Assert-True ($switchValueFailures.Count -eq 0) "开关只接受显式字符串 true；缺失/空/其他值均关闭（失败：$($switchValueFailures -join '; ')）"

$baselineCases = @(
  @{ m = 'GET'; p = '/api/v1/health'; expected = 'employee-proxy' },
  @{ m = 'GET'; p = '/api/v1/products'; expected = 'employee-proxy' },
  @{ m = 'POST'; p = '/api/v1/products'; expected = 'employee-proxy' },
  @{ m = 'GET'; p = '/'; expected = 'spa-static' },
  @{ m = 'GET'; p = '/login'; expected = 'spa-static' },
  @{ m = 'GET'; p = '/companies'; expected = 'spa-static' },
  @{ m = 'GET'; p = '/index.html'; expected = 'spa-static' },
  @{ m = 'GET'; p = '/assets/index-build-hash.js'; expected = 'spa-static' },
  @{ m = 'GET'; p = '/assets/ui-shared-hash.js'; expected = 'spa-static' },
  @{ m = 'GET'; p = '/assets/DeveloperLoginPage-chunk.js'; expected = 'spa-static' },
  @{ m = 'GET'; p = '/assets/CustomerDirectoryPage-chunk.js'; expected = 'spa-static' },
  @{ m = 'GET'; p = '/assets/DeveloperOps-chunk.css'; expected = 'spa-static' }
)
Assert-True ($caddyfileRaw -notmatch '/assets/') 'Caddyfile 不写死构建哈希静态资源路径（共享静态由 /srv 构建产物提供）'
# 若本机已构建 Web，则把 index.html 实际引用的入口资源与 Developer 懒加载 chunk 也纳入基线合成判定（不写死哈希名）。
$distIndex = Read-Text 'apps/web/dist/index.html'
if ($distIndex) {
  foreach ($assetMatch in [regex]::Matches($distIndex, '(?:src|href)="(/assets/[^"]+)"')) {
    $baselineCases += @{ m = 'GET'; p = $assetMatch.Groups[1].Value; expected = 'spa-static' }
  }
}
$distAssetsDir = Join-Path $root 'apps/web/dist/assets'
if (Test-Path $distAssetsDir) {
  $developerAsset = Get-ChildItem $distAssetsDir -Filter 'Developer*.js' -File -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($developerAsset) {
    $baselineCases += @{ m = 'GET'; p = ('/assets/' + $developerAsset.Name); expected = 'spa-static' }
  }
}
$baselineFailures = @()
foreach ($combo in @(
  @{ https = $true; sw = 'true'; label = 'open+https' },
  @{ https = $true; sw = 'false'; label = 'closed+https' },
  @{ https = $true; sw = $null; label = 'missing+https' },
  @{ https = $false; sw = 'true'; label = 'open+http' },
  @{ https = $false; sw = 'false'; label = 'closed+http' }
)) {
  foreach ($case in $baselineCases) {
    $outcome = Get-RouteOutcome -Method $case.m -Path $case.p -Https $combo.https -SwitchValue $combo.sw
    if ($outcome -ne $case.expected) { $baselineFailures += "$($combo.label) $($case.m) $($case.p) -> $outcome（期望 $($case.expected)）" }
  }
}
Assert-True ($baselineFailures.Count -eq 0) "合成请求：员工 /api/*、SPA 深链与共享构建静态资源在所有开关/HTTPS 组合下保持原基线（失败：$($baselineFailures -join '; ')）"

$logBlockMatch = [regex]::Match($caddyfileRaw, '(?ms)^\tlog\s*\{\r?\n(.*?)^\t\}\s*$')
Assert-True $logBlockMatch.Success '保留 log 块（不关闭其他日志）'
if ($logBlockMatch.Success) {
  $logBlock = $logBlockMatch.Groups[1].Value
  Assert-True ($logBlock -match '(?m)^\t\toutput stdout\s*$') '日志仍输出 stdout'
  Assert-True ($logBlock -match '(?m)^\t\tformat filter\s*\{') '日志使用 filter 格式剔除敏感字段'
  Assert-True ($logBlock -notmatch '(?mi)log_append|log_skip|output\s+discard|log_credentials|request>body|req_body') '日志不记录请求体、不关闭其他日志、不开启凭据日志'
  Assert-True ($logBlock -match '(?m)^\t+request>headers delete\s*$') '日志过滤删除全部请求头（包含 Cookie/Authorization/X-Developer-TOTP/Referer 等敏感头）'
  Assert-True ($logBlock -match '(?m)^\t+resp_headers>Set-Cookie delete\s*$') '日志过滤删除响应 Set-Cookie 头'
  $queryRegex = $null
  $queryReplacement = $null
  if ($logBlock -match '(?m)^\s*request>uri regexp "([^"]+)" "([^"]*)"\s*$') {
    $queryRegex = $matches[1]
    $queryReplacement = $matches[2]
  }
  Assert-True ($null -ne $queryRegex) '日志过滤对 request>uri 的 URL 查询串做脱敏'
  if ($null -ne $queryRegex) {
    $sampleUri = '/developer/login?token=SECRET123&phone=13800000000'
    $match = [regex]::Match($sampleUri, $queryRegex)
    $redactedUri = if ($match.Success) { $sampleUri.Substring(0, $match.Index) + $queryReplacement } else { $sampleUri }
    Assert-True ($match.Success -and $match.Index -eq $sampleUri.IndexOf('?') -and $redactedUri.StartsWith('/developer/login') -and $redactedUri -notmatch 'SECRET123|13800000000|token=|phone=') '日志 URL 查询脱敏后不输出敏感查询值且保留路径'
  }
}

$caddyCommand = Get-Command caddy -ErrorAction SilentlyContinue
if ($caddyCommand) {
  $savedSite = $env:SITE_ADDRESS
  $savedUpstream = $env:QD_UPSTREAM
  $savedGateway = $env:DEVELOPER_GATEWAY_ENABLED
  try {
    $env:SITE_ADDRESS = 'qingdan.example.com'
    $env:QD_UPSTREAM = 'api:3000'
    foreach ($switchCase in @('missing', 'false', 'true')) {
      if ($switchCase -eq 'missing') {
        Remove-Item Env:DEVELOPER_GATEWAY_ENABLED -ErrorAction SilentlyContinue
      } else {
        $env:DEVELOPER_GATEWAY_ENABLED = $switchCase
      }
      $caddyOut = & $caddyCommand.Source validate --config (Join-Path $root 'deploy/Caddyfile') --adapter caddyfile 2>&1
      Assert-True ($LASTEXITCODE -eq 0) "caddy validate（DEVELOPER_GATEWAY_ENABLED=$switchCase）通过（退出码 $LASTEXITCODE）"
    }
  } finally {
    if ($null -eq $savedSite) { Remove-Item Env:SITE_ADDRESS -ErrorAction SilentlyContinue } else { $env:SITE_ADDRESS = $savedSite }
    if ($null -eq $savedUpstream) { Remove-Item Env:QD_UPSTREAM -ErrorAction SilentlyContinue } else { $env:QD_UPSTREAM = $savedUpstream }
    if ($null -eq $savedGateway) { Remove-Item Env:DEVELOPER_GATEWAY_ENABLED -ErrorAction SilentlyContinue } else { $env:DEVELOPER_GATEWAY_ENABLED = $savedGateway }
  }
} else {
  $dockerCommand = Get-Command docker -ErrorAction SilentlyContinue
  $toolState = if ($dockerCommand) { '有 docker 命令但本测试不拉取/启动 caddy 镜像' } else { '无 caddy/docker' }
  Write-Host "SKIP  caddy validate 与实机转发验证：$toolState；Caddyfile 已做结构化规则重建与合成请求判定，真实 Caddy 语法/路由由协调者在目标环境复验"
}

Exit-Test
