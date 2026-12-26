import { randomBytes } from 'node:crypto';

import type { Redis } from 'ioredis';

import {
  ADMIN_USER_NOTE_PAGE_LIMIT,
  LOGIN_FAILURE_REASONS,
  type AccountDefaultsResponse,
  type AdminListQuery,
  type AdminSecuritySignalsResponse,
  type AdminUserListQuery,
  type AuditSignalWindow,
  type LoginFailureReason,
  type BulkUserActionOutcome,
  type BulkUserActionRequest,
  type BulkUserActionResponse,
  type CreateInviteRequest,
  type CreateRegistrationTokenRequest,
  type CreateUserRequest,
  type UpdateAccountDefaultsRequest,
  type UpdateAdminSessionPolicyRequest,
  type UpdateAppSettingsRequest,
  type UpdateUserRequest,
} from '@bettertrack/contracts';

import type { AppConfig } from '../../config/env';
import {
  revokePersonalKeysInTransaction,
  type ApiKeyRevocationEvent,
  type ApiKeyService,
} from '../apiKeys/apiKeyService';
import type { OAuthService } from '../oauth/oauthService';
import type {
  AdminModerationActionRow,
  AdminModerationRepository,
} from '../../data/repositories/adminModerationRepository';
import type {
  AdminPeopleRepository,
  AdminUserNoteRow,
  AdminUserSharingCounts,
  AdminUserSupportRow,
} from '../../data/repositories/adminPeopleRepository';
import type { EmailLogPage, EmailLogRepository } from '../../data/repositories/emailLogRepository';
import type { IdentityRepository } from '../../data/repositories/identityRepository';
import type { InviteRepository } from '../../data/repositories/inviteRepository';
import type { NotificationRepository } from '../../data/repositories/notificationRepository';
import type { PortfolioRepository } from '../../data/repositories/portfolioRepository';
import type { RegistrationRequestRepository } from '../../data/repositories/registrationRequestRepository';
import type { RegistrationTokenRepository } from '../../data/repositories/registrationTokenRepository';
import type { UserRepository } from '../../data/repositories/userRepository';
import { isUniqueViolation } from '../../data/driverError';
import type { InviteRow, RegistrationTokenRow, UserRow } from '../../data/schema';
import { badRequest, conflict, notFound } from '../../errors';
import type { EventBus, RealtimePrincipalInvalidatedEvent } from '../../events';
import type { Logger } from '../../logger';
import { applyAccountDefaultsAtRegistration } from '../account/accountDefaults';
import type {
  AdminSessionPolicy,
  AppSettings,
  AppSettingsService,
} from '../appSettings/appSettingsService';
import { AuditAction, type AuditService } from '../audit/auditService';
import { auditFieldDiff } from '../audit/auditRedaction';
import type { AuditListFilters } from '../../data/repositories/auditRepository';
import { clearLoginThrottle, removeRememberedDeviceBindings } from '../auth/loginThrottle';
import { generateToken } from '../crypto/tokens';
import type { EmailSendResult, EmailService } from '../email/emailService';
import type { NotificationCenter } from '../notifications/notificationCenter';
import {
  deactivatedChannelsRequested,
  maskMatrix,
  preserveDeactivatedCells,
} from '../notifications/killSwitch';
import type { MirrorService } from '../mirror/mirrorService';
import type { PasswordHasher } from '../password/passwordHasher';
import { generateTempPassword } from '../password/tempPassword';
import type { SessionService } from '../sessions/sessionService';

export interface AdminServiceDeps {
  config: AppConfig;
  redis: Redis;
  userRepo: UserRepository;
  /** Cross-table reads + operator notes behind the People 360 tabs (#1406 W2). */
  people: AdminPeopleRepository;
  /** The moderation record + the review flag (#1907 ADMIN-W5). */
  moderation: AdminModerationRepository;
  inviteRepo: InviteRepository;
  /** Registration access tokens for the `invite_token` mode (§13.4 V4-P4a). */
  registrationTokenRepo: RegistrationTokenRepository;
  /** Approval-queue applications for the `approval` mode (§13.4 V4-P4a). */
  registrationRequestRepo: RegistrationRequestRepository;
  /** Federated identities — links a Google application on approval (§13.4 V4-P4b). */
  identityRepo: IdentityRepository;
  portfolioRepo: PortfolioRepository;
  /** Per-(channel, type) override seeding for the V4-P0d account-defaults matrix. */
  notificationRepo: Pick<NotificationRepository, 'upsertChannelConfig'>;
  /** Suspension cleanup for non-session bearer credentials. */
  apiKeys: Pick<ApiKeyService, 'revokeAllForUser'>;
  /**
   * Suspension cleanup for delegated OAuth credentials, and the admin
   * temp-password reset's grant revocation (§16 2026-10-29, ruling (d)).
   */
  oauth: Pick<OAuthService, 'revokeAllForUser' | 'revokeGrantsForCredentialEvent'>;
  sessions: SessionService;
  /** Best-effort lifecycle fan-out to terminate any connected principal. */
  events?: Pick<EventBus, 'publish'>;
  logger?: Pick<Logger, 'warn'>;
  audit: AuditService;
  passwordHasher: PasswordHasher;
  email: EmailService;
  emailLog: EmailLogRepository;
  appSettings: AppSettingsService;
  /** The central notification pipeline (#368) — `account.temp_password` notices. */
  notify: NotificationCenter;
  /**
   * MIRRORCHAIN §7 pre-delete succession hook (V5-P7 M4): admin delete runs the
   * same owner-succession as the self-serve pipeline BEFORE the user row is
   * removed, so an admin deleting a chain owner never orphans the chain.
   */
  mirror: Pick<MirrorService, 'handleAccountDeletion'>;
}

