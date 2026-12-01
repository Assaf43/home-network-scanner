const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;

/** English "how long ago" text. Units are floored; the future and under 5 s count as "just now". */
export function relativeTime(nowSec: number, thenSec: number): string {
  const diff = nowSec - thenSec;
  if (diff < 5) return 'just now';
  if (diff < MINUTE) return `${Math.floor(diff)} s ago`;
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} min ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)} h ago`;
  const days = Math.floor(diff / DAY);
  return days === 1 ? '1 day ago' : `${days} days ago`;
}
