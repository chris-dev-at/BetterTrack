import { z } from 'zod';

import { API_KEY_SCOPES, apiKeyScopeSchema, type ApiKeyScope } from './apiKeys';

/**
 * OAuth 2.0 provider — "API access as a product" part 2 (PROJECTPLAN.md §6.13,
 * §14, V2-P12). A pragmatic authorization-code + PKCE slice built on the #302
 * personal-API-key infrastructure: the SAME coarse scope taxonomy
 * ({@link API_KEY_SCOPES}), the SAME bearer middleware, the SAME per-token
 * rate-limit + audit patterns. Third-party apps get delegated, scoped, revocable
 * access without ever seeing the user's credentials or a personal key.
 *
 * Out of scope for this slice (per the issue): client-credentials / implicit
 * grants, ID tokens / OIDC, outbound webhooks, an app marketplace.
 */

// ── Token prefixes ──────────────────────────────────────────────────────────
// Recognizable + greppable in logs/leak scans; each namespace disjoint from the
// personal-key `btk_` prefix so the bearer middleware can route by prefix.
/** OAuth client identifier (public, non-secret). */
export const OAUTH_CLIENT_ID_PREFIX = 'btc_';
/** OAuth client secret (confidential clients only; shown once, hash stored). */
export const OAUTH_CLIENT_SECRET_PREFIX = 'bts_';
/** OAuth access token (bearer; rides the #302 scope enforcement rail). */
export const OAUTH_ACCESS_TOKEN_PREFIX = 'bto_';
/** OAuth refresh token (rotating, revocable). */
export const OAUTH_REFRESH_TOKEN_PREFIX = 'btr_';

/** Access-token lifetime (seconds) — short-lived; refresh to renew. */
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 3600;
/**
 * Refresh-token idle lifetime (seconds) for THIRD-PARTY clients — 30 days,
 * sliding: every rotation mints a fresh token with a fresh 30-day expiry.
 * Official first-party clients use {@link OAUTH_FIRST_PARTY_REFRESH_TOKEN_TTL_SECONDS};
 * pick between the two with {@link oauthRefreshTokenTtlSeconds}.
 */
export const OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
/**
 * Refresh-token idle lifetime (seconds) for OFFICIAL FIRST-PARTY clients (the
 * seeded `is_first_party` apps) — 90 days, sliding: every rotation (and the
 * code exchange) mints a fresh token with a fresh 90-day expiry, so an install
 * that refreshes at least once every 90 days never reaches it. §16 2026-10-29
 * (Chief ruling under the owner's indefinite-persistence directive).
 */
export const OAUTH_FIRST_PARTY_REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 3600;
/**
 * Refresh-rotation grace window (seconds). For this long after a refresh token
 * is rotated, re-presenting it (a lost HTTP answer, or the losing side of two
 * concurrent refreshes) returns the IDENTICAL successor pair it was rotated
 * into — `expires_in` and `scope` recomputed — provided that successor has not itself
 * been rotated yet. Reuse past the window, or of any older token in the chain,
 * is still treated as theft and revokes that install's token family (the grant
 * and its other installs stay signed in, §16 2026-10-29). For a third-party
 * client the re-servable pair is never SERVED past this window; an official
 * first-party client gets the unused-successor extension
 * {@link OAUTH_FIRST_PARTY_REFRESH_REPLAY_MAX_SECONDS}, and every bound below
 * then reads "past its window". At rest it is encrypted and is nulled when the
 * successor rotates, on any read past the window, after the next successful
 * rotation anywhere on the instance, and by the daily retention sweep — so on
 * an instance with no refresh traffic at all it can stay (unservable) until
 * that daily sweep.
 */
