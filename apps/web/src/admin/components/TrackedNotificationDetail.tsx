import { useState, type ReactNode } from 'react';

import type { StoredTrackedNotification } from '@bettertrack/contracts';

import { useT } from '../../i18n';
import { formatDateTimeSeconds } from '../../lib/format';
import { Modal } from './Modal';
import {
  EDGE_TOP,
  FOCUS,
  SURFACE_WELL,
  TEXT_BODY,
  TEXT_MICRO,
  TEXT_MONO,
  TEXT_MUTED,
  TEXT_NUM,
} from './tokens';
import { Alert, Button, KeyValueList, cx } from './ui';

const TEXT_FIELDS = [
  'title',
  'text',
  'bigTitle',
  'bigText',
  'subText',
  'infoText',
  'summaryText',
  'tickerText',
] as const;
const TECHNICAL_FIELDS = [
  'notificationKey',
  'groupKey',
  'channelId',
  'category',
  'template',
] as const;
const FLAG_FIELDS = ['isOngoing', 'isClearable', 'isGroupSummary'] as const;

/** Everything stored about one phone notification, read-only. */
export function TrackedNotificationDetail({
  record,
  onClose,
}: {
  record: StoredTrackedNotification;
  onClose: () => void;
}) {
  const t = useT();
  const label = (key: string) => t(`admin.phoneNotifications.detail.${key}`);
  const [copied, setCopied] = useState<boolean | null>(null);
  const { content, device } = record;

  const texts: { label: string; value: ReactNode }[] = TEXT_FIELDS.flatMap((field) =>
    content[field] ? [{ label: label(field), value: content[field] }] : [],
  );
  if (content.lines?.length) {
    texts.push({ label: label('lines'), value: <TextList items={content.lines} /> });
  }
  if (content.messages?.length) {
    texts.push({
      label: label('messages'),
      value: (
        <ul className="flex flex-col gap-1.5">
          {content.messages.map((message, index) => (
            <li key={index}>
              {message.sender || message.at ? (
                <span className={cx('block', TEXT_MUTED, TEXT_NUM)}>
                  {[message.sender, message.at ? formatDateTimeSeconds(message.at) : null]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              ) : null}
              {message.text}
            </li>
          ))}
        </ul>
      ),
    });
  }
  if (content.actions?.length) {
    texts.push({ label: label('actions'), value: <TextList items={content.actions} /> });
  }

  const deviceText = [
    [device?.manufacturer, device?.model].filter(Boolean).join(' '),
    device?.androidVersion ? `Android ${device.androidVersion}` : '',
    device?.appVersion ? `BetterTrack ${device.appVersion}` : '',
    device?.locale ?? '',
  ]
    .filter(Boolean)
    .join(' · ');

  const mono = (value: string) => <span className={TEXT_MONO}>{value}</span>;
  const technical = [
    { label: label('packageName'), value: mono(record.packageName) },
    ...TECHNICAL_FIELDS.flatMap((field) =>
      content[field] ? [{ label: label(field), value: mono(content[field]) }] : [],
    ),
    ...FLAG_FIELDS.flatMap((field) =>
      content[field] === undefined
        ? []
        : [{ label: label(field), value: t(content[field] ? 'common.yes' : 'common.no') }],
    ),
    { label: label('recordId'), value: mono(record.id) },
  ];
  const extras = Object.entries(content.extras ?? {});

  async function copy() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(record, null, 2));
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Modal title={record.appLabel} onClose={onClose} size="lg">
      {/* The body scrolls, not the dialog: a long message must not push the
          buttons, or the dialog's own top, off the screen. It takes the first
          focus, so the arrow keys scroll it and it opens at its start. */}
      <div
        role="region"
        aria-label={record.appLabel}
        tabIndex={0}
        className={cx('flex max-h-[calc(100dvh-14rem)] flex-col gap-4 overflow-y-auto pr-1', FOCUS)}
      >
        {texts.length > 0 ? (
          <Fields rows={texts} />
        ) : (
          <p className={TEXT_MUTED}>{label('noContent')}</p>
        )}

        <KeyValueList
          rows={[
            { label: label('postedAt'), value: formatDateTimeSeconds(record.postedAt) },
            { label: label('receivedAt'), value: formatDateTimeSeconds(record.receivedAt) },
            { label: label('kind'), value: label(content.isUpdate ? 'kindUpdate' : 'kindNew') },
            { label: label('device'), value: deviceText || label('deviceUnknown') },
          ]}
        />

        <Fold summary={label('technical')}>
          <Fields rows={technical} />
        </Fold>
        {extras.length > 0 ? (
          <Fold summary={t('admin.phoneNotifications.detail.extras', { count: extras.length })}>
            <Fields rows={extras.map(([key, value]) => ({ label: key, value }))} verbatimLabels />
          </Fold>
        ) : null}
      </div>

      {copied === false ? (
        <div className="mt-4">
          <Alert tone="error">{label('copyError')}</Alert>
        </div>
      ) : null}
      <div className={cx('mt-4 flex flex-wrap justify-end gap-2 pt-4', EDGE_TOP)}>
        <Button variant="secondary" onClick={() => void copy()}>
          <span aria-live="polite">{copied ? t('common.copied') : label('copyJson')}</span>
        </Button>
        <Button onClick={onClose}>{t('common.close')}</Button>
      </div>
    </Modal>
  );
}

function TextList({ items }: { items: readonly string[] }) {
  return (
    <ul className="flex flex-col gap-0.5">
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}

/** Label above value, line breaks kept: notification text is not a one-line figure. */
function Fields({
  rows,
  verbatimLabels = false,
}: {
  rows: readonly { label: string; value: ReactNode }[];
  /** The labels are Android keys, whose case matters. */
  verbatimLabels?: boolean;
}) {
  return (
    <dl className="flex flex-col gap-3">
      {rows.map((row) => (
        <div key={row.label} className="flex flex-col gap-0.5">
          <dt
            className={
              verbatimLabels ? cx(TEXT_MONO, 'wrap-anywhere text-neutral-500') : TEXT_MICRO
            }
          >
            {row.label}
          </dt>
          <dd className={cx(TEXT_BODY, 'whitespace-pre-wrap wrap-anywhere')}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Fold({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details className="text-[12px]">
      <summary className="cursor-pointer text-neutral-400 hover:text-neutral-200">
        {summary}
      </summary>
      <div className={cx('mt-2 border border-neutral-800 p-3', SURFACE_WELL)}>{children}</div>
    </details>
  );
}
