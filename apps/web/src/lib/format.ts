/**
 * Shared display-layer formatting for the whole web client (PROJECTPLAN.md §7.1,
 * §13.3 V3-P1). Every user-facing number, money amount, percentage and date
 * passes through here so the app speaks one consistent dialect.
 *
 * **Locale-aware (V3-P1).** The active Intl locale is a module-level setting the
 * i18n runtime drives via {@link setFormatLocale} (`de-AT` for German, `en-GB`
 * for English, …), so numbers/dates follow the user's chosen language:
 * `1.234,56 €` / `15.01.2024` in de-AT, `1,234.56 €` / `15 Jan 2024` in en-GB.
 * Dates always render in the **Europe/Vienna** wall-clock (§5.5). Money stays
 * symbol-LAST in every locale (§7.1). The default is `de-AT` so pure unit tests
 * and any non-UI consumer get deterministic output without a provider; the live
 * app always sets the real locale before first paint.
 *
 * These helpers are pure and prop-driven — no React, no network — so they are
 * equally usable from components, tests and any future non-DOM consumer.
 */

/** Rendered in place of an absent or non-finite value. */
export const EM_DASH = '—';

/**
 * Discreet-mode placeholder (§13.5 V5-P13 arc (a)): renders in place of every
 * absolute money amount while the user has discreet mode ON. Three bullets keep
 * the width of a masked cell narrow enough not to distort layouts and are
 * unmistakably a mask (not confusable with `—` for missing data).
 */
export const DISCREET_MASK = '•••';

/**
 * Dates always display in Vienna wall-clock, regardless of host timezone (§5.5).
 *
 * Exported so a surface that lets an operator ENTER a timestamp can convert in
 * the same zone every readout renders in (#1909). A `<input type="datetime-local">`
 * speaks the browser's zone and nothing else, so without naming this constant a
 * composer would take "09:00" in one zone and every table on the page would
 * echo it back in another.
 */
export const DISPLAY_TIME_ZONE = 'Europe/Vienna';

/**
 * The active Intl locale. Defaults to `de-AT` (the app's original single dialect)
 * so tests and non-UI callers are deterministic; the i18n provider overrides it
 * to the user's locale before the first UI paint.
 */
let activeLocale = 'de-AT';

/** Switch the locale all formatters use (called by the i18n runtime). */
export function setFormatLocale(locale: string): void {
  activeLocale = locale;
}

/** The active Intl locale — exposed for tests/diagnostics. */
export function getFormatLocale(): string {
  return activeLocale;
}

/**
 * The active default money currency — the signed-in user's **base currency**
 * (§5.4, §13.3 V3-P10d). The auth runtime drives it from the session user
 * (EUR default, matching the API's default base), so every `formatMoney` /
 * `MoneyText` call that doesn't name a currency renders in the user's base —
 * which is exactly the denomination the API's converted figures arrive in.
 * Amounts that are NOT in the user's base (an asset's native price, the
 * EUR-native cash ledger) must keep passing their currency explicitly.
 */
let activeCurrency = 'EUR';

/** Switch the default money currency (called by the auth runtime). */
export function setMoneyCurrency(currency: string): void {
  activeCurrency = currency;
}

/** The active default money currency — the user's base (§5.4). */
export function getMoneyCurrency(): string {
  return activeCurrency;
}

/**
 * Discreet mode (§13.5 V5-P13 arc (a)) is a module-level flag the auth runtime
 * drives from the session user's `discreetMode` setting. While ON, every money
 * / unit-price / signed-money helper below returns the {@link DISCREET_MASK}
 * placeholder instead of the formatted amount — percentages, quantities, dates
 * and other relative values stay untouched so the user can still show the app
 * to others without exposing absolute numbers. Off by default so tests and any
 * non-UI consumer produce byte-identical output without a provider.
 */
let discreetMode = false;

/** Turn discreet mode on/off (called by the auth runtime + the profile toggle). */
export function setDiscreetMode(next: boolean): void {
  discreetMode = next;
}

/** Whether discreet mode is active — exposed for tests and non-format consumers. */
export function isDiscreetMode(): boolean {
  return discreetMode;
}

/**
 * ICU/CLDR separates a number from its currency/percent symbol with a narrow
 * no-break space (U+202F) or a regular no-break space (U+00A0) depending on the
 * locale and ICU version. Collapse both to a plain space so output is stable
 * across Node/browser ICU builds and predictable in DOM text assertions.
 */
