import {
  ADMIN_SESSION_LIFETIME_MAX_HOURS,
  ADMIN_SESSION_LIFETIME_MIN_HOURS,
  NOTIFICATION_TYPES,
  notificationChannelDefaultEnabled,
  notificationTypeRoutingSchema,
  portfolioVisibilitySchema,
  registrationModeSchema,
  type AccountDefaults,
  type NotificationMatrix,
  type PortfolioVisibility,
  type RegistrationMode,
  type UpdateAccountDefaultsRequest,
  type UpdateAppSettingsRequest,
} from '@bettertrack/contracts';

import type { AppSettingsRepository } from '../../data/repositories/appSettingsRepository';
import { forbidden } from '../../errors';

/**
 * Global app settings (PROJECTPLAN.md §4, §5.5, §6.12, §13.4 V4-P4a). Typed
 * read/write over the keyed `app_settings` store, plus the registration-mode
 * enforcement guard the public register route reads.
 *
 * All four registration modes are live (V4-P4a): the stored mode is the single
 * source of truth for how (and whether) self-serve registration works, and the
 * admin may switch it at runtime with no restart. {@link getRegistrationMode}
 * feeds the enforcement path, {@link assertSelfRegistrationAllowed} rejects the
 * `closed` mode, and {@link update} persists any valid mode.
 */

/** Keyed-store keys (§5.5). One row per setting; the value is jsonb. */
export const REGISTRATION_MODE_KEY = 'registration_mode';
export const BETA_MODE_KEY = 'beta_mode';

/** Admin session absolute lifetime, in hours (§13.5 V5-P13c). */
export const ADMIN_SESSION_LIFETIME_HOURS_KEY = 'admin_session_lifetime_hours';

/**
 * Local-AI provider config (§13.5 V5-P12, §16 2026-07-22 — LOCAL OLLAMA ONLY).
 * One row each; the value is the plain endpoint URL / model name / daily-cap
 * number. NO secret ever rides these keys — the endpoint is a URL, not a token.
 * A stored value overrides the env default; clearing an override (null) reverts
 * to the env default. Read at request time so an admin switch needs no redeploy.
 */
export const AI_OLLAMA_ENDPOINT_KEY = 'ai_ollama_endpoint';
export const AI_OLLAMA_MODEL_KEY = 'ai_ollama_model';
export const AI_DAILY_CAP_KEY = 'ai_daily_cap';

/** Account-defaults keys (§13.4 V4-P0d) — one row each; applied at registration. */
export const ACCOUNT_DEFAULT_CHAT_ENABLED_KEY = 'account_default_chat_enabled';
export const ACCOUNT_DEFAULT_PORTFOLIO_VISIBILITY_KEY = 'account_default_portfolio_visibility';
export const ACCOUNT_DEFAULT_DEVELOPER_STATUS_KEY = 'account_default_developer_status';
export const ACCOUNT_DEFAULT_BETA_PROGRAM_KEY = 'account_default_beta_program';
export const ACCOUNT_DEFAULT_NOTIFICATION_MATRIX_KEY = 'account_default_notification_matrix';

/** Defaults applied when a key has no row yet (§6.12). */
export const DEFAULT_REGISTRATION_MODE: RegistrationMode = 'closed';
export const DEFAULT_BETA_MODE = false;

/** Account-defaults fallbacks (§13.4 V4-P0d): chat on, portfolios private, dev off. */
export const DEFAULT_ACCOUNT_CHAT_ENABLED = true;
export const DEFAULT_ACCOUNT_PORTFOLIO_VISIBILITY: PortfolioVisibility = 'private';
export const DEFAULT_ACCOUNT_DEVELOPER_STATUS = false;
export const DEFAULT_ACCOUNT_BETA_PROGRAM = false;

/**
 * The lean notification matrix a fresh account resolves to with NO stored
 * overrides (V4-P0c): the account-defaults panel is pre-seeded with exactly this,
 * so an unchanged panel writes no overrides at registration. Built from the ONE
 * source of truth ({@link notificationChannelDefaultEnabled}) so web, the
 * dispatcher and this default can never drift.
 */
