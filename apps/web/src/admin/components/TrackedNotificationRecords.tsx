import { useState } from 'react';
import { Link } from 'react-router-dom';

import type {
  AdminNotificationTrackingOverview,
  AdminTrackedNotificationListResponse,
  StoredTrackedNotification,
} from '@bettertrack/contracts';

import { useT } from '../../i18n';
import * as api from '../../lib/adminApi';
import { formatDateTime } from '../../lib/format';
import { useAdminMutation } from '../useAdminMutation';
import { useResource } from '../useResource';
import { EDGE_BOTTOM, FOCUS, TAP_TARGET, TEXT_MICRO, TEXT_MUTED, TEXT_NUM } from './tokens';
import { TrackedNotificationDetail } from './TrackedNotificationDetail';
import {
  Alert,
  AsyncReadState,
  Badge,
  Button,
  EmptyState,
  INLINE_LINK,
  Panel,
  SelectField,
  cx,
} from './ui';

/** Pages loaded after the first one, and the first page they continue. */
interface Older {
  after: AdminTrackedNotificationListResponse;
  records: StoredTrackedNotification[];
  nextBefore: string | null;
}

/**
 * One person's stored phone notifications, newest first.
 *
 * Mounted once per person and filter (the page keys it). `person` is the polled
 * overview row: it feeds the counts and the filter and tells when newer records
 * exist, but it never makes this component read records again.
 */
export function TrackedNotificationRecords({
  userId,
  packageName,
  person,
  readNonce,
  backTo,
  onFilter,
}: {
  userId: string;
  packageName: string | null;
  person: AdminNotificationTrackingOverview['users'][number] | null;
  /** Changes when the operator asks for a fresh read. */
  readNonce: number;
  backTo: string;
  onFilter: (packageName: string | null) => void;
}) {
  const t = useT();
  const filter = packageName === null ? {} : { packageName };
  const first = useResource(
    (signal) => api.listTrackedNotifications(userId, filter, signal),
    [userId, packageName, readNonce],
    // Addressed by a row id: a 404 is "no such account". The overview read on
    // the same page still carries the auth-loss meaning.
    { notFound: 'gone' },
  );
  const [olderPages, setOlderPages] = useState<Older | null>(null);
  const [selected, setSelected] = useState<StoredTrackedNotification | null>(null);

  // Pages that continue a first page which has been re-read since are dropped.
  const older = olderPages !== null && olderPages.after === first.data ? olderPages : null;
  const records = [...(first.data?.notifications ?? []), ...(older?.records ?? [])];
  const cursor = older ? older.nextBefore : (first.data?.nextBefore ?? null);

  const more = useAdminMutation(
    async (after: AdminTrackedNotificationListResponse, before: string) => {
      const page = await api.listTrackedNotifications(userId, { ...filter, before });
      setOlderPages((current) => ({
        after,
        records: [...(current?.after === after ? current.records : []), ...page.notifications],
        nextBefore: page.nextBefore,
      }));
    },
    { errorKey: 'admin.phoneNotifications.loadMoreError', notFound: 'surface' },
  );

  const apps = person?.apps ?? [];
  const shownApps = packageName === null ? apps : apps.filter((a) => a.packageName === packageName);
  const total = Math.max(
    records.length,
    shownApps.reduce((sum, app) => sum + app.count, 0),
  );
  // ISO timestamps in one format, so they compare as text.
  const newestShown = (first.data?.notifications ?? []).reduce(
    (newest, record) => (record.receivedAt > newest ? record.receivedAt : newest),
    '',
  );
  const hasNewer =
    first.data !== null &&
    !first.loading &&
    shownApps.some((app) => app.lastReceivedAt > newestShown);

  const options = [
    { value: '', label: t('admin.phoneNotifications.allApps') },
    ...apps.map((app) => ({ value: app.packageName, label: `${app.appLabel} (${app.count})` })),
    // A linked app this person has no records of (any more) still has to show
    // as the active filter.
    ...(packageName !== null && shownApps.length === 0
      ? [{ value: packageName, label: packageName }]
      : []),
  ];

  const username = person?.username ?? first.data?.username;
  const gone = !first.loading && first.error === null && first.data === null;

  return (
    <Panel padded={false}>
      {/* Not a `PanelHeader`: that one is uppercase, and a username is data. */}
      <header className={cx('flex flex-col gap-1 px-4 py-3', EDGE_BOTTOM)}>
        <Link to={backTo} className={cx(INLINE_LINK, 'self-start text-[13px]')}>
          <span aria-hidden="true">← </span>
          {t('admin.phoneNotifications.back')}
        </Link>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="wrap-anywhere text-[15px] font-semibold text-neutral-50">
            {username ?? t('admin.phoneNotifications.title')}
          </h2>
          {person ? (
            <Badge tone={person.betaProgram ? 'green' : 'neutral'}>
              {t(`admin.phoneNotifications.${person.betaProgram ? 'betaOn' : 'betaOff'}`)}
            </Badge>
          ) : null}
          {gone ? null : (
            <Link
              to={`/admin/users/${encodeURIComponent(userId)}`}
              className={cx(INLINE_LINK, 'text-[13px]')}
            >
              {t('admin.phoneNotifications.account')}
            </Link>
          )}
        </div>
        {person ? (
          <p className={cx(TEXT_MUTED, TEXT_NUM)}>
            {t('admin.phoneNotifications.summary', {
              stored: person.stored,
              deleted: person.deleted,
            })}
          </p>
        ) : null}
      </header>

      {gone ? (
        <div className="p-4">
          <EmptyState>{t('admin.phoneNotifications.personGone')}</EmptyState>
        </div>
      ) : (
        <>
          <div
            className={cx('flex flex-wrap items-end justify-between gap-3 px-4 py-3', EDGE_BOTTOM)}
          >
            <SelectField
              label={t('admin.phoneNotifications.appFilter')}
              className="max-w-full"
              options={options}
              value={packageName ?? ''}
              onChange={(event) => onFilter(event.target.value || null)}
            />
            {records.length > 0 ? (
              <span className={cx(TEXT_MICRO, TEXT_NUM)} role="status">
                {t('admin.phoneNotifications.shown', { shown: records.length, total })}
              </span>
            ) : null}
          </div>

          {hasNewer ? (
            <div
              role="status"
              className={cx(
                'flex flex-wrap items-center gap-3 px-4 py-3 text-[13px] text-sky-300',
                EDGE_BOTTOM,
              )}
            >
              {t('admin.phoneNotifications.newArrived')}
              <Button size="sm" variant="secondary" onClick={first.reload}>
                {t('admin.phoneNotifications.showNew')}
              </Button>
            </div>
          ) : null}

          {first.data === null ? (
            <div className="p-4">
              <AsyncReadState
                error={first.error}
                loading={first.loading}
                loadingLabel={t('admin.phoneNotifications.recordsLoading')}
                onRetry={first.reload}
                retryable={first.retryable}
              />
            </div>
          ) : records.length === 0 ? (
            <div className="p-4">
              <EmptyState>
                {t(
                  packageName === null
                    ? 'admin.phoneNotifications.recordsEmpty'
                    : 'admin.phoneNotifications.recordsEmptyApp',
                )}
              </EmptyState>
            </div>
          ) : (
            <ul className="divide-y divide-neutral-800" aria-busy={first.loading}>
              {records.map((record) => (
                <li key={record.id}>
                  <RecordRow record={record} onOpen={() => setSelected(record)} />
                </li>
              ))}
            </ul>
          )}

          {more.error ? (
            <div className="px-4 pt-3">
              <Alert tone="error">{more.error}</Alert>
            </div>
          ) : null}
          {first.data !== null && cursor !== null ? (
            <div className="flex justify-center border-t border-neutral-800 p-3">
              <Button
                size="sm"
                variant="secondary"
                disabled={more.pending || first.loading}
                onClick={() => void more.run(first.data!, cursor)}
              >
                {more.pending
                  ? t('admin.phoneNotifications.loadingMore')
                  : t('admin.phoneNotifications.loadMore')}
              </Button>
            </div>
          ) : null}
        </>
      )}

      {selected ? (
        <TrackedNotificationDetail record={selected} onClose={() => setSelected(null)} />
      ) : null}
    </Panel>
  );
}

