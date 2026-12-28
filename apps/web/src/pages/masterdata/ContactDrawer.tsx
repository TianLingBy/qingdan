import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ListError, ListLoading } from '../../components/ListStates';
import { Button } from '../../ui';
import { formatShanghaiDate } from '../../lib/date';
import { contactsApi, type ContactFull, type ContactKind } from './contacts-api';

/**
 * 对接人抽屉（#306 / 改稿清单 §三）：客户 / 供应商 / 加工厂三页同构。
 *
 * 三级下钻：档案页 → 本抽屉（对接人列表） → 单个对接人的订单。
 *
 * 口径：
 * - **「未指定对接人」组必须显示**（`contactId === null`）——丢了这组，
 *   各分组 orderCount 加起来会小于总数，看的人会以为丢单；
 * - 金额没有 `view_price` 时后端**不给 `totalAmount` 键**，一律显示占位符 `—`，
 *   不能读成 0、不能报错；
 * - 订单只显示后端返回的 `recentOrders`（最多 10 张，契约已写死），不是全量列表，
 *   所以页头要写明「最近 10 张单」，别让人以为这就是全部。
 */
interface ContactDrawerProps {
  readonly kind: ContactKind;
  readonly entityId: string;
  readonly entityName: string;
  /** 档案中文名：客户 / 供应商 / 加工厂。 */
  readonly entityLabel: string;
  readonly onClose: () => void;
}

/** 未指定对接人在 contractId 上是 null，用一个哨兵值区分「没选中」与「选中了 null 组」。 */
const NO_CONTACT = '__no_contact__';

function moneyText(value: string | undefined): string {
  return value === undefined ? '—' : value;
}

function dayText(value: string | null): string {
  return value === null ? '—' : formatShanghaiDate(value);
}

/** summary 的 `contacts` 是详情口径（带完整 phone），抽屉里一律脱敏显示后 4 位。 */
function maskPhone(phone: string | null): string {
  if (phone === null || phone.length < 4) return '—';
  return `****${phone.slice(-4)}`;
}

