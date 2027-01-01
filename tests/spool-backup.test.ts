import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../apps/server/src/app';
import { jobInput, spoolInput } from './helpers';

const apps: ReturnType<typeof createApp>[] = [];
afterEach(async () => {
  for (const { app } of apps.splice(0)) await app.close();
});
function setup() {
  const instance = createApp({ databasePath: ':memory:', serveStatic: false });
  apps.push(instance);
  return instance;
}

describe('耗材更改历史', () => {
  it('记录新增、校准与编辑，且日志只追加不可改删', async () => {
    const { app, store, db } = setup();
    const spool = store.addSpools({ ...spoolInput(800000), count: 1 })[0];
    const created = (await app.inject(`/api/spools/${spool.id}/history`)).json();
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      action: 'create',
      source: 'manual',
      after: { remainingMg: 800000 },
    });

    const calibrated = await app.inject({
      method: 'POST',
      url: `/api/spools/${spool.id}/calibrate`,
      payload: {
        remainingMg: 750000,
        expectedVersion: spool.version,
        source: 'manual',
        notes: '盘点调整',
      },
    });
    expect(calibrated.statusCode).toBe(200);
    const afterCalibration = (await app.inject(`/api/spools/${spool.id}/history`)).json();
    expect(afterCalibration[0]).toMatchObject({
      action: 'calibrate',
      deltaMg: -50000,
      before: { remainingMg: 800000 },
      after: { remainingMg: 750000 },
      notes: '盘点调整',
      result: 'success',
    });
    expect(afterCalibration[0].transactionId).toBeTruthy();

    const edited = await app.inject({
      method: 'PUT',
      url: `/api/spools/${spool.id}`,
      payload: {
        ...spoolInput(750000),
        location: 'B 架',
        notes: '位置已核对',
        expectedVersion: calibrated.json().version,
      },
    });
    expect(edited.statusCode).toBe(200);
    const history = (await app.inject(`/api/spools/${spool.id}/history`)).json();
    expect(history[0]).toMatchObject({
      action: 'edit',
      before: { location: '', notes: '' },
      after: { location: 'B 架', notes: '位置已核对' },
    });
    expect(history[0].changedFields.sort()).toEqual(['location', 'notes']);

    expect(() =>
      db.run("UPDATE spool_change_log SET notes='tampered' WHERE id=?", history[0].id),
    ).toThrow('append-only');
    expect(() => db.run('DELETE FROM spool_change_log WHERE id=?', history[0].id)).toThrow(
      'append-only',
    );
  });

  it('核对扣减与撤销也会写入更改历史', () => {
    const { store } = setup();
    const spool = store.addSpools(spoolInput(800000))[0];
    const job = store.addJob(jobInput([55000])).job;
    store.review(job.id, {
      requestId: randomUUID(),
      expectedVersion: job.version,
      allocations: [
        { materialId: job.materials[0].id, spoolId: spool.id, amountMg: 55000, source: 'manual' },
      ],
    });
    expect(store.spoolHistory(spool.id)[0]).toMatchObject({
      action: 'review_deduct',
      deltaMg: -55000,
      before: { remainingMg: 800000 },
      after: { remainingMg: 745000 },
    });
    const reviewed = store.job(job.id);
    store.undo(job.id, {
      requestId: randomUUID(),
      expectedVersion: reviewed.version,
      notes: '撤销',
    });
    expect(store.spoolHistory(spool.id)[0]).toMatchObject({
      action: 'review_restore',
      deltaMg: 55000,
    });
  });
});

