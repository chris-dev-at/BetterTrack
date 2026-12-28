import { describe, expect, it } from 'vitest';

import {
  adminNotificationTrackingOverviewSchema,
  adminTrackedNotificationListResponseSchema,
} from './notificationTracking';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const RECORD_ID = '00000000-0000-7000-8000-000000000002';
const AT = '2026-12-27T10:00:00.000Z';

const record = {
  deleted: false,
  id: RECORD_ID,
  receivedAt: AT,
  postedAt: AT,
  packageName: 'at.examplebank.app',
  appLabel: 'Example Bank',
  content: { title: 'Card payment' },
  device: null,
};

describe('adminNotificationTrackingOverviewSchema', () => {
  it('accepts a beta member nothing has arrived from yet', () => {
    const user = {
      userId: USER_ID,
      username: 'mara',
      betaProgram: true,
      stored: 0,
      deleted: 0,
      lastReceivedAt: null,
      apps: [],
    };
    expect(adminNotificationTrackingOverviewSchema.parse({ users: [user] }).users).toEqual([user]);
  });

  it('strips record content, which has no place in a polled read', () => {
    const parsed = adminNotificationTrackingOverviewSchema.parse({
      users: [
        {
          userId: USER_ID,
          username: 'mara',
          betaProgram: true,
          stored: 1,
          deleted: 0,
          lastReceivedAt: AT,
          apps: [
            {
              packageName: 'at.examplebank.app',
              appLabel: 'Example Bank',
              count: 1,
              lastReceivedAt: AT,
              content: { title: 'Card payment' },
            },
          ],
        },
      ],
    });
    expect(JSON.stringify(parsed)).not.toContain('Card payment');
  });
});

describe('adminTrackedNotificationListResponseSchema', () => {
  const page = { userId: USER_ID, username: 'mara', notifications: [record], nextBefore: null };

  it('round-trips a page of stored records', () => {
    expect(adminTrackedNotificationListResponseSchema.parse(page)).toEqual(page);
  });

  it('refuses a tombstone: the viewer lists stored records only', () => {
    const tombstone = { deleted: true, id: RECORD_ID, receivedAt: AT, deletedAt: AT };
    expect(
      adminTrackedNotificationListResponseSchema.safeParse({ ...page, notifications: [tombstone] })
        .success,
    ).toBe(false);
  });
});
