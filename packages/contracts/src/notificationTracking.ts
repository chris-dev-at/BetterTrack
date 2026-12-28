import { z } from 'zod';

/**
 * Phone-notification tracking (development data collection, owner 2026-12-26).
 *
 * It belongs to the beta program, which an admin switches on per account
 * (`users.beta_program`, OFF for everybody by default). The official Android app then forwards every
 * notification of the apps the user ticked, so the later automatic-booking
 * feature can be developed against real bank/broker/wallet notifications.
 *
 * The rows are extremely sensitive (balances, merchants, one-time codes), so:
 *  - the bearer surface is first-party only,
 *  - the content is encrypted at rest,
 *  - deleting one record ERASES app and content and keeps only a tombstone.
 */

/** Most notifications one upload may carry. */
export const TRACKED_NOTIFICATION_BATCH_LIMIT = 50;
/** Longest single text field; the client truncates before sending. */
export const TRACKED_NOTIFICATION_TEXT_LIMIT = 8_000;
/** Page bound of the list read. */
export const TRACKED_NOTIFICATION_PAGE_LIMIT = 100;

/** The account is not enabled for tracking (uploads only; reads/deletes stay open). */
export const NOTIFICATION_TRACKING_DISABLED = 'NOTIFICATION_TRACKING_DISABLED';
export const NOTIFICATION_TRACKING_ERROR_CODES = [NOTIFICATION_TRACKING_DISABLED] as const;

const shortText = z.string().max(500);
const longText = z.string().max(TRACKED_NOTIFICATION_TEXT_LIMIT);

/** Everything the phone could read from one notification, verbatim. */
export const trackedNotificationContentSchema = z
  .object({
    title: longText.nullish(),
    text: longText.nullish(),
    bigTitle: longText.nullish(),
    bigText: longText.nullish(),
    subText: longText.nullish(),
    infoText: longText.nullish(),
    summaryText: longText.nullish(),
    tickerText: longText.nullish(),
    /** InboxStyle rows. */
    lines: z.array(longText).max(50).optional(),
    /** MessagingStyle rows. */
    messages: z
      .array(
        z
          .object({
            sender: shortText.nullish(),
            text: longText.nullish(),
            at: z.string().datetime().nullish(),
          })
          .strict(),
      )
      .max(50)
      .optional(),
    /** Button labels ("Approve", "Decline"). */
    actions: z.array(shortText).max(10).optional(),
    template: shortText.nullish(),
    category: shortText.nullish(),
    channelId: shortText.nullish(),
    groupKey: shortText.nullish(),
    /** `package|id|tag` identity: the same key again is an UPDATE, not a new event. */
    notificationKey: shortText.nullish(),
    isOngoing: z.boolean().optional(),
    isClearable: z.boolean().optional(),
    isGroupSummary: z.boolean().optional(),
    /** The same key had already been posted before this one. */
    isUpdate: z.boolean().optional(),
    /** Remaining simple extras, stringified, so nothing useful is lost. */
    extras: z.record(z.string().max(200), longText).optional(),
  })
  .strict();
export type TrackedNotificationContent = z.infer<typeof trackedNotificationContentSchema>;

export const trackedNotificationDeviceSchema = z
  .object({
    model: shortText.nullish(),
    manufacturer: shortText.nullish(),
    androidVersion: shortText.nullish(),
    appVersion: shortText.nullish(),
    locale: shortText.nullish(),
  })
  .strict();
export type TrackedNotificationDevice = z.infer<typeof trackedNotificationDeviceSchema>;

export const trackedNotificationUploadItemSchema = z
  .object({
    /** Random per captured notification; makes a retried upload idempotent. */
    clientId: z.string().uuid(),
    packageName: z.string().min(1).max(255),
    appLabel: z.string().min(1).max(200),
    postedAt: z.string().datetime(),
    content: trackedNotificationContentSchema,
  })
  .strict();
export type TrackedNotificationUploadItem = z.infer<typeof trackedNotificationUploadItemSchema>;

export const uploadTrackedNotificationsRequestSchema = z
  .object({
    device: trackedNotificationDeviceSchema.optional(),
    notifications: z
      .array(trackedNotificationUploadItemSchema)
      .min(1)
      .max(TRACKED_NOTIFICATION_BATCH_LIMIT),
  })
  .strict();
export type UploadTrackedNotificationsRequest = z.infer<
  typeof uploadTrackedNotificationsRequestSchema
>;

