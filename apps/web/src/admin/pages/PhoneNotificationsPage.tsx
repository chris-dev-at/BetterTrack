import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import type { AdminNotificationTrackingOverview, AdminStats } from '@bettertrack/contracts';

import { useT } from '../../i18n';
import * as api from '../../lib/adminApi';
import { formatDateTimeSeconds, formatRelativeTime } from '../../lib/format';
import { LiveRefreshControl } from '../components/LiveRefreshControl';
import { NotificationExportButton } from '../components/NotificationExportButton';
import { TEXT_MUTED, TEXT_NUM, TEXT_ROW_PRIMARY } from '../components/tokens';
import { TrackedNotificationRecords } from '../components/TrackedNotificationRecords';
import { WorkspaceTabs } from '../components/WorkspaceTabs';
import {
  AsyncReadState,
  Badge,
  DataTable,
  EmptyState,
  INLINE_LINK,
  PageHeader,
  Panel,
  PanelHeader,
  Td,
  Th,
  cx,
} from '../components/ui';
import { useLiveRefresh } from '../useLiveRefresh';
import { useResource } from '../useResource';
import { useWorkspaceEyebrow } from '../useWorkspaceEyebrow';

type Person = AdminNotificationTrackingOverview['users'][number];

/**
 * People → Phone notifications: what beta members' phones sent (#2110).
 *
 * The person (`?person=`) and the app (`?app=`) live in the URL, so a reload or
 * a link keeps the place.
 *
 * Only the overview is polled: it is counts and app names. Records are bank
 * messages, and every first page of them is audit-logged, so they are read when
 * the operator opens a person, changes the filter or presses Refresh, and never
 * by the timer.
 */
export function PhoneNotificationsPage() {
  const t = useT();
  const eyebrow = useWorkspaceEyebrow();
  const [params, setParams] = useSearchParams();
  const personId = params.get('person');
  const app = params.get('app');

  const overview = useResource((signal) => api.getNotificationTrackingOverview(signal), []);
  const stats = useResource((signal) => api.getStats(signal), []);
  // Bumped by the Refresh button only; the live timer leaves it alone.
  const [readNonce, setReadNonce] = useState(0);

  const live = useLiveRefresh(overview.reload);
  const refresh = {
    ...live,
    refreshNow: () => {
      live.refreshNow();
      setReadNonce((n) => n + 1);
    },
  };

  const people = overview.data?.users ?? [];

  /** This page's URL with another selection; the refresh cadence stays. */
  function linkTo(next: { person?: string; app?: string }): string {
    const query = new URLSearchParams(params);
    query.delete('person');
    query.delete('app');
    for (const [key, value] of Object.entries(next)) query.set(key, value);
    const search = query.toString();
    return `/admin/phone-notifications${search ? `?${search}` : ''}`;
  }

  // Decorative counts: absent while the stats read is loading or failed, so a
  // missing number never reads as a confident zero.
  const counts = stats.loading || stats.error !== null ? undefined : tabCounts(stats.data);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        eyebrow={eyebrow}
        title={t('admin.phoneNotifications.title')}
        description={t('admin.phoneNotifications.subtitle')}
        actions={<NotificationExportButton />}
      />

      <WorkspaceTabs counts={counts} />

      <div className="flex justify-end">
        <LiveRefreshControl busy={overview.loading} live={refresh} />
      </div>

      {personId !== null ? (
        <TrackedNotificationRecords
          // Another person or filter is another read: nothing carries over.
          key={`${personId} ${app ?? ''}`}
          userId={personId}
          packageName={app}
          person={people.find((entry) => entry.userId === personId) ?? null}
          readNonce={readNonce}
          backTo={linkTo({})}
          onFilter={(packageName) =>
            setParams(
              (current) => {
                const next = new URLSearchParams(current);
                if (packageName === null) next.delete('app');
                else next.set('app', packageName);
                return next;
              },
              { replace: true },
            )
          }
        />
      ) : (
        <Panel padded={false}>
          <PanelHeader
            title={t('admin.phoneNotifications.overviewTitle')}
            description={t('admin.phoneNotifications.overviewHint')}
          />
          {overview.data === null ? (
            <div className="p-4">
              <AsyncReadState
                error={overview.error}
                loading={overview.loading}
                loadingLabel={t('admin.phoneNotifications.loading')}
                onRetry={overview.reload}
                retryable={overview.retryable}
              />
            </div>
          ) : people.length === 0 ? (
            <div className="p-4">
              <EmptyState>{t('admin.phoneNotifications.empty')}</EmptyState>
            </div>
          ) : (
            <DataTable minWidth="42rem">
              <thead className="border-b border-neutral-800">
                <tr>
                  <Th>{t('admin.phoneNotifications.columns.person')}</Th>
                  <Th>{t('admin.phoneNotifications.columns.lastReceived')}</Th>
                  <Th className="text-right">{t('admin.phoneNotifications.columns.stored')}</Th>
                  <Th className="text-right">{t('admin.phoneNotifications.columns.deleted')}</Th>
                  <Th className="md:w-1/2">{t('admin.phoneNotifications.columns.apps')}</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-neutral-800">
                {people.map((person) => (
                  <PersonRow key={person.userId} person={person} linkTo={linkTo} />
                ))}
              </tbody>
            </DataTable>
          )}
        </Panel>
      )}
    </div>
  );
}

