import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type {
  AdminNotificationTrackingOverview,
  AdminTrackedNotificationListResponse,
  MeResponse,
  StoredTrackedNotification,
} from '@bettertrack/contracts';

vi.mock('../../lib/adminApi');
import * as api from '../../lib/adminApi';
import { I18nProvider } from '../../i18n';
import { ApiError } from '../../lib/apiClient';
import { formatDateTimeSeconds } from '../../lib/format';
import { AuthProvider } from '../AuthContext';
import { PhoneNotificationsPage } from './PhoneNotificationsPage';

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

const PATH = '/admin/phone-notifications';
const MARA = '00000000-0000-4000-8000-000000000001';
const TILO = '00000000-0000-4000-8000-000000000002';
const BANK = 'at.examplebank.app';
const BROKER = 'com.example.broker';
const LIVE_CADENCE_MS = 30_000;

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function overview(lastReceivedAt = ago(5)): AdminNotificationTrackingOverview {
  return {
    users: [
      {
        userId: MARA,
        username: 'mara',
        betaProgram: false,
        stored: 3,
        deleted: 2,
        lastReceivedAt,
        apps: [
          { packageName: BANK, appLabel: 'Example Bank', count: 2, lastReceivedAt },
          { packageName: BROKER, appLabel: 'Broker', count: 1, lastReceivedAt: ago(600) },
        ],
      },
      {
        userId: TILO,
        username: 'tilo',
        betaProgram: true,
        stored: 0,
        deleted: 0,
        lastReceivedAt: null,
        apps: [],
      },
    ],
  };
}

function record(
  index: number,
  over: Partial<StoredTrackedNotification> = {},
): StoredTrackedNotification {
  return {
    deleted: false,
    id: `00000000-0000-7000-8000-00000000000${index}`,
    receivedAt: ago(5),
    postedAt: '2026-12-26T10:00:07.000Z',
    packageName: BANK,
    appLabel: 'Example Bank',
    content: { title: `Payment ${index}`, text: 'Card payment of 12.34 EUR' },
    device: null,
    ...over,
  };
}

const page = (
  notifications: StoredTrackedNotification[],
  nextBefore: string | null = null,
): AdminTrackedNotificationListResponse => ({
  userId: MARA,
  username: 'mara',
  notifications,
  nextBefore,
});

function Location() {
  const { pathname, search } = useLocation();
  return <output data-testid="location">{pathname + search}</output>;
}

function renderPage(search = '', locale: 'en' | 'de' = 'en') {
  return render(
    <I18nProvider initialLocale={locale}>
      <MemoryRouter initialEntries={[PATH + search]}>
        <AuthProvider>
          <PhoneNotificationsPage />
          <Location />
        </AuthProvider>
      </MemoryRouter>
    </I18nProvider>,
  );
}

const url = () => screen.getByTestId('location').textContent;
const rowTitles = () =>
  screen
    .getAllByRole('button', { name: /Payment/ })
    .map((row) => /Payment \d/.exec(row.textContent!)![0]);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.getMe).mockResolvedValue(admin);
  vi.mocked(api.getStats).mockResolvedValue({
    userCount: 2,
    pendingRegistrationCount: 0,
    pendingInviteCount: 0,
  } as never);
  vi.mocked(api.getNotificationTrackingOverview).mockResolvedValue(overview());
  vi.mocked(api.listTrackedNotifications).mockResolvedValue(page([record(1), record(2)]));
});

afterEach(() => {
  vi.useRealTimers();
});

test('says for every person whether collection works, without reading a record', async () => {
  renderPage();

  const mara = (
    await screen.findByRole('link', { name: 'Show the notifications of mara' })
  ).closest('tr')!;
  expect(within(mara).getByText('Beta off')).toBeInTheDocument();
  expect(within(mara).getByText('5 minutes ago')).toHaveAttribute(
    'title',
    formatDateTimeSeconds(overview().users[0]!.lastReceivedAt),
  );
  expect(within(mara).getAllByRole('cell')[2]).toHaveTextContent('3');
  expect(within(mara).getAllByRole('cell')[3]).toHaveTextContent('2');
  expect(
    within(mara)
      .getAllByRole('listitem')
      .map((app) => app.textContent),
  ).toEqual(['Example Bank2', 'Broker1']);

  // In the program but silent: the case the page exists for.
  const tilo = screen.getByText('tilo').closest('tr')!;
  expect(within(tilo).getByText('Beta on')).toBeInTheDocument();
  expect(within(tilo).getByText('Nothing yet')).toBeInTheDocument();

  expect(screen.getByRole('button', { name: 'Export notifications' })).toBeInTheDocument();
  expect(api.listTrackedNotifications).not.toHaveBeenCalled();
});

