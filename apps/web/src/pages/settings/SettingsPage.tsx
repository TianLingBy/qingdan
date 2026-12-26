import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ACTIONS, DOCUMENT_TYPES, DOMAINS, type SettingsOverview, type SettingsPhoneChangeResult } from '@qingdan/contracts';
import { ApiError } from '../../api/client';
import {
  applyAccent,
  applyDensity,
  applyFontSize,
  applyModalBlur,
  applyMotion,
  applyRadius,
  applyTheme,
  DEFAULT_ACCENT,
  DEFAULT_THEME_MODE,
  readStoredAccent,
  readStoredMode,
  readStoredUiPrefs,
  resetAllUiPreferences,
  subscribeTheme,
  type AccentKey,
  type DensityKey,
  type FontSizeKey,
  type ModalBlurKey,
  type MotionKey,
  type RadiusKey,
  type ThemeMode,
  type UiPrefs,
} from '../../lib/theme';
import {
  Alert,
  Button,
  Card,
  CardHeader,
  ChipGroup,
  FormModal,
  LoadingState,
  Mono,
  PageHeader,
  Seg,
  StateBlock,
  StateCenter,
  Status,
  SubActions,
  Table,
  Tag,
  type Column,
} from '../../ui';
import { PHONE_PATTERN, normalizePhoneInput } from '../auth/auth-api';
import { SessionsBlock } from './SessionsBlock';
import { settingsApi } from './settings-api';

/**
 * 设置中心 `/settings`（第 23 页，#343 / D93）。
 *
 * 设计意图（`docs/design-settings-center.md`）：
 * - 单页滚动六个区块，不做 tab —— 正文只有一个聚合端点，一次拿全，分 tab 反而要多管一套状态；
 * - 「我的资料」里的**换手机号**已接真实后端（`platform.settings.request_phone_change` /
 *   `confirm_phone_change`）；姓名编辑与单号规则修改目前没有页面入口（单号规则也没有写端点），
 *   权限覆盖在「员工」页维护；
 * - 第六块「我的登录设备」是另一块可操作区：后端有 `platform.settings.sessions` 与
 *   `.revoke_session`（`apps/api/src/modules/platform/usecases/settings-sessions.ts`），
 *   自己管四态（见 `SessionsBlock.tsx`）—— 它拉失败不该把整页五块正文一起打掉；
 * - 「我」的一切只作用于本人：路径写死不带任何员工 id，服务端从会话取身份。
 *
 * 视觉口径（2026-12-15）：整页照稿子 `PG.settings` —— 页面 `section.page-body` 只有
 * `.ph` 与 `#dyn` 两子节点；`#dyn` 里 `.st-block.st-filled` 内是 `sets-wrap > sets`，
 * 卡片一律 `card + card-h`，行用 `.set`，强调色用 `.sw`，主题用 `Seg`。
 * 六个业务块是内容差异（稿子的设置页只有外观 / 列表与导航 / 数据三张演示卡），
 * 但外壳与行样式与稿子同源，不在页面里自拼 Tailwind。「恢复默认设置」按稿子
 * 放进独立的「数据」卡，接在「外观」后面；外观卡只留主题与强调色两行。
 *
 * 四态常驻 DOM（`StateBlock` 带 data-state + st-block），不写 `{!data && <Skeleton/>}`。
 * 理由是 `apps/web/src/styles/README.md:50-116`：条件渲染会让状态块频繁挂载卸载，
 * 且绕开设计稿给状态块的背景与间距。
 *
 * **不存在 empty 态**：请求成功时 `tenant` 与 `me` 一定有值（后端没有就抛
 * `UNAUTHENTICATED`）。所以 empty 分支只是给 `StateBlock` 一个与稿子同形的占位，
 * 实际走不到。
 */

/** 403 是一个正常的业务分支，不是异常：后端用 403 表达「没有 company.read」。 */
function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