export const OAUTH_REFRESH_TOKEN_GRACE_SECONDS = 60;
/**
 * First-party UNUSED-successor re-serve cap (seconds) — 24 hours. For an
 * official first-party client, past the strict
 * {@link OAUTH_REFRESH_TOKEN_GRACE_SECONDS} window and up to this long after a
 * refresh token was rotated, re-presenting it still returns the IDENTICAL
 * successor pair — but only while that pair has NEVER BEEN USED: the successor
 * refresh token is unconsumed AND the successor access token has never
 * authenticated a request. A used successor, a grandparent token, or a replay
 * past this cap is theft detection (that install's token family is revoked; a
 * legacy pre-family token revokes its grant). The sealed pair of a
 * first-party row is kept at rest for this long instead of 60 s. Because the
 * access token lives only {@link OAUTH_ACCESS_TOKEN_TTL_SECONDS}, a re-serve
 * more than an hour after the rotation carries an already-expired access token
 * (`expires_in: 0`) next to a live refresh token, which the client then
 * rotates normally. Third-party clients never get this extension.
 */
export const OAUTH_FIRST_PARTY_REFRESH_REPLAY_MAX_SECONDS = 24 * 3600;

/** The refresh-token idle lifetime (seconds) a client's rotations slide to. */
export function oauthRefreshTokenTtlSeconds(firstParty: boolean): number {
  return firstParty ? OAUTH_FIRST_PARTY_REFRESH_TOKEN_TTL_SECONDS : OAUTH_REFRESH_TOKEN_TTL_SECONDS;
}

/**
 * How long (seconds) after its rotation a consumed refresh token's sealed
 * successor pair may still be re-served — and so how long it is kept at rest.
 * The strict window for everyone; the 24 h unused-successor cap for official
 * first-party clients (which additionally requires the pair to be unused past
 * the strict window — that check lives in the token service).
 */
export function oauthRefreshReplayWindowSeconds(firstParty: boolean): number {
  return firstParty
    ? OAUTH_FIRST_PARTY_REFRESH_REPLAY_MAX_SECONDS
    : OAUTH_REFRESH_TOKEN_GRACE_SECONDS;
}
/** Authorization-code lifetime (seconds) — very short, single-use. */
export const OAUTH_AUTH_CODE_TTL_SECONDS = 60;

/**
 * Human-readable scope descriptions rendered on the consent screen in plain
 * language (the issue's "listing the requested scopes in plain language").
 * Keyed by the shared #302 scope taxonomy.
 */
export const OAUTH_SCOPE_LABELS: Record<ApiKeyScope, string> = {
  'portfolio:read':
    'View your portfolios, holdings, transactions, cash balances and the dividend, earnings and news feeds derived from them',
  // #1860 — `/settings/taxes` resolves to this scope pair, so the write half
  // also switches the account's tax regime. Named here because the consent
  // screen is the only place the user is told what they are authorizing.
  'portfolio:write':
    "Create and edit portfolios, transactions, custom assets and cash, and change the account's tax regime for every future sell and dividend",
  'workboard:read': 'View your watchlist, conglomerates and backtests',
  'workboard:write': 'Create and edit your watchlist and conglomerates',
  'market:read': 'Search assets and read market data',
  'social:read': 'See your friends and the items shared with you',
  // #361 additions — plain-language consent copy for the new platform scopes.
  'social:write': 'Send and respond to friend requests and manage your friends',
  'notifications:read': 'View your notifications',
  'notifications:write': 'Mark your notifications as read and change your notification settings',
  'chat:read': 'Read your messages',
  'chat:write': 'Send messages on your behalf',
  // #1860 — the scope also carries the §15 vault control plane, existing-passkey
  // management and first-party grant revocation, all of them destructive and a
  // vault deletion irreversibly so (§6.16: seed phrase only, no escrow).
  // And, through the `/account` module row, the full data export
  // and account deletion. First-party-only for OAuth apps (see below).
  'account:security':
    "Manage your account security: sign-in sessions, two-factor, password change, app PIN, passkeys and connected apps — including deleting a passkey, revoking another app's access, moving portfolios in and out of a vault, permanently deleting a vault, exporting all your data, storing and deleting your tracked phone notifications and permanently deleting your account",
  // #405 — plain-language consent copy for the price-alerts scopes.
  'alerts:read': 'View your price alerts',
  'alerts:write': 'Create, edit, re-arm and delete your price alerts',
  // #1041 — plain-language consent copy for the cash-classification scopes.
  'cash:read': 'View your cash tags, budgets, rules, summaries and trends',
  'cash:write': 'Create and edit your cash tags, budgets and rules',
  // #1042 participation PLUS chain administration: the owner-approved board-#67
  // widening (§16 2026-08-07) supersedes the participation-only rule of §16
  // 2026-08-04, so `mirrorchain:write` reaches create/rename, member management,
  // ownership transfer and chain deletion. Unlisted `/mirrorchain` routes stay
  // default-closed (#1860 corrected the copy this comment used to understate).
  'mirrorchain:read': 'View your group portfolios, members, activity and invitations',
  'mirrorchain:write':
    'Join or leave group portfolios and administer them: create and rename a group, invite, promote and remove members, transfer ownership and delete a group portfolio',
  // #1043 — one inherently read-write scope; transitions remain browser-session-only.
  'vault:sync': 'Synchronize your client-encrypted vault across your devices',
  // #1315/#1338 — authenticated feedback capture plus caller-owned status history.
  'feedback:write': 'Send feedback, feature requests and bug reports on your behalf',
  'feedback:read': 'View your feedback submissions and their status',
};

