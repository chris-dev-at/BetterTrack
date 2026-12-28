import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  adminNotificationTrackingExportSchema,
  adminNotificationTrackingOverviewSchema,
  adminTrackedNotificationListResponseSchema,
  createApiKeyResponseSchema,
  notificationTrackingStatusSchema,
  trackedNotificationListResponseSchema,
  type TrackedNotificationUploadItem,
} from '@bettertrack/contracts';

import { createOAuthRepository } from '../data/repositories/oauthRepository';
import * as schema from '../data/schema';
import { AuditAction } from '../services/audit/auditService';
import { FIRST_PARTY_CLIENTS, seedFirstPartyClients } from '../services/oauth/firstPartyClients';
import { createTestApp, type SeededUser, type TestHarness } from '../testing/createTestApp';

const XRW = ['X-Requested-With', 'BetterTrack'] as const;
const BASE = '/api/v1/notification-tracking';
const EXPORT = '/api/v1/admin/notification-tracking/export';
const OVERVIEW = '/api/v1/admin/notification-tracking/overview';
const recordsOf = (userId: string, query = '') =>
  `/api/v1/admin/notification-tracking/users/${userId}/notifications${query}`;
const MOBILE = FIRST_PARTY_CLIENTS.find((client) => client.name === 'BetterTrackMobile')!;
const SECRET_TEXT = 'Card payment of 12.34 EUR at Coffee Corner';

type Agent = ReturnType<typeof request.agent>;

let harness: TestHarness;
let adminAgent: Agent;
let sequence = 0;

beforeAll(async () => {
  harness = await createTestApp();
  await seedFirstPartyClients(createOAuthRepository(harness.db));
  adminAgent = await harness.loginAdmin(await harness.seedAdmin());
}, 60_000);

async function person(enabled: boolean): Promise<{ user: SeededUser; agent: Agent }> {
  sequence += 1;
  const user = await harness.seedUser({
    email: `tracking-${sequence}@bt.test`,
    username: `tracking_${sequence}`,
  });
  const agent = request.agent(harness.app);
  const login = await agent
    .post('/api/v1/auth/login')
    .set(...XRW)
    .send({ identifier: user.email, password: user.password });
  expect(login.status).toBe(200);
  if (enabled) await setBeta(user.id, true);
  return { user, agent };
}

async function setBeta(userId: string, enabled: boolean): Promise<void> {
  const response = await adminAgent
    .patch(`/api/v1/admin/users/${userId}`)
    .set(...XRW)
    .send({ betaProgram: enabled });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  expect(response.body.betaProgram).toBe(enabled ? true : undefined);
}

function item(over: Partial<TrackedNotificationUploadItem> = {}): TrackedNotificationUploadItem {
  return {
    clientId: randomUUID(),
    packageName: 'at.bank.app',
    appLabel: 'Bank',
    postedAt: '2026-12-26T10:00:00.000Z',
    content: { title: 'Bank', text: SECRET_TEXT },
    ...over,
  };
}

const upload = (agent: Agent, notifications: TrackedNotificationUploadItem[]) =>
  agent
    .post(`${BASE}/notifications`)
    .set(...XRW)
    .send({ device: { model: 'Test phone' }, notifications });

async function listOf(agent: Agent, query = '') {
  const response = await agent.get(`${BASE}/notifications${query}`);
  expect(response.status).toBe(200);
  return trackedNotificationListResponseSchema.parse(response.body);
}