export function ContactDrawer({
  kind,
  entityId,
  entityName,
  entityLabel,
  onClose,
}: ContactDrawerProps) {
  const [selected, setSelected] = useState<string | typeof NO_CONTACT | null>(null);

  const summary = useQuery({
    queryKey: ['masterdata', kind, entityId, 'contact-summary'],
    queryFn: () => contactsApi.summary(kind, entityId, { groupByContact: true }),
  });

  const profileById = new Map<string, ContactFull>(
    (summary.data?.contacts ?? []).map((contact) => [contact.id, contact] as const),
  );

  /** 有分组就按分组画；没分组（后端未回）就退回档案上的对接人，单数记 0。 */
  const groups =
    summary.data?.contactGroups ??
    (summary.data?.contacts ?? []).map((contact) => ({
      contactId: contact.id as string | null,
      contactName: contact.name as string | null,
      orderCount: 0,
      totalAmount: undefined,
      lastOrderAt: null,
    }));

  /** 未指定对接人组排最后：它不是一个真实的人，放中间会打断阅读。 */
  const ordered = [...groups].sort((a, b) => {
    if (a.contactId === null) return 1;
    if (b.contactId === null) return -1;
    return b.orderCount - a.orderCount;
  });

  const selectedGroup =
    selected === null
      ? null
      : (ordered.find((group) => (group.contactId ?? NO_CONTACT) === selected) ?? null);

  const selectedOrders = (summary.data?.recentOrders ?? []).filter((order) => {
    if (selectedGroup === null) return false;
    return order.contactId === selectedGroup.contactId;
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const drawerLabel =
    selectedGroup === null
      ? `${entityName} · 对接人`
      : `${selectedGroup.contactName ?? '未指定对接人'} · 最近订单`;

  const drawer = (
    <div className="contact-drawer-mask">
      <button type="button" aria-label="关闭对接人抽屉" onClick={onClose} className="contact-drawer-backdrop" />
      <aside className="contact-drawer" role="dialog" aria-modal="true" aria-label={drawerLabel}>
        <header className="contact-drawer-h">
          <div>
            <h2>
              {selectedGroup === null
                ? `${entityName} · 对接人`
                : `${selectedGroup.contactName ?? '未指定对接人'} · 最近订单`}
            </h2>
          </div>
          <div className="contact-drawer-tools">
            {selectedGroup !== null && (
              <Button variant="sm" onClick={() => setSelected(null)}>
                返回对接人
              </Button>
            )}
            <Button variant="sm" onClick={onClose}>
              关闭
            </Button>
          </div>
        </header>

        <div className="contact-drawer-b">
          {summary.isPending ? (
            <ListLoading label="对接人加载中…" rows={3} />
          ) : summary.error ? (
            <ListError
              title="对接人加载失败"
              error={summary.error}
              onRetry={() => void summary.refetch()}
            />
          ) : selectedGroup === null ? (
            <>
              <dl className="contact-drawer-stats">
                <div>
                  <dt>单据数</dt>
                  <dd>{summary.data.orderCount}</dd>
                </div>
                <div>
                  <dt>累计金额</dt>
                  <dd className="mono">{moneyText(summary.data.totalAmount)}</dd>
                </div>
                <div>
                  <dt>最近下单</dt>
                  <dd>{dayText(summary.data.lastOrderAt)}</dd>
                </div>
              </dl>

              {ordered.length === 0 ? (
                <p className="contact-drawer-empty">还没有对接人</p>
              ) : (
                <div className="contact-drawer-table-wrap">
                  <table className="contact-drawer-table">
                    <thead>
                      <tr>
                        <th>对接人</th>
                        <th>手机号</th>
                        <th>状态</th>
                        <th>单数</th>
                        <th>累计金额</th>
                        <th>最近下单</th>
                        <th className="contact-drawer-right">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ordered.map((group) => {
                        const profile =
                          group.contactId === null ? undefined : profileById.get(group.contactId);
                        const key = group.contactId ?? NO_CONTACT;
                        return (
                          <tr key={key}>
                            <td>
                              {group.contactId === null ? (
                                <span className="contact-drawer-muted">未指定对接人</span>
                              ) : (
                                <>
                                  <span className="contact-drawer-name">
                                    {group.contactName ?? profile?.name ?? '—'}
                                  </span>
                                  {profile?.isPrimary && (
                                    <span className="contact-drawer-primary">主</span>
                                  )}
                                  {profile?.title && (
                                    <span className="contact-drawer-sub">{profile.title}</span>
                                  )}
                                </>
                              )}
                            </td>
                            <td className="mono contact-drawer-muted">
                              {profile === undefined ? '—' : maskPhone(profile.phone)}
                            </td>
                            <td className="contact-drawer-muted">
                              {profile?.status ?? '—'}
                            </td>
                            <td>{group.orderCount}</td>
                            {/* 无 view_price 时 totalAmount 键不存在 → 占位符 «—»，不给 0 */}
                            <td className="mono">{moneyText(group.totalAmount)}</td>
                            <td className="contact-drawer-muted">
                              {dayText(group.lastOrderAt)}
                            </td>
                            <td className="contact-drawer-right">
                              <Button variant="sm" onClick={() => setSelected(key)}>
                                查看订单
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          ) : selectedOrders.length === 0 ? (
            <p className="contact-drawer-empty">暂无订单</p>
          ) : (
            <div className="contact-drawer-table-wrap">
              <table className="contact-drawer-table contact-drawer-table-orders">
                <thead>
                  <tr>
                    <th>单号</th>
                    <th>状态</th>
                    <th>金额</th>
                    <th>下单时间</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedOrders.map((order) => (
                    <tr key={order.id}>
                      <td className="mono">{order.orderNo}</td>
                      <td className="contact-drawer-muted">{order.status}</td>
                      {/* 同样：键不存在 = 无看价权限，显示 «—» */}
                      <td className="mono">{moneyText(order.totalAmount)}</td>
                      <td className="contact-drawer-muted">
                        {formatShanghaiDate(order.createdAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
  return typeof document === 'undefined' ? drawer : createPortal(drawer, document.body);
}
