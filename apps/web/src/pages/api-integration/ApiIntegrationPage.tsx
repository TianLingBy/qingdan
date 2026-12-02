import type { ApiToken, ScopeMatrix } from '@qingdan/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { ApiError } from '../../api/client';
import { fetchMe } from '../../api/platform';
import { platformAdminApi } from '../../api/platform-admin';
import { Icon } from '../../components/icons/Icon';
import { allows, type ScopeAction } from '../../lib/access';
import { resolveListState } from '../../lib/list-state';
import {
  Button,
  Chip,
  ChipGroup,
  EmptyState,
  ErrorState,
  FormModal,
  ListPage,
  Modal,
  Status,
  SubActions,
  type Column,
  type ListChipSpec,
} from '../../ui';
import { DOMAIN_WORDS } from '../employees/domain-words';

/**
 * API 与集成页（22 页 IA 第 22 页，`/api-integration`；#144 建页、#431 按 v3.0 重做）。
 *
 * ## 这一版为什么长得和前五页不一样
 *
 * 前五张单据页是「照稿子 index.html 把 DOM 逐节点搬进 tsx」，页面里全是
 * `div.tools` / `div.chips` / `table` / `tbody.st-tr` 这些原语。`#510`/`#511` 合入
 * `apps/web/src/ui/` 之后，口径改成 **页面 = 填 `ListPage` 的 props**：
 * `docs/ui/page-recipes.md` 第 12 条明写「页面文件里不许出现 `card` / `btn` / `table` /
 * `thead` / `chip` 等原语类名（`component-only` 关会红）」。所以这一页不再手拼骨架，
 * 表头 / 状态片 / 空态文案仍逐字照稿子与 `tools/ui-parity/anchors.json`。
 *
 * 由此带来的**有意差异**（都在 PR 里登记）：
 * - 列表四态走骨架的 `.st-block`（`<div data-state>` 四个分支常驻），不是稿子
 *   `tableCard()` 的 `tbody` 三行 `st-tr`——骨架对所有列表页统一这么画；
 * - 分页不作假：契约是游标分页（`PageQuerySchema` 没有 `total`），本页一次取 100 枚
 *   （`limit: 100`），不做页码器（`docs/ui/page-recipes.md` 本页页脚只写「共 N 条」）。
 *
 * ## 业务口径（别在这里顺手加按钮）
 *
 * - **明文 secret 只在创建响应里出现一次**：服务端只存 SHA-256，所以「已创建」弹窗
 *   关掉就再也看不到，丢了只能吊销重发；
 * - **吊销立即生效、不可恢复**（`DELETE /api-tokens/{id}` + `If-Match`）：所以做成
 *   稿子的「再点一次确认」两段式，不弹二次确认框（稿子 `revokeKey()` 就是 `S.arm`）；
 * - **授权范围 ⊆ 创建人自身授权**（D52.1）：下拉里只列「你自己在该域有动作」的域，
 *   服务端还会再判一次，超范围直接拒绝创建。
 */

const PAGE_SUBTITLE = '外部系统接入与密钥管理。密钥只在创建时完整显示一次；吊销立即生效，不可恢复。';

/** 状态片（稿子 `PG['api-integration'].tools`）：全部 / 生效中 / 已吊销，顺序逐字。 */
const CHIP_SPECS: readonly ListChipSpec[] = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '生效中' },
  { key: 'revoked', label: '已吊销' },
];

type KeyFilter = 'all' | 'active' | 'revoked';

/** 新建密钥时可选的有效期（稿子 `openKey()` 的三个 <option>）。 */
const EXPIRY_OPTIONS = [
  { value: '90', label: '90 天' },
  { value: '180', label: '180 天' },
  { value: '365', label: '1 年' },
] as const;

interface CreatedSecret {
  readonly name: string;
  readonly secret: string;
}

interface KeyForm {
  readonly open: boolean;
  readonly name: string;
  readonly days: string;
  readonly domains: ReadonlySet<string>;
}

const EMPTY_FORM: KeyForm = { open: false, name: '', days: '90', domains: new Set() };

/** 授权范围压成稿子那种 `域.动作` 串（`inventory_qty.read`），列表里只放前几项。 */
function scopePairs(scope: ScopeMatrix): readonly string[] {
  return scope.flatMap((entry) => entry.actions.map((action) => `${entry.domain}.${action}`));
}

function scopeCell(scope: ScopeMatrix): string {
  const pairs = scopePairs(scope);
  if (pairs.length === 0) return '—';
  const head = pairs.slice(0, 3).join('、');
  return pairs.length > 3 ? `${head}…共 ${pairs.length} 项` : head;
}