test('has its own empty state, and an error can be retried', async () => {
  vi.mocked(api.getNotificationTrackingOverview)
    .mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'server text'))
    .mockResolvedValue({ users: [] });
  renderPage();

  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  expect(await screen.findByText(/Nobody is in the beta program/)).toBeInTheDocument();
  expect(screen.queryByText('server text')).not.toBeInTheDocument();
});

test('opening a person and filtering by app keep their place in the URL', async () => {
  renderPage('?live=off');

  await userEvent.click(
    await screen.findByRole('link', { name: 'Show the notifications of mara' }),
  );
  expect(await screen.findByRole('button', { name: /Payment 1/ })).toBeInTheDocument();
  expect(url()).toBe(`${PATH}?live=off&person=${MARA}`);
  expect(screen.getByText('3 stored · 2 deleted by the person')).toBeInTheDocument();
  expect(screen.getByText('2 of 3 shown')).toBeInTheDocument();

  vi.mocked(api.listTrackedNotifications).mockResolvedValue(page([record(3)]));
  await userEvent.selectOptions(screen.getByRole('combobox', { name: 'App' }), BROKER);
  expect(await screen.findByRole('button', { name: /Payment 3/ })).toBeInTheDocument();
  expect(url()).toBe(`${PATH}?live=off&person=${MARA}&app=${BROKER}`);
  expect(api.listTrackedNotifications).toHaveBeenLastCalledWith(
    MARA,
    { packageName: BROKER },
    expect.anything(),
  );

  await userEvent.click(screen.getByRole('link', { name: /All people/ }));
  expect(await screen.findByText('tilo')).toBeInTheDocument();
  expect(url()).toBe(`${PATH}?live=off`);
});

test('a link opens the same person and filter', async () => {
  renderPage(`?person=${MARA}&app=${BANK}`);

  expect(await screen.findByRole('button', { name: /Payment 1/ })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'App' })).toHaveValue(BANK));
  expect(api.listTrackedNotifications).toHaveBeenCalledTimes(1);
  expect(api.listTrackedNotifications).toHaveBeenCalledWith(
    MARA,
    { packageName: BANK },
    expect.anything(),
  );
});

test('loads older records on request and says when that fails', async () => {
  vi.mocked(api.listTrackedNotifications)
    .mockResolvedValueOnce(page([record(1), record(2)], record(2).id))
    .mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'server text'))
    .mockResolvedValueOnce(page([record(3)]));
  renderPage(`?person=${MARA}`);

  const more = await screen.findByRole('button', { name: 'Load more' });
  await userEvent.click(more);
  expect(await screen.findByText(/Could not load more notifications/)).toBeInTheDocument();
  expect(rowTitles()).toEqual(['Payment 1', 'Payment 2']);

  await userEvent.click(more);
  await waitFor(() => expect(rowTitles()).toEqual(['Payment 1', 'Payment 2', 'Payment 3']));
  expect(api.listTrackedNotifications).toHaveBeenLastCalledWith(MARA, { before: record(2).id });
  expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
});

test('the live timer reads the overview only; new records wait for the operator', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  renderPage(`?person=${MARA}`);
  expect(await screen.findByRole('button', { name: /Payment 1/ })).toBeInTheDocument();
  expect(screen.queryByText('New notifications have arrived.')).not.toBeInTheDocument();

  vi.mocked(api.getNotificationTrackingOverview).mockResolvedValue(overview(ago(-1)));
  await act(() => vi.advanceTimersByTimeAsync(LIVE_CADENCE_MS));
  expect(await screen.findByText('New notifications have arrived.')).toBeInTheDocument();
  expect(api.getNotificationTrackingOverview).toHaveBeenCalledTimes(2);
  expect(api.listTrackedNotifications).toHaveBeenCalledTimes(1);

  vi.mocked(api.listTrackedNotifications).mockResolvedValue(
    page([record(3, { receivedAt: ago(-2) }), record(1), record(2)]),
  );
  await user.click(screen.getByRole('button', { name: 'Show them' }));
  await waitFor(() => expect(rowTitles()).toEqual(['Payment 3', 'Payment 1', 'Payment 2']));
  expect(screen.queryByText('New notifications have arrived.')).not.toBeInTheDocument();

  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(api.listTrackedNotifications).toHaveBeenCalledTimes(3));
});

