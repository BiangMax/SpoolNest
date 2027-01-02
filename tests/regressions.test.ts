import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../apps/server/src/app';
import { jobInput, reviewInput, spoolInput } from './helpers';

const apps: ReturnType<typeof createApp>[] = [];
const setup = (options: Record<string, unknown> = {}) => {
  const instance = createApp({ databasePath: ':memory:', serveStatic: false, ...options });
  apps.push(instance);
  return instance;
};
afterEach(async () => {
  for (const { app } of apps.splice(0)) await app.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const loginStub = () =>
  vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/sendsmscode')) return Response.json({ message: 'success' });
    if (url.endsWith('/user/login'))
      return Response.json({ accessToken: 'synthetic-account-token', expiresIn: 60 });
    if (url.endsWith('/iot-service/api/user/bind')) return Response.json({ devices: [] });
    if (url.includes('/user-service/my/tasks')) return Response.json({ hits: [], total: 0 });
    throw new Error('unexpected fetch ' + url);
  });

describe('回归检查', () => {
  it('同外部任务 ID 不同设备时，任务与流水读取各自设备的归档项目名', () => {
    const { store, db } = setup();
    const add = (deviceId: string, deviceModel: string, title: string) => {
      const job = store.addJob(
        jobInput(),
        'bambu_cloud',
        'shared-task',
        deviceId,
        null,
        deviceModel,
      ).job;
      db.run(
        'INSERT INTO print_archive(id,source,record_key,external_id,external_device_id,task_name,print_status,materials_json,raw_json,fetched_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
        'archive-' + deviceId,
        'bambu_cloud',
        `task:shared-task:${deviceId}`,
        'shared-task',
        deviceId,
        '任务 ' + title,
        'completed',
        '[]',
        JSON.stringify({ synDesignTitle: title }),
        '2027-01-01T00:00:00.000Z',
      );
      return job;
    };
    const a = add('device-a', 'A1 mini', '项目甲');
    const b = add('device-b', 'X2D', '项目乙');
    expect(store.job(a.id).projectTitle).toBe('项目甲');
    expect(store.job(b.id).projectTitle).toBe('项目乙');

    const spool = store.addSpools(spoolInput(500000))[0];
    store.review(a.id, reviewInput(store, a.id, [spool.id]));
    store.review(b.id, reviewInput(store, b.id, [spool.id]));
    const aTx = store.transactions().find((t) => t.jobId === a.id);
    const bTx = store.transactions().find((t) => t.jobId === b.id);
    expect(aTx?.jobProjectTitle).toBe('项目甲');
    expect(bTx?.jobProjectTitle).toBe('项目乙');
  });

  it('保留在库决定写入真实的字段变化，而不是伪造状态变更', () => {
    const { store } = setup();
    const spool = store.addSpools(spoolInput())[0];
    const report = store.syncCloudSpools([]);
    store.decideCloudSpool(spool.id, {
      decision: 'keep',
      expectedVersion: spool.version,
      comparisonId: report.id,
    });
    const latest = store.spoolHistory(spool.id)[0];
    expect(latest.action).toBe('keep');
    expect(latest.changedFields).toEqual(['cloudKeepLocal']);
    expect(latest.before).toMatchObject({ cloudKeepLocal: false });
    expect(latest.after).toMatchObject({ cloudKeepLocal: true });
  });
});

it('账号令牌过期后清除为未配置，不再冒充环境令牌', async () => {
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  vi.stubGlobal('fetch', loginStub());
  const { app } = setup();
  const verify = await app.inject({
    method: 'POST',
    url: '/api/integration/login/verify',
    payload: { acknowledgeExperimental: true, phone: '13800138000', code: '123456' },
  });
  expect(verify.statusCode).toBe(200);
  expect(verify.json()).toMatchObject({ authSource: 'account', configured: true, loggedIn: true });
  clock += 61_000;
  const state = (await app.inject('/api/sync')).json();
  expect(state).toMatchObject({
    loggedIn: false,
    loginExpired: true,
    authSource: 'none',
    configured: false,
    enabled: false,
  });
});

