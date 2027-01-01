import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../apps/server/src/app';

const apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  for (const { app } of apps.splice(0)) await app.close();
  vi.unstubAllGlobals();
});

const ack = { acknowledgeExperimental: true };
const cloudHit = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  deviceId: 'serial-x2d',
  deviceModel: 'X2D',
  deviceName: 'Bambu Lab X2D',
  title: `归档任务 ${id}`,
  synDesignTitle: '极简Xbox手柄支架',
  status: 2,
  weight: 55,
  costTime: 3600,
  startTime: '2026-12-30T01:00:00.000Z',
  endTime: '2026-12-30T02:00:00.000Z',
  amsDetailMapping: [{ ams: 0, filamentType: 'PLA', sourceColor: 'FF0000FF', weight: 55 }],
  extraRaw: { keep: true, id },
  ...overrides,
});

it('云端同步立即归档全部原始记录：去重、不覆盖，并支持检索、详情与重启后持久化', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spoolnest-archive-'));
  const databasePath = join(dir, 'workspace.db');
  const original = [
    cloudHit(101),
    cloudHit(102, {
      deviceId: 'serial-a1',
      deviceModel: 'A1 mini',
      deviceName: 'Bambu Lab A1mini',
      title: '迷你任务',
      synDesignTitle: null,
      status: 5,
      weight: 20,
      costTime: 900,
      startTime: '2026-12-29T08:00:00.000Z',
      endTime: '2026-12-29T08:15:00.000Z',
      amsDetailMapping: [{ ams: 0, filamentType: 'PETG', sourceColor: '00FF00FF', weight: 20 }],
    }),
    {
      title: '缺少标识的坏记录',
      status: 3,
      weight: 12.5,
      startTime: '2026-12-28T03:00:00.000Z',
      amsDetailMapping: [{ filamentType: 'ABS', sourceColor: '0000FFFF', weight: 12.5 }],
      unknownNested: { level: 2, flag: true },
    },
  ];
  try {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ hits: original, total: 3 })),
    );
    const first = createApp({
      databasePath,
      serveStatic: false,
      experimental: true,
      bambuToken: 'fixture',
    });
    try {
      expect(
        (
          await first.app.inject({
            method: 'POST',
            url: '/api/integration/enable',
            payload: ack,
          })
        ).statusCode,
      ).toBe(200);
      const sync = await first.app.inject({ method: 'POST', url: '/api/sync', payload: {} });
      expect(sync.statusCode).toBe(200);
      expect(sync.json()).toMatchObject({
        created: 2,
        archived: 3,
        archiveDuplicates: 0,
      });
      expect(sync.json().warnings).toHaveLength(1);

      const list = (await first.app.inject('/api/archive?limit=10')).json();
      expect(list).toMatchObject({ total: 3, archivedTotal: 3, limit: 10, offset: 0 });
      const archived = list.items.find((item: any) => item.externalId === '101');
      expect(archived).toMatchObject({
        taskName: '归档任务 101',
        projectTitle: '极简Xbox手柄支架',
        printStatus: 'completed',
        externalDeviceId: 'serial-x2d',
        deviceModel: 'X2D',
        deviceName: 'Bambu Lab X2D',
        startedAt: '2026-12-30T01:00:00.000Z',
        finishedAt: '2026-12-30T02:00:00.000Z',
        durationSeconds: 3600,
        totalMg: 55000,
        materials: [
          {
            material: 'PLA',
            colorHex: '#FF0000',
            suggestedMg: 55000,
            sourceSlot: '未验证来源索引 0',
          },
        ],
      });
      expect(archived.raw).toBeUndefined();
      const malformed = list.items.find((item: any) => item.taskName === '缺少标识的坏记录');
      expect(malformed).toMatchObject({
        externalId: null,
        externalDeviceId: '',
        printStatus: 'cancelled',
        totalMg: 12500,
        projectTitle: null,
        materials: [{ material: 'ABS', colorHex: '#0000FF', suggestedMg: 12500 }],
      });
      const detail = (await first.app.inject('/api/archive/' + archived.id)).json();
      expect(detail.raw).toEqual(original[0]);
      expect(detail.projectTitle).toBe('极简Xbox手柄支架');
      // 任务列表同样附带展示用项目名称，原始任务名不变。
      const jobs = (await first.app.inject('/api/jobs')).json();
      const cloudJob = jobs.find((item: any) => item.externalId === '101');
      expect(cloudJob).toMatchObject({
        name: '归档任务 101',
        projectTitle: '极简Xbox手柄支架',
      });

      expect(
        (await first.app.inject('/api/archive?q=' + encodeURIComponent('PETG'))).json().total,
      ).toBe(1);
      expect(
        (await first.app.inject('/api/archive?q=' + encodeURIComponent('X2D'))).json().total,
      ).toBe(1);
      // 项目名称（原始数据里的 synDesignTitle）也可作为搜索关键词。
      expect(
        (await first.app.inject('/api/archive?q=' + encodeURIComponent('手柄支架'))).json().total,
      ).toBe(1);
      expect((await first.app.inject('/api/archive?status=failed')).json().items[0].taskName).toBe(
        '迷你任务',
      );
      expect(
        (await first.app.inject('/api/archive?from=2026-12-30&to=2026-12-30')).json().total,
      ).toBe(1);
      const paged = (await first.app.inject('/api/archive?limit=1&offset=1')).json();
      expect(paged).toMatchObject({ total: 3, limit: 1, offset: 1 });
      expect(paged.items).toHaveLength(1);
    } finally {
      await first.app.close();
    }

    // Reopen the same server-side database and pull changed versions of the same records.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          hits: [cloudHit(101, { title: '被修改的标题', weight: 99 }), original[1]],
          total: 2,
        }),
      ),
    );
    const second = createApp({
      databasePath,
      serveStatic: false,
      experimental: true,
      bambuToken: 'fixture',
    });
    try {
      const resync = await second.app.inject({ method: 'POST', url: '/api/sync', payload: {} });
      expect(resync.statusCode).toBe(200);
      expect(resync.json()).toMatchObject({
        created: 0,
        archived: 0,
        archiveDuplicates: 2,
      });
      const reloaded = (await second.app.inject('/api/archive?limit=10')).json();
      expect(reloaded).toMatchObject({ total: 3, archivedTotal: 3 });
      const unchanged = reloaded.items.find((item: any) => item.externalId === '101');
      expect(unchanged).toMatchObject({ taskName: '归档任务 101', totalMg: 55000 });
      const unchangedDetail = (await second.app.inject('/api/archive/' + unchanged.id)).json();
      expect(unchangedDetail.raw).toEqual(original[0]);
    } finally {
      await second.app.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('同步失败自动重试并保留游标，续传后归档不漏记', async () => {
  let firstAttempt = true;
  let pageTwoDown = true;
  const hits = Array.from({ length: 50 }, (_, index) => cloudHit(1000 + index));
  const last = cloudHit(1050);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const offset = Number(new URL(String(input)).searchParams.get('offset'));
      if (offset === 0) {
        if (firstAttempt) {
          firstAttempt = false;
          return new Response('busy', { status: 503 });
        }
        return Response.json({ hits, total: 51 });
      }
      if (offset === 50) {
        if (pageTwoDown) return new Response('down', { status: 503 });
        return Response.json({ hits: [last], total: 51 });
      }
      throw new Error('unexpected offset ' + offset);
    }),
  );
  const instance = createApp({
    databasePath: ':memory:',
    serveStatic: false,
    experimental: true,
    bambuToken: 'fixture',
  });
  apps.push(instance);
  await instance.app.inject({ method: 'POST', url: '/api/integration/enable', payload: ack });
  const failed = await instance.app.inject({ method: 'POST', url: '/api/sync', payload: {} });
  expect(failed.statusCode).toBe(502);
  expect(firstAttempt).toBe(false);
  const state = (await instance.app.inject('/api/sync')).json();
  expect(state).toMatchObject({ status: 'partial', cursor: '50' });
  expect(state.error).toContain('HTTP 503');
  expect((await instance.app.inject('/api/archive?limit=100')).json().total).toBe(50);
  expect(instance.store.jobs()).toHaveLength(50);

  pageTwoDown = false;
  const resumed = await instance.app.inject({
    method: 'POST',
    url: '/api/sync',
    payload: { resume: true },
  });
  expect(resumed.statusCode).toBe(200);
  expect(resumed.json()).toMatchObject({
    created: 1,
    duplicates: 0,
    archived: 1,
    archiveDuplicates: 0,
  });
  const after = (await instance.app.inject('/api/archive?limit=100')).json();
  expect(after.total).toBe(51);
  expect(after.items.some((item: any) => item.externalId === '1050')).toBe(true);
  expect(instance.store.jobs()).toHaveLength(51);
  expect((await instance.app.inject('/api/sync')).json()).toMatchObject({
    status: 'success',
    cursor: null,
  });
});