// ── First-party-only scopes ─────────────────────────────────────────────────
/**
 * Scopes only an official FIRST-party OAuth app (admin-registered, e.g.
 * BetterTrackMobile) can hold. `account:security` reaches every sign-in factor,
 * the full data export and account deletion; `vault:sync` reaches the
 * client-encrypted vault. A user-registered (third-party) app can neither
 * register for nor be granted either: the registration schema below refuses
 * them, and the API clamps every third-party app's ceiling to exclude them at
 * authorize, token and request time, so an app row stored before this rule
 * simply stops conferring them (no data migration).
 *
 * Personal API keys are deliberately not covered: whether they keep this reach
 * is an open owner decision, so their behaviour is unchanged.
 */
export const OAUTH_FIRST_PARTY_ONLY_SCOPES = [
  'account:security',
  'vault:sync',
] as const satisfies readonly ApiKeyScope[];
export type OAuthFirstPartyOnlyScope = (typeof OAUTH_FIRST_PARTY_ONLY_SCOPES)[number];

const OAUTH_FIRST_PARTY_ONLY_SCOPE_SET: ReadonlySet<string> = new Set(
  OAUTH_FIRST_PARTY_ONLY_SCOPES,
);

/** Whether `scope` is one only an official first-party OAuth app may hold. */
export function isOAuthFirstPartyOnlyScope(scope: string): scope is OAuthFirstPartyOnlyScope {
  return OAUTH_FIRST_PARTY_ONLY_SCOPE_SET.has(scope);
}

/** A THIRD-party app's ceiling: `scopes` minus every first-party-only scope, order kept. */
export function withoutOAuthFirstPartyOnlyScopes<T extends string>(scopes: readonly T[]): T[] {
  return scopes.filter((scope) => !isOAuthFirstPartyOnlyScope(scope));
}

// ── Consent-copy truthfulness census (#1860) ────────────────────────────────
/** One bearer route template (method + `{param}` path) named by a claim. */
export interface OAuthScopeCapabilityRoute {
  readonly method: string;
  readonly path: string;
}

/**
 * One capability a scope really opens that its module name does not imply —
 * typically destructive or irreversible — bound to the exact bearer routes that
 * grant it and to the phrase the consent copy must contain for it.
 */
