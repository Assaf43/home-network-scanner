/** "1 device", "3 devices". */
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** The trimmed text, or null when it is null, empty or only spaces. */
export function present(s: string | null): string | null {
  const t = s?.trim();
  return t ? t : null;
}