/** The best one-glance text of a notification; the dialog shows every field. */
function previewOf({ content }: StoredTrackedNotification): string | undefined {
  return (
    content.text ||
    content.bigText ||
    content.lines?.join(' · ') ||
    content.messages?.at(-1)?.text ||
    content.tickerText ||
    undefined
  );
}

function RecordRow({ record, onOpen }: { record: StoredTrackedNotification; onOpen: () => void }) {
  const t = useT();
  const title = record.content.title || record.content.bigTitle;
  const text = previewOf(record);
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      onClick={onOpen}
      className={cx(
        'flex w-full min-w-0 flex-col gap-1 px-4 py-2.5 text-left transition-colors hover:bg-neutral-800/50',
        TAP_TARGET,
        FOCUS,
      )}
    >
      <span className="flex w-full flex-wrap items-center gap-x-3 gap-y-1">
        <span className={cx(TEXT_MICRO, 'wrap-anywhere')}>{record.appLabel}</span>
        {record.content.isUpdate ? (
          <Badge tone="neutral">{t('admin.phoneNotifications.update')}</Badge>
        ) : null}
        <time dateTime={record.postedAt} className={cx('ml-auto', TEXT_MUTED, TEXT_NUM)}>
          {formatDateTime(record.postedAt)}
        </time>
      </span>
      <span
        className={cx(
          'line-clamp-1 wrap-anywhere text-[13px] font-medium',
          title ? 'text-neutral-100' : 'text-neutral-500',
        )}
      >
        {title || t('admin.phoneNotifications.noTitle')}
      </span>
      <span
        className={cx(
          'line-clamp-2 wrap-anywhere text-[13px]',
          text ? 'text-neutral-400' : 'text-neutral-500',
        )}
      >
        {text ?? t('admin.phoneNotifications.noText')}
      </span>
    </button>
  );
}