describe('耗材状态备份与恢复', () => {
  it('一键备份全部料卷，支持列表、预览差异并按备份恢复', async () => {
    const { app, store } = setup();
    const a = store.addSpools({ ...spoolInput(800000), count: 1 })[0];
    const b = store.addSpools({ ...spoolInput(620000, 'eSUN'), count: 1 })[0];
    const c = store.addSpools({ ...spoolInput(450000, 'Polymaker'), count: 1 })[0];

    const created = await app.inject({ method: 'POST', url: '/api/spool-backups', payload: {} });
    expect(created.statusCode).toBe(201);
    const backup = created.json();
    expect(backup).toMatchObject({
      kind: 'manual',
      spoolCount: 3,
      activeCount: 3,
      totalRemainingMg: 1870000,
    });
    expect(backup.checksum).toMatch(/^[a-f0-9]{64}$/);

    const list = (await app.inject('/api/spool-backups')).json();
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(backup.id);
    const detail = (await app.inject(`/api/spool-backups/${backup.id}`)).json();
    expect(detail.spools).toHaveLength(3);

    // 备份后改动：A 校准、B 换位置、新增 D
    await app.inject({
      method: 'POST',
      url: `/api/spools/${a.id}/calibrate`,
      payload: {
        remainingMg: 750000,
        expectedVersion: a.version,
        source: 'manual',
        notes: '备份后调整',
      },
    });
    await app.inject({
      method: 'PUT',
      url: `/api/spools/${b.id}`,
      payload: { ...spoolInput(620000, 'eSUN'), location: 'C 柜', expectedVersion: b.version },
    });
    store.addSpools({ ...spoolInput(990000, 'GEEK极客'), count: 1 });

    const previewRes = await app.inject({
      method: 'POST',
      url: `/api/spool-backups/${backup.id}/preview`,
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json();
    expect(preview).toMatchObject({
      backupId: backup.id,
      backupSpoolCount: 3,
      conflicts: [],
      unchangedCount: 1,
      newSpoolCount: 1,
      totalAbsDeltaMg: 50000,
    });
    expect(preview.changes.map((x: any) => x.spoolId).sort()).toEqual([a.id, b.id].sort());
    expect(preview.changes.every((x: any) => x.changedAfterBackup)).toBe(true);
    const aChange = preview.changes.find((x: any) => x.spoolId === a.id);
    expect(aChange.changes).toEqual([
      { field: 'remainingMg', label: '剩余重量', before: 750000, after: 800000 },
    ]);

    const requestId = randomUUID();
    const restoredRes = await app.inject({
      method: 'POST',
      url: `/api/spool-backups/${backup.id}/restore`,
      payload: { requestId, previewToken: preview.previewToken, conflictMode: 'abort' },
    });
    expect(restoredRes.statusCode).toBe(200);
    const restored = restoredRes.json();
    expect(restored).toMatchObject({ restoredCount: 2, skippedCount: 0 });
    expect(restored.autoBackupId).toBeTruthy();
    expect(store.spool(a.id).remainingMg).toBe(800000);
    expect(store.spool(b.id).location).toBe('');
    expect(store.spools()).toHaveLength(4);
    expect(
      store.transactions().filter((t) => t.kind === 'backup_restore' && t.spoolId === a.id),
    ).toHaveLength(1);
    expect(store.spoolHistory(a.id)[0]).toMatchObject({
      action: 'backup_restore',
      source: 'backup',
      deltaMg: 50000,
      relatedId: backup.id,
    });

    // 恢复前自动备份存在且保存的是恢复前状态（A 750000 / B C 柜 / 共 4 卷）
    const backups = (await app.inject('/api/spool-backups')).json();
    const auto = backups.find((x: any) => x.id === restored.autoBackupId);
    expect(auto).toMatchObject({ kind: 'auto_pre_restore', spoolCount: 4 });
    const autoDetail = (await app.inject(`/api/spool-backups/${auto.id}`)).json();
    expect(autoDetail.spools.find((s: any) => s.id === a.id).remainingMg).toBe(750000);
    expect(autoDetail.spools.find((s: any) => s.id === b.id).location).toBe('C 柜');

    // 相同 requestId 幂等重放，不重复入账
    const ledgerCount = store.transactions().length;
    const replay = await app.inject({
      method: 'POST',
      url: `/api/spool-backups/${backup.id}/restore`,
      payload: { requestId, previewToken: preview.previewToken, conflictMode: 'abort' },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(restored);
    expect(store.transactions()).toHaveLength(ledgerCount);

    // 数据变化后旧预览凭证失效
    const stale = await app.inject({
      method: 'POST',
      url: `/api/spool-backups/${backup.id}/restore`,
      payload: {
        requestId: randomUUID(),
        previewToken: preview.previewToken,
        conflictMode: 'abort',
      },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().message).toContain('重新预览');

    // 自动备份不可删、手动备份可删、损坏备份被拒
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/spool-backups/${auto.id}` })).statusCode,
    ).toBe(409);
    expect(
      (await app.inject({ method: 'DELETE', url: `/api/spool-backups/${backup.id}` })).statusCode,
    ).toBe(200);
    expect((await app.inject('/api/spool-backups')).json()).toHaveLength(1);
    expect(
      (await app.inject('/api/spool-backups/00000000-0000-0000-0000-000000000000/preview'))
        .statusCode,
    ).toBe(404);
  });
});