export function leanDefaultNotificationMatrix(): NotificationMatrix {
  return Object.fromEntries(
    NOTIFICATION_TYPES.map((type) => [
      type,
      {
        inapp: notificationChannelDefaultEnabled('inapp', type),
        email: notificationChannelDefaultEnabled('email', type),
        telegram: notificationChannelDefaultEnabled('telegram', type),
        discord: notificationChannelDefaultEnabled('discord', type),
        push: notificationChannelDefaultEnabled('push', type),
        webpush: notificationChannelDefaultEnabled('webpush', type),
      },
    ]),
  ) as NotificationMatrix;
}

/**
 * Fold any recognized, valid stored rows over the current catalog defaults.
 * Notification types are additive, so a matrix persisted by an older release
 * is a valid partial override rather than corruption: new rows receive today's
 * defaults while every existing owner choice survives the catalog expansion.
 */
function resolveStoredNotificationMatrix(value: unknown): NotificationMatrix {
  const resolved = leanDefaultNotificationMatrix();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return resolved;

  const stored = value as Record<string, unknown>;
  for (const type of NOTIFICATION_TYPES) {
    const row = notificationTypeRoutingSchema.safeParse(stored[type]);
    if (row.success) resolved[type] = row.data;
  }
  return resolved;
}

/**
 * Which registration modes permit self-serve account creation. `closed` is
 * absent, so the guard rejects it; the other three each drive their own
 * concrete flow in the auth service (§13.4 V4-P4a).
 */
const SELF_REGISTRATION_MODES: ReadonlySet<RegistrationMode> = new Set<RegistrationMode>([
  'invite_token',
  'approval',
  'open',
]);

/** The resolved global settings, with defaults filled in and metadata. */
export interface AppSettings {
  registrationMode: RegistrationMode;
  betaMode: boolean;
  /** Most-recent `updated_at` across all stored keys; null when none are set. */
  updatedAt: Date | null;
  /** `updated_by` of the most-recently-written key; null when none are set. */
  updatedBy: string | null;
}

export interface AppSettingsServiceDeps {
  repo: AppSettingsRepository;
  /**
   * Env fallback for the admin session lifetime, in hours (§13.5 V5-P13c). Used
   * when no runtime override is stored; itself clamped to the 6–24 h window on
   * read, so a bad env value can never widen the window.
   */
  adminSessionLifetimeDefaultHours: number;
  /**
   * Env fallbacks for the local-AI provider (§13.5 V5-P12). Used when no runtime
   * override is stored. `endpoint`/`model` are undefined when the owner set no
   * env default — the AI layer then stays disabled until an admin configures it.
   * Optional (defaults to {@link DEFAULT_AI_DAILY_CAP}, no endpoint/model) so a
   * caller that never touches AI need not wire it.
   */
  aiDefaults?: {
    endpoint?: string;
    model?: string;
    dailyCap: number;
  };
}

/** Fallback per-user daily AI cap when no env default is wired (mirrors env's 20). */
export const DEFAULT_AI_DAILY_CAP = 20;

/**
 * The resolved local-AI provider config (§13.5 V5-P12). Effective values fold a
 * stored admin override over the env default; `configured` is the single gate
 * the capability endpoint + registry key off (endpoint AND model both resolve).
 */
export interface AiSettings {
  /** Effective Ollama base URL (stored override else env default); null when neither. */
  endpoint: string | null;
  /** Effective model name; null when neither a stored override nor an env default. */
  model: string | null;
  /** Effective per-user daily completion cap. */
  dailyCap: number;
  /** True iff BOTH an endpoint and a model resolve — the feature can run. */
  configured: boolean;
  /** Most-recent `updated_at` across the three AI keys; null while all at defaults. */
  updatedAt: Date | null;
  /** `updated_by` of the most-recently-written AI key; null when none are set. */
  updatedBy: string | null;
}