it('账号令牌过期且配置了环境令牌时回退到环境令牌继续工作', async () => {
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const fetcher = loginStub();
  vi.stubGlobal('fetch', fetcher);
  const { app } = setup({ experimental: true, bambuToken: 'synthetic-env-token' });
  const verify = await app.inject({
    method: 'POST',
    url: '/api/integration/login/verify',
    payload: { acknowledgeExperimental: true, phone: '13800138000', code: '123456' },
  });
  expect(verify.json().authSource).toBe('account');
  clock += 61_000;
  const state = (await app.inject('/api/sync')).json();
  expect(state).toMatchObject({
    loggedIn: false,
    loginExpired: true,
    authSource: 'environment',
    configured: true,
    enabled: true,
  });
  const synced = await app.inject({ method: 'POST', url: '/api/sync', payload: {} });
  expect(synced.statusCode).toBe(200);
  const historyCall = fetcher.mock.calls.find(([input]) =>
    String(input).includes('/user-service/my/tasks'),
  );
  expect((historyCall?.[1]?.headers as Record<string, string>).Authorization).toBe(
    'Bearer synthetic-env-token',
  );
});

it('未核对任务重复同步时更新名称、时间、设备、材料与备注等字段', () => {
  const { store } = setup();
  const p1 = store.addPrinter({ name: 'P1', model: 'A1 mini' });
  const p2 = store.addPrinter({ name: 'P2', model: 'X2D' });
  const initialRaw = {
    ...jobInput([55000], 'completed'),
    name: '旧任务名称',
    startedAt: '2027-01-01T00:00:00.000Z',
    notes: '旧备注',
  };
  const first = store.addJob(
    initialRaw,
    'bambu_cloud',
    'ext-update',
    'device-a',
    'https://example.test/old.png',
    'A1 mini',
  );
  expect(first.created).toBe(true);
  const updatedRaw = {
    ...jobInput([66000, 1000], 'failed'),
    name: '新任务名称',
    startedAt: '2027-01-02T00:00:00.000Z',
    finishedAt: '2027-01-02T01:00:00.000Z',
    durationSeconds: 3600,
    notes: '新备注',
    printerId: p2.id,
  };
  const second = store.addJob(
    updatedRaw,
    'bambu_cloud',
    'ext-update',
    'device-a',
    'https://example.test/new.png',
    'X2D',
  );
  expect(second.created).toBe(false);
  expect(second.job).toMatchObject({
    id: first.job.id,
    name: '新任务名称',
    startedAt: '2027-01-02T00:00:00.000Z',
    finishedAt: '2027-01-02T01:00:00.000Z',
    durationSeconds: 3600,
    printStatus: 'failed',
    totalMg: 67000,
    notes: '新备注',
    printerId: p2.id,
    externalDeviceModel: 'X2D',
    thumbnail: 'https://example.test/new.png',
    reviewStatus: 'pending',
  });
  expect(second.job.materials.map((m) => m.suggestedMg)).toEqual([66000, 1000]);
  expect(second.job.version).toBeGreaterThan(first.job.version);

  const before = store.job(first.job.id);
  const again = store.addJob(
    updatedRaw,
    'bambu_cloud',
    'ext-update',
    'device-a',
    'https://example.test/new.png',
    'X2D',
  );
  expect(again.created).toBe(false);
  expect(again.job.version).toBe(before.version);
  expect(again.job.materials.map((m) => m.id)).toEqual(before.materials.map((m) => m.id));
  expect(p1.id).toBeTruthy();
});

it('无材料云端任务重复同步不会反复修改版本或重建占位材料', () => {
  const { store } = setup();
  const raw = { ...jobInput([]), totalMg: null, materials: [] };
  const first = store.addJob(raw, 'bambu_cloud', 'ext-empty', 'device-e').job;
  expect(first.reviewStatus).toBe('awaiting_data');
  const again = store.addJob(raw, 'bambu_cloud', 'ext-empty', 'device-e');
  expect(again.created).toBe(false);
  expect(again.job.version).toBe(first.version);
  expect(again.job.materials.map((m) => m.id)).toEqual(first.materials.map((m) => m.id));
});

it('同规格多卷都在 ±1g 内时优先回链最接近的卷', () => {
  const { store } = setup();
  const product = {
    brand: 'TEST',
    name: 'PLA White',
    material: 'PLA',
    colorHex: '#FFFFFF',
    colorName: '',
    netMg: 1000000,
  };
  const farther = store.addSpools({ ...spoolInput(800000, 'TEST'), product })[0];
  const closer = store.addSpools({ ...spoolInput(800600, 'TEST'), product })[0];
  const report = store.syncCloudSpools([
    {
      id: 777,
      vendor: 'TEST',
      name: 'PLA White',
      material: 'PLA',
      color: '#FFFFFF',
      remainingMg: 800500,
      totalNetWeightMg: 1000000,
    },
  ]);
  expect(report.linkedCount).toBe(1);
  expect(store.spool(closer.id).cloudSpoolId).toBe(777);
  expect(store.spool(farther.id).cloudSpoolId).toBeNull();
});
