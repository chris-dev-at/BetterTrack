import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, test, vi } from 'vitest';

import {
  NOTIFICATION_TYPES,
  type AccountDefaultsResponse,
  type MeResponse,
  type NotificationMatrix,
} from '@bettertrack/contracts';

vi.mock('../../lib/adminApi');
import * as api from '../../lib/adminApi';
import { I18nProvider } from '../../i18n';
import { ApiError } from '../../lib/apiClient';
import { AuthProvider } from '../AuthContext';
import { AccountDefaultsPage } from './AccountDefaultsPage';

/**
 * The lean-default matrix every account starts with. Every cell ON here —
 * these tests care about column visibility, not the seed values.
 */
function makeMatrix(): NotificationMatrix {
  const routing = {
    inapp: true,
    email: true,
    telegram: true,
    discord: true,
    push: true,
    webpush: true,
  };
  return Object.fromEntries(
    NOTIFICATION_TYPES.map((type) => [type, { ...routing }]),
  ) as NotificationMatrix;
}

function makeDefaults(overrides: Partial<AccountDefaultsResponse> = {}): AccountDefaultsResponse {
  return {
    chatEnabled: true,
    defaultPortfolioVisibility: 'private',
    developerStatus: false,
    betaProgram: false,
    notificationMatrix: makeMatrix(),
    // V5-P0 kill-switch default: neither channel offered.
    channelsConfigurable: { telegram: false, discord: false },
    ...overrides,
  };
}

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

function renderPage(locale: 'en' | 'de' = 'en') {
  return render(
    <I18nProvider initialLocale={locale}>
      <MemoryRouter initialEntries={['/admin/account-defaults']}>
        <AuthProvider>
          <AccountDefaultsPage />
        </AuthProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getMe).mockResolvedValue(admin);
  vi.mocked(api.getTwoFactorStatus).mockResolvedValue({
    setupRequired: false,
    totpEnabled: true,
    totpPending: false,
    emailEnabled: false,
    twoFactorEmail: null,
    recoveryCodesRemaining: 8,
  });
});

test('kill-switch OFF: hides the Telegram + Discord matrix columns', async () => {
  vi.mocked(api.getAccountDefaults).mockResolvedValue(makeDefaults());

  renderPage();

  // Wait for the always-visible In-app column header to prove the matrix rendered.
  expect(await screen.findByRole('columnheader', { name: 'In-app' })).toBeInTheDocument();

  // The V4-P10 additive channel headers must NOT render.
  expect(screen.queryByRole('columnheader', { name: 'Telegram' })).not.toBeInTheDocument();
  expect(screen.queryByRole('columnheader', { name: 'Discord' })).not.toBeInTheDocument();

  // No per-type cell checkbox exists for either channel either.
  expect(
    screen.queryByRole('checkbox', { name: /friend\.request · Telegram/ }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole('checkbox', { name: /friend\.request · Discord/ }),
  ).not.toBeInTheDocument();
});

test('kill-switch ON: renders every matrix column', async () => {
  vi.mocked(api.getAccountDefaults).mockResolvedValue(
    makeDefaults({ channelsConfigurable: { telegram: true, discord: true } }),
  );

  renderPage();

  expect(await screen.findByRole('columnheader', { name: 'In-app' })).toBeInTheDocument();
  expect(screen.getByRole('columnheader', { name: 'Telegram' })).toBeInTheDocument();
  expect(screen.getByRole('columnheader', { name: 'Discord' })).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'friend.request · Telegram' })).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'friend.request · Discord' })).toBeInTheDocument();
});

test('renders the extracted admin copy in natural German', async () => {
  vi.mocked(api.getAccountDefaults).mockResolvedValue(makeDefaults());

  renderPage('de');

  expect(await screen.findByRole('heading', { name: 'Kontovorgaben' })).toBeInTheDocument();
  expect(await screen.findByRole('columnheader', { name: 'In der App' })).toBeInTheDocument();
  expect(
    screen.getByRole('checkbox', { name: 'Freundschaftsanfragen · In der App' }),
  ).toBeInTheDocument();
});

test('retries a failed defaults read', async () => {
  vi.mocked(api.getAccountDefaults)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(makeDefaults());
  const user = userEvent.setup();

  renderPage();

  await user.click(await screen.findByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('columnheader', { name: 'In-app' })).toBeInTheDocument();
  expect(api.getAccountDefaults).toHaveBeenCalledTimes(2);
});

test('localizes an API resource failure instead of rendering the server message', async () => {
  vi.mocked(api.getAccountDefaults).mockRejectedValue(
    new ApiError(503, 'UNAVAILABLE', 'Unable to reach the server. Check your connection.'),
  );

  renderPage('de');

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Etwas ist schiefgelaufen. Bitte versuche es erneut.',
  );
  expect(screen.queryByText(/Unable to reach the server/i)).not.toBeInTheDocument();
});

test('localizes an API mutation failure instead of rendering the server message', async () => {
  vi.mocked(api.getAccountDefaults).mockResolvedValue(makeDefaults());
  vi.mocked(api.updateAccountDefaults).mockRejectedValue(
    new ApiError(500, 'INTERNAL', 'The defaults could not be saved.'),
  );
  const user = userEvent.setup();

  renderPage('de');

  await user.click(await screen.findByRole('button', { name: 'Vorgaben speichern' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Etwas ist schiefgelaufen. Bitte versuche es erneut.',
  );
  expect(screen.queryByText(/defaults could not be saved/i)).not.toBeInTheDocument();
});

/**
 * The page IS a tab of the Product & Comms workspace since the W7c fold (#1406),
 * and this is what makes that true of the PAGE rather than only of the strip
 * component. `WorkspaceTabs.test.tsx` renders the strip on its own and
 * `AdminLayout.test.tsx` mounts route stubs, so without an assertion here
 * deleting `<WorkspaceTabs />` from this component left the whole suite green.
 */
test('renders the Product & Comms tab strip with this page as the current tab', async () => {
  renderPage();

  const nav = await screen.findByRole('navigation', { name: 'Product & Comms' });
  expect(within(nav).getByRole('link', { name: 'Account defaults' })).toHaveAttribute(
    'aria-current',
    'page',
  );
});