export const uploadTrackedNotificationsResponseSchema = z.object({
  /** Newly stored rows. */
  stored: z.number().int().nonnegative(),
  /** Rows whose `clientId` was already known (a retry); nothing changed. */
  duplicates: z.number().int().nonnegative(),
});
export type UploadTrackedNotificationsResponse = z.infer<
  typeof uploadTrackedNotificationsResponseSchema
>;

/** `GET /notification-tracking`: whether the app offers the feature at all. */
export const notificationTrackingStatusSchema = z.object({
  enabled: z.boolean(),
  stored: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  lastReceivedAt: z.string().datetime().nullable(),
});
export type NotificationTrackingStatus = z.infer<typeof notificationTrackingStatusSchema>;

/** A record that still holds its content. */
export const storedTrackedNotificationSchema = z.object({
  deleted: z.literal(false),
  id: z.string().uuid(),
  receivedAt: z.string().datetime(),
  postedAt: z.string().datetime(),
  packageName: z.string(),
  appLabel: z.string(),
  content: trackedNotificationContentSchema,
  device: trackedNotificationDeviceSchema.nullable(),
});
export type StoredTrackedNotification = z.infer<typeof storedTrackedNotificationSchema>;

/** One record. A deleted one carries no app and no content: there is none left. */
export const trackedNotificationSchema = z.discriminatedUnion('deleted', [
  storedTrackedNotificationSchema,
  z.object({
    deleted: z.literal(true),
    id: z.string().uuid(),
    receivedAt: z.string().datetime(),
    deletedAt: z.string().datetime(),
  }),
]);
export type TrackedNotification = z.infer<typeof trackedNotificationSchema>;

export const trackedNotificationListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(TRACKED_NOTIFICATION_PAGE_LIMIT).default(50),
  /** Id of the last row of the previous page (newest first). */
  before: z.string().uuid().optional(),
  packageName: z.string().min(1).max(255).optional(),
});
export type TrackedNotificationListQuery = z.infer<typeof trackedNotificationListQuerySchema>;

export const trackedNotificationListResponseSchema = z.object({
  notifications: z.array(trackedNotificationSchema),
  nextBefore: z.string().uuid().nullable(),
});
export type TrackedNotificationListResponse = z.infer<typeof trackedNotificationListResponseSchema>;

// ── Admin side ───────────────────────────────────────────────────────────────

/**
 * Who is collecting, and whether anything arrives. Counts and app names only:
 * this read never opens a record, so it is safe to poll.
 */
export const adminNotificationTrackingOverviewSchema = z.object({
  users: z.array(
    z.object({
      userId: z.string().uuid(),
      username: z.string(),
      betaProgram: z.boolean(),
      stored: z.number().int().nonnegative(),
      deleted: z.number().int().nonnegative(),
      /** Newest arrival, records deleted since included. `null` = nothing ever came in. */
      lastReceivedAt: z.string().datetime().nullable(),
      /** Apps with at least one stored record, most records first. */
      apps: z.array(
        z.object({
          packageName: z.string(),
          appLabel: z.string(),
          count: z.number().int().positive(),
          lastReceivedAt: z.string().datetime(),
        }),
      ),
    }),
  ),
});
export type AdminNotificationTrackingOverview = z.infer<
  typeof adminNotificationTrackingOverviewSchema
>;

/** One page of one person's stored records, newest first. Deleted ones are left out. */
export const adminTrackedNotificationListResponseSchema = z.object({
  userId: z.string().uuid(),
  username: z.string(),
  notifications: z.array(storedTrackedNotificationSchema),
  nextBefore: z.string().uuid().nullable(),
});
export type AdminTrackedNotificationListResponse = z.infer<
  typeof adminTrackedNotificationListResponseSchema
>;

/** The download: user → app → notifications, oldest first. */
export const adminNotificationTrackingExportSchema = z.object({
  format: z.literal('bettertrack-notification-tracking'),
  version: z.literal(1),
  exportedAt: z.string().datetime(),
  users: z.array(
    z.object({
      userId: z.string().uuid(),
      username: z.string(),
      stored: z.number().int().nonnegative(),
      deleted: z.number().int().nonnegative(),
      apps: z.array(
        z.object({
          packageName: z.string(),
          appLabel: z.string(),
          count: z.number().int().nonnegative(),
          notifications: z.array(
            z.object({
              id: z.string().uuid(),
              postedAt: z.string().datetime(),
              receivedAt: z.string().datetime(),
              content: trackedNotificationContentSchema,
              device: trackedNotificationDeviceSchema.nullable(),
            }),
          ),
        }),
      ),
    }),
  ),
});
export type AdminNotificationTrackingExport = z.infer<typeof adminNotificationTrackingExportSchema>;