/** 强调色四档：key 与 theme.ts 的 AccentKey、CSS 的 html[data-accent=…] 一一对应。 */
const ACCENT_OPTIONS: readonly { readonly key: AccentKey; readonly hex: string; readonly label: string }[] = [
  { key: 'orange', hex: '#dc4a26', label: '朱砂' },
  { key: 'blue', hex: '#2f5bd8', label: '靛青' },
  { key: 'green', hex: '#12805c', label: '松绿' },
  { key: 'violet', hex: '#6d4fd1', label: '藤紫' },
];

const THEME_OPTIONS: readonly { readonly value: string; readonly label: string }[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '亮色' },
  { value: 'dark', label: '暗色' },
];

type SettingsSectionKey = 'all' | 'appearance' | 'profile' | 'rules' | 'permissions' | 'sessions';

const SETTINGS_NAV_ITEMS: readonly { readonly key: SettingsSectionKey; readonly label: string }[] = [
  { key: 'all', label: '全部设置' },
  { key: 'appearance', label: '外观与数据' },
  { key: 'profile', label: '个人与公司' },
  { key: 'rules', label: '单号规则' },
  { key: 'permissions', label: '我的权限' },
  { key: 'sessions', label: '登录设备' },
];

const DENSITY_OPTIONS: readonly { readonly value: DensityKey; readonly label: string }[] = [
  { value: 'compact', label: '紧凑' },
  { value: 'standard', label: '标准' },
  { value: 'comfortable', label: '宽松' },
];

const FONT_SIZE_OPTIONS: readonly { readonly value: FontSizeKey; readonly label: string }[] = [
  { value: 'sm', label: '小' },
  { value: 'md', label: '标准' },
  { value: 'lg', label: '大' },
];

const RADIUS_OPTIONS: readonly { readonly value: RadiusKey; readonly label: string }[] = [
  { value: 'sharp', label: '利落' },
  { value: 'default', label: '默认' },
  { value: 'round', label: '圆润' },
];

const MOTION_OPTIONS: readonly { readonly value: MotionKey; readonly label: string }[] = [
  { value: 'standard', label: '标准' },
  { value: 'reduced', label: '减弱' },
];

const MODAL_BLUR_OPTIONS: readonly { readonly value: ModalBlurKey; readonly label: string }[] = [
  { value: 'off', label: '关闭' },
  { value: 'standard', label: '标准' },
  { value: 'strong', label: '强化' },
];