it('启动时为已有云端任务补齐归档并保留可追溯的合成原始记录', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spoolnest-archive-backfill-'));
  const databasePath = join(dir, 'workspace.db');
  try {
    const first = createApp({ databasePath, serveStatic: false });
    try {
      const saved = first.store.addJob(
        {
          name: '历史云端任务',
          printStatus: 'completed',
          durationSeconds: 1800,
          totalMg: 50000,
          materials: [{ material: 'PLA', suggestedMg: 50000, source: 'cloud_report' }],
        },
        'bambu_cloud',
        'legacy-cloud-1',
        'legacy-serial',
      ).job;
      expect(saved.externalId).toBe('legacy-cloud-1');
    } finally {
      await first.app.close();
    }

    const second = createApp({ databasePath, serveStatic: false });
    try {
      const archive = (await second.app.inject('/api/archive')).json();
      expect(archive).toMatchObject({ total: 1, archivedTotal: 1 });
      expect(archive.items[0]).toMatchObject({
        taskName: '历史云端任务',
        externalId: 'legacy-cloud-1',
        externalDeviceId: 'legacy-serial',
        durationSeconds: 1800,
        totalMg: 50000,
      });
      const detail = (await second.app.inject('/api/archive/' + archive.items[0].id)).json();
      expect(detail.raw).toMatchObject({ backfilledFromExistingJob: true, id: 'legacy-cloud-1' });
    } finally {
      await second.app.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('同步把合成补档升级为真实原始数据；真实归档保持只追加不覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'spoolnest-archive-upgrade-'));
  const databasePath = join(dir, 'workspace.db');
  try {
    const instance = createApp({
      databasePath,
      serveStatic: false,
      experimental: true,
      bambuToken: 'fixture',
    });
    try {
      // 老任务先于归档功能同步：启动补偿生成合成占位档案。
      instance.store.addJob(
        {
          name: '老任务占位名',
          printStatus: 'completed',
          durationSeconds: 600,
          totalMg: 30000,
          materials: [{ material: 'PLA', suggestedMg: 30000, source: 'cloud_report' }],
        },
        'bambu_cloud',
        '900',
        'serial-x2d',
      );
      expect(instance.store.backfillArchiveFromJobs()).toBe(1);
      const before = (await instance.app.inject('/api/archive')).json();
      expect(before.items[0].taskName).toBe('老任务占位名');
      expect(before.items[0].projectTitle).toBeNull();
      const beforeId = before.items[0].id;

      expect(
        (
          await instance.app.inject({
            method: 'POST',
            url: '/api/integration/enable',
            payload: ack,
          })
        ).statusCode,
      ).toBe(200);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json({ hits: [cloudHit(900, { title: '真实任务名' })], total: 1 }),
        ),
      );
      const sync = await instance.app.inject({ method: 'POST', url: '/api/sync', payload: {} });
      expect(sync.statusCode).toBe(200);
      expect(sync.json()).toMatchObject({
        created: 0,
        duplicates: 1,
        archived: 0,
        archiveDuplicates: 0,
        archiveUpgraded: 1,
      });
      // 记录 id 保持不变，原始数据被真实云端数据替换，项目名称可用。
      const after = (await instance.app.inject('/api/archive')).json();
      expect(after.total).toBe(1);
      expect(after.items[0]).toMatchObject({
        id: beforeId,
        taskName: '真实任务名',
        projectTitle: '极简Xbox手柄支架',
      });
      const detail = (await instance.app.inject('/api/archive/' + beforeId)).json();
      expect(detail.raw).toMatchObject({ title: '真实任务名', synDesignTitle: '极简Xbox手柄支架' });
      expect(detail.raw).not.toMatchObject({ backfilledFromExistingJob: true });

      // 真实归档不受后续同步影响：云端标题再变也不覆盖。
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json({ hits: [cloudHit(900, { title: '被修改的标题' })], total: 1 }),
        ),
      );
      const resync = await instance.app.inject({ method: 'POST', url: '/api/sync', payload: {} });
      expect(resync.statusCode).toBe(200);
      expect(resync.json()).toMatchObject({
        archived: 0,
        archiveDuplicates: 1,
        archiveUpgraded: 0,
      });
      const unchanged = (await instance.app.inject('/api/archive')).json();
      expect(unchanged.items[0]).toMatchObject({ id: beforeId, taskName: '真实任务名' });
    } finally {
      await instance.app.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
