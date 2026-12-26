import type { Router } from 'express';

import type { AppContext } from '../context';

/**
 * Download of the phone notifications beta members let the Android app forward,
 * grouped by user and app. Registered flat behind the parent admin + 2FA gates.
 */
export function registerAdminNotificationTrackingRoutes(router: Router, ctx: AppContext): void {
  router.get('/notification-tracking/export', async (req, res) => {
    const data = await ctx.notificationTracking.adminExport({ id: req.authUser!.id, ip: req.ip });
    res.set('Cache-Control', 'no-store');
    res.attachment(`bettertrack-notifications-${data.exportedAt.slice(0, 10)}.json`);
    res.json(data);
  });
}