export interface OAuthScopeCapabilityClaim {
  /** Stable id; also the key the web bundle guard uses for the German phrase. */
  readonly id: string;
  readonly scope: ApiKeyScope;
  /** The bearer route templates that grant this capability. */
  readonly routes: readonly OAuthScopeCapabilityRoute[];
  /** Substring {@link OAUTH_SCOPE_LABELS} for {@link scope} must contain. */
  readonly enPhrase: string;
  /** Why this capability needs naming — the decision, in one line. */
  readonly reason: string;
}

/**
 * The link between what a scope GRANTS and what the consent screen SAYS.
 *
 * Three scopes drifted because a later owner-approved widening grew a bearer
 * allowlist and left the copy behind (#1860), and nothing tied the two together:
 * the picker test compared the label to itself. This table closes that loop from
 * both sides —
 *  - `apps/api` walks the REAL bearer allowlists against it, so a destructive
 *    route added to an allowlist that no claim names fails CI;
 *  - `apps/web` walks the EN + DE bundles against it, so a named capability
 *    cannot go missing from either locale's copy.
 *
 * It is documentation plus a gate, never a second enforcement point: the
 * middleware's allowlists remain the only thing that decides access.
 */
export const OAUTH_SCOPE_CAPABILITY_CLAIMS = [
  {
    id: 'mirrorchain.delete-chain',
    scope: 'mirrorchain:write',
    routes: [{ method: 'DELETE', path: '/mirrorchain/chains/{chainId}' }],
    enPhrase: 'delete a group portfolio',
    reason: 'Dissolving a chain destroys the shared portfolio for every member (board #67).',
  },
  {
    id: 'mirrorchain.transfer-ownership',
    scope: 'mirrorchain:write',
    routes: [{ method: 'POST', path: '/mirrorchain/chains/{chainId}/transfer' }],
    enPhrase: 'transfer ownership',
    reason: 'The single transferable OWNER has final say; handing it away is irreversible here.',
  },
  {
    id: 'mirrorchain.manage-members',
    scope: 'mirrorchain:write',
    routes: [
      { method: 'POST', path: '/mirrorchain/chains/{chainId}/invites' },
      { method: 'PATCH', path: '/mirrorchain/chains/{chainId}/members/{userId}/role' },
      { method: 'DELETE', path: '/mirrorchain/chains/{chainId}/members/{userId}' },
    ],
    enPhrase: 'invite, promote and remove members',
    reason: 'Membership and manage rights are chain administration, not participation.',
  },
  {
    id: 'account-security.delete-vault',
    scope: 'account:security',
    routes: [{ method: 'DELETE', path: '/vaults/{vaultId}' }],
    enPhrase: 'permanently deleting a vault',
    reason: 'A vault opens by seed phrase with no escrow (§6.16) — deletion is unrecoverable.',
  },
  {
    id: 'account-security.portfolio-vault-move',
    scope: 'account:security',
    routes: [
      { method: 'POST', path: '/portfolios/{portfolioId}/vault/move-in' },
      { method: 'POST', path: '/portfolios/{portfolioId}/vault/move-out/challenge' },
      { method: 'POST', path: '/portfolios/{portfolioId}/vault/move-out' },
    ],
    enPhrase: 'moving portfolios in and out of a vault',
    reason: 'The §15 transitions move a whole portfolio between server rows and ciphertext.',
  },
  {
    id: 'account-security.delete-passkey',
    scope: 'account:security',
    routes: [{ method: 'DELETE', path: '/auth/passkeys/{id}' }],
    enPhrase: 'deleting a passkey',
    reason: 'Removing a sign-in credential can lock the owner out of their own account.',
  },
  {
    id: 'account-security.revoke-grant',
    scope: 'account:security',
    routes: [{ method: 'DELETE', path: '/settings/oauth-grants/{id}' }],
    enPhrase: "revoking another app's access",
    reason: "A first-party grant can kill a sibling app's tokens immediately.",
  },
  {
    id: 'account-security.export-data',
    scope: 'account:security',
    routes: [
      { method: 'POST', path: '/account/export' },
      { method: 'POST', path: '/account/export/download' },
    ],
    enPhrase: 'exporting all your data',
    reason: 'The export archive holds every portfolio, transaction and account record.',
  },
  {
    id: 'account-security.tracked-notifications',
    scope: 'account:security',
    routes: [
      { method: 'POST', path: '/notification-tracking/notifications' },
      { method: 'DELETE', path: '/notification-tracking/notifications/{id}' },
    ],
    enPhrase: 'storing and deleting your tracked phone notifications',
    reason: 'Beta program: bank notifications leave the phone, and a deletion is irreversible.',
  },
  {
    id: 'account-security.delete-account',
    scope: 'account:security',
    routes: [{ method: 'DELETE', path: '/account' }],
    enPhrase: 'permanently deleting your account',
    reason: 'Account deletion is irreversible and removes every portfolio and credential.',
  },
  {
    id: 'portfolio.tax-regime',
    scope: 'portfolio:write',
    routes: [{ method: 'PATCH', path: '/settings/taxes' }],
    enPhrase: 'tax regime',
    reason:
      'Switching the regime applies FORWARD to every future sell and dividend (§16 2026-07-08).',
  },
] as const satisfies readonly OAuthScopeCapabilityClaim[];

