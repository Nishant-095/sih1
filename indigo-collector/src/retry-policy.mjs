export const RETRY_DELAY_MS = 5 * 60 * 1000;
const MAX_RETRY_AFTER_SECONDS = 2 ** 31 - 1;

const MONTHS = new Map(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((name, index) => [name, index]));
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function parseHttpDate(value, referenceMs) {
  if (!Number.isFinite(new Date(referenceMs).getTime())) return null;
  let match, weekday, day, month, year, hour, minute, second;
  if ((match = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value))) {
    [, weekday, day, month, year, hour, minute, second] = match;
  } else if ((match = /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value))) {
    [, weekday, day, month, year, hour, minute, second] = match;
    const currentYear = new Date(referenceMs).getUTCFullYear();
    year = Math.floor(currentYear / 100) * 100 + Number(year);
    if (year > currentYear + 50) year -= 100;
    else if (year < currentYear - 50) year += 100;
    weekday = weekday.slice(0, 3);
  } else if ((match = /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:([0-9]{2})| ([0-9])) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(value))) {
    weekday = match[1]; month = match[2]; day = match[3] || match[4];
    hour = match[5]; minute = match[6]; second = match[7]; year = match[8];
  } else return null;

  day = Number(day); year = Number(year); hour = Number(hour);
  minute = Number(minute); second = Number(second); month = MONTHS.get(month);
  if (!Number.isInteger(month) || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60)
    return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month, day);
  date.setUTCHours(hour, minute, Math.min(second, 59), 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day ||
      date.getUTCHours() !== hour || date.getUTCMinutes() !== minute ||
      date.getUTCSeconds() !== Math.min(second, 59) || WEEKDAYS[date.getUTCDay()] !== weekday.slice(0, 3))
    return null;
  return date.getTime() + (second === 60 ? 1000 : 0);
}

export function safeParseRetryAfter(value, at = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const header = value.trim();
  let seconds;
  if (/^\d+$/.test(header)) seconds = Number(header);
  else {
    const reference = typeof at === 'number' ? at : Date.parse(at);
    if (!Number.isFinite(reference)) return null;
    const retryAt = parseHttpDate(header, reference);
    if (!Number.isFinite(retryAt)) return null;
    seconds = Math.ceil((retryAt - reference) / 1000);
  }
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > MAX_RETRY_AFTER_SECONDS) return null;
  return seconds;
}

const defaultSleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

export async function waitForRetry(milliseconds = RETRY_DELAY_MS, {
  isCancelled = () => false,
  pollMs = 250,
  sleep = defaultSleep,
  now = Date.now
} = {}) {
  if (!Number.isFinite(milliseconds) || milliseconds < 0)
    throw new RangeError('Retry delay must be a finite, non-negative number');
  if (!Number.isFinite(pollMs) || pollMs <= 0)
    throw new RangeError('Retry cancellation poll interval must be a positive number');

  const startedAt = now();
  while (true) {
    if (isCancelled()) throw Object.assign(new Error('Collection cancelled during retry delay'), {
      code: 'COLLECTION_CANCELLED'
    });
    const remaining = milliseconds - (now() - startedAt);
    if (remaining <= 0) return;
    await sleep(Math.min(pollMs, remaining));
  }
}
