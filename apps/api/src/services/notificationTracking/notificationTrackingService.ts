import type {
  AdminNotificationTrackingExport,
  AdminNotificationTrackingOverview,
  AdminTrackedNotificationListResponse,
  NotificationTrackingStatus,
  StoredTrackedNotification,
  TrackedNotification,
  TrackedNotificationContent,
  TrackedNotificationDevice,
  TrackedNotificationListQuery,
  TrackedNotificationListResponse,
  UploadTrackedNotificationsRequest,
  UploadTrackedNotificationsResponse,
} from '@bettertrack/contracts';
import { NOTIFICATION_TRACKING_DISABLED } from '@bettertrack/contracts';

import type { TrackedNotificationRepository } from '../../data/repositories/trackedNotificationRepository';
import type { TrackedNotificationRow } from '../../data/schema';
import { forbidden, notFound } from '../../errors';
import { AuditAction, type AuditService } from '../audit/auditService';
import { decryptSecret, encryptSecret, type SecretBoxKeyring } from '../crypto/secretBox';

/** Rows fetched per step while assembling an export. */
const EXPORT_BATCH = 500;

export interface NotificationTrackingServiceDeps {
  repo: TrackedNotificationRepository;
  encryptionKey: SecretBoxKeyring;
  audit: Pick<AuditService, 'record'>;
}

interface SealedBody {
  content: TrackedNotificationContent;
  device: TrackedNotificationDevice | null;
}

type Actor = { id: string; ip?: string | undefined };

/**
 * Phone-notification tracking: the enabled accounts' Android app uploads raw
 * notifications, the owner exports them to develop automatic bookings.
 *
 * Only the UPLOAD is gated by the account switch. Reading and deleting stay
 * available after an admin switches an account off, so nobody loses the power
 * to erase what was already collected.
 */