// ── Redirect URI validation ─────────────────────────────────────────────────
/** Schemes that must never be a redirect target regardless of shape. */
const FORBIDDEN_REDIRECT_SCHEMES = new Set(['javascript', 'data', 'file', 'vbscript', 'blob']);

/**
 * Valid registrable redirect URI (RFC 6749 §3.1.2 + RFC 8252): https anywhere,
 * http only for loopback (native/mobile), or a custom-scheme deep link
 * (`myapp://callback`). Fragments are forbidden. Exact-match validation against
 * the registered set happens again at authorize/token time — this is only the
 * shape gate at registration.
 */
export function isValidRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  // OAuth forbids a fragment component in a redirect URI.
  if (url.hash) return false;
  const scheme = url.protocol.replace(/:$/, '').toLowerCase();
  if (FORBIDDEN_REDIRECT_SCHEMES.has(scheme)) return false;
  if (scheme === 'https') return true;
  if (scheme === 'http') {
    // Loopback only (RFC 8252 §7.3): never plain-http to a remote host.
    const host = url.hostname;
    return host === '127.0.0.1' || host === '[::1]' || host === '::1' || host === 'localhost';
  }
  // Custom scheme (native deep link): must be a well-formed scheme with a body.
  return /^[a-z][a-z0-9+.-]*$/.test(scheme) && value.length > scheme.length + 3;
}

export const oauthRedirectUriSchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine(isValidRedirectUri, {
    message:
      'Redirect URI must be https, http loopback, or a custom-scheme deep link (no fragment).',
  });

// ── Client registration (Settings → API Access, "OAuth apps"; admin first-party) ──
/**
 * Optional app icon shown on the consent screen for a THIRD-party app (an
 * https image URL). First-party apps render the BetterTrack mark instead, so it
 * is ignored for them.
 */
export const oauthLogoUrlSchema = z
  .string()
  .trim()
  .max(2000)
  .url()
  .refine((u) => u.toLowerCase().startsWith('https://'), 'Logo URL must be https.');

/** Public API-relative path for cached OAuth logo bytes; never a source URL. */
export const oauthClientLogoPathSchema = z
  .string()
  .regex(/^\/oauth\/client-logos\/btc_[A-Za-z0-9_-]+$/);

export const oauthClientLogoParamsSchema = z
  .object({
    clientId: z
      .string()
      .regex(/^btc_[A-Za-z0-9_-]+$/)
      .max(200),
  })
  .strict();
export type OAuthClientLogoParams = z.infer<typeof oauthClientLogoParamsSchema>;

