import { and, asc, desc, eq, gt, isNotNull, isNull, lt, max, or, sql } from 'drizzle-orm';

import type { Database } from '../db';
import { trackedNotifications, users, type TrackedNotificationRow } from '../schema';

/** One sealed row as the service hands it over; `content` is already encrypted. */
export interface NewTrackedNotification {
  clientId: string;
  packageName: string;
  appLabel: string;
  content: string;
  postedAt: Date;
}

export interface TrackedNotificationTotals {
  stored: number;
  deleted: number;
  lastReceivedAt: Date | null;
}

export interface TrackedNotificationPageQuery {
  limit: number;
  before?: string | undefined;
  packageName?: string | undefined;
  /** Leave tombstones out. */
  storedOnly?: boolean | undefined;
}

export interface TrackedNotificationAppCount {
  userId: string;
  packageName: string;
  appLabel: string;
  count: number;
  lastReceivedAt: Date;
}

const storedCount = sql<number>`cast(count(*) filter (where ${trackedNotifications.deletedAt} is null) as int)`;
const deletedCount = sql<number>`cast(count(*) filter (where ${trackedNotifications.deletedAt} is not null) as int)`;

/** Phone notifications forwarded by the Android app (development data collection). */
export function createTrackedNotificationRepository(db: Database) {
  return {
    /**
     * Insert a batch, skipping every `clientId` this account already sent. A
     * tombstone counts as "already sent", so a retry cannot undo a deletion.
     */
    async insertMany(userId: string, rows: readonly NewTrackedNotification[]): Promise<number> {
      const inserted = await db
        .insert(trackedNotifications)
        .values(rows.map((row) => ({ userId, ...row })))
        .onConflictDoNothing({
          target: [trackedNotifications.userId, trackedNotifications.clientId],
        })
        .returning({ id: trackedNotifications.id });
      return inserted.length;
    },

    /** Newest first; `before` is the last id of the previous page. */
    async listPage(
      userId: string,
      query: TrackedNotificationPageQuery,
    ): Promise<TrackedNotificationRow[]> {
      return db
        .select()
        .from(trackedNotifications)
        .where(
          and(
            eq(trackedNotifications.userId, userId),
            query.before ? lt(trackedNotifications.id, query.before) : undefined,
            query.packageName ? eq(trackedNotifications.packageName, query.packageName) : undefined,
            query.storedOnly ? isNull(trackedNotifications.deletedAt) : undefined,
          ),
        )
        .orderBy(desc(trackedNotifications.id))
        .limit(query.limit);
    },

    /** Oldest-first slice of the not-deleted rows, for the export's batched walk. */
    async listStoredAfter(
      userId: string,
      query: { limit: number; after?: string | undefined },
    ): Promise<TrackedNotificationRow[]> {
      return db
        .select()
        .from(trackedNotifications)
        .where(
          and(
            eq(trackedNotifications.userId, userId),
            isNull(trackedNotifications.deletedAt),
            query.after ? gt(trackedNotifications.id, query.after) : undefined,
          ),
        )
        .orderBy(asc(trackedNotifications.id))
        .limit(query.limit);
    },

    /**
     * Erase one of the CALLER's records down to its tombstone. Idempotent: an
     * already deleted record keeps its first `deleted_at`. `null` = not theirs.
     */
    async erase(userId: string, id: string): Promise<TrackedNotificationRow | null> {
      const own = and(eq(trackedNotifications.id, id), eq(trackedNotifications.userId, userId));
      const [erased] = await db
        .update(trackedNotifications)
        .set({
          deletedAt: new Date(),
          packageName: null,
          appLabel: null,
          content: null,
          postedAt: null,
        })
        .where(and(own, isNull(trackedNotifications.deletedAt)))
        .returning();
      if (erased) return erased;
      const [existing] = await db.select().from(trackedNotifications).where(own).limit(1);
      return existing ?? null;
    },

    async totals(userId: string): Promise<TrackedNotificationTotals> {
      const [row] = await db
        .select({
          stored: storedCount,
          deleted: deletedCount,
          lastReceivedAt: max(trackedNotifications.receivedAt),
        })
        .from(trackedNotifications)
        .where(eq(trackedNotifications.userId, userId));
      return row ?? { stored: 0, deleted: 0, lastReceivedAt: null };
    },

    async isEnabled(userId: string): Promise<boolean> {
      const [row] = await db
        .select({ enabled: users.betaProgram })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return row?.enabled ?? false;
    },

    /** Every account that is enabled now or still holds records, by username. */
    async listTrackedUsers(): Promise<
      Array<TrackedNotificationTotals & { userId: string; username: string; enabled: boolean }>
    > {
      return db
        .select({
          userId: users.id,
          username: users.username,
          enabled: users.betaProgram,
          stored: sql<number>`cast(count(${trackedNotifications.id}) filter (where ${trackedNotifications.deletedAt} is null) as int)`,
          deleted: sql<number>`cast(count(${trackedNotifications.id}) filter (where ${trackedNotifications.deletedAt} is not null) as int)`,
          lastReceivedAt: max(trackedNotifications.receivedAt),
        })
        .from(users)
        .leftJoin(trackedNotifications, eq(trackedNotifications.userId, users.id))
        .where(or(eq(users.betaProgram, true), isNotNull(trackedNotifications.id)))
        .groupBy(users.id, users.username, users.betaProgram)
        .orderBy(asc(users.username));
    },

    /** Stored records per account and app, most first. Never selects `content`. */
    async listAppCounts(): Promise<TrackedNotificationAppCount[]> {
      const count = sql<number>`cast(count(*) as int)`;
      const rows = await db
        .select({
          userId: trackedNotifications.userId,
          packageName: trackedNotifications.packageName,
          // An app can be renamed; the newest label wins, as in the export.
          appLabel: sql<string>`(array_agg(${trackedNotifications.appLabel} order by ${trackedNotifications.id} desc))[1]`,
          count,
          lastReceivedAt: max(trackedNotifications.receivedAt),
        })
        .from(trackedNotifications)
        .where(isNull(trackedNotifications.deletedAt))
        .groupBy(trackedNotifications.userId, trackedNotifications.packageName)
        .orderBy(desc(count), asc(trackedNotifications.packageName));
      return rows.map((row) => ({
        ...row,
        packageName: row.packageName!,
        lastReceivedAt: row.lastReceivedAt!,
      }));
    },

    /** `null` = no such account. */
    async findUsername(userId: string): Promise<string | null> {
      const [row] = await db
        .select({ username: users.username })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return row?.username ?? null;
    },

    /** Whether `id` is one of this account's records, deleted ones included. */
    async owns(userId: string, id: string): Promise<boolean> {
      const [row] = await db
        .select({ id: trackedNotifications.id })
        .from(trackedNotifications)
        .where(and(eq(trackedNotifications.id, id), eq(trackedNotifications.userId, userId)))
        .limit(1);
      return row !== undefined;
    },
  };
}

export type TrackedNotificationRepository = ReturnType<typeof createTrackedNotificationRepository>;