export function SettingsPage() {
  const query = useQuery({
    queryKey: ['settings', 'overview'],
    queryFn: settingsApi.overview,
    // 设置中心没有时效性，来回切页不必反复拉。
    staleTime: 60_000,
  });

  const state = query.isPending ? 'loading' : query.isError ? 'error' : 'filled';
  const [themeMode, setThemeMode] = useState<ThemeMode>(readStoredMode);
  const [accent, setAccent] = useState<AccentKey>(readStoredAccent);
  const [section, setSection] = useState<SettingsSectionKey>('all');
  const [uiPrefs, setUiPrefs] = useState<UiPrefs>(readStoredUiPrefs);

  useEffect(() => subscribeTheme(() => setThemeMode(readStoredMode())), []);

  /** 外观与排版偏好一键回默认。 */
  const resetAppearance = () => {
    const defaults = resetAllUiPreferences();
    setThemeMode(DEFAULT_THEME_MODE);
    setAccent(DEFAULT_ACCENT);
    setUiPrefs(defaults);
  };

  const visible = (key: Exclude<SettingsSectionKey, 'all'>) => section === 'all' || section === key;

  return (
    <section className="page-body">
      <div className="sets-page-head">
        <PageHeader title="设置中心" />
      </div>

      <StateBlock
        state={state}
        filled={
          <div className="sets-split">
            <nav className="sets-nav" aria-label="设置目录">
              {SETTINGS_NAV_ITEMS.map((item) => {
                const count =
                  item.key === 'rules' && query.data
                    ? query.data.numbering.length
                    : item.key === 'permissions' && query.data
                      ? new Set(query.data.permissions.map((p) => p.domain)).size
                      : null;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className={section === item.key ? 'sets-nav-item on' : 'sets-nav-item'}
                    aria-current={section === item.key ? 'true' : undefined}
                    onClick={() => setSection(item.key)}
                  >
                    <span>{item.label}</span>
                    {count !== null ? <span className="sets-nav-count">{count}</span> : null}
                  </button>
                );
              })}
            </nav>
            <div className="sets">
              <div className="sets-slot" data-hidden={!visible('appearance')}>
                <AppearanceCard
                  themeMode={themeMode}
                  accent={accent}
                  onTheme={(value) => {
                    const mode = value as ThemeMode;
                    setThemeMode(mode);
                    applyTheme(mode);
                  }}
                  onAccent={(key) => {
                    applyAccent(key);
                    setAccent(key);
                  }}
                />
                <LayoutPrefsCard
                  prefs={uiPrefs}
                  onDensity={(value) => {
                    const density = applyDensity(value as DensityKey);
                    setUiPrefs((prev) => ({ ...prev, density }));
                  }}
                  onFontSize={(value) => {
                    const fontSize = applyFontSize(value as FontSizeKey);
                    setUiPrefs((prev) => ({ ...prev, fontSize }));
                  }}
                  onRadius={(value) => {
                    const radius = applyRadius(value as RadiusKey);
                    setUiPrefs((prev) => ({ ...prev, radius }));
                  }}
                  onMotion={(value) => {
                    const motion = applyMotion(value as MotionKey);
                    setUiPrefs((prev) => ({ ...prev, motion }));
                  }}
                  onModalBlur={(value) => {
                    const modalBlur = applyModalBlur(value as ModalBlurKey);
                    setUiPrefs((prev) => ({ ...prev, modalBlur }));
                  }}
                />
                {/* 「数据」跟外观一样是本机偏好，接在「界面与排版」后面，不跟业务块混在一起。 */}
                <DataCard onReset={resetAppearance} />
              </div>
              {query.data && <OverviewBlocks overview={query.data} activeSection={section} />}
            </div>
          </div>
        }
        loading={<LoadingState />}
        empty={<StateCenter title="没有可展示的设置" desc="当前账号没有可读取的设置项。" />}
        error={
          <SettingsErrorBlock
            error={query.error}
            onRetry={() => void query.refetch()}
            retrying={query.isFetching}
          />
        }
      />
    </section>
  );
}

/**
 * 外观（本机偏好，不走接口）。稿子 `PG.settings` 的第一张卡。
 *
 * 为什么挂在 `filled` 里：稿子的设置页整列内容都在 `.st-block.st-filled` 内，
 * 四态切换时整列一起让位给骨架 / 错误块。外观虽然只读 localStorage，但页面数据
 * 没拿到时先让位置，才和稿子的四态语义一致。
 */
function AppearanceCard({
  themeMode,
  accent,
  onTheme,
  onAccent,
}: {
  readonly themeMode: ThemeMode;
  readonly accent: AccentKey;
  readonly onTheme: (value: string) => void;
  readonly onAccent: (key: AccentKey) => void;
}) {
  return (
    <Card>
      <CardHeader title="外观" />

      <div className="set">
        <div>
          <b>主题</b>
        </div>
        <Seg options={THEME_OPTIONS} value={themeMode} onChange={onTheme} />
      </div>

      <div className="set">
        <div>
          <b>强调色</b>
        </div>
        <div className="sw">
          {ACCENT_OPTIONS.map((option) => (
            <button
              key={option.key}
              type="button"
              className={accent === option.key ? 'on' : undefined}
              style={{ ['--c' as string]: option.hex }}
              title={option.label}
              aria-label={option.label}
              aria-pressed={accent === option.key}
              onClick={() => onAccent(option.key)}
            />
          ))}
        </div>
      </div>

      <div className="ui-preview" aria-label="外观实时预览">
        <span className="ui-preview-lbl">实时预览</span>
        <div className="ui-preview-box">
          <Button variant="pri">主按钮</Button>
          <Button>次要按钮</Button>
          <Status kind="now">进行中</Status>
          <Status kind="ok">已完成</Status>
          <input
            type="text"
            className="ui-preview-input"
            readOnly
            value="示例单号 A-0001"
            aria-label="预览输入框"
          />
        </div>
        <div className="ui-preview-row">
          <span>示例表格行 · 宁波塑料厂</span>
          <span>¥4,300.00</span>
        </div>
      </div>
    </Card>
  );
}

