import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/server/src/app';

const apps: ReturnType<typeof createApp>[] = [];
const setup = (options = {}) => {
  const instance = createApp({
    databasePath: ':memory:',
    serveStatic: false,
    ...options,
  });
  apps.push(instance);
  return instance;
};
afterEach(async () => {
  for (const { app } of apps.splice(0)) await app.close();
  vi.unstubAllGlobals();
});

const loginSuccess = () =>
  Response.json({
    accessToken: 'synthetic-login-token',
    refreshToken: 'synthetic-login-token',
    expiresIn: 7776000,
    loginType: '',
  });

describe('拓竹账号手机验证码登录', () => {
  it('发送验证码前校验风险确认与手机号，不请求上游', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    const { app } = setup();
    const noAck = await app.inject({
      method: 'POST',
      url: '/api/integration/login/sms',
      payload: { phone: '13800138000' },
    });
    expect(noAck.statusCode).toBe(400);
    expect(noAck.json().message).toContain('勾选');
    const badPhone = await app.inject({
      method: 'POST',
      url: '/api/integration/login/sms',
      payload: { phone: '12345', acknowledgeExperimental: true },
    });
    expect(badPhone.statusCode).toBe(400);
    expect(badPhone.json().message).toContain('手机号');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('发送、错误、过期、成功登录并启用云端同步，不泄露令牌', async () => {
    const calls: {
      url: string;
      headers: Record<string, string>;
      body: Record<string, string> | null;
    }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        const url = String(input);
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, string>) : null;
        calls.push({ url, headers: (init?.headers as Record<string, string>) || {}, body });
        if (url.endsWith('/v1/user-service/user/sendsmscode'))
          return Response.json({ message: 'success', code: null, error: null });
        if (url.endsWith('/v1/user-service/user/login')) {
          if (body?.code === '000000')
            return Response.json({ code: 1, message: 'code expired' }, { status: 400 });
          if (body?.code === '111111')
            return Response.json({ code: 2, message: 'code incorrect' }, { status: 400 });
          if (body?.code === '123456') return loginSuccess();
        }
        if (url.includes('/v1/user-service/my/tasks')) {
          return Response.json({
            hits: [
              {
                id: 1,
                deviceId: 'synthetic-device',
                title: 'TEST ONLY login sync',
                status: 2,
                weight: 55,
                amsDetailMapping: [
                  { ams: 0, filamentType: 'PLA', sourceColor: 'FFFFFF', weight: 55 },
                ],
              },
            ],
            total: 1,
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
    const { app } = setup();
    const ack = { acknowledgeExperimental: true };
    const sms = await app.inject({
      method: 'POST',
      url: '/api/integration/login/sms',
      payload: { ...ack, phone: '+86 138-0013-8000' },
    });
    expect(sms.statusCode).toBe(200);
    expect(sms.json()).toEqual({ sent: true, phoneMasked: '138****8000' });
    expect(calls[0].url).toBe('https://api.bambulab.cn/v1/user-service/user/sendsmscode');
    expect(calls[0].body).toEqual({ phone: '13800138000', type: 'codeLogin' });

    const badFormat = await app.inject({
      method: 'POST',
      url: '/api/integration/login/verify',
      payload: { ...ack, phone: '13800138000', code: '12ab' },
    });
    expect(badFormat.statusCode).toBe(400);
    expect(badFormat.json().message).toContain('6 位数字验证码');

    const incorrect = await app.inject({
      method: 'POST',
      url: '/api/integration/login/verify',
      payload: { ...ack, phone: '13800138000', code: '111111' },
    });
    expect(incorrect.statusCode).toBe(400);
    expect(incorrect.json().message).toContain('验证码错误');

    const expired = await app.inject({
      method: 'POST',
      url: '/api/integration/login/verify',
      payload: { ...ack, phone: '13800138000', code: '000000' },
    });
    expect(expired.statusCode).toBe(400);
    expect(expired.json().message).toContain('已过期');

    const success = await app.inject({
      method: 'POST',
      url: '/api/integration/login/verify',
      payload: { ...ack, phone: '13800138000', code: '123456' },
    });
    expect(success.statusCode).toBe(200);
    const state = success.json();
    expect(state.loggedIn).toBe(true);
    expect(state.enabled).toBe(true);
    expect(state.configured).toBe(true);
    expect(state.authSource).toBe('account');
    expect(state.account).toEqual({
      phoneMasked: '138****8000',
      loggedInAt: expect.any(String),
      expiresAt: expect.any(String),
    });
    expect(success.body).not.toContain('synthetic-login-token');

    const overview = await app.inject('/api/overview');
    expect(overview.body).not.toContain('synthetic-login-token');
    expect(overview.json().sync.loggedIn).toBe(true);

    const sync = await app.inject({ method: 'POST', url: '/api/sync', payload: {} });
    expect(sync.statusCode).toBe(200);
    expect(sync.json().created).toBe(1);
    const historyCall = calls.find((call) => call.url.includes('/my/tasks'));
    expect(historyCall?.headers.Authorization).toBe('Bearer synthetic-login-token');

    const disconnect = await app.inject({
      method: 'POST',
      url: '/api/integration/disconnect',
    });
    expect(disconnect.statusCode).toBe(200);
    expect(disconnect.json().loggedIn).toBe(false);
    expect(disconnect.json().configured).toBe(false);
    expect(disconnect.json().enabled).toBe(false);
    expect((await app.inject({ method: 'POST', url: '/api/sync', payload: {} })).statusCode).toBe(
      409,
    );
  });

  it('验证码发送失败、网络异常与风控都给出明确提示', async () => {
    const { app } = setup();
    const ack = { acknowledgeExperimental: true, phone: '13800138000' };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ message: 'phone not registered' }, { status: 400 })),
    );
    const sendFailed = await app.inject({
      method: 'POST',
      url: '/api/integration/login/sms',
      payload: ack,
    });
    expect(sendFailed.statusCode).toBe(400);
    expect(sendFailed.json().message).toContain('验证码发送失败');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network down');
      }),
    );
    const network = await app.inject({
      method: 'POST',
      url: '/api/integration/login/sms',
      payload: ack,
    });
    expect(network.statusCode).toBe(502);
    expect(network.json().message).toContain('网络');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('cloudflare blocked', { status: 403 })),
    );
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/integration/login/sms',
      payload: ack,
    });
    expect(blocked.statusCode).toBe(502);
    expect(blocked.json().message).toContain('安全校验');
  });

  it('登录状态持久化到服务端数据库，重启后仍已登录且不暴露令牌', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spoolnest-login-'));
    const databasePath = join(dir, 'test.db');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (String(input).endsWith('/sendsmscode'))
          return Response.json({ message: 'success', code: null, error: null });
        return loginSuccess();
      }),
    );
    let instance = createApp({ databasePath, serveStatic: false });
    apps.push(instance);
    const verify = await instance.app.inject({
      method: 'POST',
      url: '/api/integration/login/verify',
      payload: {
        acknowledgeExperimental: true,
        phone: '13800138000',
        code: '123456',
      },
    });
    expect(verify.statusCode).toBe(200);
    await instance.app.close();
    apps.pop();

    instance = createApp({ databasePath, serveStatic: false });
    apps.push(instance);
    const overview = await instance.app.inject('/api/overview');
    expect(overview.json().sync.loggedIn).toBe(true);
    expect(overview.json().sync.enabled).toBe(true);
    expect(overview.json().sync.configured).toBe(true);
    expect(overview.json().sync.account.phoneMasked).toBe('138****8000');
    expect(overview.body).not.toContain('synthetic-login-token');
    await instance.app.close();
    apps.pop();
    await rm(dir, { recursive: true, force: true });
  });
});

