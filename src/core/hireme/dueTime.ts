/**
 * How a client and a board name the time a job is due. Always in UTC: the briefing is written
 * on the server, which cannot know the contractor's clock, so it names the one every clock
 * can be set against.
 *
 * SERVER ONLY by discipline, as the board and the briefings are.
 */

const MINUTE_MS = 60_000;

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

const twoDigits = (value: number): string => String(value).padStart(2, '0');

/** The hour and minute of `at`, in UTC: `09:05`. */
export const utcClock = (at: number): string => {
  const date = new Date(at);
  return `${twoDigits(date.getUTCHours())}:${twoDigits(date.getUTCMinutes())}`;
};

/** The day of `at`, in UTC: `8 December`. */
export const utcDay = (at: number): string => {
  const date = new Date(at);
  return `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
};

/** The whole hours and minutes from `now` until `at`, never below nothing: `1h 59m`. */
export const timeLeft = (at: number, now: number): string => {
  const minutes = Math.max(0, Math.floor((at - now) / MINUTE_MS));
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};