/**
 * 界面与排版偏好（纯本机，不走接口）。
 */
function LayoutPrefsCard({
  prefs,
  onDensity,
  onFontSize,
  onRadius,
  onMotion,
  onModalBlur,
}: {
  readonly prefs: UiPrefs;
  readonly onDensity: (value: string) => void;
  readonly onFontSize: (value: string) => void;
  readonly onRadius: (value: string) => void;
  readonly onMotion: (value: string) => void;
  readonly onModalBlur: (value: string) => void;
}) {
  return (
    <Card>
      <CardHeader title="界面与排版" />

      <div className="set">
        <div>
          <b>列表与表格密度</b>
        </div>
        <Seg options={DENSITY_OPTIONS} value={prefs.density} onChange={onDensity} />
      </div>

      <div className="set">
        <div>
          <b>字体大小</b>
        </div>
        <Seg options={FONT_SIZE_OPTIONS} value={prefs.fontSize} onChange={onFontSize} />
      </div>

      <div className="set">
        <div>
          <b>边角风格</b>
        </div>
        <Seg options={RADIUS_OPTIONS} value={prefs.radius} onChange={onRadius} />
      </div>

      <div className="set">
        <div>
          <b>界面动效</b>
        </div>
        <Seg options={MOTION_OPTIONS} value={prefs.motion} onChange={onMotion} />
      </div>

      <div className="set">
        <div>
          <b>弹窗背景模糊</b>
        </div>
        <Seg options={MODAL_BLUR_OPTIONS} value={prefs.modalBlur} onChange={onModalBlur} />
      </div>
    </Card>
  );
}

/**
 * 数据（本机）卡。稿子 `PG.settings` 的第三张卡就是「数据」，第一行是
 * 「恢复默认设置 / 清除本机保存的外观偏好」——所以这个按钮挂在数据卡里，
 * 而不是塞在外观卡里当第三行（那样外观卡会比稿子多一行）。
 *
 * 稿子的「重置演示数据」「退出登录（演示）」没有对应实现，不画。
 * 前者是设计稿的演示态功能，后者在顶栏用户菜单里（`AppShell`），
 * 在设置页再放一个会变成两个登出入口。
 */
function DataCard({ onReset }: { readonly onReset: () => void }) {
  return (
    <Card>
      <CardHeader title="数据" />
      <div className="set">
        <div>
          <b>恢复默认设置</b>
        </div>
        <Button variant="danger" onClick={onReset}>
          恢复默认
        </Button>
      </div>
    </Card>
  );
}

/**
 * 错误态：**403 与其它错误必须分开**。
 *
 * - 403 是「你不被允许看」，说清缺哪个权限点，**绝不能说成「你还没有加入公司」** ——
 *   那会让人以为数据丢了，去翻半天；
 * - 其它错误（500 / 网络）给重试，**不能说成权限问题** —— 否则用户会去找管理员
 *   要一个他本来就有的权限，白跑一趟。
 *
 * 单独抽成组件是为了能直接测：SSR 渲染 `SettingsPage` 时 TanStack Query 会在
 * 渲染期触发一次 fetch，预置的 error 态会被打回 pending，测不到这两个分支。
 */
