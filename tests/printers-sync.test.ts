import { describe, it, expect, vi, afterEach } from 'vitest';
import { createApp } from '../apps/server/src/app';
import { normalizeBambuModel } from '../packages/printer-adapters/src';

const apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  for (const { app } of apps.splice(0)) await app.close();
  vi.unstubAllGlobals();
});

const boundDevices = () => [
  {
    dev_id: '0300AA620201453',
    name: 'Bambu Lab A1mini',
    dev_product_name: 'A1 mini',
    dev_model_name: 'N1',
    online: true,
    print_status: 'SUCCESS',
  },
  {
    dev_id: '20P9BJ5B2700938',
    name: 'Bambu Lab X2D',
    dev_product_name: 'X2D',
    dev_model_name: 'N6-V2',
    online: true,
    print_status: 'SUCCESS',
  },
];

function stubCloud(bind: () => unknown = () => ({ message: 'success', devices: boundDevices() })) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: (init?.headers as Record<string, string>) || {} });
      if (url.endsWith('/sendsmscode'))
        return Response.json({ message: 'success', code: null, error: null });
      if (url.endsWith('/user/login'))
        return Response.json({ accessToken: 'synthetic-login-token', expiresIn: 7776000 });
      if (url.endsWith('/iot-service/api/user/bind')) return Response.json(bind());
      throw new Error(`unexpected fetch ${url}`);
    }),
  );
  return calls;
}

describe('云端绑定打印机按账号同步', () => {
  it('登录后自动导入两台绑定设备，保留已有手工设备并补全机型拓扑', async () => {
    const calls = stubCloud();
    const instance = createApp({
      databasePath: ':memory:',
      serveStatic: false,
      requireAccountSession: true,
    });
    apps.push(instance);
    const { app, store } = instance;
    store.addPrinter({
      name: '我的 A1',
      model: 'A1 mini',
      serial: '0300AA620201453',
      connection: 'manual',
    });
    const verify = await app.inject({
      method: 'POST',
      url: '/api/integration/login/verify',
      payload: { acknowledgeExperimental: true, phone: '13800138000', code: '123456' },
    });
    expect(verify.statusCode).toBe(200);
    const cookie = String(verify.headers['set-cookie']).split(';')[0];
    const bindCall = calls.find((call) => call.url.endsWith('/iot-service/api/user/bind'));
    expect(bindCall?.headers.Authorization).toBe('Bearer synthetic-login-token');

    const printers = (await app.inject({ url: '/api/printers', headers: { cookie } })).json();
    expect(printers).toHaveLength(2);
    const a1 = printers.find((p: { model: string }) => p.model === 'A1 mini');
    const x2d = printers.find((p: { model: string }) => p.model === 'X2D');
    expect(a1).toMatchObject({
      name: '我的 A1',
      serial: '0300AA620201453',
      connection: 'cloud',
    });
    expect(a1.slots).toHaveLength(5);
    expect(a1.extruders).toHaveLength(1);
    expect(x2d).toMatchObject({
      name: 'Bambu Lab X2D',
      serial: '20P9BJ5B2700938',
      connection: 'cloud',
    });
    expect(x2d.extruders).toHaveLength(2);
    expect(x2d.slots).toHaveLength(0);
    const body = JSON.stringify(printers);
    expect(body).not.toContain('13800138000');
    expect(body).not.toContain('accountPhone');

    const presence = await app.inject({
      url: '/api/printers/presence',
      headers: { cookie },
    });
    expect(presence.statusCode).toBe(200);
    const online = presence.json().online;
    expect(online[a1.id]).toBe(true);
    expect(online[x2d.id]).toBe(true);

    // 同一账号再次登录只更新已有设备，不重复创建打印机或槽位。
    const second = await app.inject({
      method: 'POST',
      url: '/api/integration/login/verify',
      payload: { acknowledgeExperimental: true, phone: '13800138000', code: '123456' },
    });
    expect(second.statusCode).toBe(200);
    expect(store.printers('13800138000')).toHaveLength(2);
    expect(store.printers('13800138000').find((p) => p.model === 'A1 mini')?.slots).toHaveLength(5);
  });

  it('设备型号可由产品名或型号代码识别，未知值保留原始产品名', () => {
    expect(normalizeBambuModel('A1 mini', 'N1', 'Bambu Lab A1mini')).toBe('A1 mini');
    expect(normalizeBambuModel('X2D', 'N6-V2', 'Bambu Lab X2D')).toBe('X2D');
    expect(normalizeBambuModel(null, 'N6-V2', null)).toBe('X2D');
    expect(normalizeBambuModel('A1mini', null, null)).toBe('A1 mini');
    expect(normalizeBambuModel('P1S', 'C12', 'Bambu Lab P1S')).toBe('P1S');
  });

  it('提供手动同步云端设备接口，未连接云端时明确拒绝', async () => {
    const offline = createApp({ databasePath: ':memory:', serveStatic: false });
    apps.push(offline);
    const rejected = await offline.app.inject({ method: 'POST', url: '/api/printers/sync' });
    expect(rejected.statusCode).toBe(409);

    stubCloud();
    const connected = createApp({
      databasePath: ':memory:',
      serveStatic: false,
      experimental: true,
      bambuToken: 'synthetic-test-token',
    });
    apps.push(connected);
    await connected.app.inject({
      method: 'POST',
      url: '/api/integration/enable',
      payload: { acknowledgeExperimental: true },
    });
    const result = await connected.app.inject({ method: 'POST', url: '/api/printers/sync' });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ added: 2, updated: 0, total: 2 });
  });
});
