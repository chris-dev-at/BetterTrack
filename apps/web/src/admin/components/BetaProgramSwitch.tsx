import { useT } from '../../i18n';
import * as api from '../../lib/adminApi';
import { useAdminMutation } from '../useAdminMutation';
import { TEXT_MUTED } from './tokens';
import { Alert } from './ui';

/** Beta program membership of one account, shown on the account's own page. */
export function BetaProgramSwitch({
  userId,
  enabled,
  onSaved,
}: {
  userId: string;
  enabled: boolean;
  onSaved: (text: string) => void;
}) {
  const t = useT();
  const save = useAdminMutation(
    async (next: boolean) => {
      await api.updateUser(userId, { betaProgram: next });
      onSaved(t(next ? 'admin.betaProgram.switchedOn' : 'admin.betaProgram.switchedOff'));
    },
    { errorKey: 'common.genericError', notFound: 'surface' },
  );
  return (
    <div className="flex flex-col gap-2">
      <label
        htmlFor="beta-program"
        className="flex items-start justify-between gap-3 text-[13px] text-neutral-200"
      >
        <span className="flex flex-col gap-1">
          <span className="font-medium">{t('admin.betaProgram.join')}</span>
          <span className={TEXT_MUTED}>{t('admin.betaProgram.hint')}</span>
        </span>
        <input
          id="beta-program"
          type="checkbox"
          className="mt-1 h-4 w-4 accent-sky-500"
          checked={enabled}
          disabled={save.pending}
          onChange={(event) => void save.run(event.target.checked)}
        />
      </label>
      {save.error ? <Alert tone="error">{save.error}</Alert> : null}
    </div>
  );
}
