import { useT } from '../../i18n';
import * as api from '../../lib/adminApi';
import { useAdminMutation } from '../useAdminMutation';
import { Alert, Button } from './ui';

/** Downloads every phone notification collected in the beta program as JSON. */
export function NotificationExportButton() {
  const t = useT();
  const download = useAdminMutation(
    async () => {
      const data = await api.exportNotificationTracking();
      const url = URL.createObjectURL(
        new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }),
      );
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `bettertrack-notifications-${data.exportedAt.slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
    },
    { errorKey: 'admin.betaProgram.exportError', notFound: 'session' },
  );
  return (
    <>
      <Button
        variant="secondary"
        disabled={download.pending}
        title={t('admin.betaProgram.exportHint')}
        onClick={() => void download.run()}
      >
        {t('admin.betaProgram.export')}
      </Button>
      {download.error ? <Alert tone="error">{download.error}</Alert> : null}
    </>
  );
}