describe('notification tracking', () => {
  it('is off for a new account and refuses uploads until an admin enables it', async () => {
    const { user, agent } = await person(false);
    const status = await agent.get(BASE);
    expect(notificationTrackingStatusSchema.parse(status.body).enabled).toBe(false);

    const refused = await upload(agent, [item()]);
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('NOTIFICATION_TRACKING_DISABLED');

    await setBeta(user.id, true);
    expect((await agent.get(BASE)).body.enabled).toBe(true);
    expect((await upload(agent, [item()])).body).toEqual({ stored: 1, duplicates: 0 });
  });

  it('stores the content encrypted and returns it to its owner in posted order', async () => {
    const { user, agent } = await person(true);
    await upload(agent, [
      item({ postedAt: '2026-12-26T12:00:00.000Z', content: { title: 'second' } }),
      item({ postedAt: '2026-12-26T11:00:00.000Z', content: { title: SECRET_TEXT } }),
    ]);

    const rows = await harness.db
      .select()
      .from(schema.trackedNotifications)
      .where(eq(schema.trackedNotifications.userId, user.id));
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(SECRET_TEXT);

    const { notifications } = await listOf(agent);
    expect(notifications.map((row) => (row.deleted ? null : row.content.title))).toEqual([
      'second',
      SECRET_TEXT,
    ]);
    expect(notifications[0]).toMatchObject({ device: { model: 'Test phone' } });
  });

  it('is idempotent per clientId, and a retry cannot resurrect a deleted record', async () => {
    const { agent } = await person(true);
    const first = item();
    await upload(agent, [first]);
    expect((await upload(agent, [first, item()])).body).toEqual({ stored: 1, duplicates: 1 });

    const target = (await listOf(agent)).notifications.at(-1)!;
    const deleted = await agent.delete(`${BASE}/notifications/${target.id}`).set(...XRW);
    expect(deleted.status).toBe(200);
    expect((await upload(agent, [first])).body).toEqual({ stored: 0, duplicates: 1 });
    expect((await listOf(agent)).notifications.at(-1)).toMatchObject({ deleted: true });
  });

  it('erases app and content on delete, leaving only a tombstone everywhere', async () => {
    const { user, agent } = await person(true);
    await upload(agent, [item()]);
    const [target] = (await listOf(agent)).notifications;

    const response = await agent.delete(`${BASE}/notifications/${target!.id}`).set(...XRW);
    expect(Object.keys(response.body).sort()).toEqual(['deleted', 'deletedAt', 'id', 'receivedAt']);

    const [row] = await harness.db
      .select()
      .from(schema.trackedNotifications)
      .where(eq(schema.trackedNotifications.id, target!.id));
    expect(row).toMatchObject({
      packageName: null,
      appLabel: null,
      content: null,
      postedAt: null,
    });

    const exported = await adminAgent.get(EXPORT);
    expect(
      adminNotificationTrackingExportSchema
        .parse(exported.body)
        .users.find((row) => row.userId === user.id),
    ).toMatchObject({ stored: 0, deleted: 1, apps: [] });
    const again = await agent.delete(`${BASE}/notifications/${target!.id}`).set(...XRW);
    expect(again.body).toEqual(response.body);
    expect((await agent.get(BASE)).body).toMatchObject({ stored: 0, deleted: 1 });
  });

  it('keeps one account away from another account’s records', async () => {
    const owner = await person(true);
    const other = await person(true);
    await upload(owner.agent, [item()]);
    const [target] = (await listOf(owner.agent)).notifications;

    expect((await listOf(other.agent)).notifications).toEqual([]);
    const foreign = await other.agent.delete(`${BASE}/notifications/${target!.id}`).set(...XRW);
    expect(foreign.status).toBe(404);
    expect((await listOf(owner.agent)).notifications[0]).toMatchObject({ deleted: false });
    expect((await owner.agent.get(EXPORT)).status).toBe(404);
  });

  it('still lets a switched-off account read and delete what was collected', async () => {
    const { user, agent } = await person(true);
    await upload(agent, [item()]);
    await setBeta(user.id, false);

    expect((await upload(agent, [item()])).status).toBe(403);
    const [target] = (await listOf(agent)).notifications;
    expect((await agent.delete(`${BASE}/notifications/${target!.id}`).set(...XRW)).status).toBe(
      200,
    );
  });

  it('pages newest first and filters by app', async () => {
    const { agent } = await person(true);
    await upload(agent, [
      item({ postedAt: '2026-12-26T08:00:00.000Z' }),
      item({ postedAt: '2026-12-26T09:00:00.000Z', packageName: 'at.broker.app' }),
      item({ postedAt: '2026-12-26T10:00:00.000Z' }),
    ]);
    const first = await listOf(agent, '?limit=2');
    expect(first.notifications).toHaveLength(2);
    const second = await listOf(agent, `?limit=2&before=${first.nextBefore}`);
    expect(second.notifications).toHaveLength(1);
    expect(second.nextBefore).toBeNull();
    expect((await listOf(agent, '?packageName=at.broker.app')).notifications).toHaveLength(1);
  });

  it('gives the admin an audited export grouped by user and app', async () => {
    const { user, agent } = await person(true);
    await upload(agent, [
      item(),
      item(),
      item({ packageName: 'at.broker.app', appLabel: 'Broker' }),
    ]);

    const response = await adminAgent.get(EXPORT);
    expect(response.headers['content-disposition']).toContain('attachment');
    const data = adminNotificationTrackingExportSchema.parse(response.body);
    const mine = data.users.find((row) => row.userId === user.id)!;
    expect(mine).toMatchObject({ username: user.username, stored: 3, deleted: 0 });
    expect(mine.apps.map((app) => [app.appLabel, app.count])).toEqual([
      ['Bank', 2],
      ['Broker', 1],
    ]);
    expect(mine.apps[0]!.notifications[0]!.content.text).toBe(SECRET_TEXT);

    const audits = await harness.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, AuditAction.NotificationTrackingExported));
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(audits)).not.toContain(SECRET_TEXT);
  });

  it('shows the admin who is collecting, with counts per app and no content', async () => {
    const silent = await person(true);
    const outsider = await person(false);
    const { user, agent } = await person(true);
    await upload(agent, [
      item({ appLabel: 'Bank (old name)' }),
      item({ packageName: 'at.broker.app', appLabel: 'Broker' }),
    ]);
    await upload(agent, [item({ content: { title: 'to be deleted' } }), item()]);
    const newest = (await listOf(agent)).notifications[0]!;
    await agent.delete(`${BASE}/notifications/${newest.id}`).set(...XRW);
    await setBeta(user.id, false);

    const response = await adminAgent.get(OVERVIEW);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(JSON.stringify(response.body)).not.toContain(SECRET_TEXT);
    const { users } = adminNotificationTrackingOverviewSchema.parse(response.body);
    expect(users.find((row) => row.userId === silent.user.id)).toEqual({
      userId: silent.user.id,
      username: silent.user.username,
      betaProgram: true,
      stored: 0,
      deleted: 0,
      lastReceivedAt: null,
      apps: [],
    });
    expect(users.some((row) => row.userId === outsider.user.id)).toBe(false);
    expect(users.find((row) => row.userId === user.id)).toMatchObject({
      betaProgram: false,
      stored: 3,
      deleted: 1,
      lastReceivedAt: newest.receivedAt,
      apps: [
        { packageName: 'at.bank.app', appLabel: 'Bank', count: 2 },
        { packageName: 'at.broker.app', appLabel: 'Broker', count: 1 },
      ],
    });
  });

  it('never opens a record for the overview', async () => {
    const { user, agent } = await person(true);
    await upload(agent, [item()]);
    // Unreadable content breaks every read that decrypts.
    const mine = eq(schema.trackedNotifications.userId, user.id);
    await harness.db.update(schema.trackedNotifications).set({ content: 'garbage' }).where(mine);
    expect((await adminAgent.get(recordsOf(user.id))).status).toBe(500);
    expect((await adminAgent.get(OVERVIEW)).status).toBe(200);
    await harness.db.delete(schema.trackedNotifications).where(mine);
  });

  it('gives the admin one person’s stored records, paged and filtered by app', async () => {
    const other = await person(true);
    await upload(other.agent, [item({ content: { title: 'someone else' } })]);
    const { user, agent } = await person(true);
    await upload(agent, [
      item({ postedAt: '2026-12-26T08:00:00.000Z', content: { title: 'oldest' } }),
      item({ postedAt: '2026-12-26T09:00:00.000Z', packageName: 'at.broker.app' }),
      item({ postedAt: '2026-12-26T10:00:00.000Z', content: { title: 'deleted' } }),
      item({ postedAt: '2026-12-26T11:00:00.000Z', content: { title: 'newest' } }),
    ]);
    const gone = (await listOf(agent)).notifications[1]!;
    await agent.delete(`${BASE}/notifications/${gone.id}`).set(...XRW);

    const page = async (query = '') => {
      const response = await adminAgent.get(recordsOf(user.id, query));
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      return adminTrackedNotificationListResponseSchema.parse(response.body);
    };
    const first = await page('?limit=2');
    expect(first).toMatchObject({ userId: user.id, username: user.username });
    expect(first.notifications.map((row) => row.content.title)).toEqual(['newest', 'Bank']);
    expect(first.notifications[0]!.device).toEqual({ model: 'Test phone' });
    const second = await page(`?limit=2&before=${first.nextBefore}`);
    expect(second.notifications.map((row) => row.content.title)).toEqual(['oldest']);
    expect(second.nextBefore).toBeNull();

    expect((await page('?packageName=at.broker.app')).notifications).toHaveLength(1);
    expect((await page('?packageName=at.unknown.app')).notifications).toEqual([]);
    expect((await adminAgent.get(recordsOf(user.id, '?limit=101'))).status).toBe(400);
  });

  it('audits the start of a read, not every further page, and never its content', async () => {
    const { user, agent } = await person(true);
    await upload(agent, [item(), item(), item({ packageName: 'at.broker.app' })]);
    const audits = () =>
      harness.db
        .select()
        .from(schema.auditLog)
        .where(
          and(
            eq(schema.auditLog.action, AuditAction.NotificationTrackingViewed),
            eq(schema.auditLog.targetId, user.id),
          ),
        );

    await adminAgent.get(OVERVIEW);
    expect(await audits()).toHaveLength(0);

    const first = await adminAgent.get(recordsOf(user.id, '?limit=1'));
    await adminAgent.get(recordsOf(user.id, `?limit=1&before=${first.body.nextBefore}`));
    const opened = await audits();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      targetType: 'user',
      meta: { notifications: 1, packageName: null },
    });
    expect(opened[0]!.actorId).toBeTruthy();

    await adminAgent.get(recordsOf(user.id, '?packageName=at.broker.app'));
    expect((await audits()).map((row) => row.meta)).toContainEqual({
      notifications: 1,
      packageName: 'at.broker.app',
    });

    // A made-up cursor above every id reads the first page, so it is a new read.
    const forged = await adminAgent.get(
      recordsOf(user.id, '?before=ffffffff-ffff-4fff-bfff-ffffffffffff'),
    );
    expect(forged.body.notifications).toHaveLength(3);
    const all = await audits();
    expect(all).toHaveLength(3);
    expect(JSON.stringify(all)).not.toContain(SECRET_TEXT);
  });

  it('hides the admin reads from everybody else, and an unknown person is a 404', async () => {
    const { user, agent } = await person(true);
    for (const path of [OVERVIEW, recordsOf(user.id)]) {
      const exported = await agent.get(EXPORT);
      const refused = await agent.get(path);
      expect(refused.status, path).toBe(404);
      expect(refused.body.error.code, path).toBe(exported.body.error.code);
      expect((await request(harness.app).get(path)).status, path).toBe(
        (await request(harness.app).get(EXPORT)).status,
      );
      expect((await request(harness.app).get(path)).status, path).toBeGreaterThanOrEqual(400);
    }
    const unknown = await adminAgent.get(recordsOf(randomUUID()));
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('USER_NOT_FOUND');
  });

  it('admits the official app and refuses a personal API key holding the same scope', async () => {
    const { agent } = await person(true);
    const minted = await agent
      .post('/api/v1/settings/api-keys')
      .set(...XRW)
      .send({ name: 'script', scopes: ['account:security', 'notifications:read'] });
    const { token: personalKey } = createApiKeyResponseSchema.parse(minted.body);
    const refused = await request(harness.app)
      .get(`${BASE}/notifications`)
      .set('Authorization', `Bearer ${personalKey}`);
    expect(refused.status).toBe(403);

    const verifier = randomBytes(32).toString('base64url');
    const redirectUri = MOBILE.redirectUris[0]!;
    const approved = await agent
      .post('/api/v1/oauth/authorize')
      .set(...XRW)
      .send({
        client_id: MOBILE.clientId,
        redirect_uri: redirectUri,
        scope: 'account:security',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
    const token = await request(harness.app)
      .post('/api/v1/oauth/token')
      .send({
        grant_type: 'authorization_code',
        code: new URL(approved.body.redirectTo as string).searchParams.get('code'),
        redirect_uri: redirectUri,
        client_id: MOBILE.clientId,
        code_verifier: verifier,
      });
    const stored = await request(harness.app)
      .post(`${BASE}/notifications`)
      .set('Authorization', `Bearer ${token.body.access_token}`)
      .send({ notifications: [item()] });
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);
  });

  it('puts new accounts in the beta program only when the account default says so', async () => {
    const before = await adminAgent.get('/api/v1/admin/account-defaults');
    expect(before.body.betaProgram).toBe(false);
    const after = await adminAgent
      .patch('/api/v1/admin/account-defaults')
      .set(...XRW)
      .send({ betaProgram: true });
    expect(after.body.betaProgram).toBe(true);
  });
});