function PersonRow({
  person,
  linkTo,
}: {
  person: Person;
  linkTo: (next: { person: string; app?: string }) => string;
}) {
  const t = useT();
  const { userId, username } = person;
  return (
    <tr className="align-top">
      <Td>
        <div className="flex w-32 flex-col items-start gap-1 sm:w-auto sm:min-w-32">
          {person.stored > 0 ? (
            <Link
              to={linkTo({ person: userId })}
              className={cx(INLINE_LINK, 'wrap-anywhere font-medium')}
              aria-label={t('admin.phoneNotifications.openPerson', { username })}
            >
              {username}
            </Link>
          ) : (
            <span className={cx(TEXT_ROW_PRIMARY, 'wrap-anywhere')}>{username}</span>
          )}
          <Badge tone={person.betaProgram ? 'green' : 'neutral'}>
            {t(`admin.phoneNotifications.${person.betaProgram ? 'betaOn' : 'betaOff'}`)}
          </Badge>
        </div>
      </Td>
      <Td className={TEXT_NUM}>
        {person.lastReceivedAt === null ? (
          <div className="flex flex-col items-start gap-1">
            <Badge tone="amber">{t('admin.phoneNotifications.nothingYet')}</Badge>
            <span className={cx(TEXT_MUTED, 'max-w-36 sm:max-w-none')}>
              {t('admin.phoneNotifications.nothingYetHint')}
            </span>
          </div>
        ) : (
          <time
            dateTime={person.lastReceivedAt}
            title={formatDateTimeSeconds(person.lastReceivedAt)}
          >
            {formatRelativeTime(person.lastReceivedAt)}
          </time>
        )}
      </Td>
      <Td className={cx('text-right', TEXT_NUM)}>{person.stored}</Td>
      <Td className={cx('text-right', TEXT_NUM)}>{person.deleted}</Td>
      <Td>
        {person.apps.length === 0 ? (
          <span className={TEXT_MUTED}>—</span>
        ) : (
          <ul className="flex flex-wrap gap-x-4 gap-y-1">
            {person.apps.map((app) => (
              <li key={app.packageName} className="flex items-baseline gap-1.5">
                <Link
                  to={linkTo({ person: userId, app: app.packageName })}
                  className={cx(INLINE_LINK, 'wrap-anywhere')}
                  title={app.packageName}
                  aria-label={t('admin.phoneNotifications.openApp', {
                    app: app.appLabel,
                    username,
                  })}
                >
                  {app.appLabel}
                </Link>
                <span className={cx(TEXT_MUTED, TEXT_NUM)}>{app.count}</span>
              </li>
            ))}
          </ul>
        )}
      </Td>
    </tr>
  );
}

function tabCounts(stats: AdminStats | null): Record<string, number> | undefined {
  if (!stats) return undefined;
  return {
    '/admin/users': stats.userCount,
    '/admin/registration': stats.pendingRegistrationCount,
    '/admin/invites': stats.pendingInviteCount,
  };
}
