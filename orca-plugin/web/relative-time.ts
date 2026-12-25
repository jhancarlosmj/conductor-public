// How a relative time reads, as Orca writes it: the largest of days, hours, minutes and
// seconds that fits, truncated; `duration` as a narrow unit ("11d"), `long` in words with
// "yesterday" and the like, and the default narrow ("11d ago").

export type RelativeTimeFormat = 'long' | 'short' | 'duration';

const UNITS = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
  ['second', 1_000],
] as const;

export function relativeTime(
  at: number,
  now: number,
  format: RelativeTimeFormat | undefined,
  locale: string,
): string {
  const span = at - now;
  const [unit, size] = UNITS.find(([, ms]) => Math.abs(span) >= ms) ?? UNITS[3];
  const value = Math.trunc(span / size);
  if (format === 'duration') {
    return new Intl.NumberFormat(locale, { style: 'unit', unit, unitDisplay: 'narrow' }).format(
      Math.abs(value),
    );
  }
  return new Intl.RelativeTimeFormat(locale, {
    numeric: format === 'long' ? 'auto' : 'always',
    style: format === 'long' ? 'long' : 'narrow',
  }).format(value, unit);
}