export function SettingsErrorBlock({
  error,
  onRetry,
  retrying = false,
}: {
  readonly error: unknown;
  readonly onRetry?: () => void;
  readonly retrying?: boolean;
}) {
  if (isForbidden(error)) {
    return (
      <StateCenter
        tone="error"
        icon="warn"
        title="你没有查看公司资料的权限"
        desc="需要 company.read 权限，请联系管理员开通。"
      />
    );
  }
  return (
    <StateCenter
      tone="error"
      icon="warn"
      title="设置中心加载失败"
      desc={error instanceof Error ? error.message : '未知错误'}
      actions={
        onRetry ? (
          <Button variant="pri" icon="refresh" onClick={onRetry} disabled={retrying}>
            {retrying ? '重试中…' : '重试'}
          </Button>
        ) : undefined
      }
    />
  );
}

/**
 * 六个区块。拆出来只是为了让 `SettingsPage` 的四态骨架看得清。
 *
 * 第六块 `SessionsBlock` 挂在 `data-state="filled"` 里 —— 只有概览拿到才渲染它。
 * 概览 403（连 `company.read` 都没有）时展示设备列表没有意义：那种身份连自己
 * 属于哪家公司都看不到，给他一个「踢设备」入口反而更容易误操作。
 * 它自己内部还有一层四态，所以概览正常、会话接口挂了时，只有这一块显示错误。
 */
function OverviewBlocks({
  overview,
  activeSection,
}: {
  readonly overview: SettingsOverview;
  readonly activeSection: SettingsSectionKey;
}) {
  const show = (key: Exclude<SettingsSectionKey, 'all'>) =>
    activeSection === 'all' || activeSection === key;
  return (
    <>
      <div className="sets-slot" data-hidden={!show('profile')}>
        <MyProfileBlock overview={overview} />
        <MyCompaniesBlock overview={overview} />
        <TenantBlock overview={overview} />
      </div>
      <div className="sets-slot" data-hidden={!show('rules')}>
        <NumberingBlock overview={overview} />
      </div>
      <div className="sets-slot" data-hidden={!show('permissions')}>
        <PermissionsBlock overview={overview} />
      </div>
      <div className="sets-slot" data-hidden={!show('sessions')}>
        <SessionsBlock />
      </div>
    </>
  );
}

/** 与服务端脱敏口径一致（138****0001），仅用于「新号是否与当前号相同」的本地提示。 */
function maskPhone(phone: string): string {
  return phone.length === 11 ? `${phone.slice(0, 3)}****${phone.slice(7)}` : phone;
}

type PhoneStep = 'phone' | 'code';

