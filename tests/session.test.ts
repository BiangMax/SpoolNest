import { describe, expect, it } from 'vitest';
import { formatRemainingDuration, sessionProgress, sessionTone } from '../apps/web/src/lib/session';

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse('2027-01-01T00:00:00.000Z');
const END = START + 90 * DAY;

describe('登录有效期进度计算', () => {
  it('按登录窗口计算剩余占比与剩余时间', () => {
    const progress = sessionProgress({
      loggedIn: true,
      loggedInAt: new Date(START).toISOString(),
      expiresAt: new Date(END).toISOString(),
      now: START + 30 * DAY,
    });
    expect(progress.hasExpiry).toBe(true);
    expect(progress.expired).toBe(false);
    expect(progress.remainingMs).toBe(60 * DAY);
    expect(progress.percent).toBeCloseTo(66.666, 2);
    expect(sessionTone(progress)).toBe('active');
    expect(formatRemainingDuration(progress.remainingMs!)).toBe('60 天 0 小时');
  });

  it('临近到期进入提醒状态，过期后归零并标记已失效', () => {
    const soon = sessionProgress({
      loggedIn: true,
      loggedInAt: new Date(START).toISOString(),
      expiresAt: new Date(END).toISOString(),
      now: END - 2 * DAY,
    });
    expect(sessionTone(soon)).toBe('warning');
    expect(soon.percent).toBeCloseTo((2 / 90) * 100, 4);
    expect(formatRemainingDuration(soon.remainingMs!)).toBe('2 天 0 小时');

    const expired = sessionProgress({
      loggedIn: true,
      loggedInAt: new Date(START).toISOString(),
      expiresAt: new Date(END).toISOString(),
      now: END + 1,
    });
    expect(expired.expired).toBe(true);
    expect(expired.percent).toBe(0);
    expect(expired.remainingMs).toBe(0);
    expect(sessionTone(expired)).toBe('expired');
  });

  it('服务端标记登录失效或未登录时直接显示失效', () => {
    const marked = sessionProgress({
      loggedIn: true,
      expired: true,
      loggedInAt: new Date(START).toISOString(),
      expiresAt: new Date(END).toISOString(),
      now: START + DAY,
    });
    expect(marked.expired).toBe(true);
    expect(marked.percent).toBe(0);
    const loggedOut = sessionProgress({
      loggedIn: false,
      loggedInAt: new Date(START).toISOString(),
      expiresAt: new Date(END).toISOString(),
      now: START + DAY,
    });
    expect(loggedOut.expired).toBe(true);
    expect(loggedOut.percent).toBe(0);
    expect(sessionTone(loggedOut)).toBe('expired');
  });

  it('缺少到期时间时按长期有效处理，缺登录时间时仍可计算剩余占比', () => {
    const noExpiry = sessionProgress({ loggedIn: true, expiresAt: null, now: START });
    expect(noExpiry.hasExpiry).toBe(false);
    expect(noExpiry.percent).toBe(100);
    expect(noExpiry.remainingMs).toBeNull();
    expect(sessionTone(noExpiry)).toBe('neutral');

    const noStart = sessionProgress({
      loggedIn: true,
      expiresAt: new Date(END).toISOString(),
      now: START,
    });
    expect(noStart.totalMs).toBeNull();
    expect(noStart.percent).toBe(100);
    expect(sessionTone(noStart)).toBe('active');
  });

  it('长时间格式覆盖天、小时、分钟与秒', () => {
    expect(formatRemainingDuration(89 * DAY + 3 * 3600_000)).toBe('89 天 3 小时');
    expect(formatRemainingDuration(5 * 3600_000 + 7 * 60_000)).toBe('5 小时 7 分钟');
    expect(formatRemainingDuration(3 * 60_000 + 42_000)).toBe('3 分 42 秒');
    expect(formatRemainingDuration(42_000)).toBe('42 秒');
    expect(formatRemainingDuration(-5000)).toBe('0 秒');
  });
});
