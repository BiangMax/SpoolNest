export type SessionProgressInput = {
  loggedIn: boolean;
  expired?: boolean;
  loggedInAt?: string | null;
  expiresAt?: string | null;
  now: number;
};
export type SessionProgress = {
  hasExpiry: boolean;
  expired: boolean;
  remainingMs: number | null;
  totalMs: number | null;
  percent: number;
};
export type SessionTone = 'expired' | 'warning' | 'neutral' | 'active';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function parseTime(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Single source of truth for how much of the login window is still left.
export function sessionProgress(input: SessionProgressInput): SessionProgress {
  const expiresMs = parseTime(input.expiresAt);
  const startedMs = parseTime(input.loggedInAt);
  const hasExpiry = expiresMs !== null;
  const expired =
    input.expired === true || !input.loggedIn || (expiresMs !== null && input.now >= expiresMs);
  const remainingMs = expiresMs === null ? null : Math.max(0, expiresMs - input.now);
  const totalMs =
    expiresMs !== null && startedMs !== null && expiresMs > startedMs
      ? expiresMs - startedMs
      : null;
  let percent: number;
  if (expired) percent = 0;
  else if (!hasExpiry) percent = 100;
  else if (totalMs === null) percent = remainingMs !== null && remainingMs > 0 ? 100 : 0;
  else percent = Math.min(100, Math.max(0, (remainingMs! / totalMs) * 100));
  return { hasExpiry, expired, remainingMs, totalMs, percent };
}

export function sessionTone(progress: SessionProgress): SessionTone {
  if (progress.expired) return 'expired';
  if (!progress.hasExpiry) return 'neutral';
  if (
    progress.remainingMs !== null &&
    (progress.remainingMs <= SEVEN_DAYS_MS || progress.percent <= 10)
  )
    return 'warning';
  return 'active';
}

export function formatRemainingDuration(ms: number) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}