function MyProfileBlock({ overview }: { readonly overview: SettingsOverview }) {
  const { me } = overview;
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<PhoneStep>('phone');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [changed, setChanged] = useState<SettingsPhoneChangeResult | null>(null);

  const resetModal = () => {
    setOpen(false);
    setStep('phone');
    setPhone('');
    setCode('');
    setFieldError(null);
  };

  const requestChange = useMutation({
    mutationFn: (nextPhone: string) => settingsApi.requestPhoneChange(nextPhone),
    onSuccess: () => {
      setStep('code');
      setFieldError(null);
    },
    onError: (error) => setFieldError(error instanceof Error ? error.message : '验证码发送失败'),
  });

  const confirmChange = useMutation({
    mutationFn: (inputCode: string) => settingsApi.confirmPhoneChange(inputCode),
    onSuccess: (result) => {
      setChanged(result);
      setNotice(
        `手机号已改为 ${result.phoneMasked}，并吊销了 ${result.sessionsRevoked} 个登录会话；请用新手机号重新登录。`,
      );
      resetModal();
    },
    onError: (error) => setFieldError(error instanceof Error ? error.message : '换号失败，请稍后重试'),
  });

  const submitPhone = () => {
    const normalized = normalizePhoneInput(phone);
    if (!PHONE_PATTERN.test(normalized)) {
      setFieldError('手机号应为 11 位数字');
      return;
    }
    if (maskPhone(normalized) === me.phoneMasked) {
      setFieldError('新手机号不能与当前手机号相同');
      return;
    }
    setFieldError(null);
    requestChange.mutate(normalized);
  };

  const submitCode = () => {
    const trimmed = code.trim();
    if (!/^\d{6}$/.test(trimmed)) {
      setFieldError('验证码应为 6 位数字');
      return;
    }
    setFieldError(null);
    confirmChange.mutate(trimmed);
  };

  return (
    <Card>
      <CardHeader title="我的资料" />
      {/* 行样式照稿子设置页的 `row()`（`design/v3.0/index.html:1843`）：
          `div.set > div > b + small` + 控件。卡片正文不再用 `.dl` 网格 —— 那个
          是抽屉里的键值栅格，760px 的窄列里三列会被挤成一行两个。 */}
      <div className="set">
        <div>
          <b>姓名</b>
        </div>
        <span>{me.name}</span>
      </div>
      <div className="set">
        <div>
          <b>手机号</b>
        </div>
        <SubActions>
          <span className="muted"><Mono>{me.phoneMasked}</Mono></span>
          <Button
            variant="sm"
            title="更换登录手机号"
            onClick={() => {
              resetModal();
              setOpen(true);
            }}
          >
            换号
          </Button>
        </SubActions>
      </div>
      <div className="set">
        <div>
          <b>岗位</b>
        </div>
        {me.positions.length === 0 ? (
          // 岗位可以是空的（老员工没挂岗位），这里说清「不是没加载出来」。
          <span className="muted">未分配岗位</span>
        ) : (
          <ChipGroup>
            {me.positions.map((position) => (
              <Tag key={position.id}>
                {position.name} · {position.companyName}
              </Tag>
            ))}
          </ChipGroup>
        )}
      </div>

      {notice && (
        <div className="card-b">
          <Alert kind="ok">
            <span>{notice}</span>
            {changed && (
              <>
                {' '}
                <Button variant="sm" onClick={() => window.location.assign('/login')}>
                  重新登录
                </Button>
              </>
            )}
          </Alert>
        </div>
      )}

      {open && (
        <FormModal
          viewportModal
          title={step === 'phone' ? '更换手机号' : '确认更换手机号'}
          subtitle={
            step === 'phone'
              ? '验证码将发送到新手机号。'
              : '确认后全部登录会话将被吊销。'
          }
          fields={
            step === 'phone'
              ? [
                  {
                    key: 'phone',
                    label: '新手机号',
                    required: true,
                    wide: true,
                    control: 'input' as const,
                    input: {
                      name: 'new-phone',
                      value: phone,
                      placeholder: '11 位数字',
                      onChange: setPhone,
                    },
                    error: fieldError ?? undefined,
                  },
                ]
              : [
                  {
                    key: 'code',
                    label: '验证码',
                    required: true,
                    wide: true,
                    control: 'input' as const,
                    input: {
                      name: 'phone-code',
                      value: code,
                      placeholder: '6 位数字',
                      onChange: setCode,
                    },
                    error: fieldError ?? undefined,
                  },
                ]
          }
          submitLabel={
            step === 'phone'
              ? requestChange.isPending
                ? '发送中…'
                : '发送验证码'
              : confirmChange.isPending
                ? '确认中…'
                : '确认换号'
          }
          submitting={requestChange.isPending || confirmChange.isPending}
          onSubmit={step === 'phone' ? submitPhone : submitCode}
          onCancel={resetModal}
        />
      )}
    </Card>
  );
}
function MyCompaniesBlock({ overview }: { readonly overview: SettingsOverview }) {
  const { companies } = overview;
  return (
    <Card>
      <CardHeader title="我的公司" />
      {companies.map((company, index) => (
        // 当前公司取第一个：后端按「登录时选的那家」排在首位。这里只做展示，
        // 切换器在顶栏（#300 已做）—— 两处都能切会让人以为有两个开关。
        <div className="set" key={company.id}>
          <div>
            <b>{company.name}</b>
            <small>
              <span className="mono">{company.code}</span>
              {/* 公司没有启停状态：CompanySchema 只有 id/tenantId/code/name/地址四项/version，
                  「状态」是租户级字段（tenant.status），画在公司卡上会让人以为公司能单独停用。 */}
              {company.address && ` · ${company.address}`}
            </small>
          </div>
          {index === 0 && <Status kind="now">当前</Status>}
        </div>
      ))}
    </Card>
  );
}