/** `11-22 08:14`（稿子「最后使用」列）；从没用过就 `—`，不写「从未使用」占宽。 */
function formatLastUsed(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const parts = new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Asia/Shanghai',
  }).formatToParts(date);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}`;
}

/** 状态徽标：三态映射到稿子的 `.st` 色档（已吊销红、生效中绿、过期灰）。 */
function TokenStatus({ status }: { readonly status: ApiToken['status'] }) {
  if (status === 'active') return <Status kind="ok">生效中</Status>;
  if (status === 'revoked') return <Status kind="bad">已吊销</Status>;
  return <Status>已过期</Status>;
}

export function ApiIntegrationPage() {
  const queryClient = useQueryClient();
  const listQuery = useQuery({
    queryKey: ['admin', 'api-tokens'],
    queryFn: platformAdminApi.listApiTokens,
  });
  const meQuery = useQuery({ queryKey: ['me'], queryFn: fetchMe });

  const scope = meQuery.data?.scope as ScopeMatrix | undefined;
  const can = (action: ScopeAction) => allows(scope, 'api_integration', action);
  const canCreate = can('create');
  const canDelete = can('delete');

  const [filter, setFilter] = useState<KeyFilter>('all');
  const [keyword, setKeyword] = useState('');
  const [form, setForm] = useState<KeyForm>(EMPTY_FORM);
  const [created, setCreated] = useState<CreatedSecret | null>(null);
  const [copied, setCopied] = useState(false);
  /** 两段式吊销：第一次点只是「上膛」，3 秒内再点才真发 `DELETE`（稿子 `revokeKey()`）。 */
  const [armedId, setArmedId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!armedId) return;
    const timer = setTimeout(() => setArmedId(null), 3000);
    return () => clearTimeout(timer);
  }, [armedId]);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['admin', 'api-tokens'] });

  const createMutation = useMutation({
    mutationFn: () => {
      const me = meQuery.data;
      if (!me) throw new Error('还没拿到当前账号的授权范围，请稍后再试');
      // 授权范围 = 勾中域 × 我在该域持有的动作；服务端还会再校验一次「⊆ 创建人授权」。
      const derived = [...form.domains].map((domain) => ({
        domain,
        actions: (me.scope.find((entry) => entry.domain === domain)?.actions ?? []).slice(),
      }));
      return platformAdminApi.createApiToken({
        name: form.name.trim(),
        employeeId: me.employeeId,
        scope: derived.filter((entry) => entry.actions.length > 0),
        expiresAt: new Date(Date.now() + Number(form.days) * 86_400_000).toISOString(),
      });
    },
    onSuccess: (token) => {
      setForm(EMPTY_FORM);
      setActionError(null);
      setNotice(null);
      setCopied(false);
      setCreated({ name: token.name, secret: token.secret });
      void invalidate();
    },
    onError: (error) => setActionError(describeError(error, '创建失败')),
  });

  const revokeMutation = useMutation({
    mutationFn: (token: { id: string; name: string; version: number }) =>
      platformAdminApi.revokeApiToken(token.id, token.version),
    onSuccess: (_, token) => {
      setArmedId(null);
      setActionError(null);
      setNotice(`「${token.name}」已吊销，持有该密钥的请求即刻失效。`);
      void invalidate();
    },
    onError: (error) => {
      setArmedId(null);
      setActionError(describeError(error, '吊销失败'));
    },
  });

  const tokens = listQuery.data?.items ?? [];
  const hasMore = (listQuery.data?.nextCursor ?? null) !== null;
  const matched = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    return tokens.filter((token) => {
      const byChip = filter === 'all' || token.status === filter;
      if (!byChip) return false;
      if (!query) return true;
      return `${token.name} ${scopePairs(token.scope).join(' ')}`.toLowerCase().includes(query);
    });
  }, [tokens, filter, keyword]);

  /**
   * 状态片上的条数**只在能算准时画**（D10）：一次装下了全部（`nextCursor === null`）
   * 且没按状态筛过时才画；游标分页拿不到全量分组计数。
   */
  const showCounts = listQuery.isSuccess && filter === 'all' && !hasMore;
  const countOf = (key: KeyFilter) =>
    key === 'all' ? tokens.length : tokens.filter((token) => token.status === key).length;

  const listState = resolveListState({
    isPending: listQuery.isPending,
    hasError: listQuery.isError,
    isEmpty: matched.length === 0,
  });
  const hasFilter = keyword.trim() !== '' || filter !== 'all';

  const myScope = meQuery.data?.scope ?? [];
  const grantableDomains = DOMAIN_WORDS.filter((domain) =>
    myScope.some((entry) => entry.domain === domain.key && entry.actions.length > 0),
  );

  const openForm = () => {
    if (!canCreate) return;
    setActionError(null);
    setForm({ ...EMPTY_FORM, open: true });
  };

  const askRevoke = (token: ApiToken) => {
    if (!canDelete) return;
    if (armedId !== token.id) {
      setArmedId(token.id);
      setNotice(`再点一次「确认吊销」：请求立刻生效、不可恢复（DELETE /api-tokens/${token.id}）。`);
      return;
    }
    setNotice(null);
    revokeMutation.mutate({ id: token.id, name: token.name, version: token.version });
  };

  const columns: readonly Column<ApiToken>[] = [
    {
      key: 'name',
      title: '名称',
      render: (token) => <b>{token.name}</b>,
    },
    {
      key: 'scope',
      title: '授权范围',
      mono: true,
      render: (token) => <span className="muted">{scopeCell(token.scope)}</span>,
    },
    {
      key: 'status',
      title: '状态',
      render: (token) => <TokenStatus status={token.status} />,
    },
    {
      key: 'expires',
      title: '过期时间',
      mono: true,
      render: (token) => (
        <span className="muted">{token.expiresAt ? token.expiresAt.slice(0, 10) : '永不过期'}</span>
      ),
    },
    {
      key: 'lastUsed',
      title: '最后使用',
      mono: true,
      render: (token) => <span className="muted">{formatLastUsed(token.lastUsedAt)}</span>,
    },
    {
      key: 'actions',
      title: '操作',
      align: 'right',
      render: (token) => (
        <SubActions>
          {token.status === 'revoked' ? (
            // 已吊销的不能复用（secret 不可见），只能再建一枚——稿子这里也是「新建」。
            <Button
              variant="sm"
              icon="plus"
              disabled={!canCreate}
              title={canCreate ? '已吊销的密钥不能复用，只能新建一枚' : '需要 api_integration.create 权限'}
              onClick={openForm}
            >
              新建
            </Button>
          ) : (
            <Button
              variant="danger"
              icon="trash"
              disabled={!canDelete || revokeMutation.isPending}
              title={
                !canDelete
                  ? '需要 api_integration.delete 权限'
                  : armedId === token.id
                    ? '再点一次：吊销后立即失效，不可恢复'
                    : '吊销后立即失效，不可恢复'
              }
              onClick={() => askRevoke(token)}
            >
              {armedId === token.id ? '确认吊销' : '吊销'}
            </Button>
          )}
        </SubActions>
      ),
    },
  ];

  return (
    <>
      {/*
        结果提示放在页头之上：这一页的写操作入口（新建 / 吊销）都在表格里，
        提示如果挂在表格下方，吊销完第一行的人根本看不到。稿子用的是 toast，
        仓库还没有 toast 容器，先用 `.alert` 顶上。
      */}
      {notice ? <p className="alert alert-info alert-sm">{notice}</p> : null}
      {actionError ? <p className="alert alert-bad alert-sm">{actionError}</p> : null}

      <ListPage<ApiToken>
        title="API 与集成"
        subtitle={PAGE_SUBTITLE}
        actions={[{ label: '新建密钥', variant: 'pri', icon: 'plus', need: 'api_integration.create', onClick: openForm }]}
        allows={(key) => allows(scope, 'api_integration', key.split('.').pop() as ScopeAction)}
        search={{
          placeholder: '搜索密钥名称、授权范围…',
          value: keyword,
          onChange: setKeyword,
        }}
        chips={CHIP_SPECS.map((chip) =>
          showCounts ? { ...chip, count: countOf(chip.key as KeyFilter) } : chip,
        )}
        chipValue={filter}
        onChipChange={(key) => setFilter(key as KeyFilter)}
        /*
          工具栏右侧照稿子挂「仅创建时显示一次」的提醒（`PG['api-integration'].tools` 的
          `span.note` + shield 图标）。`.note` 不在 `component-only` 的原语清单里，
          所以这一句仍留在页面（也是该关识别本页结构的唯一锚点）。
        */
        extra={
          <span className="note">
            <Icon name="shield" />
            密钥仅创建时显示一次，之后只能吊销重发
          </span>
        }
        columns={columns}
        rows={matched}
        rowKey={(token) => token.id}
        state={listState}
        empty={
          hasFilter ? (
            <EmptyState
              icon="filter"
              title="没有符合条件的记录"
              desc="换个关键词试试，或清除筛选条件。"
              actions={
                <Button
                  onClick={() => {
                    setKeyword('');
                    setFilter('all');
                  }}
                >
                  清除筛选
                </Button>
              }
            />
          ) : (
            <EmptyState
              title="还没有密钥"
              desc="新建一枚密钥用于外部系统对接；密钥只在创建时显示一次。"
            />
          )
        }
        error={
          <ErrorState
            title="密钥列表加载失败"
            desc={
              listQuery.error instanceof ApiError && listQuery.error.status === 403
                ? '查看密钥列表需要 api_integration.read 权限（敏感读），请联系老板开通。'
                : '网络波动或服务暂不可用，已保留你的筛选条件。'
            }
            onRetry={() => void listQuery.refetch()}
          />
        }
        footerLeft={
          // 一整串插值：稿子 `tableCard()` 的页脚是单文本节点「共 N 条」。
          `共 ${matched.length} 条${hasMore ? '（仅显示最近 100 枚）' : ''}`
        }
      />

      {/*
        接口契约真源与哈希口径：稿子这一页没有这块，但「密钥到底能调哪些接口」只有
        openapi.json 说得清，删了等于让人去翻代码。登记为有意差异。
      */}
      <p className="note">
        明文密钥只在创建时显示一次，服务端只存 SHA-256；授权范围不能超出你自己的权限（服务端强制）。
        接口契约真源：<span className="mono">GET /api/v1/openapi.json</span>（公开只读）。
      </p>

      {form.open ? (
        <>
          <div className="mask on" aria-hidden="true" onClick={() => setForm(EMPTY_FORM)} />
          <FormModal
            title="新建 API Token"
            subtitle="POST /api-tokens 创建；token 只在创建后显示一次，请立即复制保存。"
            fields={[
              {
                key: 'name',
                label: '名称',
                wide: true,
                required: true,
                control: 'input',
                input: {
                  value: form.name,
                  onChange: (value) => setForm({ ...form, name: value }),
                  placeholder: '如 电商订单回传',
                },
              },
              {
                key: 'exp',
                label: '有效期',
                control: 'select',
                select: {
                  value: form.days,
                  onChange: (value) => setForm({ ...form, days: value }),
                  options: EXPIRY_OPTIONS.map((option) => ({ ...option })),
                },
              },
            ]}
            extra={
              <div className="fm-field">
                <span>授权范围（勾上 = 继承你在该域的全部动作；不勾则该域无权限）</span>
                <ChipGroup>
                  {grantableDomains.map((domain) => (
                    <Chip
                      key={domain.key}
                      on={form.domains.has(domain.key)}
                      onClick={() => {
                        const next = new Set(form.domains);
                        if (next.has(domain.key)) next.delete(domain.key);
                        else next.add(domain.key);
                        setForm({ ...form, domains: next });
                      }}
                    >
                      {domain.label}
                    </Chip>
                  ))}
                </ChipGroup>
                {grantableDomains.length === 0 ? <small>你的账号当前没有任何可授予的功能域。</small> : null}
              </div>
            }
            submitLabel="创建并显示 token"
            submitting={createMutation.isPending}
            submitDisabled={form.name.trim() === '' || form.domains.size === 0}
            onSubmit={() => createMutation.mutate()}
            onCancel={() => setForm(EMPTY_FORM)}
          />
        </>
      ) : null}

      {created ? (
        <>
          <div className="mask on" aria-hidden="true" onClick={() => setCreated(null)} />
          <Modal
            title="Token 已创建"
            subtitle={`「${created.name}」的 token 如下，只显示这一次（后端创建接口只返回一次）。`}
            actions={
              // 稿子 `showOnce()` 里「我已保存」是次按钮：主按钮留给上面那颗「复制」。
              <Button onClick={() => setCreated(null)}>我已保存</Button>
            }
          >
            <div className="once">
              <div className="once-k">
                <code>{created.secret}</code>
                <Button
                  variant="pri"
                  icon="copy"
                  onClick={() => {
                    void navigator.clipboard?.writeText(created.secret);
                    setCopied(true);
                  }}
                >
                  {copied ? '已复制' : '复制'}
                </Button>
              </div>
              <div className="once-warn">
                <Icon name="warn" />
                {'关闭后不可再次查看；丢了只能 DELETE /api-tokens/{id} 撤销后新建一枚。'}
              </div>
            </div>
          </Modal>
        </>
      ) : null}
    </>
  );
}

/** 把写接口的错误翻成人话：428 / 409 / 403 各有各的下一步。 */
function describeError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 428) return `${fallback}：缺少 If-Match 版本头，请刷新后重试。`;
    if (error.status === 409) return `${fallback}：版本冲突（密钥已被别人吊销或修改），请刷新后重试。`;
    if (error.status === 403) return `${fallback}：缺少 api_integration 权限，请联系老板开通。`;
    return `${fallback}：${error.message}（${error.code}）`;
  }
  return error instanceof Error ? `${fallback}：${error.message}` : fallback;
}