export interface AdminActor {
  id: string;
  ip?: string | null;
}

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The two windows the Signals read offers (#1908 §5). Capped at 7 days by the
 * contract's enum, so no caller can ask this aggregate to walk the whole
 * 400-day retention window.
 */
const AUDIT_SIGNAL_WINDOW_MS: Record<AuditSignalWindow, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

/**
 * How far the standing break-glass banner counts before it says "more than
 * this". A break-glass reset is a rare, hand-run shell event; a deployment with
 * more than this many of them has a story the exact number does not add to, and
 * the cap is what keeps the banner off an unbounded `COUNT(*)`.
 */
const BREAK_GLASS_BANNER_CAP = 500;

const isLoginFailureReason = (value: string | null): value is LoginFailureReason =>
  value !== null && (LOGIN_FAILURE_REASONS as readonly string[]).includes(value);

/**
 * The `{ before, after }` pair for a config write, narrowed to the keys the
 * request actually addressed (#1908 §4).
 *
 * Narrowed deliberately: `AppSettings` and the account defaults both carry
 * fields this request never mentioned, and recording their current values as
 * part of "what changed" would make every settings row look like a rewrite of
 * the whole panel. An empty pair is still recorded when nothing moved — a
 * no-op save IS the fact in that case, and dropping `meta` entirely would make
 * it indistinguishable from an old-format row.
 */
function settingsDiff<Stored extends object, Request extends object>(
  previous: Stored,
  next: Stored,
  request: Request,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const asRecord = (value: object) => value as Record<string, unknown>;
  const keys = Object.keys(request).filter((key) => asRecord(request)[key] !== undefined);
  const pick = (source: object): Record<string, unknown> =>
    Object.fromEntries(
      keys.filter((key) => Object.hasOwn(source, key)).map((key) => [key, asRecord(source)[key]]),
    );
  return auditFieldDiff(pick(previous), pick(next)) ?? { before: {}, after: {} };
}

/**
 * The loser of a decision race on one registration application (§6.12). A 409
 * rather than a 404: the application existed and was answered — by someone else,
 * or by this operator's other tab — and the queue view is simply stale.
 */
const registrationRequestDecided = () =>
  conflict('This registration request has already been decided.', 'REGISTRATION_REQUEST_DECIDED');

export function createAdminService(deps: AdminServiceDeps) {
  const {
    config,
    redis,
    userRepo,
    people,
    moderation,
    inviteRepo,
    registrationTokenRepo,
    registrationRequestRepo,
    identityRepo,
    portfolioRepo,
    notificationRepo,
    apiKeys,
    oauth,
    sessions,
    events,
    logger,
    audit,
    passwordHasher,
    email,
    emailLog,
    appSettings,
    notify,
    mirror,
  } = deps;

  async function loadUser(id: string): Promise<UserRow> {
    const user = await userRepo.findById(id);
    if (!user) throw notFound('User not found.', 'USER_NOT_FOUND');
    return user;
  }

  async function destroySessionsBestEffort(userId: string): Promise<void> {
    try {
      await sessions.destroyAllForUser(userId);
    } catch {
      // Role/password commits already advanced the durable generation. Cleanup
      // must not be promoted back into the authorization boundary.
    }
  }

  async function invalidateAllRealtimePrincipals(userId: string): Promise<void> {
    if (!events) return;
    try {
      await events.publish({
        type: 'realtime.principal.invalidated',
        userId,
        kind: 'all',
        credentialId: null,
        exceptCredentialId: null,
        occurredAt: new Date().toISOString(),
      } satisfies RealtimePrincipalInvalidatedEvent);
    } catch (err) {
      // The status/credential mutation has completed; gateway revalidation is
      // deliberately the fail-closed fallback when pub/sub delivery is down.
      logger?.warn({ err, userId }, 'admin realtime invalidation publish failed');
    }
  }

  // V5-P0 kill-switch (§13.5): the account-defaults response advertises which
  // additive channels this deployment offers at all so the admin editor hides
  // their matrix columns when the flag is off.
  function channelsConfigurableFromConfig(): { telegram: boolean; discord: boolean } {
    return { telegram: config.telegram.enabled, discord: config.discord.enabled };
  }

  async function ensureActiveAdminRemains(
    repo: Pick<UserRepository, 'countActiveAdmins'>,
    target: UserRow,
    targetRemainsActiveAdmin: boolean,
  ): Promise<void> {
    if (target.role === 'admin' && target.status === 'active' && !targetRemainsActiveAdmin) {
      const activeAdmins = await repo.countActiveAdmins();
      if (activeAdmins <= 1) {
        throw badRequest('Cannot remove the last active administrator.', 'LAST_ADMIN');
      }
    }
  }

  /**
   * Revoke bearer credentials in a fixed order. The caller deliberately changes
   * user status first, so any failure here is fail-closed: authentication and
   * exchange choke points reject the disabled user until a retry completes.
   */
  async function revokeBearerCredentials(userId: string): Promise<void> {
    await apiKeys.revokeAllForUser(userId);
    await oauth.revokeAllForUser(userId);
  }

  /** Which post-commit cleanup step of a suspension failed, for the audit row. */
  type DisableCleanupStep = 'api_keys' | 'oauth_grants' | 'sessions';
  type DisableCleanup = { ok: true } | { ok: false; step: DisableCleanupStep; error: unknown };

  /**
   * Run a committed suspension's cleanup, reporting rather than throwing. The
   * status change is already the durable kill switch, so a failure here stays
   * fail-closed and repairable — but the caller must still be able to RECORD
   * that it happened before it re-raises.
   */
  async function runDisableCleanup(userId: string): Promise<DisableCleanup> {
    const steps: ReadonlyArray<readonly [DisableCleanupStep, () => Promise<void>]> = [
      ['api_keys', () => apiKeys.revokeAllForUser(userId)],
      ['oauth_grants', () => oauth.revokeAllForUser(userId)],
      ['sessions', () => sessions.destroyAllForUser(userId)],
    ];
    for (const [step, run] of steps) {
      try {
        await run();
      } catch (error) {
        return { ok: false, step, error };
      }
    }
    // Best-effort by design (logged, never promoted into the boundary).
    await invalidateAllRealtimePrincipals(userId);
    return { ok: true };
  }

  /**
   * Finish a committed disable and ALWAYS audit it. The audit row is no longer
   * the last await behind an unguarded cleanup chain, and no longer gated on the
   * status having changed: a cleanup throw used to leave a durably-suspended
   * account with no record at all, and a repeat disable that repaired stale
   * credentials recorded nothing. The row carries what actually happened —
   * `repair` when the account was already disabled, `cleanup: 'incomplete'` plus
   * the failing step when the suspension is only half-applied.
   */
  async function finishDisableUser(
    target: UserRow,
    actor: AdminActor,
    changedStatus: boolean,
    via?: 'bulk',
    moderationId?: string,
  ): Promise<DisableCleanup> {
    const cleanup = await runDisableCleanup(target.id);
    const meta = {
      ...(via ? { via } : {}),
      ...(changedStatus ? {} : { repair: true }),
      // The moderation row's ID, never its reason (#1907): the reason is a
      // bounded column in one place, and copying free prose into the audit
      // log's unbounded `meta` would create a second store of it.
      ...(moderationId ? { moderationId } : {}),
      ...(cleanup.ok ? {} : { cleanup: 'incomplete', step: cleanup.step }),
    };
    await audit.record({
      actorId: actor.id,
      action: AuditAction.UserDisabled,
      targetType: 'user',
      targetId: target.id,
      ip: actor.ip,
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    });
    return cleanup;
  }

  /**
   * Re-enabling must revoke stale credentials before the transaction can make
   * the account active. A later transaction failure (including another field's
   * uniqueness check) leaves it disabled with those bearer credentials revoked.
   */
  async function prepareEnableUser(target: UserRow): Promise<void> {
    // A failed disable can leave rows physically present but unreachable under
    // the status gate. Finish the same invalidation before making them reachable
    // again; revocation is idempotent for already-revoked rows.
    await revokeBearerCredentials(target.id);
    // A prior disable can have failed after setting status but before session
    // cleanup. Never restore `active` while that old cookie could reconnect.
    await sessions.destroyAllForUser(target.id);
    await invalidateAllRealtimePrincipals(target.id);
  }

  async function finishEnableUser(
    target: UserRow,
    actor: AdminActor,
    moderationId?: string,
  ): Promise<void> {
    // Re-enabling must let the user back in immediately — drop any failed-login
    // / lockout state accrued before they were disabled.
    await clearLoginThrottle(redis, target.id);
    await audit.record({
      actorId: actor.id,
      action: AuditAction.UserEnabled,
      targetType: 'user',
      targetId: target.id,
      ip: actor.ip,
      ...(moderationId ? { meta: { moderationId } } : {}),
    });
  }

  /**
   * Bulk-disable (§6.12, §13.2): best-effort over a set — an id that can't be
   * disabled (unknown, the actor themselves, or the last active admin) is
   * skipped rather than failing the whole batch. An already-disabled row is NOT
   * skipped: it gets the same repair pass a repeat single disable gets, so a
   * batch re-run after a partial failure finishes the cleanup and records it.
   * Each row is audited exactly like a single disable, and one row's cleanup
   * failure never abandons the rest of the batch — it becomes that row's
   * outcome.
   */
  async function bulkDisableUsers(
    userIds: string[],
    reason: string,
    actor: AdminActor,
  ): Promise<BulkUserActionOutcome[]> {
    // Stable target order prevents two overlapping bulk requests from taking
    // ordinary user-row locks in opposite order.
    const unique = [...new Set(userIds)].sort();
    const { toDisable, skippedIds } = await userRepo.withSerializedAdminMutation(
      async (repo, tx) => {
        // Bound to the caller's transaction (#1907): one row per affected
        // account, committed with the suspensions themselves. A batch can
        // therefore never leave 200 unreasoned suspensions behind.
        const record = moderation.forTransaction(tx);
        const selected: Array<{ target: UserRow; statusChanged: boolean; moderationId: string }> =
          [];
        const skipped: string[] = [];

        for (const id of unique) {
          const target = await repo.findByIdForUpdate(id);
          if (!target || target.id === actor.id) {
            skipped.push(id);
            continue;
          }
          // An already-suspended row is NOT skipped: it gets the same repair
          // pass a repeat single disable gets. The last-admin guard is about
          // ACTIVE admins, so such a row cannot take the count to zero.
          let statusChanged = false;
          if (target.status === 'active') {
            if (target.role === 'admin' && (await repo.countActiveAdmins()) <= 1) {
              skipped.push(id);
              continue;
            }
            await repo.setStatus(target.id, 'disabled');
            statusChanged = true;
          }
          // Every row the batch AFFECTS — suspended or repaired — carries the
          // batch's one reason. A skipped row gets none: nothing was done to it.
          const { id: moderationId } = await record.record({
            userId: target.id,
            actorId: actor.id,
            action: 'disable',
            reason,
            previousValue: target.status,
            nextValue: 'disabled',
          });
          selected.push({ target, statusChanged, moderationId });
        }

        return { toDisable: selected, skippedIds: skipped };
      },
    );

    // The transaction committed every status first. Cleanup cannot reopen an
    // account if one target's credential/session revocation fails.
    const outcomes = new Map<string, BulkUserActionOutcome['outcome']>(
      skippedIds.map((id) => [id, 'skipped'] as const),
    );
    for (const { target, statusChanged, moderationId } of toDisable) {
      let complete: boolean;
      try {
        // The moderation row is already committed with the status: a row whose
        // cleanup fails below still has its record, which is the point.
        complete = (await finishDisableUser(target, actor, statusChanged, 'bulk', moderationId)).ok;
      } catch (err) {
        // The audit write itself failed. The suspension is already durable, so
        // the batch continues and this row is reported as needing repair.
        logger?.warn({ err, userId: target.id }, 'bulk disable audit record failed');
        complete = false;
      }
      outcomes.set(
        target.id,
        complete ? (statusChanged ? 'disabled' : 'repaired') : 'cleanup_failed',
      );
    }

    return unique.map((userId) => ({ userId, outcome: outcomes.get(userId) ?? 'skipped' }));
  }

  return {
    listUsers: (search?: string) => userRepo.list(search),

    /**
     * The People list (#1406 W2): filtered, ordered and windowed in SQL rather
     * than in the browser. `total` is the count for the FILTER, not the table,
     * so the footer says how many rows the operator's question has.
     */
    listUsersPage: (query: AdminUserListQuery) =>
      userRepo.listPage({
        ...(query.search !== undefined ? { search: query.search } : {}),
        ...(query.role !== undefined ? { role: query.role } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.privacyMode !== undefined ? { privacyMode: query.privacyMode } : {}),
        // Tri-state (#1907): `undefined` must reach the repository as "no
        // filter", not as `false`, or the default list would silently hide
        // every flagged account — the exact accounts an operator is looking for.
        ...(query.flagged !== undefined ? { flagged: query.flagged } : {}),
        sort: query.sort,
        direction: query.direction,
        limit: query.limit,
        offset: query.offset,
      }),

    /**
     * One account (#1406 W2). Before this existed the detail page downloaded
     * every user to find one row; on a real instance that is the whole table on
     * every open. 404s through the shared `loadUser`, so an unknown id is
     * indistinguishable from an id the caller may not see.
     */
    getUser: (id: string) => loadUser(id),

    /**
     * The Access tab in one read. Sessions come from Redis (the session service
     * is the only place they live) and carry the PUBLIC revocation handle, never
     * the session id itself — this response must not be replayable into a
     * session. Passing `null` as the current session id is deliberate: an
     * operator is not one of this user's devices, so nothing here is ever marked
     * `current`.
     */
    async userAccess(id: string) {
      await loadUser(id);
      const [sessionList, apiKeyRows, grantRows, identityRows] = await Promise.all([
        sessions.listForUser(id, null),
        people.apiKeysFor(id),
        people.oauthGrantsFor(id),
        people.identitiesFor(id),
      ]);
      return {
        sessions: sessionList,
        apiKeys: apiKeyRows,
        oauthGrants: grantRows,
        identities: identityRows,
      };
    },

    /** The Sharing tab — counts only; see the repository for why. */
    async userSharing(id: string): Promise<AdminUserSharingCounts> {
      await loadUser(id);
      return people.sharingCountsFor(id);
    },

    /** The Support tab — this account's submissions, summarized (no bodies). */
    async userSupport(
      id: string,
      limit: number,
    ): Promise<{ rows: AdminUserSupportRow[]; total: number; openCount: number }> {
      await loadUser(id);
      return people.supportFor(id, limit);
    },

    /** The Notes tab. */
    async listUserNotes(id: string): Promise<AdminUserNoteRow[]> {
      await loadUser(id);
      return people.listNotes(id, ADMIN_USER_NOTE_PAGE_LIMIT);
    },

    /**
     * Write an operator note. Audited with the note id in `meta` and NEVER the
     * body: copying operator prose into the audit log would create a second
     * store of it that the delete route below cannot reach.
     */
    async createUserNote(id: string, body: string, actor: AdminActor): Promise<AdminUserNoteRow> {
      await loadUser(id);
      const note = await people.createNote({ userId: id, authorId: actor.id, body });
      await audit.record({
        actorId: actor.id,
        action: AuditAction.AdminUserNoteAdded,
        targetType: 'user',
        targetId: id,
        ip: actor.ip,
        meta: { noteId: note.id },
      });
      return note;
    },

    /**
     * Remove an operator note. Any admin may remove any note — there is one
     * operator today, RBAC is explicitly out (#1406), and an audit row already
     * names who did it. 404 when the note is not on THIS account, so a stale id
     * can never reach across accounts.
     */
    async deleteUserNote(id: string, noteId: string, actor: AdminActor): Promise<void> {
      await loadUser(id);
      const removed = await people.deleteNote(id, noteId);
      if (!removed) throw notFound('That note no longer exists.', 'NOTE_NOT_FOUND');
      await audit.record({
        actorId: actor.id,
        action: AuditAction.AdminUserNoteDeleted,
        targetType: 'user',
        targetId: id,
        ip: actor.ip,
        meta: { noteId },
      });
    },

    /**
     * The Moderation tab (#1907 ADMIN-W5): why this account is in the state it
     * is in, who decided, and whether it was ever reversed. Paged through the
     * shared admin window bounds, newest first, ownership-scoped inside the
     * repository so a request for account A can never surface account B's rows.
     */
    async listModeration(
      id: string,
      query: AdminListQuery,
    ): Promise<{ rows: AdminModerationActionRow[]; total: number }> {
      await loadUser(id);
      return moderation.listFor(id, query.limit, query.offset);
    },

    /** Which of these accounts carry a review flag — one query for a page. */
    flaggedAmong: (userIds: string[]) => moderation.flaggedAmong(userIds),

    /**
     * Raise (or re-state) the review flag — "watch this" without suspending
     * anything. `disabled` remains THE suspension (§6.12): a flag changes
     * nothing the account can observe, kills no session and revokes no
     * credential, which is exactly why it can be raised on a suspicion.
     *
     * Idempotent: flagging twice leaves ONE flag row carrying the latest reason
     * and appends a second action, because re-flagging with a new reason is a
     * second decision an operator made and the record is the history.
     */
    async flagUser(id: string, reason: string, actor: AdminActor): Promise<void> {
      await loadUser(id);
      const trimmed = reason.trim();
      if (!trimmed) {
        throw badRequest('A reason is required for this change.', 'MODERATION_REASON_REQUIRED');
      }
      const moderationId = await moderation.inTransaction(async (queries) => {
        const previous = await queries.flagFor(id);
        await queries.upsertFlag({ userId: id, reason: trimmed, flaggedBy: actor.id });
        const { id: recordId } = await queries.record({
          userId: id,
          actorId: actor.id,
          action: 'flag',
          reason: trimmed,
          previousValue: previous ? 'flagged' : 'unflagged',
          nextValue: 'flagged',
        });
        return recordId;
      });
      await audit.record({
        actorId: actor.id,
        action: AuditAction.AdminUserFlagged,
        targetType: 'user',
        targetId: id,
        ip: actor.ip,
        meta: { moderationId },
      });
    },

    /**
     * Clear the review flag. Clearing an unflagged account is a no-op: it
     * returns success (a 404 would make the console's "unflag" fail on a flag
     * another operator just cleared) and writes NO action, because nothing was
     * moderated and an invented row would be a lie in the one record that has
     * to stay readable.
     */
    async unflagUser(id: string, reason: string | undefined, actor: AdminActor): Promise<void> {
      await loadUser(id);
      const removed = await moderation.inTransaction(async (queries) => {
        const previous = await queries.flagFor(id);
        if (!previous) return null;
        // The DELETE is what decides, not the read above it: two operators
        // clearing the same flag both see `previous` and only one of them
        // actually removes a row. Without this, the loser would append an
        // `unflag` for something it did not do.
        if (!(await queries.deleteFlag(id))) return null;
        const { id: recordId } = await queries.record({
          userId: id,
          actorId: actor.id,
          action: 'unflag',
          // No reason travels on the DELETE, so the record keeps the reason the
          // flag itself carried — the row then reads as "this is the suspicion
          // that was cleared", which is what an operator needs, and no prose is
          // invented on anyone's behalf.
          reason: reason?.trim() || previous.reason,
          previousValue: 'flagged',
          nextValue: 'unflagged',
        });
        return recordId;
      });
      if (removed === null) return;
      await audit.record({
        actorId: actor.id,
        action: AuditAction.AdminUserUnflagged,
        targetType: 'user',
        targetId: id,
        ip: actor.ip,
        meta: { moderationId: removed },
      });
    },

    async createUser(
      input: CreateUserRequest,
      actor: AdminActor,
    ): Promise<{ user: UserRow; tempPassword: string }> {
      if (await userRepo.findByEmail(input.email)) {
        throw conflict('An account already exists for this email.', 'EMAIL_TAKEN');
      }
      if (await userRepo.findByUsername(input.username)) {
        throw conflict('That username is already taken.', 'USERNAME_TAKEN');
      }

      const tempPassword = generateTempPassword();
      const passwordHash = await passwordHasher.hash(tempPassword);
      const user = await userRepo.create({
        email: input.email,
        username: input.username,
        passwordHash,
        role: input.role,
        status: 'active',
        mustChangePassword: true,
      });

      // Account kinds are disjoint (§5.5): a new *user* opens onto a default
      // portfolio; a management-only *admin* never gets one.
      if (user.role === 'user') {
        await portfolioRepo.createDefault(user.id);
      }

      await audit.record({
        actorId: actor.id,
        action: AuditAction.UserCreated,
        targetType: 'user',
        targetId: user.id,
        ip: actor.ip,
        meta: { via: 'admin', role: input.role },
      });

      // Best-effort, post-commit: a mail failure must not undo the new account.
      await email.sendTempPassword({
        to: user.email,
        username: user.username,
        tempPassword,
        reason: 'created',
        audit: { actorId: actor.id, targetType: 'user', targetId: user.id, ip: actor.ip },
      });

      return { user, tempPassword };
    },

    async updateUser(id: string, input: UpdateUserRequest, actor: AdminActor): Promise<UserRow> {
      let enablePrepared = false;
      const reason = input.reason?.trim();
      // Defence in depth behind `updateUserRequestSchema`'s superRefine
      // (#1907): the contract is what refuses the REQUEST, and this is what
      // makes the invariant true for every caller of the service, test harness
      // included. Generic and state-free (§10) — it names the missing field and
      // discloses nothing about the account.
      const moderates =
        input.status === 'disabled' || input.chatBanned === true || input.role !== undefined;
      if (moderates && !reason) {
        throw badRequest('A reason is required for this change.', 'MODERATION_REASON_REQUIRED');
      }
      const runMutation = () =>
        userRepo.withSerializedAdminMutation(async (repo, tx) => {
          const target = await repo.findByIdForUpdate(id);
          if (!target) throw notFound('User not found.', 'USER_NOT_FOUND');

          const statusChanged = input.status !== undefined && input.status !== target.status;
          const roleChanged = input.role !== undefined && input.role !== target.role;

          if (input.status === 'disabled' && statusChanged && target.id === actor.id) {
            throw badRequest('You cannot disable your own account.', 'SELF_ACTION');
          }
          if (input.role === 'user' && roleChanged && target.id === actor.id) {
            throw badRequest('You cannot remove your own administrator role.', 'SELF_ACTION');
          }

          const finalStatus = input.status ?? target.status;
          const finalRole = input.role ?? target.role;
          await ensureActiveAdminRemains(
            repo,
            target,
            finalStatus === 'active' && finalRole === 'admin',
          );

          if (statusChanged && input.status === 'active' && !enablePrepared) {
            return { kind: 'prepare-enable' as const, target };
          }

          // Bound to THIS transaction (#1907). Each moderation row is written
          // immediately after the state change it describes and before the
          // remaining field edits, so any later failure in this callback — a
          // taken e-mail, a taken username — rolls the row back together with
          // the change. A suspension without its reason cannot be committed.
          const record = moderation.forTransaction(tx);
          let statusModerationId: string | undefined;
          let roleModerationId: string | undefined;
          let chatModerationId: string | undefined;

          if (statusChanged) {
            await repo.setStatus(target.id, input.status!);
          }
          if (input.status === 'disabled' && reason) {
            // Recorded even when the status did not change: an explicit repeat
            // disable is a repair an operator asked for, and it carries its own
            // reason exactly like the first one did.
            statusModerationId = (
              await record.record({
                userId: target.id,
                actorId: actor.id,
                action: 'disable',
                reason,
                previousValue: target.status,
                nextValue: 'disabled',
              })
            ).id;
          } else if (input.status === 'active' && statusChanged && reason) {
            // A reversal needs no reason by contract — the console always sends
            // one, and when it does the record answers "was it ever reversed?"
            // without the operator reading the raw audit stream.
            statusModerationId = (
              await record.record({
                userId: target.id,
                actorId: actor.id,
                action: 'enable',
                reason,
                previousValue: target.status,
                nextValue: 'active',
              })
            ).id;
          }

          if (roleChanged) {
            const securityGeneration = await repo.setRole(target.id, input.role!);
            if (securityGeneration === null) throw notFound('User not found.', 'USER_NOT_FOUND');
            roleModerationId = (
              await record.record({
                userId: target.id,
                actorId: actor.id,
                action: 'role_change',
                reason: reason!,
                previousValue: target.role,
                nextValue: input.role!,
              })
            ).id;
          }

          let changedEmail: string | undefined;
          if (input.email !== undefined) {
            const normalized = input.email.trim().toLowerCase();
            if (normalized !== target.email) {
              const existing = await repo.findByEmail(normalized);
              if (existing && existing.id !== target.id) {
                throw conflict('An account already exists for this email.', 'EMAIL_TAKEN');
              }
              await repo.updateEmail(target.id, normalized);
              changedEmail = normalized;
            }
          }

          let changedUsername: string | undefined;
          if (input.username !== undefined) {
            const trimmed = input.username.trim();
            if (trimmed.toLowerCase() !== target.username.toLowerCase()) {
              const existing = await repo.findByUsername(trimmed);
              if (existing && existing.id !== target.id) {
                throw conflict('That username is already taken.', 'USERNAME_TAKEN');
              }
              await repo.updateUsername(target.id, trimmed);
              changedUsername = trimmed;
            }
          }

          // Chat ban toggle (§13.4 V4-P0d): server-enforced in the send path.
          const changedChatBan =
            input.chatBanned !== undefined && input.chatBanned !== target.chatBanned
              ? input.chatBanned
              : undefined;
          if (changedChatBan !== undefined) {
            await repo.setChatBanned(target.id, changedChatBan);
            // A ban always carries a reason (the contract requires it); an
            // unban records one whenever the caller supplied it.
            if (reason) {
              chatModerationId = (
                await record.record({
                  userId: target.id,
                  actorId: actor.id,
                  action: changedChatBan ? 'chat_ban' : 'chat_unban',
                  reason,
                  previousValue: target.chatBanned ? 'banned' : 'allowed',
                  nextValue: changedChatBan ? 'banned' : 'allowed',
                })
              ).id;
            }
          }

          const changedBetaProgram =
            input.betaProgram !== undefined && input.betaProgram !== target.betaProgram
              ? input.betaProgram
              : undefined;
          if (changedBetaProgram !== undefined) {
            await repo.setBetaProgram(target.id, changedBetaProgram);
          }

          const user = await repo.findById(target.id);
          if (!user) throw notFound('User not found.', 'USER_NOT_FOUND');
          return {
            kind: 'mutated' as const,
            target,
            user,
            statusChanged,
            roleChanged,
            changedEmail,
            changedUsername,
            changedChatBan,
            changedBetaProgram,
            statusModerationId,
            roleModerationId,
            chatModerationId,
          };
        });
      let outcome = await runMutation();
      while (outcome.kind === 'prepare-enable') {
        // `enablePrepared` bounds this to two passes. Cleanup stays between the
        // no-op validation pass and the retry that can restore `active`, so no
        // external repository is awaited while holding the transaction.
        await prepareEnableUser(outcome.target);
        enablePrepared = true;
        outcome = await runMutation();
      }
      const mutation = outcome;

      if (input.status === 'disabled') {
        // An explicit repeat disable repairs a previous fail-closed cleanup
        // failure without ever making the account active again — and is audited
        // whether or not it changed the status, so a repair is never silent.
        const cleanup = await finishDisableUser(
          mutation.target,
          actor,
          mutation.statusChanged,
          undefined,
          mutation.statusModerationId,
        );
        // Re-raise AFTER the audit row: the suspension stays fail-closed and the
        // operator's request still fails, but the record of it now survives.
        if (!cleanup.ok) throw cleanup.error;
      } else if (input.status === 'active' && mutation.statusChanged) {
        await finishEnableUser(mutation.target, actor, mutation.statusModerationId);
      }

      if (mutation.roleChanged) {
        await destroySessionsBestEffort(mutation.target.id);
        await audit.record({
          actorId: actor.id,
          action: AuditAction.UserRoleChanged,
          targetType: 'user',
          targetId: mutation.target.id,
          ip: actor.ip,
          // Before/after, not the new value alone (#1908 §4). `mutation.target`
          // is the row as it was read FOR UPDATE, i.e. the state the change
          // moved away from — so the row answers "who granted this admin role,
          // and what did the account hold before" without a second lookup. The
          // W5 moderation-action id rides alongside it; the reason text stays
          // in the moderation record and never in `meta` (#1907).
          meta: {
            before: { role: mutation.target.role },
            after: { role: input.role },
            ...(mutation.roleModerationId ? { moderationId: mutation.roleModerationId } : {}),
          },
        });
      }

      if (mutation.changedEmail !== undefined) {
        await audit.record({
          actorId: actor.id,
          action: AuditAction.UserEmailChanged,
          targetType: 'user',
          targetId: mutation.target.id,
          ip: actor.ip,
          meta: { email: mutation.changedEmail },
        });
      }

      if (mutation.changedUsername !== undefined) {
        await audit.record({
          actorId: actor.id,
          action: AuditAction.UserUsernameChanged,
          targetType: 'user',
          targetId: mutation.target.id,
          ip: actor.ip,
          meta: { username: mutation.changedUsername },
        });
      }

      if (mutation.changedChatBan !== undefined) {
        await audit.record({
          actorId: actor.id,
          action: mutation.changedChatBan
            ? AuditAction.UserChatBanned
            : AuditAction.UserChatUnbanned,
          targetType: 'user',
          targetId: mutation.target.id,
          ip: actor.ip,
          ...(mutation.chatModerationId
            ? { meta: { moderationId: mutation.chatModerationId } }
            : {}),
        });
      }

      if (mutation.changedBetaProgram !== undefined) {
        await audit.record({
          actorId: actor.id,
          action: AuditAction.UserBetaProgramChanged,
          targetType: 'user',
          targetId: mutation.target.id,
          ip: actor.ip,
          meta: { enabled: mutation.changedBetaProgram },
        });
      }

      return mutation.user;
    },

    /** Bulk action from the admin user list (§6.12, §13.2). V1: bulk-disable. */
    async bulkUserAction(
      input: BulkUserActionRequest,
      actor: AdminActor,
    ): Promise<BulkUserActionResponse> {
      switch (input.action) {
        case 'disable': {
          const results = await bulkDisableUsers(input.userIds, input.reason.trim(), actor);
          const tally = (outcome: BulkUserActionOutcome['outcome']) =>
            results.filter((row) => row.outcome === outcome).length;
          return {
            action: 'disable',
            disabled: tally('disabled'),
            skipped: tally('skipped'),
            repaired: tally('repaired'),
            failed: tally('cleanup_failed'),
            results,
          };
        }
      }
    },

    /**
     * Admin password reset (§6.1). Idempotent by design: every call mints a
     * fresh temp password, overwrites the stored hash, and re-arms
     * `must_change_password`, so a re-reset after a lost token issues a new,
     * immediately-usable credential and never bricks the account (#248 item 6).
     * Works for admin-kind targets too — the reset a management account recovers
     * with is completed against its own session on login, not the user app.
     */
    async resetPassword(
      id: string,
      actor: AdminActor,
    ): Promise<{ user: UserRow; tempPassword: string }> {
      const target = await loadUser(id);
      const tempPassword = generateTempPassword();
      const passwordHash = await passwordHasher.hash(tempPassword);
      // A reset also ends every personal API key of the account (§6.1), exactly
      // as a suspension does, one `api_key.revoked` row per key (admin as
      // actor). Ordering contract: keys are revoked BEFORE the password write
      // (a failed write then only over-revokes) and AGAIN inside the same
      // transaction as the password write and generation bump (a key added in
      // between commits or rolls back with the bump); key creation itself is
      // fenced on the creating session's generation, so nothing a superseded
      // session starts can land afterwards. Failures propagate rather than
      // answer 200; a reset is idempotent, so the admin's retry finishes it.
      const keyRevocation: ApiKeyRevocationEvent = {
        reason: 'password_reset',
        source: 'admin',
        actorId: actor.id,
        ip: actor.ip,
      };
      await apiKeys.revokeAllForUser(target.id, keyRevocation);
      const securityGeneration = await userRepo.withSerializedAdminMutation(async (repo, tx) => {
        const generation = await repo.updatePassword(target.id, passwordHash, true);
        if (generation === null) return null;
        await revokePersonalKeysInTransaction(tx, audit, target.id, keyRevocation);
        return generation;
      });
      if (securityGeneration === null) throw notFound('User not found.', 'USER_NOT_FOUND');
      await destroySessionsBestEffort(target.id);
      await invalidateAllRealtimePrincipals(target.id);
      // A reset ends every OAuth grant too (§16 2026-10-29, ruling (d)): the
      // admin reset is the same "the old credential may be in other hands"
      // moment as the self-service one, so no installed app keeps the old
      // authority. Audited per grant as `password_reset` with `source: admin`,
      // the admin as actor. Failures propagate — the reset must not answer 200
      // while a grant it promised to end is still live.
      await oauth.revokeGrantsForCredentialEvent({
        userId: target.id,
        reason: 'password_reset',
        firstPartyOnly: false,
        exceptGrantId: null,
        ip: actor.ip,
        actorId: actor.id,
        source: 'admin',
      });
      // Clear lockout so the user can sign in with the new temp password now.
      await clearLoginThrottle(redis, target.id);
      await audit.record({
        actorId: actor.id,
        action: AuditAction.UserPasswordReset,
        targetType: 'user',
        targetId: target.id,
        ip: actor.ip,
      });
      const user = await loadUser(id);

      // Best-effort, post-commit: the admin already holds the temp password.
      // The credential email is TRANSACTIONAL and sent directly — it must never
      // ride the notification queue (#368: no secrets in Redis-persisted jobs).
      await email.sendTempPassword({
        to: user.email,
        username: user.username,
        tempPassword,
        reason: 'reset',
        audit: { actorId: actor.id, targetType: 'user', targetId: user.id, ip: actor.ip },
      });
      // The matrix-routed informational notice (inbox/push) carries NO secret.
      await notify.emit({
        type: 'account.temp_password',
        userId: user.id,
        occurredAt: new Date().toISOString(),
      });

      return { user, tempPassword };
    },

    async deleteUser(id: string, confirmUsername: string, actor: AdminActor): Promise<void> {
      // Reserve the removal by disabling the row under the serialized invariant
      // lock. This status transition is the only part of a delete that changes
      // the active-admin count; the later physical delete removes an already
      // inactive row and therefore cannot take the count from one to zero. If
      // later session or MIRRORCHAIN cleanup fails, any target (including an
      // ordinary user) deliberately remains disabled and fail-closed for retry.
      const { target, statusChanged, moderationId } = await userRepo.withSerializedAdminMutation(
        async (repo, tx) => {
          const lockedTarget = await repo.findByIdForUpdate(id);
          if (!lockedTarget) throw notFound('User not found.', 'USER_NOT_FOUND');
          if (lockedTarget.username.toLowerCase() !== confirmUsername.trim().toLowerCase()) {
            throw badRequest('Username confirmation does not match.', 'CONFIRMATION_MISMATCH');
          }
          if (lockedTarget.id === actor.id) {
            throw badRequest('You cannot delete your own account.', 'SELF_ACTION');
          }
          await ensureActiveAdminRemains(repo, lockedTarget, false);
          const changed = lockedTarget.status !== 'disabled';
          if (changed) await repo.setStatus(lockedTarget.id, 'disabled');
          // The reservation is a real suspension that OUTLIVES a failed delete
          // (#1907): the account stays locked out for retry, so it needs its
          // row like any other suspension — otherwise the Moderation tab of a
          // half-deleted account reads "no moderation action has been taken".
          // Written in the reservation's own transaction; when the delete
          // succeeds it cascades away with the account, so the record self-
          // cleans and only an interrupted delete leaves a trace.
          //
          // The reason is SYSTEM-authored and says so. `DELETE
          // /admin/users/:id` carries no operator reason (its confirmation is
          // the typed username), and inventing prose in an operator's voice in
          // the one record that has to stay readable would be worse than
          // stating the mechanical fact.
          const { id: recordId } = await moderation.forTransaction(tx).record({
            userId: lockedTarget.id,
            actorId: actor.id,
            action: 'delete_reservation',
            reason: 'Account deletion reserved by the console; cleanup pending.',
            previousValue: lockedTarget.status,
            nextValue: 'disabled',
          });
          return { target: lockedTarget, statusChanged: changed, moderationId: recordId };
        },
      );
      try {
        await sessions.destroyAllForUser(target.id);
        await removeRememberedDeviceBindings(redis, target.id);
        await invalidateAllRealtimePrincipals(target.id);
        // MIRRORCHAIN §7: hand off any group portfolios the target owns BEFORE
        // the row delete cascades their copy away (V5-P7 M4), so the chain
        // survives.
        await mirror.handleAccountDeletion(target.id);
        await userRepo.withSerializedAdminMutation(async (repo) => {
          const reserved = await repo.findByIdForUpdate(target.id);
          if (!reserved) throw notFound('User not found.', 'USER_NOT_FOUND');
          // A concurrent enable between reservation and cascade must re-pass the
          // same invariant before this transaction removes the row.
          await ensureActiveAdminRemains(repo, reserved, false);
          await repo.remove(reserved.id);
        });
      } catch (error) {
        // The reservation above is a real, durable suspension: the account is
        // locked out and stays that way for retry. Record it before re-raising —
        // otherwise the only trace of an interrupted delete is a user who can no
        // longer log in and an audit log that shows nothing at all.
        try {
          await audit.record({
            actorId: actor.id,
            action: AuditAction.UserDisabled,
            targetType: 'user',
            targetId: target.id,
            ip: actor.ip,
            meta: {
              via: 'admin',
              reason: 'delete_incomplete',
              cleanup: 'incomplete',
              statusChanged,
              // Points AT the reservation's moderation row (#1907), which
              // survived with the suspension it explains.
              moderationId,
            },
          });
        } catch (auditError) {
          logger?.warn({ err: auditError, userId: target.id }, 'incomplete delete audit failed');
        }
        throw error;
      }
      // The row is gone: record that first, so no later best-effort step can
      // swallow the record of a delete that actually happened.
      await audit.record({
        actorId: actor.id,
        action: AuditAction.UserDeleted,
        targetType: 'user',
        targetId: target.id,
        ip: actor.ip,
        meta: { via: 'admin' },
      });
      // Pair the pre-delete sweep with a full scan after durable deletion. This
      // also catches a writer whose new reverse-index membership was erased by
      // the first sweep's final index reset.
      await removeRememberedDeviceBindings(redis, target.id);
    },

    async createInvite(
      input: CreateInviteRequest,
      actor: AdminActor,
    ): Promise<{ invite: InviteRow; inviteUrl: string }> {
      const { token, tokenHash } = generateToken();
      const invite = await inviteRepo.create({
        email: input.email,
        tokenHash,
        createdBy: actor.id,
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      });
      await audit.record({
        actorId: actor.id,
        action: AuditAction.InviteCreated,
        targetType: 'invite',
        targetId: invite.id,
        ip: actor.ip,
      });

      const inviteUrl = `${config.appOrigin}/invite/${token}`;
      // Best-effort, post-commit: the admin can still copy the URL on failure.
      await email.sendInvite({
        to: invite.email,
        inviteUrl,
        audit: { actorId: actor.id, targetType: 'invite', targetId: invite.id, ip: actor.ip },
      });

      return { invite, inviteUrl };
    },

    listInvites: (params: AdminListQuery) => inviteRepo.listPage(params),

    async revokeInvite(id: string, actor: AdminActor): Promise<void> {
      const invite = await inviteRepo.findById(id);
      if (!invite) throw notFound('Invite not found.', 'INVITE_NOT_FOUND');
      if (invite.usedAt) throw badRequest('This invite has already been used.', 'INVITE_USED');
      if (invite.revokedAt) return;
      await inviteRepo.revoke(id, new Date());
      await audit.record({
        actorId: actor.id,
        action: AuditAction.InviteRevoked,
        targetType: 'invite',
        targetId: id,
        ip: actor.ip,
      });
    },

    // ── Registration access tokens (§6.12, §13.4 V4-P4a) ──────────────────────
    // Admin-issued tokens that gate the `invite_token` registration mode. The raw
    // token is only ever returned here, once, inside the register URL; the store
    // keeps its hash. All actions are audit-logged.
    async createRegistrationToken(
      input: CreateRegistrationTokenRequest,
      actor: AdminActor,
    ): Promise<{ token: RegistrationTokenRow; registerUrl: string }> {
      const { token, tokenHash } = generateToken();
      const expiresAt =
        input.expiresInDays === undefined
          ? null
          : new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000);
      const row = await registrationTokenRepo.create({
        tokenHash,
        label: input.label?.trim() ? input.label.trim() : null,
        maxUses: input.maxUses,
        createdBy: actor.id,
        expiresAt,
      });
      await audit.record({
        actorId: actor.id,
        action: AuditAction.RegistrationTokenCreated,
        targetType: 'registration_token',
        targetId: row.id,
        ip: actor.ip,
        meta: { maxUses: row.maxUses, expiresAt: expiresAt?.toISOString() ?? null },
      });
      const registerUrl = `${config.appOrigin}/register?token=${token}`;
      return { token: row, registerUrl };
    },

    listRegistrationTokens: (params: AdminListQuery) => registrationTokenRepo.listPage(params),

    async revokeRegistrationToken(id: string, actor: AdminActor): Promise<void> {
      const row = await registrationTokenRepo.findById(id);
      if (!row) throw notFound('Registration token not found.', 'REGISTRATION_TOKEN_NOT_FOUND');
      if (row.revokedAt) return;
      await registrationTokenRepo.revoke(id, new Date());
      await audit.record({
        actorId: actor.id,
        action: AuditAction.RegistrationTokenRevoked,
        targetType: 'registration_token',
        targetId: id,
        ip: actor.ip,
      });
    },

    // ── Approval queue (§6.12, §13.4 V4-P4a) ──────────────────────────────────
    // Pending `approval`-mode applications. Approve creates the real account (with
    // the applicant's chosen password) and sends a localized decision email;
    // reject drops the application and sends its own decision email. Either way the
    // row is removed so it leaves the queue.
    listRegistrationRequests: (params: AdminListQuery) => registrationRequestRepo.listPage(params),

    async approveRegistrationRequest(id: string, actor: AdminActor): Promise<UserRow> {
      const pending = await registrationRequestRepo.findById(id);
      if (!pending) {
        throw notFound('Registration request not found.', 'REGISTRATION_REQUEST_NOT_FOUND');
      }
      // Re-check uniqueness at approval time — the email/username may have been
      // claimed by an admin-created account (or another approval) since the
      // application was filed.
      if (await userRepo.findByEmail(pending.email)) {
        throw conflict('An account already exists for this email.', 'EMAIL_TAKEN');
      }
      if (await userRepo.findByUsername(pending.username)) {
        throw conflict('That username is already taken.', 'USERNAME_TAKEN');
      }

      // CLAIM the application before anything is created. A decision is
      // one-shot: two operators (or one in two tabs) can otherwise approve and
      // reject the same application, leaving the applicant with a live account
      // AND a rejection letter. The loser of the race finds nothing to consume
      // and is refused here, before an account exists.
      const request = await registrationRequestRepo.claim(id);
      if (!request) throw registrationRequestDecided();

      // Link a Google identity when the application carried one (§13.4 V4-P4b).
      // Whether the account gets a USABLE password is independent of that: it
      // derives from whether a real hash was stored. A Google-assisted
      // application (owner order 2026-07-16) sets a password on the connected
      // form, so its approved account keeps that password AND the linked
      // identity; an older password-less Google application (null hash) still
      // mints a random unusable hash and flags the account password-less.
      const isFederated = request.provider !== null && request.providerSubject !== null;
      const hasUsablePassword = request.passwordHash !== null;
      const passwordHash =
        request.passwordHash ?? (await passwordHasher.hash(randomBytes(24).toString('hex')));
      let user: UserRow;
      try {
        user = await userRepo.create({
          email: request.email,
          username: request.username,
          passwordHash,
          hasUsablePassword,
          role: 'user',
          status: 'active',
          mustChangePassword: false,
          // Carry the language they applied in onto the account (matches the
          // decision-mail locale below).
          locale: request.locale,
        });
      } catch (error) {
        // Two applications for the same address, approved concurrently: both
        // pass the pre-check above and the loser dies on the users uniqueness
        // index. That is a conflict the operator can act on, not a 500.
        if (!isUniqueViolation(error)) throw error;
        throw (await userRepo.findByEmail(request.email))
          ? conflict('An account already exists for this email.', 'EMAIL_TAKEN')
          : conflict('That username is already taken.', 'USERNAME_TAKEN');
      }
      if (isFederated) {
        await identityRepo.create({
          userId: user.id,
          provider: request.provider!,
          subject: request.providerSubject!,
          email: user.email,
          emailVerified: request.providerEmailVerified,
        });
        await audit.record({
          actorId: actor.id,
          action: AuditAction.ExternalIdentityLinked,
          targetType: 'user',
          targetId: user.id,
          ip: actor.ip,
          meta: { provider: request.provider!, via: 'approval' },
        });
      }
      await portfolioRepo.createDefault(user.id);
      // Approval completes a self-serve registration — apply the same account
      // defaults (§13.4 V4-P0d) a direct signup gets, to this new account only.
      await applyAccountDefaultsAtRegistration(
        { appSettings, userRepo, notificationRepo },
        user.id,
      );

      await audit.record({
        actorId: actor.id,
        action: AuditAction.RegistrationRequestApproved,
        targetType: 'user',
        targetId: user.id,
        ip: actor.ip,
        meta: { requestId: id },
      });

      // Best-effort, post-commit: the account exists regardless of mail state.
      await email.sendRegistrationApproved({
        to: user.email,
        userId: user.id,
        username: user.username,
        locale: request.locale,
        audit: { actorId: actor.id, targetType: 'user', targetId: user.id, ip: actor.ip },
      });
      return user;
    },

    async rejectRegistrationRequest(id: string, actor: AdminActor): Promise<void> {
      if (!(await registrationRequestRepo.findById(id))) {
        throw notFound('Registration request not found.', 'REGISTRATION_REQUEST_NOT_FOUND');
      }
      // Same one-shot claim as approve: the rejection mail is only ever sent by
      // the caller that actually consumed the application, so a second reject —
      // or a reject racing an approve — cannot mail the applicant twice or write
      // to someone whose account another operator just created.
      const request = await registrationRequestRepo.claim(id);
      if (!request) throw registrationRequestDecided();
      await audit.record({
        actorId: actor.id,
        action: AuditAction.RegistrationRequestRejected,
        targetType: 'registration_request',
        targetId: id,
        ip: actor.ip,
        meta: { email: request.email },
      });
      // No account was ever created — the decision email carries no credential.
      // The audit target is the REQUEST, matching the decision row above: a
      // `user` row pointed at a request id can never surface through
      // `listUserAudit`, and would be claimed by whatever account later takes
      // that id.
      await email.sendRegistrationRejected({
        to: request.email,
        locale: request.locale,
        audit: {
          actorId: actor.id,
          targetType: 'registration_request',
          targetId: id,
          ip: actor.ip,
        },
      });
    },

    async stats(): Promise<{
      userCount: number;
      activeUserCount: number;
      disabledUserCount: number;
      pendingInviteCount: number;
      pendingRegistrationCount: number;
    }> {
      const counts = await userRepo.counts();
      const pendingInviteCount = await inviteRepo.pendingCount();
      // #1406 W1: the Overview attention row needs the approval-queue size, and a
      // count keeps that landing read bounded instead of listing the whole queue.
      const pendingRegistrationCount = await registrationRequestRepo.count();
      return {
        userCount: counts.total,
        activeUserCount: counts.activeRecentLogin,
        disabledUserCount: counts.disabled,
        pendingInviteCount,
        pendingRegistrationCount,
      };
    },

    listAudit: (params: { limit: number; cursor?: string; filters?: AuditListFilters }) =>
      deps.audit.list(params),

    /**
     * One user's audit history (§6.12) — entries whose target is this user.
     * Filters compose with the target, which is applied by the repository and
     * can therefore never be widened by a query key (#1908 §1).
     */
    async listUserAudit(
      userId: string,
      params: { limit: number; cursor?: string; filters?: AuditListFilters },
    ) {
      await loadUser(userId); // 404 for an unknown user, like the other per-user reads.
      return deps.audit.listForTarget({
        targetId: userId,
        limit: params.limit,
        cursor: params.cursor,
        filters: params.filters,
      });
    },

    /**
     * Aggregate authentication signals over a bounded window (#1908 §5).
     *
     * Derived ENTIRELY from audit rows that already exist: no new capture, no
     * new column, no new table. The payload is counts — no account id, no IP,
     * no device label, no geo — and it is a read: nothing here locks, logs out
     * or blocks anything, because those are §6.12 kill-list capabilities.
     *
     * The window is capped at 7 days by the contract's enum; the service turns
     * it into an explicit half-open `[from, to)` so the response can state the
     * exact range it counted rather than leaving the reader to infer it.
     */
    async securitySignals(window: AuditSignalWindow): Promise<AdminSecuritySignalsResponse> {
      const to = new Date();
      const from = new Date(to.getTime() - AUDIT_SIGNAL_WINDOW_MS[window]);
      const [counts, retention] = await Promise.all([
        deps.audit.signals({ from, to }),
        deps.audit.breakGlassTotal(BREAK_GLASS_BANNER_CAP),
      ]);

      const byReason = new Map<LoginFailureReason, number>();
      let loginFailureTotal = 0;
      for (const row of counts.loginFailuresByReason) {
        // An unrecognised reason is BUCKETED as `other`, never echoed: this
        // projection must not become a seam through which whatever a future
        // writer parks in `meta.reason` reaches the console.
        const reason: LoginFailureReason = isLoginFailureReason(row.reason) ? row.reason : 'other';
        byReason.set(reason, (byReason.get(reason) ?? 0) + row.count);
        loginFailureTotal += row.count;
      }

      return {
        window,
        from: from.toISOString(),
        to: to.toISOString(),
        loginFailures: {
          total: loginFailureTotal,
          byReason: LOGIN_FAILURE_REASONS.filter((reason) => byReason.has(reason)).map(
            (reason) => ({ reason, count: byReason.get(reason) ?? 0 }),
          ),
        },
        twoFactorVerifyFail: counts.actionCounts[AuditAction.TwoFactorVerifyFail] ?? 0,
        passkeyLoginFail: counts.actionCounts[AuditAction.PasskeyLoginFail] ?? 0,
        pinVerifyFail: counts.actionCounts[AuditAction.PinVerifyFail] ?? 0,
        reauthFail: counts.actionCounts[AuditAction.AuthReauthFail] ?? 0,
        apiKeyScopeDenied: counts.actionCounts[AuditAction.ApiKeyScopeDenied] ?? 0,
        adminLogins: counts.actionCounts[AuditAction.AdminLogin] ?? 0,
        adminActors: counts.distinctAdminActors,
        breakGlass: counts.breakGlass,
        breakGlassRetentionTotal: retention.count,
        breakGlassRetentionCapped: retention.capped,
      };
    },

    /** Global email send log, newest first (PROJECTPLAN.md §6.10, §6.12). */
    listEmails: (params: { limit: number; cursor?: string }): Promise<EmailLogPage> =>
      emailLog.listGlobal(params.limit, params.cursor),

    /** One user's email send log (PROJECTPLAN.md §6.10, §6.12). */
    async listUserEmails(
      userId: string,
      params: { limit: number; cursor?: string },
    ): Promise<EmailLogPage> {
      await loadUser(userId); // 404 for an unknown user, like the other per-user reads.
      return emailLog.listForUser(userId, params.limit, params.cursor);
    },

    /** Whether the email channel is configured + wired (PROJECTPLAN.md §6.11). */
    emailStatus(): { enabled: boolean } {
      return { enabled: email.enabled };
    },

    /** Current global app settings, defaults filled in (PROJECTPLAN.md §6.12). */
    getSettings: (): Promise<AppSettings> => appSettings.get(),

    /**
     * Persist a global-settings change and audit it (PROJECTPLAN.md §6.12, §8).
     * The settings service rejects any non-`closed` registration mode in V1;
     * every accepted change is recorded with the actor and what changed.
     */
    async updateSettings(input: UpdateAppSettingsRequest, actor: AdminActor): Promise<AppSettings> {
      // Read the prior state BEFORE the write, so the row can carry what
      // actually changed (#1908 §4). The old `meta: { changed: input }` recorded
      // the submitted body and nothing else: an auditor could see that the
      // registration mode is now `open`, never that it had been `closed`.
      const previous = await appSettings.get();
      const settings = await appSettings.update(input, actor.id);
      await audit.record({
        actorId: actor.id,
        action: AuditAction.SettingsUpdated,
        targetType: 'app_settings',
        targetId: null,
        ip: actor.ip,
        meta: settingsDiff(previous, settings, input),
      });
      return settings;
    },

    /** Current admin session policy, env fallback filled in (§13.5 V5-P13c). */
    getSessionPolicy: (): Promise<AdminSessionPolicy> => appSettings.getAdminSessionPolicy(),

    /**
     * Persist the admin session lifetime and audit it (§13.5 V5-P13c). The
     * settings service clamps the value to the 6–24 h window; the change applies
     * to session reads on the next request with no redeploy.
     */
    async updateSessionPolicy(
      input: UpdateAdminSessionPolicyRequest,
      actor: AdminActor,
    ): Promise<AdminSessionPolicy> {
      const previous = await appSettings.getAdminSessionPolicy();
      const policy = await appSettings.setAdminSessionLifetimeHours(
        input.sessionLifetimeHours,
        actor.id,
      );
      await audit.record({
        actorId: actor.id,
        action: AuditAction.AdminSessionPolicyUpdated,
        targetType: 'app_settings',
        targetId: null,
        ip: actor.ip,
        // Before/after over the one field this route owns (#1908 §4): shortening
        // every admin session to six hours and lengthening it to twenty-four
        // used to record the same shape.
        meta: auditFieldDiff(
          { sessionLifetimeHours: previous.sessionLifetimeHours },
          { sessionLifetimeHours: policy.sessionLifetimeHours },
        ) ?? { before: {}, after: {} },
      });
      return policy;
    },

    /** Current new-account defaults, lean fallbacks filled in (§13.4 V4-P0d). */
    async getAccountDefaults(): Promise<AccountDefaultsResponse> {
      const defaults = await appSettings.getAccountDefaults();
      const channelsConfigurable = channelsConfigurableFromConfig();
      return {
        ...defaults,
        // V5-P0 kill-switch (#1795): the editor hides a deactivated channel's
        // column, so the response must not carry values for it either — the UI
        // round-trips what it reads, and reading `true` for a dead channel is
        // how a hidden column silently re-seeds it on the next save.
        notificationMatrix: maskMatrix(defaults.notificationMatrix, channelsConfigurable),
        channelsConfigurable,
      };
    },

    /**
     * Persist a new-account-defaults change and audit it (§13.4 V4-P0d). The change
     * applies to the NEXT registration only — never to any existing account.
     */
    async updateAccountDefaults(
      input: UpdateAccountDefaultsRequest,
      actor: AdminActor,
    ): Promise<AccountDefaultsResponse> {
      const channelsConfigurable = channelsConfigurableFromConfig();
      let effective = input;
      if (input.notificationMatrix) {
        // V5-P0 kill-switch (#1795). Turning a deactivated channel ON is
        // refused by name — seeding every new account with a default for a
        // channel this build refuses to expose is an operator mistake, not a
        // preference. An OFF cell is accepted (that is what the hidden column
        // round-trips), but the STORED cell is kept regardless, so the admin's
        // pre-deactivation defaults come back with the env flip.
        const requested = deactivatedChannelsRequested(
          input.notificationMatrix,
          channelsConfigurable,
        );
        if (requested.length > 0) {
          throw badRequest(
            `This deployment does not offer the ${requested.join(' and ')} notification ` +
              `channel${requested.length > 1 ? 's' : ''}, so no default can be set for ` +
              `${requested.length > 1 ? 'them' : 'it'}.`,
            'CHANNEL_DEACTIVATED',
          );
        }
        const stored = await appSettings.getAccountDefaults();
        effective = {
          ...input,
          notificationMatrix: preserveDeactivatedCells(
            input.notificationMatrix,
            stored.notificationMatrix,
            channelsConfigurable,
          ),
        };
      }
      const previousDefaults = await appSettings.getAccountDefaults();
      const defaults = await appSettings.updateAccountDefaults(effective, actor.id);
      await audit.record({
        actorId: actor.id,
        action: AuditAction.AccountDefaultsUpdated,
        targetType: 'app_settings',
        targetId: null,
        ip: actor.ip,
        // The EFFECTIVE change, not the request: what was actually persisted is
        // what an auditor needs to see — now as before/after over the keys the
        // request addressed (#1908 §4), so a flipped default is legible as a
        // move rather than as a restatement of the whole panel.
        meta: settingsDiff(previousDefaults, defaults, effective),
      });
      return {
        ...defaults,
        notificationMatrix: maskMatrix(defaults.notificationMatrix, channelsConfigurable),
        channelsConfigurable,
      };
    },

    /**
     * Admin diagnostic (PROJECTPLAN.md §6.12): send a test email to confirm SMTP
     * works. Defaults to the admin's own address. The attempt is audited (status
     * only — never credentials); a disabled channel returns `skipped`.
     */
    async sendTestEmail(
      to: string | undefined,
      actor: AdminActor,
    ): Promise<EmailSendResult & { to: string }> {
      const adminUser = await loadUser(actor.id);
      const recipient = (to ?? adminUser.email).trim();
      const result = await email.sendTest({
        to: recipient,
        audit: { actorId: actor.id, targetType: 'user', targetId: actor.id, ip: actor.ip },
      });
      await audit.record({
        actorId: actor.id,
        action: AuditAction.EmailTestSent,
        targetType: 'user',
        targetId: actor.id,
        ip: actor.ip,
        meta:
          result.status === 'failed'
            ? { status: result.status, code: result.code }
            : { status: result.status },
      });
      return { ...result, to: recipient };
    },
  };
}

export type AdminService = ReturnType<typeof createAdminService>;