export const createOAuthClientRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    redirectUris: z.array(oauthRedirectUriSchema).min(1).max(10),
    scopes: z.array(apiKeyScopeSchema).min(1).max(API_KEY_SCOPES.length),
    /** Public clients hold no secret and MUST use PKCE (native/mobile/SPA apps). */
    public: z.boolean().optional().default(false),
    /** Optional consent-screen icon (third-party apps). */
    logoUrl: oauthLogoUrlSchema.nullish(),
  })
  .strict();
export type CreateOAuthClientRequest = z.infer<typeof createOAuthClientRequestSchema>;

/** A scope a user-registered (third-party) app may list: anything but the first-party-only set. */
export const thirdPartyOAuthScopeSchema = apiKeyScopeSchema.exclude(OAUTH_FIRST_PARTY_ONLY_SCOPES);

/**
 * `POST /settings/oauth-clients` — a user registering a THIRD-party app. The
 * same shape as {@link createOAuthClientRequestSchema}, which stays the admin
 * first-party form, minus {@link OAUTH_FIRST_PARTY_ONLY_SCOPES}.
 */
export const createThirdPartyOAuthClientRequestSchema = createOAuthClientRequestSchema.extend({
  scopes: z.array(thirdPartyOAuthScopeSchema).min(1).max(thirdPartyOAuthScopeSchema.options.length),
});
export type CreateThirdPartyOAuthClientRequest = z.infer<
  typeof createThirdPartyOAuthClientRequestSchema
>;

/**
 * `PATCH /admin/oauth-clients/:id` — edit an existing (first-party) app: its
 * name, redirect URIs and allowed scopes, with the SAME validation as creation.
 * Full-replacement semantics: the caller sends the complete desired redirect-URI
 * and scope sets. The `client_id`, the public/confidential nature and the client
 * secret are intentionally NOT editable here — issued tokens reference the
 * `client_id`, and flipping the client type would force a secret rotation (a
 * separate, deliberately un-bundled concern).
 *
 * Consent-safety (enforced at the token/resource layer, not just the UI):
 * widening `scopes` NEVER silently widens an existing user grant — the effective
 * scope of a live access token is the intersection of the scopes the user
 * originally consented to and the app's *current* allowed scopes, so a user only
 * gains a newly-added scope through a fresh consent. Narrowing (removing a scope
 * or a redirect URI) takes effect immediately for every existing token/grant.
 */
export const updateOAuthClientRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    redirectUris: z.array(oauthRedirectUriSchema).min(1).max(10),
    scopes: z.array(apiKeyScopeSchema).min(1).max(API_KEY_SCOPES.length),
    /** Optional consent-screen icon (third-party apps; ignored for first-party). */
    logoUrl: oauthLogoUrlSchema.nullish(),
  })
  .strict();
export type UpdateOAuthClientRequest = z.infer<typeof updateOAuthClientRequestSchema>;

/** A registered OAuth app as listed under API Access (never carries a secret). */
export const oauthClientSummarySchema = z
  .object({
    id: z.string().uuid(),
    clientId: z.string(),
    name: z.string(),
    redirectUris: z.array(z.string()),
    scopes: z.array(apiKeyScopeSchema),
    public: z.boolean(),
    /** Admin-managed official app (trusted; consent auto-approved, BT-branded). */
    firstParty: z.boolean(),
    /** First-party API path for cached logo bytes; never the registered source URL. */
    logoPath: oauthClientLogoPathSchema.nullable(),
    createdAt: z.string(),
  })
  .strict();
export type OAuthClientSummary = z.infer<typeof oauthClientSummarySchema>;

export const oauthClientListResponseSchema = z
  .object({ clients: z.array(oauthClientSummarySchema) })
  .strict();
export type OAuthClientListResponse = z.infer<typeof oauthClientListResponseSchema>;

/**
 * `POST /settings/oauth-clients` response — the freshly-registered app plus its
 * plaintext `clientSecret`, returned **exactly once** (null for public clients).
 * Re-fetching the client never includes it (the #302 show-once pattern).
 */
