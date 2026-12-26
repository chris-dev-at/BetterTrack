import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, test, vi } from 'vitest';

import type { MeResponse } from '@bettertrack/contracts';

vi.mock('../../lib/adminApi');
import * as api from '../../lib/adminApi';
import { I18nProvider, localizedMessage } from '../../i18n';
import { AuthProvider } from '../AuthContext';
import { ApiError } from '../../lib/apiClient';
import { BetaProgramSwitch } from './BetaProgramSwitch';
import { NotificationExportButton } from './NotificationExportButton';

const en = (key: string) => localizedMessage('en', `admin.betaProgram.${key}`);

const admin: MeResponse = {
  id: 'admin-1',
  email: 'admin@bettertrack.test',
  username: 'rootadmin',
  role: 'admin',
  status: 'active',
  mustChangePassword: false,
  pinEnabled: false,
  pinLockIdleMinutes: null,
  baseCurrency: 'EUR',
  locale: 'en',
  lastLoginAt: '2026-06-01T08:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const USER_ID = '00000000-0000-0000-0000-0000000000aa';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getMe).mockResolvedValue(admin);
});

test('the beta switch sends only the flag', async () => {
  vi.mocked(api.updateUser).mockResolvedValue({} as never);
  const onSaved = vi.fn();
  render(
    <I18nProvider initialLocale="en">
      <MemoryRouter>
        <AuthProvider>
          <BetaProgramSwitch userId={USER_ID} enabled={false} onSaved={onSaved} />
        </AuthProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
  await userEvent.click(await screen.findByRole('checkbox', { name: new RegExp(en('join')) }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(en('switchedOn')));
  expect(api.updateUser).toHaveBeenCalledWith(USER_ID, { betaProgram: true });
});

test('the export button downloads the data and reports a failure', async () => {
  const createObjectURL = vi.fn(() => 'blob:notifications');
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() }));
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  vi.mocked(api.exportNotificationTracking).mockResolvedValueOnce({
    format: 'bettertrack-notification-tracking',
    version: 1,
    exportedAt: '2026-12-26T10:00:00.000Z',
    users: [],
  });
  vi.mocked(api.exportNotificationTracking).mockRejectedValueOnce(
    new ApiError(500, 'INTERNAL', 'x'),
  );
  render(
    <I18nProvider initialLocale="en">
      <MemoryRouter>
        <AuthProvider>
          <NotificationExportButton />
        </AuthProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
  const button = await screen.findByRole('button', { name: en('export') });
  await userEvent.click(button);
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  expect(createObjectURL).toHaveBeenCalledTimes(1);

  await userEvent.click(button);
  expect(await screen.findByText(en('exportError'))).toBeInTheDocument();
  vi.unstubAllGlobals();
  click.mockRestore();
});
