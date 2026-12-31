const HEX = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

// Only return a CSS-safe solid hex color; anything missing or malformed becomes null so the
// caller can show the shared placeholder instead of an invisible or arbitrary CSS value.
export function normalizeHexColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = HEX.exec(value.trim());
  if (!match) return null;
  const digits = match[1].toLowerCase();
  if (digits.length === 3)
    return (
      '#' +
      digits
        .split('')
        .map((char) => char + char)
        .join('')
    );
  return '#' + digits;
}