export function createNotificationTrackingService(deps: NotificationTrackingServiceDeps) {
  const { repo, encryptionKey, audit } = deps;

  const open = (row: TrackedNotificationRow): SealedBody =>
    JSON.parse(decryptSecret(row.content!, encryptionKey)) as SealedBody;

  function toStored(row: TrackedNotificationRow): StoredTrackedNotification {
    const { content, device } = open(row);
    return {
      deleted: false,
      id: row.id,
      receivedAt: row.receivedAt.toISOString(),
      postedAt: row.postedAt!.toISOString(),
      packageName: row.packageName!,
      appLabel: row.appLabel!,
      content,
      device,
    };
  }

  function toWire(row: TrackedNotificationRow): TrackedNotification {
    if (!row.deletedAt) return toStored(row);
    return {
      deleted: true,
      id: row.id,
      receivedAt: row.receivedAt.toISOString(),
      deletedAt: row.deletedAt.toISOString(),
    };
  }

  async function list(
    userId: string,
    query: TrackedNotificationListQuery,
  ): Promise<TrackedNotificationListResponse> {
    const rows = await repo.listPage(userId, { ...query, limit: query.limit + 1 });
    const page = rows.slice(0, query.limit);
    return {
      notifications: page.map(toWire),
      nextBefore: rows.length > query.limit ? page[page.length - 1]!.id : null,
    };
  }

  return {
    async status(userId: string): Promise<NotificationTrackingStatus> {
      const [enabled, totals] = await Promise.all([repo.isEnabled(userId), repo.totals(userId)]);
      return {
        enabled,
        stored: totals.stored,
        deleted: totals.deleted,
        lastReceivedAt: totals.lastReceivedAt?.toISOString() ?? null,
      };
    },

    async upload(
      userId: string,
      input: UploadTrackedNotificationsRequest,
    ): Promise<UploadTrackedNotificationsResponse> {
      if (!(await repo.isEnabled(userId))) {
        throw forbidden(
          'Notification tracking is not enabled for this account.',
          NOTIFICATION_TRACKING_DISABLED,
        );
      }
      const device = input.device ?? null;
      const stored = await repo.insertMany(
        userId,
        // Ids are time-sortable and assigned in this order, so a batch collected
        // offline still lists in the order the phone saw it.
        [...input.notifications]
          .sort((a, b) => Date.parse(a.postedAt) - Date.parse(b.postedAt))
          .map((item) => ({
            clientId: item.clientId,
            packageName: item.packageName,
            appLabel: item.appLabel,
            postedAt: new Date(item.postedAt),
            content: encryptSecret(
              JSON.stringify({ content: item.content, device } satisfies SealedBody),
              encryptionKey,
            ),
          })),
      );
      return { stored, duplicates: input.notifications.length - stored };
    },

    list,

    async delete(userId: string, id: string): Promise<TrackedNotification> {
      const row = await repo.erase(userId, id);
      if (!row) throw notFound('Notification not found.');
      return toWire(row);
    },

    /** Beta members and everybody with records: counts only, nothing is decrypted. */
    async adminOverview(): Promise<AdminNotificationTrackingOverview> {
      const [people, appCounts] = await Promise.all([
        repo.listTrackedUsers(),
        repo.listAppCounts(),
      ]);
      return {
        users: people.map((person) => ({
          userId: person.userId,
          username: person.username,
          betaProgram: person.enabled,
          stored: person.stored,
          deleted: person.deleted,
          lastReceivedAt: person.lastReceivedAt?.toISOString() ?? null,
          apps: appCounts
            .filter((app) => app.userId === person.userId)
            .map((app) => ({
              packageName: app.packageName,
              appLabel: app.appLabel,
              count: app.count,
              lastReceivedAt: app.lastReceivedAt.toISOString(),
            })),
        })),
      };
    },

    /**
     * One page of one person's stored records. Audited when it STARTS a read
     * (opening the person, another app filter, a refresh); a following page
     * belongs to a read that is already on record. Only a cursor that really is
     * one of this person's records counts as "following", so an invented one
     * cannot skip the entry.
     */
    async adminList(
      actor: Actor,
      userId: string,
      query: TrackedNotificationListQuery,
    ): Promise<AdminTrackedNotificationListResponse> {
      const username = await repo.findUsername(userId);
      if (username === null) throw notFound('User not found.', 'USER_NOT_FOUND');
      const [continues, rows] = await Promise.all([
        query.before ? repo.owns(userId, query.before) : false,
        repo.listPage(userId, { ...query, limit: query.limit + 1, storedOnly: true }),
      ]);
      const page = rows.slice(0, query.limit);
      const notifications = page.map(toStored);
      if (!continues) {
        await audit.record({
          actorId: actor.id,
          action: AuditAction.NotificationTrackingViewed,
          targetType: 'user',
          targetId: userId,
          ip: actor.ip,
          meta: { notifications: page.length, packageName: query.packageName ?? null },
        });
      }
      return {
        userId,
        username,
        notifications,
        nextBefore: rows.length > query.limit ? page[page.length - 1]!.id : null,
      };
    },

    /** Everything collected, grouped user → app, oldest first. Audited. */
    async adminExport(actor: Actor): Promise<AdminNotificationTrackingExport> {
      const users: AdminNotificationTrackingExport['users'] = [];
      let total = 0;
      for (const user of await repo.listTrackedUsers()) {
        const apps = new Map<
          string,
          AdminNotificationTrackingExport['users'][number]['apps'][number]
        >();
        let after: string | undefined;
        for (;;) {
          const rows = await repo.listStoredAfter(user.userId, {
            limit: EXPORT_BATCH,
            after,
          });
          for (const row of rows) {
            const { content, device } = open(row);
            const packageName = row.packageName!;
            const app = apps.get(packageName) ?? {
              packageName,
              appLabel: row.appLabel!,
              count: 0,
              notifications: [],
            };
            // An app can be renamed; the newest label wins.
            app.appLabel = row.appLabel!;
            app.count += 1;
            app.notifications.push({
              id: row.id,
              postedAt: row.postedAt!.toISOString(),
              receivedAt: row.receivedAt.toISOString(),
              content,
              device,
            });
            apps.set(packageName, app);
            total += 1;
          }
          if (rows.length < EXPORT_BATCH) break;
          after = rows[rows.length - 1]!.id;
        }
        users.push({
          userId: user.userId,
          username: user.username,
          stored: user.stored,
          deleted: user.deleted,
          apps: [...apps.values()].sort((a, b) => a.appLabel.localeCompare(b.appLabel)),
        });
      }
      await audit.record({
        actorId: actor.id,
        action: AuditAction.NotificationTrackingExported,
        targetType: 'notification_tracking',
        targetId: null,
        ip: actor.ip,
        meta: { notifications: total, users: users.length },
      });
      return {
        format: 'bettertrack-notification-tracking',
        version: 1,
        exportedAt: new Date().toISOString(),
        users,
      };
    },
  };
}

export type NotificationTrackingService = ReturnType<typeof createNotificationTrackingService>;