export const createOAuthClientResponseSchema = z
  .object({ client: oauthClientSummarySchema, clientSecret: z.string().nullable() })
  .strict();
export type CreateOAuthClientResponse = z.infer<typeof createOAuthClientResponseSchema>;

// ── Grant management (apps the user has authorized) ─────────────────────────
export const oauthGrantSummarySchema = z
  .object({
    id: z.string().uuid(),
    clientId: z.string(),
    appName: z.string(),
    firstParty: z.boolean(),
    current: z.boolean(),
    scopes: z.array(apiKeyScopeSchema),
    createdAt: z.string(),
    lastUsedAt: z.string().nullable(),
  })
  .strict();
export type OAuthGrantSummary = z.infer<typeof oauthGrantSummarySchema>;

export const oauthGrantListResponseSchema = z
  .object({ grants: z.array(oauthGrantSummarySchema) })
  .strict();
export type OAuthGrantListResponse = z.infer<typeof oauthGrantListResponseSchema>;

// ── Authorize + consent (user origin, session-authenticated) ────────────────
export const OAUTH_CODE_CHALLENGE_METHODS = ['S256'] as const;
export const oauthCodeChallengeMethodSchema = z.enum(OAUTH_CODE_CHALLENGE_METHODS);

/**
 * Shared authorize-request fields for the consent read, approval and denial
 * paths. Approval and denial intentionally accept and validate the exact same
 * protocol input so neither path can drift into reflecting a different state or
 * redirect target.
 */
const oauthAuthorizationRequestShape = {
  // The SPA forwards the whole authorize request it received; `response_type`
  // is accepted (and ignored) so it need not strip it before responding.
  response_type: z.literal('code').optional(),
  client_id: z.string().trim().min(1),
  redirect_uri: z.string().trim().min(1),
  scope: z.string().trim().min(1),
  state: z.string().trim().max(1024).optional(),
  code_challenge: z.string().trim().max(256).optional(),
  code_challenge_method: oauthCodeChallengeMethodSchema.optional(),
};

/**
 * `GET /oauth/authorization-details` query — the SPA consent screen reads the
 * authorize request (standard OAuth param names) to render "App X wants to…".
 * PKCE fields are optional here and enforced by the service against the client.
 */
export const oauthAuthorizationDetailsQuerySchema = z
  .object(oauthAuthorizationRequestShape)
  .strip();
export type OAuthAuthorizationDetailsQuery = z.infer<typeof oauthAuthorizationDetailsQuerySchema>;

/** Consent-screen payload: the app + the requested scopes in plain language. */
export const oauthAuthorizationDetailsResponseSchema = z
  .object({
    client: z
      .object({
        clientId: z.string(),
        name: z.string(),
        /** Trusted official app: the consent screen shows BetterTrack branding
         * and auto-approves (no scope-approval prompt). */
        firstParty: z.boolean(),
        /** First-party API path for cached logo bytes; null falls back to a letter. */
        logoPath: oauthClientLogoPathSchema.nullable(),
      })
      .strict(),
    scopes: z.array(z.object({ scope: apiKeyScopeSchema, label: z.string() }).strict()).min(1),
    redirectUri: z.string(),
    state: z.string().nullable(),
  })
  .strict();
export type OAuthAuthorizationDetailsResponse = z.infer<
  typeof oauthAuthorizationDetailsResponseSchema
>;

/**
 * `POST /oauth/authorize` — the user approved consent. Same authorize params;
 * the service mints a single-use code and returns where to send the browser
 * (the registered redirect URI with `?code=…&state=…`, custom scheme included).
 */
export const oauthApproveRequestSchema = z.object(oauthAuthorizationRequestShape).strict();
export type OAuthApproveRequest = z.infer<typeof oauthApproveRequestSchema>;

export const oauthApproveResponseSchema = z.object({ redirectTo: z.string() }).strict();
export type OAuthApproveResponse = z.infer<typeof oauthApproveResponseSchema>;