function normalizeSpaces(value: string): string {
  return value.replace(/[\u00a0\u202f]/g, ' ');
}

/** Narrow type guard: present, a number, and finite (rejects NaN/±Infinity). */
function isFiniteNumber(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

/** Collapse `-0` to `0` so a computed delta never renders a stray leading minus. */
function withoutNegativeZero(value: number): number {
  return value === 0 ? 0 : value;
}

// ---------------------------------------------------------------------------
// Intl instances — memoised per active locale (and, for money, per ISO code),
// so switching languages never rebuilds a formatter that already exists.

interface LocaleFormatters {
  quantity: Intl.NumberFormat;
  smallPrice: Intl.NumberFormat;
  percent: Intl.NumberFormat;
  signedPercent: Intl.NumberFormat;
  signedDelta: Intl.NumberFormat;
  dateTime: Intl.DateTimeFormat;
  dateTimeSeconds: Intl.DateTimeFormat;
  date: Intl.DateTimeFormat;
  money: Map<string, Intl.NumberFormat>;
  compactMoney: Map<string, Intl.NumberFormat>;
}

const localeCache = new Map<string, LocaleFormatters>();

function formatters(): LocaleFormatters {
  let cached = localeCache.get(activeLocale);
  if (!cached) {
    cached = {
      // Asset quantities (fractional shares, crypto): up to 8 dp (a satoshi is
      // 1e-8), no forced trailing zeros — whole numbers render plain (§7.1 rule 3).
      quantity: new Intl.NumberFormat(activeLocale, {
        minimumFractionDigits: 0,
        maximumFractionDigits: 8,
      }),
      // Sub-cent unit prices (|value| < 0.01): up to 6 significant decimals so a
      // €0.000012 token price does not collapse to €0,00 (§7.1 rule 4). Trailing
      // zeros are not padded, so 0.000012 stays "0,000012".
      smallPrice: new Intl.NumberFormat(activeLocale, {
        maximumSignificantDigits: 6,
      }),
      // Percent/weight: callers pass a 0–100 magnitude, so divide by 100 — `style:
      // 'percent'` scales the input internally and supplies the locale-correct
      // symbol. Two decimals app-wide (§7.1 rule 2).
      percent: new Intl.NumberFormat(activeLocale, {
        style: 'percent',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
      // Signed percent delta — `exceptZero` prepends `+`/`-`, nothing for zero.
      signedPercent: new Intl.NumberFormat(activeLocale, {
        style: 'percent',
        signDisplay: 'exceptZero',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
      // Signed plain-number delta (non-currency), always 2 dp.
      signedDelta: new Intl.NumberFormat(activeLocale, {
        signDisplay: 'exceptZero',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }),
      dateTime: new Intl.DateTimeFormat(activeLocale, {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: DISPLAY_TIME_ZONE,
      }),
      dateTimeSeconds: new Intl.DateTimeFormat(activeLocale, {
        dateStyle: 'medium',
        timeStyle: 'medium',
        timeZone: DISPLAY_TIME_ZONE,
      }),
      date: new Intl.DateTimeFormat(activeLocale, {
        dateStyle: 'medium',
        timeZone: DISPLAY_TIME_ZONE,
      }),
      money: new Map(),
      compactMoney: new Map(),
    };
    localeCache.set(activeLocale, cached);
  }
  return cached;
}

/**
 * `roundingMode` is a valid runtime Intl option (ES2023) but is absent from this
 * TypeScript lib's `NumberFormatOptions`; widen locally so we can pin it.
 */
type NumberFormatOptionsWithRounding = Intl.NumberFormatOptions & {
  roundingMode?: 'halfExpand';
};

function moneyFormatter(currency: string): Intl.NumberFormat {
  const cache = formatters().money;
  let formatter = cache.get(currency);
  if (!formatter) {
    const options: NumberFormatOptionsWithRounding = {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
      // Fiat money is always half-up (round half away from zero) and never
      // floored (§7.1 rule 1): 2,125 → 2,13, -2,125 → -2,13. This is ICU's
      // default, pinned explicitly so the binding rule is not ICU-version-dependent.
      roundingMode: 'halfExpand',
    };
    formatter = new Intl.NumberFormat(activeLocale, options);
    cache.set(currency, formatter);
  }
  return formatter;
}

/**
 * Compact money for a dense surface such as a chart axis: ICU's own
 * short-compact notation, so the magnitude abbreviation follows the ACTIVE
 * locale's own conventions (`1.2m` in en-GB, `1,2 Mio.` in de-AT) instead of a
 * hardcoded `M`/`k` pair. CLDR is the authority on which magnitudes a locale
 * abbreviates at all — German short-compact abbreviates millions but writes
 * thousands out in full — so we take its answer rather than invent one.
 *
 * At most one decimal, and none when the value is whole (`999 €`, not `999,0 €`).
 * Cached per locale + ISO code like {@link moneyFormatter}.
 */
function compactMoneyFormatter(currency: string): Intl.NumberFormat {
  const cache = formatters().compactMoney;
  let formatter = cache.get(currency);
  if (!formatter) {
    formatter = new Intl.NumberFormat(activeLocale, {
      style: 'currency',
      currency,
      notation: 'compact',
      compactDisplay: 'short',
      minimumFractionDigits: 0,
      maximumFractionDigits: 1,
    });
    cache.set(currency, formatter);
  }
  return formatter;
}

/**
 * Re-compose ICU parts as symbol-LAST (§7.1), which Intl itself only does in
 * some locales: drop the currency part and the spacing literal beside it, keep
 * everything else (grouping, decimals, minus placement, a compact suffix like
 * `Mio.`) exactly as ICU produced it, then append ` <symbol>`.
 */
function symbolLast(parts: Intl.NumberFormatPart[], currency: string): string {
  const symbol = parts.find((part) => part.type === 'currency')?.value ?? currency;
  const numeric = parts
    .filter((part, index, all) => {
      if (part.type === 'currency') return false;
      // Drop the spacing literal that sits directly beside the currency symbol.
      const beside = all[index - 1]?.type === 'currency' || all[index + 1]?.type === 'currency';
      return !(part.type === 'literal' && beside);
    })
    .map((part) => part.value)
    .join('');
  return normalizeSpaces(`${numeric} ${symbol}`);
}

/** The locale's rendered currency symbol (`€`, `$`, `CHF`), for symbol-last composition. */
function currencySymbolFor(currency: string): string {
  const parts = moneyFormatter(currency).formatToParts(0);
  return parts.find((part) => part.type === 'currency')?.value ?? currency;
}

// ---------------------------------------------------------------------------

/**
 * Money, symbol-last, always 2 dp: `formatMoney(1234.56)` → `"1.234,56 €"`
 * (de-AT, EUR base), `formatMoney(-50, 'USD')` → `"-50,00 $"`. The currency
 * defaults to the user's **base currency** ({@link setMoneyCurrency}) — pass it
 * explicitly for amounts in any other denomination (native asset prices, the
 * EUR-native cash ledger).
 *
 * Intl currency output is often symbol-*first* (`€ 1.234,56`), but PROJECTPLAN
 * §7.1 mandates symbol-*last* (`1.234,56 €`) in every locale. We therefore format
 * via `formatToParts`, drop the currency part and the literal separator adjacent
 * to it, and re-append ` <symbol>`. This keeps the number formatting (grouping,
 * decimals, minus placement) exactly as ICU produces it for the active locale.
 *
 * Returns {@link EM_DASH} for `null`/`undefined`/`NaN`/`Infinity`.
 */
export function formatMoney(value: number | null | undefined, currency?: string): string {
  if (!isFiniteNumber(value)) return EM_DASH;
  // Discreet mode (§13.5 V5-P13 arc (a)) — mask the amount so the SPA never
  // paints an absolute value on any surface. Percent/quantity/date helpers are
  // deliberately untouched: relative values stay live.
  if (discreetMode) return DISCREET_MASK;
  currency ??= activeCurrency;

  return symbolLast(moneyFormatter(currency).formatToParts(withoutNegativeZero(value)), currency);
}

/**
 * Money abbreviated for a chart axis, symbol-last and locale-aware:
 * `formatCompactMoney(1_200_000)` → `"1,2 Mio. €"` (de-AT, EUR base),
 * `"1.2m US$"` (en-GB, USD base — ICU's en-GB symbol for USD is `US$`, and the
 * magnitude suffix is lowercase). The currency defaults to the user's **base currency**
 * ({@link setMoneyCurrency}) exactly like {@link formatMoney} — an axis that
 * hardcodes one labels the curve with a currency it never checked.
 *
 * Masked in discreet mode and {@link EM_DASH} for non-finite input, like every
 * other absolute-amount helper here.
 */
export function formatCompactMoney(value: number | null | undefined, currency?: string): string {
  if (!isFiniteNumber(value)) return EM_DASH;
  if (discreetMode) return DISCREET_MASK;
  currency ??= activeCurrency;
  return symbolLast(
    compactMoneyFormatter(currency).formatToParts(withoutNegativeZero(value)),
    currency,
  );
}

/**
 * An asset quantity (§7.1 rule 3) — whole numbers render plain, fractional up to
 * **8 dp** with trailing zeros trimmed (crypto): `formatQuantity(12)` → `"12"`,
 * `formatQuantity(1.5)` → `"1,5"`, `formatQuantity(0.12345678)` → `"0,12345678"`.
 * Returns {@link EM_DASH} for absent/non-finite values.
 */
export function formatQuantity(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return EM_DASH;
  return normalizeSpaces(formatters().quantity.format(withoutNegativeZero(value)));
}

/**
 * A per-unit price (§7.1 rule 4), symbol-last. A sub-cent price keeps precision:
 * for `0 < |value| < 0.01` it renders up to **6 significant decimals**
 * (`formatUnitPrice(0.000012)` → `"0,000012 €"`) so a micro-cap token price is
 * never rounded away to `0,00 €`; every other value (including exactly `0`)
 * follows the 2 dp money rule (`formatUnitPrice(12.5)` → `"12,50 €"`). The
 * currency defaults to the user's base ({@link setMoneyCurrency}); pass an
 * asset's native currency explicitly. Returns {@link EM_DASH} for non-finite input.
 */
export function formatUnitPrice(value: number | null | undefined, currency?: string): string {
  if (!isFiniteNumber(value)) return EM_DASH;
  if (discreetMode) return DISCREET_MASK;
  currency ??= activeCurrency;
  const v = withoutNegativeZero(value);
  if (v !== 0 && Math.abs(v) < 0.01) {
    return normalizeSpaces(`${formatters().smallPrice.format(v)} ${currencySymbolFor(currency)}`);
  }
  return formatMoney(v, currency);
}

/**
 * A percentage/weight given as a 0–100 magnitude, 2 dp (§7.1 rule 2):
 * `formatPercent(2.5)` → `"2,50 %"`, `formatPercent(-2.5)` → `"-2,50 %"`.
 * Returns {@link EM_DASH} for absent/non-finite values.
 */
export function formatPercent(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return EM_DASH;
  return normalizeSpaces(formatters().percent.format(withoutNegativeZero(value) / 100));
}

/** Alias of {@link formatPercent} — a conglomerate position weight (0–100). */
export const formatWeight = formatPercent;

/**
 * A signed money delta — `formatSignedMoney(12.5, 'USD')` → `"+12,50 $"`,
 * `-12.5` → `"−12,50 $"` (U+2212 minus, matching the app's delta typography).
 * Returns {@link EM_DASH} for absent/non-finite values.
 *
 * The sign lives INSIDE the helper on purpose. Prepending it at the call site
 * — `${x > 0 ? '+' : '−'}${formatMoney(Math.abs(x))}` — renders `+•••` / `−•••`
 * under discreet mode, which leaks the direction of an amount the mode is
 * hiding. Same rule `MoneyText` follows for its `signed` prop (§6.16); the
 * discreet-mode gate fails a sign literal next to a money helper anywhere else.
 */
export function formatSignedMoney(value: number | null | undefined, currency?: string): string {
  if (!isFiniteNumber(value)) return EM_DASH;
  if (discreetMode) return DISCREET_MASK;
  const magnitude = formatMoney(Math.abs(value), currency);
  return `${withoutNegativeZero(value) < 0 ? '−' : '+'}${magnitude}`;
}

/**
 * A signed percentage delta (0–100 magnitude), 2 dp, explicit `+` for gains:
 * `formatSignedPercent(2.5)` → `"+2,50 %"`, `-1.5` → `"-1,50 %"`, `0` → `"0,00 %"`.
 * Returns {@link EM_DASH} for absent/non-finite values.
 */
export function formatSignedPercent(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return EM_DASH;
  return normalizeSpaces(formatters().signedPercent.format(withoutNegativeZero(value) / 100));
}

/**
 * A signed plain-number delta, always 2 dp, explicit `+` for gains:
 * `formatSignedDelta(1.25)` → `"+1,25"`, `-50` → `"-50,00"`, `0` → `"0,00"`.
 * Returns {@link EM_DASH} for absent/non-finite values.
 */
export function formatSignedDelta(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return EM_DASH;
  // The signed-delta helper is used almost exclusively for money-shaped deltas
  // (a P/L number rendered without a currency symbol). Mask under discreet
  // mode so a raw "+1.234,56" never leaks through where a MoneyText would have
  // been masked.
  if (discreetMode) return DISCREET_MASK;
  return normalizeSpaces(formatters().signedDelta.format(withoutNegativeZero(value)));
}

/** ISO timestamp → localised date + time (Vienna), or {@link EM_DASH} when absent/invalid. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return EM_DASH;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? EM_DASH : formatters().dateTime.format(date);
}

/** ISO timestamp → localised date + time including seconds, or {@link EM_DASH} when absent/invalid. */
export function formatDateTimeSeconds(iso: string | null | undefined): string {
  if (!iso) return EM_DASH;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? EM_DASH : formatters().dateTimeSeconds.format(date);
}

// Cached per locale — Intl formatter construction is expensive and this runs
// once per row per render. Rebuilt only when the language switches.
let relativeFormatter: Intl.RelativeTimeFormat | null = null;
let relativeFormatterLocale = '';

function relativeTimeFormatter(): Intl.RelativeTimeFormat {
  const locale = getFormatLocale();
  if (!relativeFormatter || relativeFormatterLocale !== locale) {
    relativeFormatter = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
    relativeFormatterLocale = locale;
  }
  return relativeFormatter;
}

/** ISO timestamp of a past event → short relative label ("5 minutes ago", "yesterday"). */
export function formatRelativeTime(iso: string): string {
  const formatter = relativeTimeFormatter();
  const diffMs = new Date(iso).getTime() - Date.now();
  const diffMinutes = Math.round(diffMs / 60_000);
  if (Math.abs(diffMinutes) < 60) return formatter.format(diffMinutes, 'minute');
  const diffHours = Math.round(diffMinutes / 60);
  if (Math.abs(diffHours) < 24) return formatter.format(diffHours, 'hour');
  const diffDays = Math.round(diffHours / 24);
  return formatter.format(diffDays, 'day');
}

/** `YYYY-MM-DD` in the display zone — `en-CA` renders exactly that, in any locale. */
const DISPLAY_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: DISPLAY_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * The calendar day an instant falls on IN THE DISPLAY ZONE, as `YYYY-MM-DD`
 * (#1792).
 *
 * `new Date().toISOString().slice(0, 10)` is the UTC day, which is a DIFFERENT
 * day between 00:00 and 02:00 Vienna — so a form pre-filled from it offered
 * yesterday's date while every list on the screen already showed today's, and a
 * movement recorded then was counted in a month the ledger did not display it
 * in. Any `<input type="date">` whose value the ledger will render back has to
 * come from here.
 */
export function displayZoneDay(at: Date = new Date()): string {
  return DISPLAY_DAY.format(at);
}

/**
 * The display-zone day an ISO timestamp is RENDERED on — the other side of every
 * comparison {@link displayZoneDay} supplies the boundary for (#1827 fixed the
 * boundary and left this side as the UTC substring). A `…T23:30:00.000Z` stamp
 * that `formatDate` prints as 06.09.2026 has to FILTER as the 6th too, or it
 * vanishes on the very day the reader's calendar shows for it.
 *
 * Null when absent or unparseable, the same convention `formatDate` handles with
 * an em dash — the caller decides what an undated row means.
 */
export function displayZoneDayOf(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : displayZoneDay(date);
}

/**
 * The calendar month an instant falls in, in the display zone, as `YYYY-MM` —
 * the key the cash surfaces ask the server for. It is the server's own period
 * key (`cashBudgetService.periodKeyFor`), so the month a page opens on is the
 * month the ledger dates its newest row into.
 */
export function displayZoneMonth(at: Date = new Date()): string {
  return displayZoneDay(at).slice(0, 7);
}

/** ISO timestamp → localised date (Vienna), or {@link EM_DASH} when absent/invalid. */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return EM_DASH;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? EM_DASH : formatters().date.format(date);
}