describe('按浏览器会话的信息可见性', () => {
  it('未登录只返回 401，登录后凭 Cookie 查看数据，其他账号被拒绝，退出后再次隐藏', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (String(input).endsWith('/sendsmscode'))
          return Response.json({ message: 'success', code: null, error: null });
        return loginSuccess();
      }),
    );
    const instance = createApp({
      databasePath: ':memory:',
      serveStatic: false,
      requireAccountSession: true,
    });
    apps.push(instance);
    const { app, store } = instance;
    store.addSpools({
      product: {
        brand: 'TEST',
        name: 'PLA White',
        material: 'PLA',
        colorHex: '#FFFFFF',
        netMg: 1000000,
      },
      remainingMg: 800000,
    });
    const ack = { acknowledgeExperimental: true };
    const anonymous = await app.inject('/api/overview');
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().code).toBe('login_required');
    expect(anonymous.body).not.toContain('PLA White');
    expect((await app.inject('/api/jobs')).statusCode).toBe(401);

    const verify = await app.inject({
      method: 'POST',
      url: '/api/integration/login/verify',
      payload: { ...ack, phone: '13800138000', code: '123456' },
    });
    expect(verify.statusCode).toBe(200);
    const setCookie = verify.headers['set-cookie'];
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    const cookie = String(setCookie).split(';')[0];

    const visible = await app.inject({ url: '/api/overview', headers: { cookie } });
    expect(visible.statusCode).toBe(200);
    expect(visible.json().spools).toHaveLength(1);
    expect(visible.body).not.toContain('synthetic-login-token');
    expect(
      (await app.inject({ url: '/api/overview', headers: { cookie: 'spoolnest_session=wrong' } }))
        .statusCode,
    ).toBe(401);

    const otherPhone = await app.inject({
      method: 'POST',
      url: '/api/integration/login/sms',
      payload: { ...ack, phone: '13900139000' },
    });
    expect(otherPhone.statusCode).toBe(403);
    expect(otherPhone.json().message).toContain('仅允许');
    const otherVerify = await app.inject({
      method: 'POST',
      url: '/api/integration/login/verify',
      payload: { ...ack, phone: '13900139000', code: '123456' },
    });
    expect(otherVerify.statusCode).toBe(403);

    const logout = await app.inject({
      method: 'POST',
      url: '/api/integration/disconnect',
      headers: { cookie },
    });
    expect(logout.statusCode).toBe(200);
    expect(logout.headers['set-cookie']).toContain('Max-Age=0');
    expect((await app.inject({ url: '/api/overview', headers: { cookie } })).statusCode).toBe(401);
    expect((await app.inject('/api/overview')).statusCode).toBe(401);
  });
});
