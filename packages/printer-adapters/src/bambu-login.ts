const CN_API = 'https://api.bambulab.cn';
const REQUEST_TIMEOUT_MS = 20_000;
const LOGIN_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
  'Accept-Language': 'zh-CN',
  'User-Agent': 'SpoolNest/0.1.0',
  'X-BBL-Client-Name': 'SpoolNest',
  'X-BBL-Client-Type': 'web',
  'X-BBL-Client-Version': '0.1.0',
  'X-BBL-Language': 'zh-CN',
  'X-BBL-OS-Type': 'windows',
  'X-BBL-OS-Version': '10',
  'X-BBL-Agent-Version': '01.00.00.00',
} as const;

export type BambuLoginErrorKind =
  | 'invalid_phone'
  | 'invalid_code'
  | 'send_failed'
  | 'code_expired'
  | 'code_incorrect'
  | 'rate_limited'
  | 'blocked'
  | 'network'
  | 'unknown';

export class BambuLoginError extends Error {
  constructor(
    readonly kind: BambuLoginErrorKind,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'BambuLoginError';
  }
}

// China-region accounts use a mainland mobile number as the account identifier.
export function normalizeChinaPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.replace(/[\s-]/g, '');
  if (value.startsWith('+86')) value = value.slice(3);
  else if (/^86\d{11}$/.test(value)) value = value.slice(2);
  return /^1[3-9]\d{9}$/.test(value) ? value : null;
}

export function maskChinaPhone(phone: string): string {
  const value = normalizeChinaPhone(phone) || phone;
  return value.length >= 7 ? `${value.slice(0, 3)}****${value.slice(-4)}` : value;
}

async function postLogin(path: string, payload: Record<string, string>) {
  try {
    return await fetch(CN_API + path, {
      method: 'POST',
      headers: LOGIN_HEADERS,
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const name = (error as Error)?.name;
    throw new BambuLoginError(
      'network',
      name === 'TimeoutError' || name === 'AbortError'
        ? '请求超时，请检查网络后重试'
        : '网络异常，无法连接拓竹云端，请检查网络后重试',
      502,
    );
  }
}

function parseBody(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function detailOf(text: string): string {
  const body = parseBody(text);
  const raw =
    typeof body?.message === 'string'
      ? body.message
      : typeof body?.error === 'string'
        ? body.error
        : typeof body?.msg === 'string'
          ? body.msg
          : '';
  const safe = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return !safe || /^success$/i.test(safe) ? '' : safe;
}

function httpFailure(res: Response, text: string, action: 'send' | 'verify') {
  if (res.status === 429)
    return new BambuLoginError('rate_limited', '操作过于频繁，请稍后再试', 429);
  if (res.status === 403)
    return new BambuLoginError(
      'blocked',
      '拓竹云端拒绝了请求（可能触发安全校验或接口变更），请稍后再试',
      502,
    );
  if (res.status >= 500)
    return new BambuLoginError('unknown', '拓竹云端服务暂时不可用，请稍后重试', 502);
  const detail = detailOf(text);
  if (action === 'send') {
    return new BambuLoginError(
      'send_failed',
      detail
        ? `验证码发送失败：${detail}`
        : '验证码发送失败，请确认手机号已注册中国区拓竹账号后重试',
      400,
    );
  }
  return new BambuLoginError(
    'unknown',
    detail ? `验证码验证失败：${detail}` : '验证码验证失败，请检查后重新输入',
    res.status === 400 ? 400 : 502,
  );
}

export async function sendBambuSmsCode(rawPhone: string) {
  const phone = normalizeChinaPhone(rawPhone);
  if (!phone) throw new BambuLoginError('invalid_phone', '请输入正确的 11 位中国区手机号', 400);
  const res = await postLogin('/v1/user-service/user/sendsmscode', {
    phone,
    type: 'codeLogin',
  });
  const text = await res.text();
  if (!res.ok) throw httpFailure(res, text, 'send');
  const body = parseBody(text);
  const failed =
    body &&
    (body.success === false ||
      (typeof body.code === 'number' && body.code !== 0) ||
      (typeof body.error === 'string' && body.error.trim() !== ''));
  if (failed) {
    const detail = detailOf(text);
    throw new BambuLoginError(
      'send_failed',
      detail ? `验证码发送失败：${detail}` : '验证码发送失败，请稍后重试',
      400,
    );
  }
  return { phone };
}

export async function loginBambuWithSmsCode(rawPhone: string, rawCode: string) {
  const phone = normalizeChinaPhone(rawPhone);
  if (!phone) throw new BambuLoginError('invalid_phone', '请输入正确的 11 位中国区手机号', 400);
  const code = typeof rawCode === 'string' ? rawCode.trim() : '';
  if (!/^\d{6}$/.test(code))
    throw new BambuLoginError('invalid_code', '请输入 6 位数字验证码', 400);
  const res = await postLogin('/v1/user-service/user/login', {
    account: phone,
    code,
  });
  const text = await res.text();
  const body = parseBody(text);
  const rawApiCode = body?.code;
  const apiCode =
    rawApiCode !== null &&
    rawApiCode !== undefined &&
    rawApiCode !== '' &&
    Number.isFinite(Number(rawApiCode))
      ? Number(rawApiCode)
      : null;
  if (res.status === 400 || apiCode === 1 || apiCode === 2) {
    if (apiCode === 1 || /expired/i.test(text))
      throw new BambuLoginError('code_expired', '验证码已过期，请重新获取验证码', 400);
    if (apiCode === 2 || /incorrect|invalid/i.test(text))
      throw new BambuLoginError('code_incorrect', '验证码错误，请检查后重新输入', 400);
  }
  if (!res.ok) throw httpFailure(res, text, 'verify');
  const token = typeof body?.accessToken === 'string' ? body.accessToken.trim() : '';
  if (!token) {
    const detail = detailOf(text);
    throw new BambuLoginError(
      'unknown',
      detail ? `验证码验证失败：${detail}` : '登录响应异常，未获得访问令牌，请稍后重试',
      502,
    );
  }
  const expiresIn =
    typeof body?.expiresIn === 'number' && Number.isFinite(body.expiresIn) && body.expiresIn > 0
      ? body.expiresIn
      : null;
  return { phone, accessToken: token, expiresIn };
}