type NumberingRow = SettingsOverview['numbering'][number];

const NUMBERING_COLUMNS: readonly Column<NumberingRow>[] = [
  {
    key: 'type',
    title: '单据类型',
    // row.type 是 A/B/E/C/N/R/S/I 的单字母代码（DOCUMENT_TYPES 的键），
    // 显示必须用 DOCUMENT_TYPES 取中文 —— 页面上出现裸的 "E" 没人看得懂。
    render: (row) => DOCUMENT_TYPES[row.type],
  },
  { key: 'rule', title: '规则', mono: true, render: (row) => row.rule },
  {
    key: 'next',
    title: '下一个号',
    align: 'right',
    mono: true,
    // next === null 的语义是「本月流水用满了」，不是「还没生成」——
    // 单号当月上限 9999，跨月才重新从 1 开始。
    render: (row) => (row.next === null ? <Status kind="bad">本月已用满</Status> : row.next),
  },
];

function NumberingBlock({ overview }: { readonly overview: SettingsOverview }) {
  return (
    <Card>
      <CardHeader title="单号规则" />
      <Table
        columns={NUMBERING_COLUMNS}
        rows={overview.numbering}
        rowKey={(row) => row.type}
      />
      {overview.numbering.some((row) => row.next === null) && (
        <div className="card-b">
          <p className="notice notice-warn">单号当月上限 9999，已用满需等下个月，或联系管理员处理。</p>
        </div>
      )}
    </Card>
  );
}

interface PermissionRow {
  readonly domain: string;
  readonly actions: readonly string[];
}

const PERMISSION_COLUMNS: readonly Column<PermissionRow>[] = [
  {
    key: 'domain',
    title: '功能域',
    render: (row) => DOMAINS[row.domain as keyof typeof DOMAINS] ?? row.domain,
  },
  {
    key: 'actions',
    title: '可用动作',
    render: (row) => (
      <ChipGroup>
        {row.actions.map((action) => (
          <Tag key={action}>{ACTIONS[action as keyof typeof ACTIONS] ?? action}</Tag>
        ))}
      </ChipGroup>
    ),
  },
];

function PermissionsBlock({ overview }: { readonly overview: SettingsOverview }) {
  // 后端已按 domain、action 排序；这里再分组一次，因为要一行一个 domain。
  const byDomain = new Map<string, string[]>();
  for (const permission of overview.permissions) {
    const actions = byDomain.get(permission.domain) ?? [];
    actions.push(permission.action);
    byDomain.set(permission.domain, actions);
  }
  const rows: PermissionRow[] = [...byDomain.entries()].map(([domain, actions]) => ({
    domain,
    actions,
  }));

  return (
    <Card>
      <CardHeader title="我的权限" />
      <Table columns={PERMISSION_COLUMNS} rows={rows} rowKey={(row) => row.domain} />
    </Card>
  );
}

function TenantBlock({ overview }: { readonly overview: SettingsOverview }) {
  return (
    <Card>
      <CardHeader title="租户信息" />
      <div className="set">
        <div>
          <b>租户</b>
        </div>
        <span>{overview.tenant.name}</span>
      </div>
      <div className="set">
        <div>
          <b>状态</b>
        </div>
        <Status kind={overview.tenant.status === '启用' ? 'ok' : 'cancel'}>
          {overview.tenant.status}
        </Status>
      </div>
    </Card>
  );
}
