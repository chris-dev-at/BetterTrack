import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';

import {
  GLOBAL_JSON_BODY_LIMIT,
  deferBodyParserFailure,
  raiseDeferredBodyParserFailure,
} from './http/bodyLimits';
import { createBullBoardRouter } from './http/bullBoard';
import { createErrorHandler } from './http/errorHandler';
import { createFeatureFlagsRouter } from './http/routes/featureFlagsRoutes';
import { createHealthRouter } from './http/healthRouter';
import { versionRouter } from './http/versionRouter';
import { loadBearerAuth, enforceApiKeyScope } from './http/middleware/bearerAuth';
import { createCorsMiddleware } from './http/middleware/cors';
import { createCsrfGuard } from './http/middleware/csrf';
import { createMetricsMiddleware } from './http/middleware/metrics';
import { createUsageCaptureMiddleware } from './http/middleware/usageCapture';
import { createApiKeyRequestLogMiddleware } from './http/middleware/apiKeyRequestLog';
import { createRateLimiters } from './http/middleware/rateLimit';
import { requireFeature } from './http/middleware/featureFlag';
import {
  enforcePasswordChange,
  loadSession,
  requireAdmin,
  requireAdminTwoFactor,
  requirePasswordChangeCompleted,
} from './http/middleware/session';
import { createGrafanaProxyMiddleware } from './http/grafanaProxy';
import { createOpenApiRouter } from './http/openapi';
import { createAccountRouter, PARANOID_DISABLE_HTTP_PATH } from './http/routes/accountRoutes';
import { createAdminRouter } from './http/routes/adminRoutes';
import { createAiRouter } from './http/routes/aiRoutes';
import { createAlertsRouter } from './http/routes/alertsRoutes';
import { createAnalyticsRouter } from './http/routes/analyticsRoutes';
import { createAssetsRouter } from './http/routes/assetsRoutes';
import { createAuthRouter } from './http/routes/authRoutes';
import { createBacktestRouter } from './http/routes/backtestRoutes';
import { createChatRouter } from './http/routes/chatRoutes';
import { createConglomerateRouter } from './http/routes/conglomerateRoutes';
import { createExpensesRouter } from './http/routes/expensesRoutes';
import { createFeedbackRouter } from './http/routes/feedbackRoutes';
import { createCashRouter } from './http/routes/cashRoutes';
import { createIdeasRouter } from './http/routes/ideasRoutes';
import { createImportsRouter } from './http/routes/importsRoutes';
import { createCustomAssetsRouter } from './http/routes/customAssetsRoutes';
import { createMarketIntelRouter } from './http/routes/marketIntelRoutes';
import { createMirrorchainRouter } from './http/routes/mirrorchainRoutes';
import { createNotificationTrackingRouter } from './http/routes/notificationTrackingRoutes';
import { createNotificationsRouter } from './http/routes/notificationsRoutes';
import { createOAuthPublicRouter, createOAuthRouter } from './http/routes/oauthRoutes';
import {
  createPortfolioRouter,
  isPortfolioVaultMoveOutHttpPath,
} from './http/routes/portfolioRoutes';
import { createSearchRouter } from './http/routes/searchRoutes';
import { createStandingOrdersRouter } from './http/routes/standingOrdersRoutes';
import { createSettingsRouter } from './http/routes/settingsRoutes';
import {
  createDriveConnectionsRouter,
  createVaultRouter,
  createVaultsRouter,
} from './http/routes/vaultRoutes';
import { createSocialRouter } from './http/routes/socialRoutes';
import { createWebhooksRouter } from './http/routes/webhooksRoutes';
import { createWorkboardRouter } from './http/routes/workboardRoutes';
import type { AppContext } from './http/context';
import { createParanoidRouteGuard } from './services/account/paranoidEnforcement';
import { createVaultedPortfolioRouteGuard } from './services/account/vaultedPortfolioEnforcement';

// Side-effect import: augments Express's Request type (req.authUser, etc.).
import './http/types';

/**
 * Builds the Express application from a wired context. Kept separate from
 * `server.ts` (and the test harness) so the app can be mounted without binding
 * a port or real infrastructure.
 */
