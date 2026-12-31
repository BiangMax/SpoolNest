import { describe, it, expect, afterEach } from 'vitest';
import { createApp } from '../apps/server/src/app';
import { jobInput } from './helpers';

const apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  for (const { app } of apps.splice(0)) await app.close();
});

describe('打印任务排序', () => {
  it('按打印时间倒序排列，最近打印的任务在最上方，无打印时间的任务置底', async () => {
    const instance = createApp({ databasePath: ':memory:', serveStatic: false });
    apps.push(instance);
    const { app, store } = instance;
    const add = (name: string, startedAt: string | null) =>
      store.addJob({ ...jobInput(), name, startedAt });
    add('更早任务', '2026-11-08T14:05:00.000Z');
    add('无打印时间', null);
    add('最近任务', '2026-12-01T23:04:00.000Z');
    add('中间任务', '2026-11-09T06:50:00.000Z');
    const expected = ['最近任务', '中间任务', '更早任务', '无打印时间'];
    expect(store.jobs().map((job) => job.name)).toEqual(expected);
    expect((await app.inject('/api/jobs')).json().map((job: { name: string }) => job.name)).toEqual(
      expected,
    );
  });
});
