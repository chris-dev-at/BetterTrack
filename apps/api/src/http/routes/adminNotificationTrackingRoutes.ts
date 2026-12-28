import type { Router } from 'express';

import {
  idParamSchema,
  trackedNotificationListQuerySchema,
  type TrackedNotificationListQuery,
} from '@bettertrack/contracts';

import type { AppContext } from '../context';
import { validateParams, validateQuery } from '../middleware/validate';

/**
 * The phone notifications beta members let the Android app forward: who has
 * sent any, one person's records, and the download of everything. Registered
 * flat behind the parent admin + 2FA gates. Nothing here may be cached: records
 * hold bank messages and one-time codes.
 */
export function registerAdminNotificationTrackingRoutes(router: Router, ctx: AppContext): void {
  router.get('/notification-tracking/overview', async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await ctx.notificationTracking.adminOverview());
  });

  router.get(
    '/notification-tracking/users/:id/notifications',
    validateParams(idParamSchema),
    validateQuery(trackedNotificationListQuerySchema),
    async (req, res) => {
      const { id } = req.valid?.params as { id: string };
      res.set('Cache-Control', 'no-store');
      res.json(
        await ctx.notificationTracking.adminList(
          { id: req.authUser!.id, ip: req.ip },
          id,
          req.valid?.query as TrackedNotificationListQuery,
        ),
      );
    },
  );

  router.get('/notification-tracking/export', async (req, res) => {
    const data = await ctx.notificationTracking.adminExport({ id: req.authUser!.id, ip: req.ip });
    res.set('Cache-Control', 'no-store');
    res.attachment(`bettertrack-notifications-${data.exportedAt.slice(0, 10)}.json`);
    res.json(data);
  });
}