export function createApp(ctx: AppContext) {
  const app = express();
  app.set('trust proxy', ctx.config.isProduction ? 1 : false);
  app.disable('x-powered-by');
  // Conditional reads and vault CAS set their validators explicitly. Disable
  // Express's body-derived default so error envelopes never become cacheable
  // representations with a misleading ETag.
  app.disable('etag');

  // HTTP instrumentation (§13.5 V5-P2): first in the chain so every request —
  // including CORS preflight and 404s — is counted and timed. It adds no route;
  // the metrics registry is scraped only through the separate localhost/LAN
  // listener started in server.ts, never from this public app.
  app.use(createMetricsMiddleware());

  app.use(helmet());
  // Credentialed CORS first, so preflight (OPTIONS) short-circuits before any
  // session/rate-limit work and cross-origin web/admin callers get their headers
  // (§4.6, §10). The allowlist is the derived web+admin origins.
  app.use(createCorsMiddleware(ctx.config.corsOrigins));
  const regularJson = express.json({ limit: GLOBAL_JSON_BODY_LIMIT });
  // A parse or limit failure here would otherwise `next(err)` straight to the
  // terminal handler, skipping every middleware below — the rate limiter
  // included. `deferBodyParserFailure` parks it instead; it is re-raised by the
  // `raiseDeferredBodyParserFailure` mount after the limiters, so a malformed
  // body is metered like any other request (§13.5 V5-P2).
  app.use(
    deferBodyParserFailure((req, res, next) => {
      // The decrypted restore is a deflate-expanded multiple of the bounded
      // encrypted envelope (see `PARANOID_RESTORE_PLAINTEXT_FACTOR`).
      // Defer restore parsers to their routes, after authentication + the vault
      // rate limiter; every other JSON request keeps the 100 KiB global bound.
      // The account-disable route re-applies this same bound for callers that are
      // not paranoid, so the deferral widens nothing with nothing to restore.
      // Express routes case-insensitively by default, so match the same way —
      // otherwise `/Disable` reaches the handler under the 100 KiB bound and 413s.
      const path = req.path.toLowerCase();
      if (
        (req.method === 'POST' &&
          (path === PARANOID_DISABLE_HTTP_PATH || path === `${PARANOID_DISABLE_HTTP_PATH}/`)) ||
        isPortfolioVaultMoveOutHttpPath(req.method, path)
      ) {
        next();
        return;
      }
      regularJson(req, res, next);
    }),
  );
  app.use(cookieParser(ctx.config.sessionSecrets));

  // NOTE for everything mounted in this public-meta zone (docs, version,
  // health): it terminates BEFORE `raiseDeferredBodyParserFailure` below, so a
  // request whose body did not parse arrives here with the empty body the
  // deferral substituted instead of being refused. Every route in the zone is
  // GET-only and reads no body, so nothing is reachable today — but a non-GET
  // route added here would silently accept `{}` for an unparseable body. Such a
  // route must raise the deferred failure itself (as the Grafana mount does).

  // Public API docs (§5 Meta, §6.13): mounted at the origin root, BEFORE the
  // /api/v1 session/CSRF/password-change chain, so `GET /openapi.json` and
  // `GET /docs` are reachable with no session. The API itself stays guarded.
  app.use(createOpenApiRouter());

  // Public deploy-verification marker (§5 Meta): which commit is live. Mounted
  // in the public-meta zone alongside the docs, BEFORE the /api/v1 bearer/
  // session/rate-limit/CSRF chain below, so anyone (human or script, no auth)
  // can read GET /api/v1/version without a session, without a CSRF header, and
  // without spending the API rate limit. Only `/version` matches; every other
  // /api/v1 path falls through to the guarded chain.
  app.use('/api/v1', versionRouter);
  // Public process probes (#939), mounted before every auth/session/rate-limit
  // middleware. Liveness therefore has no dependency path; readiness performs
  // only its explicit DB + Redis checks and remains usable while either is down.
  app.use('/api/v1', createHealthRouter(ctx.readiness));

  const limiters = createRateLimiters(ctx);

  // Order: bearer (API-key) auth → cookie session → general rate limit (per
  // user) → per-key rate limit (bearer only) → CSRF guard (skipped for bearer)
  // → forced-password-change guard → legacy paranoid guard → API-key scope
  // enforcement → resource-sensitive vaulted-portfolio guard. Bearer runs first
  // so a `Authorization: Bearer btk_…` request resolves its principal and the
  // cookie path stands down. Scope authorization precedes vault lookup so an
  // under-scoped bearer gets its audited refusal without learning target state;
  // cookie sessions pass the scope no-op and still reach the portfolio guard.
  app.use('/api/v1', loadBearerAuth(ctx));
  // Per-key request-log audit capture (§13.5 V5-P10, issue 2/2): registers a
  // `finish` hook for personal-API-key requests HERE — right after the principal
  // resolves and BEFORE the rate-limit + scope guards — so even a denied
  // (403/429) request is recorded. Best-effort, so a log-write failure never
  // affects the response.
  app.use('/api/v1', createApiKeyRequestLogMiddleware(ctx.apiKeys));
  app.use('/api/v1', loadSession(ctx));

  // Admin-authenticated Grafana reverse proxy (§13.5 V5-P2 arc (a), owner
  // 2026-07-19): the PRIMARY external-access path to the localhost/LAN-bound
  // Grafana. Mounted here — after the session load, BEFORE the CSRF guard and
  // general limiter — because Grafana's own POSTs carry no X-Requested-With and
  // one embedded dashboard bursts many requests, so neither guard can sit in
  // front. `requireAdmin` (404 to everyone else — no leak) + mandatory-2FA are
  // the boundary; the per-request exposure gate (deploy + password + runtime
  // kill-switch) lives inside the middleware. Prometheus is never proxied.
  app.use(
    '/api/v1/admin/monitoring/grafana',
    requireAdmin,
    requireAdminTwoFactor(ctx),
    // This mount TERMINATES the request four `app.use` calls before the global
    // `enforcePasswordChange` below, so the guard has to be repeated here — an
    // admin forced into a password change is 403'd on every other `/api/v1`
    // route and must not keep serving the whole proxied Grafana, its own admin
    // UI and datasource management included (§6.12). It is the EXEMPTION-FREE
    // variant: `enforcePasswordChange` matches its `/auth/…` allowlist against a
    // mount-relative path, which under this five-segment mount would exempt
    // Grafana's own `/auth/…` sub-paths (and `…/auth/invite/../../d/abc`, which
    // the proxy's `new URL()` collapses back onto a dashboard).
    requirePasswordChangeCompleted,
    // Grafana's datasource POSTs are re-serialised from `req.body`, so a body
    // that never parsed must be refused here rather than forwarded empty.
    raiseDeferredBodyParserFailure,
    createGrafanaProxyMiddleware(ctx),
  );

  app.use('/api/v1', limiters.general);
  app.use('/api/v1', limiters.apiKey);
  // The deferred body-parser failure lands HERE: after the general and per-key
  // limiters have metered the request, before any route can act on the empty
  // body the deferral left in its place.
  app.use(raiseDeferredBodyParserFailure);
  // The OAuth token endpoint is machine-to-machine (a partner backend, no cookie
  // and no bearer): mount it BEFORE the CSRF guard so it stays public, but AFTER
  // the general limiter so it is still rate-limited (by IP for anonymous callers).
  // RFC 7009 `/revoke` rides the same rail and limiter (§16 2026-10-29); every
  // other path (bar the public client-logo bytes) falls through to the session
  // chain + the consent router.
  app.use('/api/v1/oauth', createOAuthPublicRouter(ctx));
  app.use('/api/v1', createCsrfGuard(ctx.config.corsOrigins));
  app.use('/api/v1', enforcePasswordChange);
  app.use('/api/v1', createParanoidRouteGuard());
  app.use('/api/v1', enforceApiKeyScope(ctx));
  app.use('/api/v1', createVaultedPortfolioRouteGuard(ctx.vaultedPortfolioGuard));

  // First-party usage capture (§13.5 V5-P2 arc (b)): folds one in-memory signal
  // per authenticated request on `finish` (no route, no third-party tracker).
  // Mounted after the auth chain so `req.authUser` is resolved for the capture.
  app.use('/api/v1', createUsageCaptureMiddleware(ctx.usageAnalytics, ctx.vaultedPortfolioGuard));

  // SPA-bootstrap advertisement of the effective runtime feature flags (§13.5
  // V5-P2 arc (c)): the client reads this to hide any killed surface. Read-only
  // + non-sensitive (just the on/off map), so it needs no CSRF header and no
  // special auth beyond the guarded chain above.
  app.use('/api/v1/feature-flags', createFeatureFlagsRouter(ctx));
  app.use('/api/v1/auth', createAuthRouter(ctx, limiters));
  app.use('/api/v1/account', createAccountRouter(ctx, limiters));
  // bull-board queue inspector (§13.4 V4-P5a), mounted BEFORE the admin router so
  // `/api/v1/admin/queues` resolves here. Because it bypasses that parent router,
  // repeat the COMPLETE boundary explicitly: admin limiter → no-leak role check
  // → current-session MFA assurance. The adapter itself is read-only/redacted.
  app.use(
    '/api/v1/admin/queues',
    limiters.admin,
    requireAdmin,
    requireAdminTwoFactor(ctx),
    createBullBoardRouter(ctx.queues),
  );
  app.use('/api/v1/admin', createAdminRouter(ctx, limiters));
  app.use('/api/v1/workboard', createWorkboardRouter(ctx));
  app.use('/api/v1/search', createSearchRouter(ctx, limiters));
  app.use('/api/v1/assets', createAssetsRouter(ctx));
  // Per-asset market intelligence (§13.5 V5-P5): mounted on the same base as the
  // asset reads. Its `/:id/intel*` paths never collide with the asset router's
  // exact `/:id`, `/:id/quote`, `/:id/history`, `/:id/daily-closes` routes, so
  // it simply handles the fall-through. The MARKET_INTEL_ENABLED gate lives in
  // the service (returns the "unconfigured" shape), so the router is always
  // mounted — off ⇒ 200 with `available: false`, never a 404.
  app.use('/api/v1/assets', createMarketIntelRouter(ctx));
  app.use('/api/v1/portfolios', createPortfolioRouter(ctx, limiters));
  app.use('/api/v1/standing-orders', createStandingOrdersRouter(ctx));
  app.use('/api/v1/custom-assets', createCustomAssetsRouter(ctx));
  app.use('/api/v1/conglomerates', createConglomerateRouter(ctx, limiters));
  app.use('/api/v1/backtest', createBacktestRouter(ctx, limiters));
  app.use('/api/v1/ideas', createIdeasRouter(ctx));
  app.use('/api/v1/feedback', createFeedbackRouter(ctx, limiters));
  // Expense tracking (§13.5 V5-P9) — SUPERSEDED by `/api/v1/cash` below (V5 cash
  // fusion) and now READ-ONLY, so the fused tables cannot diverge again.
  app.use('/api/v1/expenses', createExpensesRouter(ctx));
  // Cash flow (V5 cash fusion): tags, movement tagging, budgets and auto-tagging
  // rules on the portfolio cash ledger. Bearer reads/writes use cash:read/cash:write.
  app.use('/api/v1/cash', createCashRouter(ctx, limiters));
  // Runtime kill-switches (§13.5 V5-P2 arc (c)): `requireFeature` refuses the
  // whole router (clean 404) the moment an admin flips the flag OFF — evaluated
  // per request, no redeploy.
  app.use('/api/v1/imports', requireFeature(ctx, 'imports'), createImportsRouter(ctx, limiters));
  app.use('/api/v1/analytics', createAnalyticsRouter(ctx, limiters));
  app.use('/api/v1/social', createSocialRouter(ctx, limiters));
  app.use('/api/v1/mirrorchain', createMirrorchainRouter(ctx, limiters));
  app.use('/api/v1/chat', requireFeature(ctx, 'chat'), createChatRouter(ctx));
  app.use('/api/v1/notifications', createNotificationsRouter(ctx));
  app.use('/api/v1/notification-tracking', createNotificationTrackingRouter(ctx));
  app.use('/api/v1/alerts', requireFeature(ctx, 'alerts'), createAlertsRouter(ctx));
  // Local-AI capability read (§13.5 V5-P12): ALWAYS mounted, returns the
  // "disabled" shape when unconfigured (never a 404), so the SPA has one stable
  // read. Issue 2/2's generation endpoints mount here behind requireFeature('ai').
  app.use('/api/v1/ai', createAiRouter(ctx));
  // Outbound webhook management (§13.5 V5-P10): mounted at the more specific
  // `/settings/webhooks` BEFORE the general settings router so it owns that
  // subtree. Session-only (the bearer scope guard bars key/token access).
  app.use('/api/v1/settings/webhooks', createWebhooksRouter(ctx));
  app.use('/api/v1/settings', createSettingsRouter(ctx));
  // Paranoid vault — the blind server blob store for a paranoid account's
  // client-encrypted vault (§13.5 V5-P13 arc b). Opaque GET/PUT with ETag CAS,
  // a size cap and a dedicated per-user write limiter.
  app.use('/api/v1/vault', createVaultRouter(ctx, limiters));
  app.use('/api/v1/vaults', createVaultsRouter(ctx, limiters));
  app.use('/api/v1/drive-connections', createDriveConnectionsRouter(ctx, limiters));
  // Session-authenticated OAuth consent endpoints (authorize + authorization-
  // details). The public /oauth/token router above already handled its path.
  app.use('/api/v1/oauth', createOAuthRouter(ctx));

  // Unexpected 500s are reported to error tracking (§13.4 V4-P5a) AND captured
  // onto the admin Problems page (§13.5 V5-P2 arc (d), the Sentry replacement):
  // the Sentry hook is a no-op when disabled, the DB capture always runs with
  // zero configuration. Expected ApiError/ZodError outcomes are never reported.
  app.use(
    createErrorHandler(ctx.logger, (err, requestContext) => {
      ctx.observability.captureException(err);
      // The request facts travel with the capture: without them a 500 lands as
      // a message with no route, no status and no request id, and folds
      // together with an unrelated endpoint that happens to throw the same one.
      ctx.problems.captureError(err, requestContext);
    }),
  );
  return app;
}