/**
 * `POST /oauth/deny` — the user declined consent. The service validates the
 * authorize request exactly as approval does, then returns the registered
 * redirect URI with the RFC 6749 denial error and original state.
 */
export const oauthDenyRequestSchema = z.object(oauthAuthorizationRequestShape).strict();
export type OAuthDenyRequest = z.infer<typeof oauthDenyRequestSchema>;

export const oauthDenyResponseSchema = z.object({ redirectTo: z.string() }).strict();
export type OAuthDenyResponse = z.infer<typeof oauthDenyResponseSchema>;

// ── Token endpoint (public, machine-to-machine) ─────────────────────────────
/**
 * Shape of the optional `instance_id` an install sends on its code exchange
 * (§16 2026-10-29): 16–64 RFC 3986 unreserved characters — a random install id
 * the app generates once and keeps (e.g. a base64url-encoded 16-byte value).
 * Not a secret and never a device fingerprint; the server only compares it.
 */
export const OAUTH_INSTANCE_ID_PATTERN = /^[A-Za-z0-9._~-]{16,64}$/;

export const oauthTokenRequestSchema = z.discriminatedUnion('grant_type', [
  z
    .object({
      grant_type: z.literal('authorization_code'),
      code: z.string().trim().min(1),
      redirect_uri: z.string().trim().min(1),
      client_id: z.string().trim().min(1),
      client_secret: z.string().trim().min(1).optional(),
      code_verifier: z.string().trim().min(43).max(128).optional(),
      /**
       * Optional per-install id. Every code exchange starts a NEW token family
       * (one install's revocation unit); with an `instance_id`, a re-login on
       * the same grant also retires that install's previous family, so a
       * reinstall or forgot-PIN never leaves an orphan behind. Without one the
       * old family simply expires with its refresh token.
       */
      instance_id: z.string().regex(OAUTH_INSTANCE_ID_PATTERN).optional(),
    })
    .strict(),
  z
    .object({
      grant_type: z.literal('refresh_token'),
      refresh_token: z.string().trim().min(1),
      client_id: z.string().trim().min(1),
      client_secret: z.string().trim().min(1).optional(),
    })
    .strict(),
]);
export type OAuthTokenRequest = z.infer<typeof oauthTokenRequestSchema>;

/**
 * `POST /oauth/revoke` — RFC 7009 token revocation, client-authenticated exactly
 * like `/oauth/token`. DEVIATION from RFC 7009 §2.1: the body is JSON, the same
 * as this server's token endpoint, not `application/x-www-form-urlencoded`.
 * `token_type_hint` is only a hint — the server classifies the token by its
 * `bto_` / `btr_` prefix. Revokes the presented token's per-install family; an
 * unknown, foreign-client or already-dead token answers 200 all the same.
 */
export const oauthRevokeRequestSchema = z
  .object({
    token: z.string().trim().min(1).max(512),
    token_type_hint: z.enum(['access_token', 'refresh_token']).optional(),
    client_id: z.string().trim().min(1),
    client_secret: z.string().trim().min(1).optional(),
  })
  .strict();
export type OAuthRevokeRequest = z.infer<typeof oauthRevokeRequestSchema>;

export const oauthTokenResponseSchema = z
  .object({
    access_token: z.string(),
    token_type: z.literal('Bearer'),
    // Seconds the access token has left. Positive on every freshly minted pair;
    // 0 only on a first-party unused-successor re-serve made after the access
    // token already lapsed (OAUTH_FIRST_PARTY_REFRESH_REPLAY_MAX_SECONDS): the
    // refresh_token next to it is live and the client should rotate it now.
    expires_in: z.number().int().nonnegative(),
    refresh_token: z.string(),
    scope: z.string(),
  })
  .strict();
export type OAuthTokenResponse = z.infer<typeof oauthTokenResponseSchema>;
