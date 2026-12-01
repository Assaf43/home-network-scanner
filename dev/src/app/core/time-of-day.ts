/** Local 24-hour time of day for a Unix-seconds timestamp, e.g. "09:05". */
export function formatTimeOfDay(unixSeconds: number, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(
    new Date(unixSeconds * 1000),
  );
}
