import { Router, type RequestHandler } from 'express';

import {
  idParamSchema,
  trackedNotificationListQuerySchema,
  uploadTrackedNotificationsRequestSchema,
  type TrackedNotificationListQuery,
  type UploadTrackedNotificationsRequest,
} from '@bettertrack/contracts';

import { forbidden } from '../../errors';
import type { AppContext } from '../context';
import { requireUser } from '../middleware/session';
import { validateBody, validateParams, validateQuery } from '../middleware/validate';

/**
 * Bank notifications carry balances and one-time codes. A cookie session or the
 * official app may touch them; a personal API key or a third-party OAuth app may
 * not, whatever scopes it holds.
 */
const requireFirstParty: RequestHandler = (req, _res, next) => {
  if (!req.apiKey || (req.apiKey.kind === 'oauth' && req.apiKey.firstParty)) {
    next();
    return;
  }
  next(forbidden('This endpoint is not accessible with an API key.', 'API_KEY_FORBIDDEN'));
};

/** The caller's own tracked phone notifications (development data collection). */
export function createNotificationTrackingRouter(ctx: AppContext): Router {
  const router = Router();

  router.use(requireUser);
  router.use(requireFirstParty);

  router.get('/', async (req, res) => {
    res.json(await ctx.notificationTracking.status(req.authUser!.id));
  });

  router.get(
    '/notifications',
    validateQuery(trackedNotificationListQuerySchema),
    async (req, res) => {
      res.set('Cache-Control', 'no-store');
      res.json(
        await ctx.notificationTracking.list(
          req.authUser!.id,
          req.valid?.query as TrackedNotificationListQuery,
        ),
      );
    },
  );

  router.post(
    '/notifications',
    validateBody(uploadTrackedNotificationsRequestSchema),
    async (req, res) => {
      res.json(
        await ctx.notificationTracking.upload(
          req.authUser!.id,
          req.valid?.body as UploadTrackedNotificationsRequest,
        ),
      );
    },
  );

  // Answers with the tombstone, so the client can show it without a re-read.
  router.delete('/notifications/:id', validateParams(idParamSchema), async (req, res) => {
    const { id } = req.valid?.params as { id: string };
    res.json(await ctx.notificationTracking.delete(req.authUser!.id, id));
  });

  return router;
}
