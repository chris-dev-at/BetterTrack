import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  adminNotificationTrackingExportSchema,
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
