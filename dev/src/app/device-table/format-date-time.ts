/** Full local date and time for a Unix-seconds timestamp, e.g. "14 Nov 2023, 22:13". */
export function formatDateTime(unixSeconds: number, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(
    new Date(unixSeconds * 1000),
  );
}
