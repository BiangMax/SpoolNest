import { describe, it, expect, afterEach } from 'vitest';
import { createApp } from '../apps/server/src/app';
import { jobInput, reviewInput, spoolInput } from './helpers';

const apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  for (const { app } of apps.splice(0)) await app.close();
});

describe('核对抽屉跳过任务', () => {
  it('标记为已跳过，不写库存流水也不影响其他待核对任务', async () => {
    const instance = createApp({ databasePath: ':memory:', serveStatic: false });
    apps.push(instance);
    const { app, store } = instance;
    const first = store.addJob({ ...jobInput(), name: '任务 A' }).job;
    const second = store.addJob({ ...jobInput(), name: '任务 B' }).job;
    const transactionCount = store.transactions().length;

    const skip = await app.inject({
      method: 'PATCH',
      url: `/api/jobs/${first.id}`,
      payload: { expectedVersion: first.version, reviewStatus: 'ignored' },
    });
    expect(skip.statusCode).toBe(200);
    expect(skip.json()).toMatchObject({
      id: first.id,
      reviewStatus: 'ignored',
      version: first.version + 1,
    });
    expect(store.job(first.id).reviews).toHaveLength(0);
    expect(store.transactions()).toHaveLength(transactionCount);
    expect(store.job(second.id).reviewStatus).toBe('pending');
    expect(
      store
        .jobs()
        .filter((j) => ['pending', 'awaiting_data'].includes(j.reviewStatus))
        .map((j) => j.id),
    ).toEqual([second.id]);

    const restore = await app.inject({
      method: 'PATCH',
      url: `/api/jobs/${first.id}`,
      payload: { expectedVersion: first.version + 1, reviewStatus: 'pending' },
    });
    expect(restore.statusCode).toBe(200);
    expect(restore.json().reviewStatus).toBe('pending');
    expect(store.job(second.id).reviewStatus).toBe('pending');
  });

  it('已核对任务不能用跳过覆盖，需先撤销核对', async () => {
    const instance = createApp({ databasePath: ':memory:', serveStatic: false });
    apps.push(instance);
    const { app, store } = instance;
    const spool = store.addSpools(spoolInput())[0];
    const job = store.addJob(jobInput()).job;
    store.review(job.id, reviewInput(store, job.id, [spool.id], [55000]));
    const reviewed = store.job(job.id);
    expect(reviewed.reviewStatus).toBe('reviewed');

    const skip = await app.inject({
      method: 'PATCH',
      url: `/api/jobs/${job.id}`,
      payload: { expectedVersion: reviewed.version, reviewStatus: 'ignored' },
    });
    expect(skip.statusCode).toBe(409);
    expect(skip.json().message).toContain('请先撤销核对');
    expect(store.job(job.id).reviewStatus).toBe('reviewed');
    expect(store.transactions().filter((t) => t.kind === 'consumption')).toHaveLength(1);
  });
});