/** A partial AI-config write; a null endpoint/model clears that override. */
export interface UpdateAiSettingsInput {
  endpoint?: string | null;
  model?: string | null;
  dailyCap?: number;
}

/** The resolved admin session policy, with the stored value (or env fallback). */
export interface AdminSessionPolicy {
  /** Absolute session lifetime in hours, clamped to the 6–24 h window. */
  sessionLifetimeHours: number;
  /** When the lifetime was last written; null while it sits at the env default. */
  updatedAt: Date | null;
  /** The admin who last wrote it; null when unset. */
  updatedBy: string | null;
}

/** Clamp any candidate lifetime to the plan's 6–24 h window (whole hours). */
function clampSessionLifetimeHours(value: number): number {
  const rounded = Math.round(value);
  return Math.min(
    ADMIN_SESSION_LIFETIME_MAX_HOURS,
    Math.max(ADMIN_SESSION_LIFETIME_MIN_HOURS, rounded),
  );
}

function parseRegistrationMode(value: unknown): RegistrationMode {
  const parsed = registrationModeSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_REGISTRATION_MODE;
}

export function createAppSettingsService(deps: AppSettingsServiceDeps) {
  const { repo } = deps;
  const aiDefaults = deps.aiDefaults ?? { dailyCap: DEFAULT_AI_DAILY_CAP };

  async function getRegistrationMode(): Promise<RegistrationMode> {
    const row = await repo.get(REGISTRATION_MODE_KEY);
    return parseRegistrationMode(row?.value);
  }

  async function get(): Promise<AppSettings> {
    const rows = await repo.getAll();
    const byKey = new Map(rows.map((row) => [row.key, row]));

    const registrationRow = byKey.get(REGISTRATION_MODE_KEY);
    const betaRow = byKey.get(BETA_MODE_KEY);

    // Metadata reflects the most-recently-written key across the whole store.
    const latest = rows.reduce<(typeof rows)[number] | null>((acc, row) => {
      if (!acc || row.updatedAt.getTime() > acc.updatedAt.getTime()) return row;
      return acc;
    }, null);

    return {
      registrationMode: parseRegistrationMode(registrationRow?.value),
      betaMode: typeof betaRow?.value === 'boolean' ? betaRow.value : DEFAULT_BETA_MODE,
      updatedAt: latest?.updatedAt ?? null,
      updatedBy: latest?.updatedBy ?? null,
    };
  }

  /**
   * Resolve the account defaults, filling every unset key with its lean fallback
   * (§13.4 V4-P0d). Stored notification rows are merged over today's catalog
   * defaults so additive type releases preserve every valid existing choice.
   */
  async function getAccountDefaults(): Promise<AccountDefaults> {
    const rows = await repo.getAll();
    const byKey = new Map(rows.map((row) => [row.key, row]));

    const chatRow = byKey.get(ACCOUNT_DEFAULT_CHAT_ENABLED_KEY);
    const visibilityParsed = portfolioVisibilitySchema.safeParse(
      byKey.get(ACCOUNT_DEFAULT_PORTFOLIO_VISIBILITY_KEY)?.value,
    );
    const developerRow = byKey.get(ACCOUNT_DEFAULT_DEVELOPER_STATUS_KEY);
    const betaRow = byKey.get(ACCOUNT_DEFAULT_BETA_PROGRAM_KEY);
    const notificationMatrix = resolveStoredNotificationMatrix(
      byKey.get(ACCOUNT_DEFAULT_NOTIFICATION_MATRIX_KEY)?.value,
    );

    return {
      chatEnabled:
        typeof chatRow?.value === 'boolean' ? chatRow.value : DEFAULT_ACCOUNT_CHAT_ENABLED,
      defaultPortfolioVisibility: visibilityParsed.success
        ? visibilityParsed.data
        : DEFAULT_ACCOUNT_PORTFOLIO_VISIBILITY,
      developerStatus:
        typeof developerRow?.value === 'boolean'
          ? developerRow.value
          : DEFAULT_ACCOUNT_DEVELOPER_STATUS,
      betaProgram:
        typeof betaRow?.value === 'boolean' ? betaRow.value : DEFAULT_ACCOUNT_BETA_PROGRAM,
      notificationMatrix,
    };
  }

  /**
   * The admin session policy (§13.5 V5-P13c). Returns the stored runtime
   * override when present (clamped defensively), else the env fallback — so the
   * effective lifetime is always within the 6–24 h window. Read on every admin
   * session resolve, so a write takes effect on the next request with no
   * redeploy.
   */
  async function getAdminSessionPolicy(): Promise<AdminSessionPolicy> {
    const row = await repo.get(ADMIN_SESSION_LIFETIME_HOURS_KEY);
    const stored =
      typeof row?.value === 'number' && Number.isFinite(row.value)
        ? clampSessionLifetimeHours(row.value)
        : null;
    return {
      sessionLifetimeHours:
        stored ?? clampSessionLifetimeHours(deps.adminSessionLifetimeDefaultHours),
      updatedAt: stored === null ? null : (row?.updatedAt ?? null),
      updatedBy: stored === null ? null : (row?.updatedBy ?? null),
    };
  }

  /** Just the effective lifetime in hours — the hot path for session resolve. */
  async function getAdminSessionLifetimeHours(): Promise<number> {
    return (await getAdminSessionPolicy()).sessionLifetimeHours;
  }

  /** A stored jsonb value coerced to a trimmed non-empty string, else null. */
  function storedString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
  }

  /**
   * Resolve the local-AI provider config (§13.5 V5-P12): a stored admin override
   * folded over the env default, per key. Read at request time so an endpoint or
   * model switch takes effect on the very next request with no redeploy. Never
   * throws — a malformed stored value simply falls back to its env default.
   */
  async function getAiSettings(): Promise<AiSettings> {
    const rows = await repo.getAll();
    const byKey = new Map(rows.map((row) => [row.key, row]));

    const endpointRow = byKey.get(AI_OLLAMA_ENDPOINT_KEY);
    const modelRow = byKey.get(AI_OLLAMA_MODEL_KEY);
    const capRow = byKey.get(AI_DAILY_CAP_KEY);

    const endpoint = storedString(endpointRow?.value) ?? aiDefaults.endpoint ?? null;
    const model = storedString(modelRow?.value) ?? aiDefaults.model ?? null;
    const dailyCap =
      typeof capRow?.value === 'number' && Number.isFinite(capRow.value) && capRow.value >= 1
        ? Math.floor(capRow.value)
        : aiDefaults.dailyCap;

    // Metadata reflects the most-recently-written AI key only (not the whole store).
    const aiRows = [endpointRow, modelRow, capRow].filter(
      (row): row is NonNullable<typeof row> => row != null,
    );
    const latest = aiRows.reduce<(typeof aiRows)[number] | null>((acc, row) => {
      if (!acc || row.updatedAt.getTime() > acc.updatedAt.getTime()) return row;
      return acc;
    }, null);

    return {
      endpoint,
      model,
      dailyCap,
      configured: endpoint !== null && model !== null,
      updatedAt: latest?.updatedAt ?? null,
      updatedBy: latest?.updatedBy ?? null,
    };
  }

  return {
    get,
    getRegistrationMode,
    getAccountDefaults,
    getAdminSessionPolicy,
    getAdminSessionLifetimeHours,
    getAiSettings,

    /**
     * Persist the admin session lifetime (§13.5 V5-P13c). The value is clamped to
     * the 6–24 h window before storing; the change applies to session reads on the
     * next request with no redeploy. Returns the full resolved policy.
     */
    async setAdminSessionLifetimeHours(
      hours: number,
      updatedBy: string | null,
    ): Promise<AdminSessionPolicy> {
      await repo.upsert(
        ADMIN_SESSION_LIFETIME_HOURS_KEY,
        clampSessionLifetimeHours(hours),
        updatedBy,
      );
      return getAdminSessionPolicy();
    },

    /**
     * Persist a partial account-defaults change (§13.4 V4-P0d). Only the supplied
     * keys are written; the change takes effect for the NEXT registration only and
     * never touches an existing account. Returns the full resolved defaults.
     */
    async updateAccountDefaults(
      input: UpdateAccountDefaultsRequest,
      updatedBy: string | null,
    ): Promise<AccountDefaults> {
      if (input.chatEnabled !== undefined) {
        await repo.upsert(ACCOUNT_DEFAULT_CHAT_ENABLED_KEY, input.chatEnabled, updatedBy);
      }
      if (input.defaultPortfolioVisibility !== undefined) {
        await repo.upsert(
          ACCOUNT_DEFAULT_PORTFOLIO_VISIBILITY_KEY,
          input.defaultPortfolioVisibility,
          updatedBy,
        );
      }
      if (input.developerStatus !== undefined) {
        await repo.upsert(ACCOUNT_DEFAULT_DEVELOPER_STATUS_KEY, input.developerStatus, updatedBy);
      }
      if (input.betaProgram !== undefined) {
        await repo.upsert(ACCOUNT_DEFAULT_BETA_PROGRAM_KEY, input.betaProgram, updatedBy);
      }
      if (input.notificationMatrix !== undefined) {
        await repo.upsert(
          ACCOUNT_DEFAULT_NOTIFICATION_MATRIX_KEY,
          input.notificationMatrix,
          updatedBy,
        );
      }
      return getAccountDefaults();
    },

    /**
     * Persist a partial AI-config change (§13.5 V5-P12). Only the supplied keys
     * are written. A null endpoint/model is stored as an empty string, which
     * {@link getAiSettings} reads as "unset" and falls back to the env default —
     * so an admin can revert to the owner's env default. Switching endpoint/model
     * takes effect on the next request (the registry resolves config live).
     */
    async updateAiSettings(
      input: UpdateAiSettingsInput,
      updatedBy: string | null,
    ): Promise<AiSettings> {
      if (input.endpoint !== undefined) {
        await repo.upsert(AI_OLLAMA_ENDPOINT_KEY, input.endpoint ?? '', updatedBy);
      }
      if (input.model !== undefined) {
        await repo.upsert(AI_OLLAMA_MODEL_KEY, input.model ?? '', updatedBy);
      }
      if (input.dailyCap !== undefined) {
        await repo.upsert(AI_DAILY_CAP_KEY, Math.floor(input.dailyCap), updatedBy);
      }
      return getAiSettings();
    },

    /**
     * Reject with 403 `REGISTRATION_CLOSED` unless the stored mode permits
     * self-serve registration. The concrete per-mode flow (open / invite-token /
     * approval) is decided by the auth service once this passes (§13.4 V4-P4a).
     */
    async assertSelfRegistrationAllowed(): Promise<void> {
      const mode = await getRegistrationMode();
      if (!SELF_REGISTRATION_MODES.has(mode)) {
        throw forbidden('Self-serve registration is disabled.', 'REGISTRATION_CLOSED');
      }
    },

    /**
     * Persist a partial settings change (§6.12). Any of the four registration
     * modes is accepted as of V4-P4a — the enforcement layer honours each one, so
     * switching the mode takes effect immediately with no restart.
     */
    async update(input: UpdateAppSettingsRequest, updatedBy: string | null): Promise<AppSettings> {
      if (input.registrationMode !== undefined) {
        await repo.upsert(REGISTRATION_MODE_KEY, input.registrationMode, updatedBy);
      }
      if (input.betaMode !== undefined) {
        await repo.upsert(BETA_MODE_KEY, input.betaMode, updatedBy);
      }
      return get();
    },
  };
}

export type AppSettingsService = ReturnType<typeof createAppSettingsService>;