test('opening a record shows everything that was stored, and copies it as JSON', async () => {
  const full = record(1, {
    receivedAt: '2026-12-26T10:00:09.000Z',
    content: {
      title: 'Payment 1',
      text: 'Short text',
      bigText: 'First line\nSecond line',
      subText: 'Current account',
      lines: ['Line one', 'Line two'],
      messages: [{ sender: 'Bank desk', text: 'Please confirm', at: null }],
      actions: ['Approve', 'Decline'],
      notificationKey: 'bank|7|payments',
      channelId: 'payments',
      isOngoing: false,
      isUpdate: true,
      extras: { 'android.progress': '0' },
    },
    device: { manufacturer: 'Acme', model: 'Phone 3', androidVersion: '16', appVersion: '1.2.0' },
  });
  vi.mocked(api.listTrackedNotifications).mockResolvedValue(page([full]));
  const user = userEvent.setup();
  const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  renderPage(`?person=${MARA}`);

  const row = await screen.findByRole('button', { name: /Payment 1/ });
  expect(within(row).getByText('Update')).toBeInTheDocument();
  await user.click(row);

  const dialog = screen.getByRole('dialog', { name: 'Example Bank' });
  for (const text of [
    'Short text',
    'Current account',
    'Line one',
    'Line two',
    'Bank desk',
    'Please confirm',
    'Approve',
    'Decline',
    'Update of an earlier notification',
    formatDateTimeSeconds(full.postedAt),
    formatDateTimeSeconds(full.receivedAt),
    'Acme Phone 3 · Android 16 · BetterTrack 1.2.0',
  ]) {
    expect(within(dialog).getByText(text)).toBeInTheDocument();
  }
  expect(within(dialog).getByText(/First line/)).toHaveTextContent('First line Second line');
  // Technical fields and extras are there, folded away.
  for (const text of ['bank|7|payments', BANK, 'android.progress']) {
    expect(within(dialog).getByText(text).closest('details')).not.toHaveAttribute('open');
  }

  await user.click(within(dialog).getByRole('button', { name: 'Copy JSON' }));
  expect(JSON.parse(writeText.mock.calls[0]![0])).toEqual(full);
  expect(await within(dialog).findByText('Copied')).toBeInTheDocument();

  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(row).toHaveFocus();
});

test('a refused clipboard is said, not swallowed', async () => {
  const user = userEvent.setup();
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
  renderPage(`?person=${MARA}`);
  await user.click(await screen.findByRole('button', { name: /Payment 1/ }));
  await user.click(screen.getByRole('button', { name: 'Copy JSON' }));
  expect(await screen.findByText(/Could not copy/)).toBeInTheDocument();
});

test('a person without records and an unknown person each say so', async () => {
  vi.mocked(api.listTrackedNotifications).mockResolvedValueOnce(page([]));
  const empty = renderPage(`?person=${TILO}`);
  expect(
    await screen.findByText('No notifications are stored for this person.'),
  ).toBeInTheDocument();
  empty.unmount();

  vi.mocked(api.listTrackedNotifications).mockRejectedValueOnce(
    new ApiError(404, 'USER_NOT_FOUND', 'User not found.'),
  );
  renderPage('?person=00000000-0000-4000-8000-000000000009');
  expect(await screen.findByText('This account no longer exists.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: /All people/ })).toHaveAttribute('href', PATH);
});

test('is localized', async () => {
  renderPage('', 'de');
  expect(
    await screen.findByRole('heading', { level: 1, name: 'Handy-Benachrichtigungen' }),
  ).toBeInTheDocument();
  expect(await screen.findByText('Noch nichts')).toBeInTheDocument();
  expect(screen.getByText('vor 5 Minuten')).toBeInTheDocument();
});
