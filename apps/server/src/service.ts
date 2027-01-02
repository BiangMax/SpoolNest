import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { DomainError, required } from './database';
import type { WorkspaceStorage } from './storage';
import {
  restockInput,
  type RestockItem,
  type SpoolComparison,
  spoolSchema,
  spoolEditSchema,
  jobSchema,
  printerSchema,
  reviewSchema,
  undoSchema,
  type Spool,
  type Job,
  type Printer,
  type Material,
  type Allocation,
  type Transaction,
  type Review,
  type SlotBinding,
  type PrinterMatchStatus,
  type ArchiveMaterial,
  type PrintArchiveRecord,
  type PrintArchiveDetail,
  type PrintArchivePage,
  projectTitleFromRaw,
  spoolFieldLabels,
  type SpoolChangeEntry,
  type SpoolBackupSummary,
  type SpoolBackupPreview,
  type SpoolBackupChange,
  type SpoolBackupConflict,
  type SpoolBackupFieldChange,
  type SpoolRestoreResult,
} from '../../../packages/shared/src';
import type { CloudArchiveRecord } from '../../../packages/printer-adapters/src';
const now = () => new Date().toISOString();
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function canonicalModel(value: string | null | undefined) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!text) return '';
  return text.replace(/[\s_-]+/g, '').replace(/^bambulab/, '');
}
function safeJsonParse(value: string, fallback: unknown) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}
// 启动补偿为老任务生成的合成归档带有该标记；它们只是占位数据，
// 允许在同步遇到同一条云端任务时被真实原始数据原地升级。
function isSyntheticArchive(rawJson: string | null | undefined): boolean {
  const raw = safeJsonParse(rawJson ?? '', null);
  return (
    !!raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).backfilledFromExistingJob === true
  );
}
function archiveFromRow(row: any): PrintArchiveRecord {
  const materials = safeJsonParse(row.materials_json, []);
  return {
    id: row.id,
    source: row.source,
    externalId: row.external_id ?? null,
    externalDeviceId: row.external_device_id ?? '',
    deviceModel: row.device_model ?? null,
    deviceName: row.device_name ?? null,
    taskName: row.task_name ?? '',
    // 项目名称只用于展示（模型名称 [项目名称]），原始数据与 task_name 保持不变。
    projectTitle: projectTitleFromRaw(safeJsonParse(row.raw_json, null)),
    printStatus: row.print_status ?? 'unknown',
    startedAt: row.started_at ?? null,
    finishedAt: row.finished_at ?? null,
    durationSeconds: row.duration_seconds ?? null,
    totalMg: row.total_mg ?? null,
    materials: Array.isArray(materials) ? (materials as ArchiveMaterial[]) : [],
    thumbnail: row.thumbnail ?? null,
    fetchedAt: row.fetched_at,
  };
}
const camel = (row: any): any =>
  Object.fromEntries(
    Object.entries(row).map(([k, v]) => [k.replace(/_([a-z])/g, (_, x) => x.toUpperCase()), v]),
  );
type SpoolBackupItem = {
  id: string;
  product: {
    brand: string;
    name: string;
    material: string;
    subtype: string;
    colorName: string;
    colorHex: string;
    colorCode: string;
    netMg: number;
  };
  remainingMg: number;
  emptyMg: number | null;
  priceCents: number | null;
  purchasedAt: string | null;
  openedAt: string | null;
  location: string;
  notes: string;
  status: string;
  cloudSpoolId: number | null;
  cloudKeepLocal: boolean;
  version: number;
  createdAt: string;
};
type SpoolBackupPayload = { schemaVersion: 1; capturedAt: string; spools: SpoolBackupItem[] };
export class Store {
  constructor(readonly db: WorkspaceStorage) {}
  private spoolFromParts(row: any, product: any, installed: string[]): Spool {
    return { ...camel(row), product: camel(product), installed } as Spool;
  }
  spools(): Spool[] {
    const rows = this.db.all<any>('SELECT * FROM spool ORDER BY created_at DESC,id');
    if (!rows.length) return [];
    const products = new Map(
      this.db
        .all<any>('SELECT * FROM filament_product')
        .map((product) => [product.id as string, product]),
    );
    const installed = new Map<string, string[]>();
    for (const item of this.db.all<any>(
      'SELECT a.spool_id,p.name AS printer,s.name FROM slot_assignment a JOIN printer_slot s ON s.id=a.slot_id JOIN printer p ON p.id=s.printer_id WHERE a.unassigned_at IS NULL ORDER BY a.rowid',
    )) {
      const list = installed.get(item.spool_id) ?? [];
      list.push(`${item.printer} · ${item.name}`);
      installed.set(item.spool_id, list);
    }
    return rows.map((row) =>
      this.spoolFromParts(row, required(products.get(row.product_id)), installed.get(row.id) ?? []),
    );
  }
  spool(id: string) {
    const row = this.db.one<any>('SELECT * FROM spool WHERE id=?', id);
    if (!row) throw new DomainError('料卷不存在', 404);
    const product = required(
      this.db.one<any>('SELECT * FROM filament_product WHERE id=?', row.product_id),
    );
    const installed = this.db
      .all<any>(
        'SELECT p.name AS printer,s.name FROM slot_assignment a JOIN printer_slot s ON s.id=a.slot_id JOIN printer p ON p.id=s.printer_id WHERE a.spool_id=? AND a.unassigned_at IS NULL ORDER BY a.rowid',
        id,
      )
      .map((x) => `${x.printer} · ${x.name}`);
    return this.spoolFromParts(row, product, installed);
  }
  private product(input: z.infer<typeof spoolSchema>['product']) {
    const signature = hash(input);
    const existing = this.db.one<any>(
      'SELECT id FROM filament_product WHERE signature=?',
      signature,
    );
    if (existing) return existing.id as string;
    const id = randomUUID();
    this.db.run(
      'INSERT INTO filament_product VALUES(?,?,?,?,?,?,?,?,?,?)',
      id,
      input.brand,
      input.name,
      input.material,
      input.subtype,
      input.colorName,
      input.colorHex,
      input.colorCode,
      input.netMg,
      signature,
    );
    return id;
  }
  // Called inside the write transaction so concurrent changes cannot share a batch number.
  private nextSpoolChangeBatch() {
    return required(
      this.db.one<{ next: number }>(
        'SELECT COALESCE(MAX(last_change_batch),0)+1 AS next FROM spool',
      ),
    ).next;
  }
  private change(
    spoolId: string,
    batch: number,
    deltaMg: number,
    kind: string,
    source: string,
    notes: string,
    jobId: string | null = null,
    reviewId: string | null = null,
    costOverride?: number | null,
    productOverride?: string,
    history?: { skip?: boolean; action?: string; relatedId?: string | null; notes?: string },
  ) {
    const s = required(
      this.db.one<any>(
        'SELECT s.*,p.net_mg FROM spool s JOIN filament_product p ON p.id=s.product_id WHERE s.id=?',
        spoolId,
      ),
      '料卷不存在',
    );
    const after = s.remaining_mg + deltaMg;
    if (after < 0) throw new DomainError('库存不足，所有扣减已回滚', 409);
    this.db.run(
      'UPDATE spool SET remaining_mg=?,last_change_batch=COALESCE(?,last_change_batch),version=version+1 WHERE id=?',
      after,
      deltaMg !== 0 || kind === 'initial' ? batch : null,
      spoolId,
    );
    const cost =
      costOverride !== undefined
        ? costOverride
        : s.price_cents === null
          ? null
          : (-deltaMg / s.net_mg) * s.price_cents;
    const transactionId = randomUUID();
    this.db.run(
      'INSERT INTO inventory_transaction VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      transactionId,
      spoolId,
      jobId,
      reviewId,
      kind,
      deltaMg,
      s.remaining_mg,
      after,
      source,
      notes,
      now(),
      kind === 'initial' || kind === 'calibration' || kind === 'manual' ? null : cost,
      productOverride ?? s.product_id,
    );
    if (!history?.skip) {
      const action =
        history?.action ??
        (kind === 'consumption'
          ? 'review_deduct'
          : kind === 'correction'
            ? 'review_correct'
            : kind === 'restore'
              ? 'review_restore'
              : kind === 'calibration' || kind === 'manual'
                ? 'calibrate'
                : kind === 'backup_restore'
                  ? 'backup_restore'
                  : kind === 'initial'
                    ? null
                    : 'weight');
      if (action)
        this.logSpoolChange({
          spoolId,
          action,
          source,
          before: { remainingMg: s.remaining_mg },
          after: { remainingMg: after },
          deltaMg,
          transactionId,
          relatedId: history?.relatedId ?? reviewId ?? jobId ?? null,
          notes: history?.notes ?? notes,
        });
    }
    return transactionId;
  }
  private spoolDisplayState(id: string) {
    const row = this.db.one<any>(
      `SELECT s.*,p.brand,p.name,p.material,p.subtype,p.color_name,p.color_hex,p.color_code,p.net_mg
       FROM spool s JOIN filament_product p ON p.id=s.product_id WHERE s.id=?`,
      id,
    );
    if (!row) return null;
    return {
      brand: row.brand,
      name: row.name,
      material: row.material,
      subtype: row.subtype,
      colorName: row.color_name,
      colorHex: row.color_hex,
      colorCode: row.color_code,
      netMg: row.net_mg,
      remainingMg: row.remaining_mg,
      emptyMg: row.empty_mg,
      priceCents: row.price_cents,
      purchasedAt: row.purchased_at,
      openedAt: row.opened_at,
      location: row.location,
      notes: row.notes,
      status: row.status,
      cloudSpoolId: row.cloud_spool_id ?? null,
      cloudKeepLocal: !!row.cloud_keep_local,
    } as Record<string, unknown>;
  }
  private diffStates(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
    const fields = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...fields].filter(
      (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
    );
  }
  private logSpoolChange(input: {
    spoolId: string;
    action: string;
    source: string;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
    changedFields?: string[];
    deltaMg?: number | null;
    transactionId?: string | null;
    relatedId?: string | null;
    result?: string;
    error?: string;
    notes?: string;
  }) {
    const before = input.before ?? {};
    const after = input.after ?? {};
    const fields = input.changedFields ?? this.diffStates(before, after);
    this.db.run(
      'INSERT INTO spool_change_log(id,spool_id,action,source,changed_fields,before_json,after_json,delta_mg,transaction_id,related_id,result,error,notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      randomUUID(),
      input.spoolId,
      input.action,
      input.source,
      JSON.stringify(fields),
      JSON.stringify(before),
      JSON.stringify(after),
      input.deltaMg ?? null,
      input.transactionId ?? null,
      input.relatedId ?? null,
      input.result ?? 'success',
      input.error ?? '',
      input.notes ?? '',
      now(),
    );
  }
  spoolHistory(id: string, raw: unknown = {}) {
    this.spool(id);
    const input = z
      .object({ limit: z.coerce.number().int().min(1).max(200).default(100) })
      .parse(raw ?? {});
    return this.db
      .all<any>(
        'SELECT * FROM spool_change_log WHERE spool_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?',
        id,
        input.limit,
      )
      .map((row): SpoolChangeEntry => ({
        id: row.id,
        spoolId: row.spool_id,
        action: row.action,
        source: row.source,
        changedFields: safeJsonParse(row.changed_fields, []),
        before: safeJsonParse(row.before_json, {}),
        after: safeJsonParse(row.after_json, {}),
        deltaMg: row.delta_mg ?? null,
        transactionId: row.transaction_id ?? null,
        relatedId: row.related_id ?? null,
        result: row.result || 'success',
        error: row.error || '',
        notes: row.notes || '',
        createdAt: row.created_at,
      }));
  }
  addSpools(raw: unknown) {
    const input = spoolSchema.parse(raw);
    return this.db.transaction(() => this.insertSpools(input, this.nextSpoolChangeBatch()));
  }
  private insertSpools(input: z.infer<typeof spoolSchema>, batch: number, source = 'manual') {
    const productId = this.product(input.product);
    const ids: string[] = [];
    const note = source === 'import' ? '导入料卷' : '录入实体料卷';
    for (let i = 0; i < input.count; i++) {
      const id = randomUUID();
      this.db.run(
        'INSERT INTO spool(id,product_id,remaining_mg,empty_mg,price_cents,purchased_at,opened_at,location,notes,status,created_at) VALUES(?,?,0,?,?,?,?,?,?,?,?)',
        id,
        productId,
        input.emptyMg,
        input.priceCents,
        input.purchasedAt,
        input.openedAt,
        input.location,
        input.notes,
        input.status,
        now(),
      );
      this.change(id, batch, input.remainingMg, 'initial', source, note);
      this.logSpoolChange({
        spoolId: id,
        action: 'create',
        source,
        before: {},
        after: this.spoolDisplayState(id) ?? {},
        deltaMg: input.remainingMg,
        notes: note,
      });
      ids.push(id);
    }
    return ids.map((id) => this.spool(id));
  }
  importSpools(rows: unknown[]) {
    const inputs = z.array(spoolSchema).min(1).max(1000).parse(rows);
    return this.db.transaction(() => {
      const batch = this.nextSpoolChangeBatch();
      return inputs.flatMap((input) => this.insertSpools(input, batch, 'import'));
    });
  }
  // 实验性云端库存同步（Bambu）。合并策略：只新增本地没有的卷、对同规格唯一候选回链
  // 云端 ID、克重差异只报告；用户逐卷确认后，可通过校准接口采用云端报告值。
  syncCloudSpools(raw: unknown[], adapterWarnings: string[] = []) {
    const hits = z
      .array(
        z
          .object({
            id: z.number().int().safe(),
            vendor: z.string().max(100).nullable().optional(),
            name: z.string().max(160).nullable().optional(),
            material: z.string().max(80).nullable().optional(),
            color: z.string().max(40).nullable().optional(),
            remainingMg: z.number().int().min(0).max(100_000_000).nullable().optional(),
            totalNetWeightMg: z.number().int().min(0).max(100_000_000).nullable().optional(),
            note: z.string().max(2000).nullable().optional(),
          })
          .passthrough(),
      )
      .max(1000)
      .parse(raw);
    return this.db.transaction(() => {
      const batch = this.nextSpoolChangeBatch();
      let added = 0;
      const linked: { spoolId: string; label: string }[] = [];
      const differences: {
        spoolId: string;
        label: string;
        cloudRemainingMg: number;
        localRemainingMg: number;
        expectedVersion: number;
      }[] = [];
      const warnings = [...adapterWarnings];
      for (const hit of hits) {
        const vendor = (hit.vendor || '').trim();
        const name = (hit.name || '').trim();
        const material = (hit.material || '').trim();
        const hex = (hit.color || '').slice(0, 7);
        const remainMg = hit.remainingMg ?? null;
        const totalMg = hit.totalNetWeightMg ?? null;
        if (!vendor || !name || !material || !/^#[0-9a-fA-F]{6}$/.test(hex) || remainMg === null) {
          warnings.push(`云端卷 ${hit.id} 缺少品牌/名称/材质/颜色/剩余量，未导入`);
          continue;
        }
        const label = `${vendor} ${name} ${material} ${hex}`;
        const linkedAlready = this.db.one<any>(
          'SELECT id FROM spool WHERE cloud_spool_id=?',
          hit.id,
        );
        if (linkedAlready) {
          const s = this.spool(linkedAlready.id as string);
          if (s.status !== 'archived') this.reportDrift(s, label, remainMg, differences);
          continue;
        }
        if (totalMg === null || totalMg <= 0) {
          warnings.push(`云端卷 ${hit.id}（${label}）缺少标称克重，未导入`);
          continue;
        }
        const productInput = {
          brand: vendor,
          name,
          material,
          subtype: '',
          colorName: '',
          colorHex: hex,
          colorCode: '',
          netMg: totalMg,
        };
        const productId = this.findProduct(productInput);
        const candidates = productId
          ? this.db.all<any>(
              "SELECT id,remaining_mg FROM spool WHERE product_id=? AND cloud_spool_id IS NULL AND status<>'archived' ORDER BY created_at,rowid",
              productId,
            )
          : [];
        let chosen: string | null = null;
        if (candidates.length === 1) chosen = candidates[0].id as string;
        else if (candidates.length > 1) {
          // 同规格多卷：在 ±1g 误差内优先回链剩余克重最接近云端报告值的一卷；
          // 差值完全并列（如同克重未拆封卷）时按本地添加顺序确定性对应——它们库存语义
          // 等价，且同步永不覆盖本地数值，并列误配仅影响差异报告指向的卷名。
          let bestDiff = Infinity;
          for (const candidate of candidates) {
            const diff = Math.abs((candidate.remaining_mg as number) - remainMg);
            if (diff <= 1000 && diff < bestDiff) {
              chosen = candidate.id as string;
              bestDiff = diff;
            }
          }
        }
        if (chosen) {
          this.db.run(
            'UPDATE spool SET cloud_spool_id=?,cloud_keep_local=0,last_change_batch=?,version=version+1 WHERE id=?',
            hit.id,
            batch,
            chosen,
          );
          this.logSpoolChange({
            spoolId: chosen,
            action: 'cloud_sync',
            source: 'cloud_sync',
            before: { cloudSpoolId: null },
            after: { cloudSpoolId: hit.id },
            changedFields: ['cloudSpoolId'],
            notes: '关联云端料卷',
          });
          const s = this.spool(chosen);
          if (!this.reportDrift(s, label, remainMg, differences))
            linked.push({ spoolId: chosen, label: `${label} ${remainMg}g` });
          continue;
        }
        if (candidates.length > 1) {
          warnings.push(
            `云端卷 ${hit.id}（${label}）在 SpoolNest 库存中有 ${candidates.length} 卷同规格料卷且剩余克重都无法对应（可能均为云端报告漂移），请人工校准后重试`,
          );
          continue;
        }
        const id = randomUUID();
        this.db.run(
          'INSERT INTO spool(id,product_id,remaining_mg,empty_mg,price_cents,purchased_at,opened_at,location,notes,status,cloud_spool_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
          id,
          this.product(productInput),
          0,
          null,
          null,
          null,
          null,
          '',
          hit.note || '拓竹云端库存同步；剩余量为云端报告值，可人工校准',
          remainMg <= 0 ? 'empty' : remainMg >= totalMg ? 'sealed' : 'opened',
          hit.id,
          now(),
        );
        this.change(id, batch, remainMg, 'initial', 'cloud_report', '拓竹云端库存同步（报告值）');
        this.logSpoolChange({
          spoolId: id,
          action: 'create',
          source: 'cloud_sync',
          before: {},
          after: this.spoolDisplayState(id) ?? {},
          deltaMg: remainMg,
          notes: '拓竹云端库存同步（报告值）',
        });
        added++;
      }
      const cloudIds = new Set(hits.map((h) => h.id));
      const active = this.spools().filter((s) => s.status !== 'archived');
      const localOnly = active
        .filter((s) => s.cloudSpoolId == null || !cloudIds.has(s.cloudSpoolId))
        .map((s) => ({
          spoolId: s.id,
          label: `${s.product.brand} ${s.product.name} ${s.product.material} ${s.product.colorHex}`,
          localRemainingMg: s.remainingMg,
          expectedVersion: s.version,
          reason: s.cloudSpoolId == null ? ('unlinked' as const) : ('not_returned' as const),
          kept: !!this.db.one<any>('SELECT cloud_keep_local FROM spool WHERE id=?', s.id)
            ?.cloud_keep_local,
        }));
      const report = {
        id: randomUUID(),
        comparedAt: now(),
        added,
        linkedCount: linked.length,
        linked,
        differences,
        localOnly,
        localCount: active.length,
        cloudCount: cloudIds.size,
        warnings,
      };
      this.saveComparison(report);
      return report;
    });
  }
  comparison(): SpoolComparison | null {
    const row = this.db.one<{ value: string }>(
      "SELECT value FROM settings WHERE id='spool-comparison'",
    );
    return row ? JSON.parse(row.value) : null;
  }
  private saveComparison(report: SpoolComparison) {
    this.db.run(
      "INSERT INTO settings(id,value) VALUES('spool-comparison',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      JSON.stringify(report),
    );
  }
  restock(): RestockItem[] {
    return this.db
      .all<RestockItem>(
        `
      WITH stock AS (
        SELECT upper(trim(p.material)) AS material, upper(p.color_hex) AS colorHex,
          max(p.color_name) AS colorName, sum(s.remaining_mg) AS remainingMg,
          sum(CASE WHEN s.status='sealed' THEN 1 ELSE 0 END) AS sealed, count(*) AS count
        FROM spool s JOIN filament_product p ON p.id=s.product_id
        WHERE s.status!='archived' GROUP BY 1,2
      ), specs AS (SELECT material,colorHex FROM stock UNION SELECT material,color_hex FROM restock_rule)
      SELECT k.material,k.colorHex,coalesce(s.colorName,'') AS colorName,
        coalesce(s.remainingMg,0) AS remainingMg,coalesce(s.sealed,0) AS sealed,coalesce(s.count,0) AS count,
        r.minimum_mg AS minimumMg,coalesce(r.ordered,0) AS ordered,coalesce(r.version,0) AS version
      FROM specs k LEFT JOIN stock s USING(material,colorHex)
      LEFT JOIN restock_rule r ON r.material=k.material AND r.color_hex=k.colorHex
      ORDER BY k.material,k.colorHex`,
      )
      .map((row) => ({ ...row, ordered: !!row.ordered }));
  }
  updateRestock(raw: unknown) {
    const input = restockInput.parse(raw);
    return this.db.transaction(() => {
      const row = this.restock().find(
        (x) => x.material === input.material && x.colorHex === input.colorHex,
      );
      if (!row || row.version !== input.expectedVersion)
        throw new DomainError('补货规格已更新，请刷新后重试', 409);
      this.db.run(
        'INSERT INTO restock_rule(material,color_hex,minimum_mg,ordered) VALUES(?,?,?,?) ON CONFLICT(material,color_hex) DO UPDATE SET minimum_mg=excluded.minimum_mg,ordered=excluded.ordered,version=restock_rule.version+1',
        row.material,
        row.colorHex,
        input.minimumMg,
        Number(input.ordered),
      );
      return { saved: true };
    });
  }
  decideCloudSpool(id: string, raw: unknown) {
    const input = z
      .object({
        decision: z.enum(['keep', 'archive']),
        comparisonId: z.string().optional(),
        expectedVersion: z.number().int().min(0),
      })
      .parse(raw);
    return this.db.transaction(() => {
      const s = this.spool(id);
      if (s.version !== input.expectedVersion)
        throw new DomainError('料卷已更新，请重新读取云端库存后裁定', 409);
      const report = this.comparison();
      const entry = report?.localOnly.find((d) => d.spoolId === id);
      if (input.comparisonId && (report?.id !== input.comparisonId || !entry))
        throw new DomainError('已有新的库存对照，请查看最新结果', 409);
      if (s.status === 'archived') throw new DomainError('料卷已归档，请重新对照', 409);
      if (input.decision === 'archive' && s.installed.length)
        throw new DomainError('请先解绑已安装的料卷，再归档', 409);
      const beforeState = this.spoolDisplayState(id) ?? {};
      this.db.run(
        'UPDATE spool SET cloud_keep_local=?,status=?,last_change_batch=COALESCE(?,last_change_batch),version=version+1 WHERE id=?',
        input.decision === 'keep' ? 1 : 0,
        input.decision === 'archive' ? 'archived' : s.status,
        input.decision === 'archive' ? this.nextSpoolChangeBatch() : null,
        id,
      );
      const afterState = this.spoolDisplayState(id) ?? {};
      const changedFields = this.diffStates(beforeState, afterState);
      this.logSpoolChange({
        spoolId: id,
        action: input.decision === 'archive' ? 'archive' : 'keep',
        source: 'cloud_sync',
        before: beforeState,
        after: afterState,
        changedFields: changedFields.length
          ? changedFields
          : [input.decision === 'archive' ? 'status' : 'cloudKeepLocal'],
        notes: input.decision === 'archive' ? '归档未对应的库存料卷' : '保留本地库存料卷',
      });
      if (report && entry) {
        if (input.decision === 'keep') {
          entry.kept = true;
          entry.expectedVersion = s.version + 1;
        } else {
          report.localOnly = report.localOnly.filter((x) => x.spoolId !== id);
          report.localCount--;
        }
        this.saveComparison(report);
      }
      return this.spool(id);
    });
  }
  private reportDrift(
    s: Spool,
    label: string,
    cloudRemainMg: number,
    differences: {
      spoolId: string;
      label: string;
      cloudRemainingMg: number;
      localRemainingMg: number;
      expectedVersion: number;
    }[],
  ) {
    if (Math.abs(s.remainingMg - cloudRemainMg) <= 1000) return false;
    differences.push({
      spoolId: s.id,
      label,
      cloudRemainingMg: cloudRemainMg,
      localRemainingMg: s.remainingMg,
      expectedVersion: s.version,
    });
    return true;
  }
  private findProduct(input: z.infer<typeof spoolSchema>['product']) {
    const signature = hash(input);
    const existing = this.db.one<any>(
      'SELECT id FROM filament_product WHERE signature=?',
      signature,
    );
    return existing ? (existing.id as string) : null;
  }
  editSpool(id: string, raw: unknown) {
    const input = spoolEditSchema.parse(raw);
    return this.db.transaction(() => {
      const old = this.spool(id);
      if (old.version !== input.expectedVersion)
        throw new DomainError('料卷已更新，请刷新后重试', 409);
      if (input.status === 'archived' && old.installed.length)
        throw new DomainError('请先解绑已安装的料卷');
      const productId = this.product(input.product);
      const before = this.spoolDisplayState(id) ?? {};
      const changed =
        old.productId !== productId ||
        old.emptyMg !== input.emptyMg ||
        old.priceCents !== input.priceCents ||
        old.purchasedAt !== input.purchasedAt ||
        old.openedAt !== input.openedAt ||
        old.location !== input.location ||
        old.notes !== input.notes ||
        old.status !== input.status;
      this.db.run(
        'UPDATE spool SET product_id=?,empty_mg=?,price_cents=?,purchased_at=?,opened_at=?,location=?,notes=?,status=?,last_change_batch=COALESCE(?,last_change_batch),version=version+1 WHERE id=?',
        productId,
        input.emptyMg,
        input.priceCents,
        input.purchasedAt,
        input.openedAt,
        input.location,
        input.notes,
        input.status,
        changed ? this.nextSpoolChangeBatch() : null,
        id,
      );
      const after = this.spoolDisplayState(id) ?? {};
      const changedFields = this.diffStates(before, after);
      if (changedFields.length)
        this.logSpoolChange({
          spoolId: id,
          action: 'edit',
          source: 'manual',
          before,
          after,
          changedFields,
          notes: '编辑料卷信息',
        });
      return this.spool(id);
    });
  }
  calibrate(id: string, raw: unknown) {
    const input = z
      .object({
        comparisonId: z.string().optional(),
        remainingMg: z.number().int().min(0).max(100_000_000),
        expectedVersion: z.number().int(),
        source: z.enum(['weighed', 'manual', 'cloud_report']),
        notes: z.string().min(1).max(2000),
      })
      .parse(raw);
    return this.db.transaction(() => {
      const s = this.spool(id);
      if (s.version !== input.expectedVersion)
        throw new DomainError('料卷已更新，请刷新后重试', 409);
      if (input.source === 'cloud_report' && s.cloudSpoolId == null)
        throw new DomainError('料卷未关联云端库存，请重新同步云端库存后重试', 409);
      if (input.source === 'cloud_report') {
        const report = this.comparison();
        const match = report?.differences.find(
          (d) =>
            d.spoolId === id &&
            d.cloudRemainingMg === input.remainingMg &&
            d.expectedVersion === input.expectedVersion,
        );
        if (input.comparisonId && (report?.id !== input.comparisonId || !match))
          throw new DomainError('已有新的库存对照，请查看最新结果', 409);
        if (report && match) {
          report.differences = report.differences.filter((d) => d.spoolId !== id);
          this.saveComparison(report);
        }
      }
      this.change(
        id,
        this.nextSpoolChangeBatch(),
        input.remainingMg - s.remainingMg,
        input.source === 'manual' ? 'manual' : 'calibration',
        input.source,
        input.notes,
      );
      return this.spool(id);
    });
  }
  private jobMatchContext() {
    const printers = this.db.all<{ id: string; model: string; serial: string | null }>(
      'SELECT id,model,serial FROM printer',
    );
    const printerIds = new Set(printers.map((printer) => printer.id));
    const modelCounts = new Map<string, number>();
    const serialCounts = new Map<string, number>();
    for (const printer of printers) {
      const modelKey = canonicalModel(printer.model);
      if (modelKey) modelCounts.set(modelKey, (modelCounts.get(modelKey) || 0) + 1);
      const serial = (printer.serial || '').trim();
      if (serial) serialCounts.set(serial, (serialCounts.get(serial) || 0) + 1);
    }
    return { printerIds, modelCounts, serialCounts };
  }
  private jobMatchStatus(
    row: any,
    context: ReturnType<Store['jobMatchContext']>,
  ): PrinterMatchStatus {
    if (row.printer_id && context.printerIds.has(row.printer_id)) return 'matched';
    if (row.source !== 'bambu_cloud') return 'unbound';
    const serial = String(row.external_device_id || '').trim();
    const modelKey = canonicalModel(row.external_device_model);
    if (!serial && !modelKey) return 'missing_info';
    if (serial) {
      const count = context.serialCounts.get(serial) || 0;
      if (count === 1) return 'unbound';
      if (count > 1) return 'ambiguous';
    }
    if (modelKey) {
      const count = context.modelCounts.get(modelKey) || 0;
      if (count === 1) return 'unbound';
      if (count > 1) return 'ambiguous';
    }
    return 'unmatched';
  }
  private jobRowQuery(where: string) {
    // 展示用的项目名称来自归档原始数据；external_id 与设备共同定位，避免跨设备串用。
    return (
      "SELECT j.*,p.name AS printer_name,(SELECT a.raw_json FROM print_archive a WHERE a.source='bambu_cloud' AND a.external_id=j.external_id AND a.external_device_id=j.external_device_id LIMIT 1) AS archive_raw_json FROM print_job j LEFT JOIN printer p ON p.id=j.printer_id " +
      where
    );
  }
  private shapeJob(
    row: any,
    materials: any[],
    reviews: any[],
    allocations: Map<string, any[]>,
    context: ReturnType<Store['jobMatchContext']>,
  ): Job {
    const { archive_raw_json: archiveRawJson, ...jobRow } = row;
    return {
      ...camel(jobRow),
      // 项目名称只用于展示（模型名称 [项目名称]），原始任务名保持不变。
      projectTitle: projectTitleFromRaw(safeJsonParse(archiveRawJson ?? '', null)),
      externalDeviceModel: row.external_device_model ?? null,
      printerMatchStatus: this.jobMatchStatus(row, context),
      incomplete: !!row.incomplete,
      slotSnapshot: JSON.parse(row.slot_snapshot),
      materials: materials.map(camel),
      reviews: reviews.map((r) => ({
        id: r.id,
        jobId: r.job_id,
        kind: r.kind,
        createdAt: r.created_at,
        notes: r.notes,
        allocations: (allocations.get(r.id) ?? []).map((a) => ({
          materialId: a.material_id,
          spoolId: a.spool_id,
          amountMg: a.amount_mg,
          source: a.source,
        })),
      })),
    };
  }
  jobs(): Job[] {
    const context = this.jobMatchContext();
    const rows = this.db.all<any>(
      this.jobRowQuery(
        'ORDER BY (j.started_at IS NULL),julianday(j.started_at) DESC,julianday(j.created_at) DESC,j.id DESC',
      ),
    );
    if (!rows.length) return [];
    const materials = new Map<string, any[]>();
    for (const material of this.db.all<any>('SELECT * FROM print_job_material ORDER BY rowid')) {
      const list = materials.get(material.job_id) ?? [];
      list.push(material);
      materials.set(material.job_id, list);
    }
    const reviews = new Map<string, any[]>();
    for (const review of this.db.all<any>('SELECT * FROM job_review ORDER BY rowid')) {
      const list = reviews.get(review.job_id) ?? [];
      list.push(review);
      reviews.set(review.job_id, list);
    }
    const allocations = new Map<string, any[]>();
    for (const allocation of this.db.all<any>(
      'SELECT review_id,material_id,spool_id,amount_mg,source FROM review_allocation ORDER BY rowid',
    )) {
      const list = allocations.get(allocation.review_id) ?? [];
      list.push(allocation);
      allocations.set(allocation.review_id, list);
    }
    return rows.map((row) =>
      this.shapeJob(
        row,
        materials.get(row.id) ?? [],
        reviews.get(row.id) ?? [],
        allocations,
        context,
      ),
    );
  }
  job(id: string) {
    const row = this.db.one<any>(this.jobRowQuery('WHERE j.id=?'), id);
    if (!row) throw new DomainError('打印任务不存在', 404);
    const materials = this.db.all<any>(
      'SELECT * FROM print_job_material WHERE job_id=? ORDER BY rowid',
      id,
    );
    const reviews = this.db.all<any>('SELECT * FROM job_review WHERE job_id=? ORDER BY rowid', id);
    const allocations = new Map<string, any[]>();
    for (const allocation of this.db.all<any>(
      'SELECT ra.review_id,ra.material_id,ra.spool_id,ra.amount_mg,ra.source FROM review_allocation ra JOIN job_review r ON r.id=ra.review_id WHERE r.job_id=? ORDER BY ra.rowid',
      id,
    )) {
      const list = allocations.get(allocation.review_id) ?? [];
      list.push(allocation);
      allocations.set(allocation.review_id, list);
    }
    return this.shapeJob(row, materials, reviews, allocations, this.jobMatchContext());
  }
  snapshot(printerId: string | null, startedAt: string | null): SlotBinding[] {
    if (!printerId || !startedAt) return [];
    return this.db
      .all<any>(
        'SELECT a.slot_id,s.name AS slot_name,a.spool_id,s.extruder_id,a.assigned_at,a.unassigned_at FROM slot_assignment a JOIN printer_slot s ON s.id=a.slot_id WHERE s.printer_id=? AND a.assigned_at<=? AND (a.unassigned_at IS NULL OR a.unassigned_at>?)',
        printerId,
        startedAt,
        startedAt,
      )
      .map(camel);
  }
  private cloudPrinterMatch(
    externalDeviceId: string | null | undefined,
    reportedModel?: string | null,
  ): { status: 'matched'; id: string } | { status: 'ambiguous' } | { status: 'none' } {
    const serial = (externalDeviceId || '').trim();
    if (serial) {
      const exact = this.db.all<{ id: string }>('SELECT id FROM printer WHERE serial=?', serial);
      if (exact.length === 1) return { status: 'matched', id: exact[0].id };
      if (exact.length > 1) return { status: 'ambiguous' };
    }
    const key = canonicalModel(reportedModel);
    if (!key) return { status: 'none' };
    const matches = this.db
      .all<{ id: string; model: string }>('SELECT id,model FROM printer')
      .filter((printer) => canonicalModel(printer.model) === key);
    return matches.length === 1
      ? { status: 'matched', id: matches[0].id }
      : matches.length > 1
        ? { status: 'ambiguous' }
        : { status: 'none' };
  }
  resolveCloudJobPrinter(
    externalDeviceId: string | null | undefined,
    reportedModel?: string | null,
  ): { id: string } | null {
    const match = this.cloudPrinterMatch(externalDeviceId, reportedModel);
    return match.status === 'matched' ? { id: match.id } : null;
  }
  private cloudLinkAmbiguous(externalDeviceId: string, reportedModel?: string | null) {
    return this.cloudPrinterMatch(externalDeviceId, reportedModel).status === 'ambiguous';
  }
  linkUnassignedCloudJobs() {
    let changed = 0;
    const autoLinked = this.db.all<{
      id: string;
      printer_id: string;
      external_device_id: string;
      external_device_model: string | null;
      started_at: string | null;
      linked_serial: string | null;
    }>(
      "SELECT j.id,j.printer_id,j.external_device_id,j.external_device_model,j.started_at,p.serial AS linked_serial FROM print_job j JOIN printer p ON p.id=j.printer_id WHERE j.source='bambu_cloud' AND j.review_status<>'ignored' AND NOT EXISTS (SELECT 1 FROM job_review r WHERE r.job_id=j.id)",
    );
    for (const job of autoLinked) {
      const serial = (job.external_device_id || '').trim();
      if (serial && serial === (job.linked_serial || '').trim()) continue;
      const resolved = this.resolveCloudJobPrinter(serial, job.external_device_model);
      if (resolved) {
        if (resolved.id !== job.printer_id) {
          this.db.run(
            'UPDATE print_job SET printer_id=?,slot_snapshot=?,version=version+1 WHERE id=?',
            resolved.id,
            JSON.stringify(this.snapshot(resolved.id, job.started_at)),
            job.id,
          );
          changed++;
        }
        continue;
      }
      if (this.cloudLinkAmbiguous(serial, job.external_device_model)) {
        this.db.run(
          "UPDATE print_job SET printer_id=NULL,slot_snapshot='[]',version=version+1 WHERE id=?",
          job.id,
        );
        changed++;
      }
    }
    const jobs = this.db.all<{
      id: string;
      external_device_id: string;
      external_device_model: string | null;
      started_at: string | null;
    }>(
      "SELECT j.id,j.external_device_id,j.external_device_model,j.started_at FROM print_job j WHERE j.source='bambu_cloud' AND j.printer_id IS NULL AND j.review_status<>'ignored' AND NOT EXISTS (SELECT 1 FROM job_review r WHERE r.job_id=j.id)",
    );
    for (const job of jobs) {
      const printer = this.resolveCloudJobPrinter(
        job.external_device_id,
        job.external_device_model,
      );
      if (!printer) continue;
      this.db.run(
        'UPDATE print_job SET printer_id=?,slot_snapshot=?,version=version+1 WHERE id=? AND printer_id IS NULL',
        printer.id,
        JSON.stringify(this.snapshot(printer.id, job.started_at)),
        job.id,
      );
      changed++;
    }
    return changed;
  }
  archiveCloudRecords(records: CloudArchiveRecord[]) {
    let archived = 0;
    let duplicates = 0;
    let upgraded = 0;
    if (!records.length) return { archived, duplicates, upgraded };
    this.db.transaction(() => {
      for (const record of records) {
        const exists = this.db.one<{ id: string; raw_json: string }>(
          'SELECT id,raw_json FROM print_archive WHERE source=? AND record_key=?',
          'bambu_cloud',
          record.recordKey,
        );
        if (exists) {
          // 真实归档保持「只追加、不覆盖」；仅合成补档可被云端真实原始数据原地升级，
          // 记录 id 不变（详情链接保持有效），避免启动补偿把旧任务永远锁在占位数据里。
          if (!isSyntheticArchive(exists.raw_json)) {
            duplicates++;
            continue;
          }
          this.db.run(
            'UPDATE print_archive SET external_id=?,external_device_id=?,device_model=?,device_name=?,task_name=?,print_status=?,started_at=?,finished_at=?,duration_seconds=?,total_mg=?,materials_json=?,thumbnail=?,raw_json=?,fetched_at=? WHERE id=?',
            record.externalId,
            record.externalDeviceId,
            record.deviceModel,
            record.deviceName,
            record.taskName,
            record.printStatus,
            record.startedAt,
            record.finishedAt,
            record.durationSeconds,
            record.totalMg,
            JSON.stringify(record.materials ?? []),
            record.thumbnail,
            JSON.stringify(record.raw ?? null),
            now(),
            exists.id,
          );
          upgraded++;
          continue;
        }
        this.db.run(
          'INSERT INTO print_archive(id,source,record_key,external_id,external_device_id,device_model,device_name,task_name,print_status,started_at,finished_at,duration_seconds,total_mg,materials_json,thumbnail,raw_json,fetched_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
          randomUUID(),
          'bambu_cloud',
          record.recordKey,
          record.externalId,
          record.externalDeviceId,
          record.deviceModel,
          record.deviceName,
          record.taskName,
          record.printStatus,
          record.startedAt,
          record.finishedAt,
          record.durationSeconds,
          record.totalMg,
          JSON.stringify(record.materials ?? []),
          record.thumbnail,
          JSON.stringify(record.raw ?? null),
          now(),
        );
        archived++;
      }
    });
    return { archived, duplicates, upgraded };
  }
  backfillArchiveFromJobs() {
    const rows = this.db.all<any>(
      "SELECT j.*,p.name AS printer_name,p.model AS printer_model FROM print_job j LEFT JOIN printer p ON p.id=j.printer_id WHERE j.source='bambu_cloud' AND j.external_id IS NOT NULL",
    );
    let added = 0;
    this.db.transaction(() => {
      for (const row of rows) {
        const recordKey = `task:${row.external_id}:${row.external_device_id || ''}`;
        const exists = this.db.one<{ id: string }>(
          'SELECT id FROM print_archive WHERE source=? AND record_key=?',
          'bambu_cloud',
          recordKey,
        );
        if (exists) continue;
        const materials = this.db
          .all<any>(
            'SELECT material,color_hex,suggested_mg,source_slot FROM print_job_material WHERE job_id=? ORDER BY rowid',
            row.id,
          )
          .map((m) => ({
            material: m.material ?? null,
            colorHex: m.color_hex ?? null,
            suggestedMg: m.suggested_mg ?? null,
            sourceSlot: m.source_slot ?? null,
          }));
        const deviceModel = row.external_device_model ?? row.printer_model ?? null;
        const raw = {
          backfilledFromExistingJob: true,
          id: row.external_id,
          deviceId: row.external_device_id || null,
          deviceModel,
          deviceName: row.printer_name ?? null,
          title: row.name,
          status: row.print_status,
          startTime: row.started_at,
          endTime: row.finished_at,
          costTime: row.duration_seconds,
          weight: row.total_mg === null ? null : row.total_mg / 1000,
          amsDetailMapping: materials.map((m) => ({
            filamentType: m.material,
            sourceColor: m.colorHex?.replace(/^#/, '') ?? null,
            weight: m.suggestedMg === null ? null : m.suggestedMg / 1000,
          })),
        };
        this.db.run(
          'INSERT INTO print_archive(id,source,record_key,external_id,external_device_id,device_model,device_name,task_name,print_status,started_at,finished_at,duration_seconds,total_mg,materials_json,thumbnail,raw_json,fetched_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING',
          randomUUID(),
          'bambu_cloud',
          recordKey,
          row.external_id,
          row.external_device_id || '',
          deviceModel,
          row.printer_name ?? null,
          row.name,
          row.print_status,
          row.started_at,
          row.finished_at,
          row.duration_seconds,
          row.total_mg,
          JSON.stringify(materials),
          row.thumbnail ?? null,
          JSON.stringify(raw),
          now(),
        );
        added++;
      }
    });
    return added;
  }
  archiveRecords(
    filters: {
      q?: string;
      status?: string;
      from?: string;
      to?: string;
      limit?: number;
      offset?: number;
    } = {},
  ): PrintArchivePage {
    const where: string[] = [];
    const params: Array<string | number> = [];
    const q = (filters.q || '').trim();
    if (q) {
      const pattern = '%' + q.replace(/[\\%_]/g, (char) => '\\' + char) + '%';
      where.push(
        "(task_name LIKE ? ESCAPE '\\' OR coalesce(external_id,'') LIKE ? ESCAPE '\\' OR external_device_id LIKE ? ESCAPE '\\' OR coalesce(device_model,'') LIKE ? ESCAPE '\\' OR coalesce(device_name,'') LIKE ? ESCAPE '\\' OR materials_json LIKE ? ESCAPE '\\' OR raw_json LIKE ? ESCAPE '\\')",
      );
      // raw_json 使归档搜索覆盖展示中的项目名称（synDesignTitle/designTitle）。
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }
    if (filters.status) {
      where.push('print_status=?');
      params.push(filters.status);
    }
    if (filters.from) {
      where.push('substr(started_at,1,10)>=?');
      params.push(filters.from);
    }
    if (filters.to) {
      where.push('substr(started_at,1,10)<=?');
      params.push(filters.to);
    }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const total = Number(
      this.db.one<{ n: number }>('SELECT count(*) AS n FROM print_archive ' + clause, ...params)
        ?.n ?? 0,
    );
    const archivedTotal = Number(
      this.db.one<{ n: number }>('SELECT count(*) AS n FROM print_archive')?.n ?? 0,
    );
    const limit = Math.min(100, Math.max(1, Math.floor(filters.limit || 50)));
    const offset = Math.max(0, Math.floor(filters.offset || 0));
    const rows = this.db.all<any>(
      'SELECT * FROM print_archive ' +
        clause +
        ' ORDER BY (started_at IS NULL),julianday(started_at) DESC,fetched_at DESC,id DESC LIMIT ? OFFSET ?',
      ...params,
      limit,
      offset,
    );
    return { total, archivedTotal, limit, offset, items: rows.map(archiveFromRow) };
  }
  archiveRecord(id: string): PrintArchiveDetail {
    const row = required(
      this.db.one<any>('SELECT * FROM print_archive WHERE id=?', id),
      '归档记录不存在',
    );
    return { ...archiveFromRow(row), raw: safeJsonParse(row.raw_json, row.raw_json) };
  }
  addJob(
    raw: unknown,
    source = 'manual',
    externalId: string | null = null,
    externalDeviceId = '',
    thumbnail: string | null = null,
    externalDeviceModel: string | null = null,
  ) {
    const input = jobSchema.parse(raw);
    const deviceModel = externalDeviceModel?.trim() || null;
    const materialSource =
      source === 'bambu_cloud'
        ? 'cloud_report'
        : source === 'three_mf'
          ? 'slicer_estimate'
          : 'manual';
    const materials: z.infer<typeof jobSchema>['materials'] = input.materials.length
      ? input.materials
      : [
          {
            material: null,
            colorHex: null,
            colorName: null,
            suggestedMg: null,
            source: materialSource,
            sourceSlot: null,
            sourceNozzle: null,
          },
        ];
    const incomplete =
      input.incomplete ||
      !input.materials.length ||
      input.materials.some((m) => m.suggestedMg === null);
    const reviewStatus = input.materials.length ? 'pending' : 'awaiting_data';
    const materialShape = (
      list: Array<{
        material: string | null;
        colorHex: string | null;
        colorName: string | null;
        suggestedMg: number | null;
        source: string;
        sourceSlot: string | null;
        sourceNozzle: string | null;
      }>,
    ) =>
      JSON.stringify(
        list.map((m) => ({
          material: m.material ?? null,
          colorHex: m.colorHex ?? null,
          colorName: m.colorName ?? null,
          suggestedMg: m.suggestedMg ?? null,
          source: m.source,
          sourceSlot: m.sourceSlot ?? null,
          sourceNozzle: m.sourceNozzle ?? null,
        })),
      );
    return this.db.transaction(() => {
      if (input.printerId)
        required(this.db.one('SELECT id FROM printer WHERE id=?', input.printerId), '打印机不存在');
      if (externalId) {
        const exists = this.db.one<any>(
          'SELECT id FROM print_job WHERE source=? AND external_device_id=? AND external_id=?',
          source,
          externalDeviceId,
          externalId,
        );
        if (exists) {
          const old = this.job(exists.id);
          if (thumbnail && old.thumbnail !== thumbnail)
            this.db.run('UPDATE print_job SET thumbnail=? WHERE id=?', thumbnail, old.id);
          if (deviceModel && old.externalDeviceModel !== deviceModel)
            this.db.run(
              'UPDATE print_job SET external_device_model=? WHERE id=?',
              deviceModel,
              old.id,
            );
          if (old.reviews.length === 0 && old.reviewStatus !== 'ignored') {
            const nextPrinterId = input.printerId ?? old.printerId ?? null;
            const nextSnapshot = JSON.stringify(this.snapshot(nextPrinterId, input.startedAt));
            const materialsChanged = materialShape(old.materials) !== materialShape(materials);
            const changed =
              old.name !== input.name ||
              old.printerId !== nextPrinterId ||
              old.startedAt !== input.startedAt ||
              old.finishedAt !== input.finishedAt ||
              old.durationSeconds !== input.durationSeconds ||
              old.printStatus !== input.printStatus ||
              old.totalMg !== input.totalMg ||
              old.incomplete !== incomplete ||
              old.notes !== input.notes ||
              old.reviewStatus !== reviewStatus ||
              JSON.stringify(old.slotSnapshot) !== nextSnapshot ||
              materialsChanged;
            if (changed) {
              this.db.run(
                'UPDATE print_job SET name=?,printer_id=?,slot_snapshot=?,started_at=?,finished_at=?,duration_seconds=?,print_status=?,total_mg=?,incomplete=?,review_status=?,notes=?,version=version+1 WHERE id=?',
                input.name,
                nextPrinterId,
                nextSnapshot,
                input.startedAt,
                input.finishedAt,
                input.durationSeconds,
                input.printStatus,
                input.totalMg,
                incomplete ? 1 : 0,
                reviewStatus,
                input.notes,
                old.id,
              );
              if (materialsChanged) {
                this.db.run('DELETE FROM print_job_material WHERE job_id=?', old.id);
                this.insertMaterials(old.id, materials);
              }
            }
          }
          return { job: this.job(old.id), created: false };
        }
      }
      const id = randomUUID();
      this.db.run(
        'INSERT INTO print_job(id,name,printer_id,source,external_id,external_device_id,external_device_model,started_at,finished_at,duration_seconds,print_status,review_status,total_mg,incomplete,notes,slot_snapshot,thumbnail,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        id,
        input.name,
        input.printerId,
        source,
        externalId,
        externalDeviceId,
        deviceModel,
        input.startedAt,
        input.finishedAt,
        input.durationSeconds,
        input.printStatus,
        reviewStatus,
        input.totalMg,
        incomplete ? 1 : 0,
        input.notes,
        JSON.stringify(this.snapshot(input.printerId, input.startedAt)),
        thumbnail,
        now(),
      );
      this.insertMaterials(id, materials);
      return { job: this.job(id), created: true };
    });
  }
  private insertMaterials(jobId: string, materials: z.infer<typeof jobSchema>['materials']) {
    for (const m of materials)
      this.db.run(
        'INSERT INTO print_job_material VALUES(?,?,?,?,?,?,?,?,?)',
        randomUUID(),
        jobId,
        m.material,
        m.colorHex,
        m.colorName,
        m.suggestedMg,
        m.source,
        m.sourceSlot,
        m.sourceNozzle,
      );
  }
  private replay(requestId: string, jobId: string, input: unknown) {
    const old = this.db.one<any>('SELECT * FROM job_review WHERE request_id=?', requestId);
    if (old) {
      if (old.job_id !== jobId || old.payload_hash !== hash(input))
        throw new DomainError('幂等键已用于不同请求', 409);
      return JSON.parse(old.result);
    }
    return null;
  }
  private restore(job: Job, reviewId: string, batch: number) {
    const previous = job.reviews.at(-1);
    if (!previous || previous.kind === 'undo') return;
    const txs = this.db.all<any>(
      "SELECT * FROM inventory_transaction WHERE review_id=? AND kind IN ('consumption','correction')",
      previous.id,
    );
    for (const t of txs)
      this.change(
        t.spool_id,
        batch,
        -t.delta_mg,
        'restore',
        'manual',
        '恢复上次核对影响',
        job.id,
        reviewId,
        t.cost_cents === null ? null : -t.cost_cents,
        t.product_id,
      );
  }
  review(id: string, raw: unknown) {
    const input = reviewSchema.parse(raw);
    return this.db.transaction(() => {
      const replay = this.replay(input.requestId, id, input);
      if (replay) return replay;
      const job = this.job(id);
      if (job.version !== input.expectedVersion)
        throw new DomainError('任务已变更，请刷新后重新核对', 409);
      if (input.mode === 'confirm' && job.reviewStatus === 'reviewed')
        throw new DomainError('任务已核对，请使用更正', 409);
      if (input.mode === 'correct' && job.reviewStatus !== 'reviewed')
        throw new DomainError('只有已核对任务可以更正', 409);
      if (job.reviewStatus === 'ignored') throw new DomainError('请先恢复待核对状态');
      if (job.printStatus === 'printing')
        throw new DomainError('打印尚未结束，请等待任务结束或更正打印状态');
      if (job.printStatus !== 'completed' && !input.acknowledgeNonSuccess)
        throw new DomainError('请确认已手动核实非成功任务的消耗');
      if (job.incomplete && !input.acknowledgeIncomplete)
        throw new DomainError('来源数据不完整，请确认已手动分配用量');
      const materials = new Set(job.materials.map((m) => m.id));
      const covered = new Set(input.allocations.map((a) => a.materialId));
      if (materials.size !== covered.size || [...covered].some((id) => !materials.has(id)))
        throw new DomainError('必须明确分配每一种材料，未消耗请填写 0g');
      const reviewId = randomUUID(),
        kind = input.mode === 'correct' ? 'correct' : 'confirm';
      const result = { id: reviewId, jobId: id, version: job.version + 1 };
      this.db.run(
        'INSERT INTO job_review VALUES(?,?,?,?,?,?,?,?)',
        reviewId,
        id,
        input.requestId,
        hash(input),
        kind,
        input.notes,
        now(),
        JSON.stringify(result),
      );
      const batch = this.nextSpoolChangeBatch();
      if (kind === 'correct') this.restore(job, reviewId, batch);
      const totals = new Map<string, number>();
      for (const a of input.allocations) {
        const s = this.spool(a.spoolId);
        if (s.status === 'archived') throw new DomainError('不能从已归档料卷扣减');
        totals.set(a.spoolId, (totals.get(a.spoolId) || 0) + a.amountMg);
      }
      for (const [spoolId, total] of totals)
        if (this.spool(spoolId).remainingMg < total)
          throw new DomainError('所选料卷库存不足，请修正重量或拆分到其他料卷', 409);
      for (const a of input.allocations) {
        this.db.run(
          'INSERT INTO review_allocation VALUES(?,?,?,?,?,?)',
          randomUUID(),
          reviewId,
          a.materialId,
          a.spoolId,
          a.amountMg,
          a.source,
        );
        this.change(
          a.spoolId,
          batch,
          -a.amountMg,
          kind === 'correct' ? 'correction' : 'consumption',
          a.source,
          input.notes,
          id,
          reviewId,
        );
      }
      this.db.run("UPDATE print_job SET review_status='reviewed',version=version+1 WHERE id=?", id);
      return result;
    });
  }
  undo(id: string, raw: unknown) {
    const input = undoSchema.parse(raw);
    return this.db.transaction(() => {
      const replay = this.replay(input.requestId, id, input);
      if (replay) return replay;
      const job = this.job(id);
      if (job.version !== input.expectedVersion || job.reviewStatus !== 'reviewed')
        throw new DomainError('任务已变更或尚未核对', 409);
      const reviewId = randomUUID();
      const result = { id: reviewId, jobId: id, version: job.version + 1 };
      this.db.run(
        'INSERT INTO job_review VALUES(?,?,?,?,?,?,?,?)',
        reviewId,
        id,
        input.requestId,
        hash(input),
        'undo',
        input.notes,
        now(),
        JSON.stringify(result),
      );
      this.restore(job, reviewId, this.nextSpoolChangeBatch());
      this.db.run("UPDATE print_job SET review_status='pending',version=version+1 WHERE id=?", id);
      return result;
    });
  }
  setJobStatus(id: string, raw: unknown) {
    const input = z
      .object({
        expectedVersion: z.number().int(),
        reviewStatus: z.enum(['pending', 'ignored']).optional(),
        printStatus: z.enum(['completed', 'failed', 'cancelled', 'unknown']).optional(),
      })
      .parse(raw);
    return this.db.transaction(() => {
      const job = this.job(id);
      if (job.version !== input.expectedVersion || job.reviewStatus === 'reviewed')
        throw new DomainError('请先撤销核对或刷新任务', 409);
      this.db.run(
        'UPDATE print_job SET review_status=?,print_status=?,version=version+1 WHERE id=?',
        input.reviewStatus ?? job.reviewStatus,
        input.printStatus ?? job.printStatus,
        id,
      );
      return this.job(id);
    });
  }
  private spoolBackupItems(): SpoolBackupItem[] {
    return this.db
      .all<any>(
        `SELECT s.*,p.brand,p.name,p.material,p.subtype,p.color_name,p.color_hex,p.color_code,p.net_mg
         FROM spool s JOIN filament_product p ON p.id=s.product_id ORDER BY s.id`,
      )
      .map((row) => ({
        id: row.id,
        product: {
          brand: row.brand,
          name: row.name,
          material: row.material,
          subtype: row.subtype,
          colorName: row.color_name,
          colorHex: row.color_hex,
          colorCode: row.color_code,
          netMg: row.net_mg,
        },
        remainingMg: row.remaining_mg,
        emptyMg: row.empty_mg,
        priceCents: row.price_cents,
        purchasedAt: row.purchased_at,
        openedAt: row.opened_at,
        location: row.location,
        notes: row.notes,
        status: row.status,
        cloudSpoolId: row.cloud_spool_id ?? null,
        cloudKeepLocal: !!row.cloud_keep_local,
        version: row.version,
        createdAt: row.created_at,
      }));
  }
  private backupSummary(row: any): SpoolBackupSummary {
    return {
      id: row.id,
      label: row.label,
      note: row.note || '',
      kind: row.kind,
      spoolCount: row.spool_count,
      activeCount: row.active_count,
      totalRemainingMg: row.total_remaining_mg,
      checksum: row.checksum,
      createdAt: row.created_at,
    };
  }
  private backupSummaryById(id: string) {
    const row = this.db.one<any>(
      'SELECT id,label,note,kind,spool_count,active_count,total_remaining_mg,checksum,created_at FROM spool_backup WHERE id=?',
      id,
    );
    if (!row) throw new DomainError('备份不存在', 404);
    return this.backupSummary(row);
  }
  private insertSpoolBackup(
    label: string | undefined,
    note: string,
    kind: 'manual' | 'auto_pre_restore',
  ) {
    const capturedAt = now();
    const items = this.spoolBackupItems();
    const payload: SpoolBackupPayload = { schemaVersion: 1, capturedAt, spools: items };
    const payloadJson = JSON.stringify(payload);
    const id = randomUUID();
    const checksum = createHash('sha256').update(payloadJson).digest('hex');
    const active = items.filter((item) => item.status !== 'archived');
    const finalLabel = (
      label?.trim() ||
      (kind === 'auto_pre_restore' ? '恢复前自动备份' : `耗材快照 · ${items.length} 卷`)
    ).slice(0, 80);
    this.db.run(
      'INSERT INTO spool_backup(id,label,note,kind,spool_count,active_count,total_remaining_mg,checksum,payload_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      id,
      finalLabel,
      note.slice(0, 500),
      kind,
      items.length,
      active.length,
      active.reduce((sum, item) => sum + item.remainingMg, 0),
      checksum,
      payloadJson,
      capturedAt,
    );
    if (kind === 'auto_pre_restore') {
      const extras = this.db.all<any>(
        "SELECT id FROM spool_backup WHERE kind='auto_pre_restore' ORDER BY created_at DESC,id DESC LIMIT -1 OFFSET 10",
      );
      for (const extra of extras) this.db.run('DELETE FROM spool_backup WHERE id=?', extra.id);
    }
    return this.backupSummaryById(id);
  }
  createSpoolBackup(raw: unknown = {}) {
    const input = z
      .object({
        label: z.string().trim().max(80).optional(),
        note: z.string().max(500).optional(),
      })
      .parse(raw ?? {});
    return this.db.transaction(() =>
      this.insertSpoolBackup(input.label, input.note || '', 'manual'),
    );
  }
  listSpoolBackups(): SpoolBackupSummary[] {
    return this.db
      .all<any>(
        'SELECT id,label,note,kind,spool_count,active_count,total_remaining_mg,checksum,created_at FROM spool_backup ORDER BY created_at DESC,id DESC',
      )
      .map((row) => this.backupSummary(row));
  }
  deleteSpoolBackup(id: string) {
    const row = this.db.one<any>('SELECT kind FROM spool_backup WHERE id=?', id);
    if (!row) throw new DomainError('备份不存在', 404);
    if (row.kind === 'auto_pre_restore') throw new DomainError('恢复前自动备份不可手动删除', 409);
    this.db.run('DELETE FROM spool_backup WHERE id=?', id);
    return { deleted: true };
  }
  private loadSpoolBackup(id: string) {
    const row = this.db.one<any>('SELECT * FROM spool_backup WHERE id=?', id);
    if (!row) throw new DomainError('备份不存在', 404);
    const actual = createHash('sha256').update(row.payload_json).digest('hex');
    if (actual !== row.checksum)
      throw new DomainError('备份校验失败，数据可能已损坏，无法恢复', 409);
    let payload: SpoolBackupPayload;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      throw new DomainError('备份数据已损坏，无法读取', 409);
    }
    if (!payload || payload.schemaVersion !== 1 || !Array.isArray(payload.spools))
      throw new DomainError('备份格式不受支持', 409);
    return { summary: this.backupSummary(row), payload };
  }
  spoolBackup(id: string) {
    const backup = this.loadSpoolBackup(id);
    return { ...backup.summary, spools: backup.payload.spools };
  }
  private itemCompareState(item: SpoolBackupItem) {
    return {
      brand: item.product.brand,
      name: item.product.name,
      material: item.product.material,
      subtype: item.product.subtype,
      colorName: item.product.colorName,
      colorHex: item.product.colorHex,
      colorCode: item.product.colorCode,
      netMg: item.product.netMg,
      remainingMg: item.remainingMg,
      emptyMg: item.emptyMg,
      priceCents: item.priceCents,
      purchasedAt: item.purchasedAt,
      openedAt: item.openedAt,
      location: item.location,
      notes: item.notes,
      status: item.status,
    } as Record<string, unknown>;
  }
  private spoolStateFingerprint() {
    return hash(this.spoolBackupItems());
  }
  private planSpoolRestore(payload: SpoolBackupPayload) {
    const current = new Map(this.spoolBackupItems().map((item) => [item.id, item]));
    const snapshotIds = new Set(payload.spools.map((item) => item.id));
    const changes: SpoolBackupChange[] = [];
    const conflicts: SpoolBackupConflict[] = [];
    let unchangedCount = 0;
    let totalAbsDeltaMg = 0;
    for (const item of payload.spools) {
      const cur = current.get(item.id);
      const label = [item.product.brand, item.product.name, item.product.colorHex]
        .filter(Boolean)
        .join(' ');
      if (!cur) {
        conflicts.push({
          spoolId: item.id,
          label,
          reason: 'missing',
          message: '当前库存中不存在此料卷，选择“覆盖冲突”时会按备份重建',
        });
        continue;
      }
      const before = this.itemCompareState(cur);
      const after = this.itemCompareState(item);
      const fields = this.diffStates(before, after);
      if (!fields.length) {
        unchangedCount++;
        continue;
      }
      const installed = !!this.db.one(
        'SELECT 1 AS ok FROM slot_assignment WHERE spool_id=? AND unassigned_at IS NULL LIMIT 1',
        item.id,
      );
      if (item.status === 'archived' && installed) {
        conflicts.push({
          spoolId: item.id,
          label,
          reason: 'installed',
          message: '料卷仍安装在设备上，不能恢复为已归档状态，请先解绑',
        });
        continue;
      }
      if (fields.includes('remainingMg'))
        totalAbsDeltaMg += Math.abs((after.remainingMg as number) - (before.remainingMg as number));
      changes.push({
        spoolId: item.id,
        label,
        changes: fields.map((field) => ({
          field,
          label: spoolFieldLabels[field] || field,
          before: before[field],
          after: after[field],
        })),
        changedAfterBackup: cur.version !== item.version,
      });
    }
    const newSpoolCount = [...current.keys()].filter((id) => !snapshotIds.has(id)).length;
    return { changes, conflicts, unchangedCount, newSpoolCount, totalAbsDeltaMg };
  }
  previewSpoolBackupRestore(id: string): SpoolBackupPreview {
    const backup = this.loadSpoolBackup(id);
    const plan = this.planSpoolRestore(backup.payload);
    const issuedAt = now();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const previewToken = `${issuedAt}|${hash([
      backup.summary.id,
      backup.summary.checksum,
      this.spoolStateFingerprint(),
      issuedAt,
    ])}`;
    return {
      backupId: backup.summary.id,
      label: backup.summary.label,
      createdAt: backup.summary.createdAt,
      backupSpoolCount: backup.payload.spools.length,
      ...plan,
      previewToken,
      issuedAt,
      expiresAt,
    };
  }
  restoreSpoolBackup(id: string, raw: unknown): SpoolRestoreResult {
    const input = z
      .object({
        requestId: z.string().uuid(),
        previewToken: z.string().min(10).max(300),
        conflictMode: z.enum(['abort', 'skip', 'override']).default('abort'),
      })
      .parse(raw);
    const replayResult = () => {
      const row = this.db.one<any>(
        'SELECT backup_id,result_json FROM spool_restore_log WHERE request_id=?',
        input.requestId,
      );
      if (!row) return null;
      if (row.backup_id !== id) throw new DomainError('该请求编号已用于其他备份恢复', 409);
      return JSON.parse(row.result_json) as SpoolRestoreResult;
    };
    const replay = replayResult();
    if (replay) return replay;
    const backup = this.loadSpoolBackup(id);
    const separator = input.previewToken.indexOf('|');
    if (separator <= 0) throw new DomainError('预览凭证无效，请重新预览', 409);
    const issuedAt = input.previewToken.slice(0, separator);
    const signature = input.previewToken.slice(separator + 1);
    const issuedMs = Date.parse(issuedAt);
    if (!Number.isFinite(issuedMs) || Date.now() - issuedMs > 10 * 60 * 1000)
      throw new DomainError('预览已过期，请重新预览', 409);
    const expected = hash([
      backup.summary.id,
      backup.summary.checksum,
      this.spoolStateFingerprint(),
      issuedAt,
    ]);
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b))
      throw new DomainError('数据或预览已变化，请重新预览后再恢复', 409);
    const plan = this.planSpoolRestore(backup.payload);
    if (plan.conflicts.length && input.conflictMode === 'abort')
      throw new DomainError(
        `存在 ${plan.conflicts.length} 项冲突，请重新预览并选择跳过或覆盖冲突项`,
        409,
      );
    return this.db.transaction(() => {
      const insideReplay = replayResult();
      if (insideReplay) return insideReplay;
      const stamp = now();
      const note = `从备份“${backup.summary.label}”（${backup.summary.createdAt}）恢复`;
      const willApply =
        plan.changes.length > 0 ||
        (input.conflictMode === 'override' &&
          plan.conflicts.some((conflict) => conflict.reason === 'missing'));
      const autoBackupId = willApply
        ? this.insertSpoolBackup(
            `恢复前自动备份 · ${stamp.slice(0, 16).replace('T', ' ')}`,
            `恢复到备份：${backup.summary.label}`,
            'auto_pre_restore',
          ).id
        : null;
      const restored: SpoolRestoreResult['restored'] = [];
      const skipped: SpoolRestoreResult['skipped'] = [];
      const batchBase = this.nextSpoolChangeBatch();
      let offset = 0;
      for (const change of plan.changes) {
        const item = backup.payload.spools.find((s) => s.id === change.spoolId)!;
        const before = this.spoolDisplayState(item.id);
        const batch = batchBase + offset++;
        const productId = this.product(item.product);
        this.db.run(
          'UPDATE spool SET product_id=?,empty_mg=?,price_cents=?,purchased_at=?,opened_at=?,location=?,notes=?,status=?,last_change_batch=?,version=version+1 WHERE id=?',
          productId,
          item.emptyMg,
          item.priceCents,
          item.purchasedAt,
          item.openedAt,
          item.location,
          item.notes,
          item.status,
          batch,
          item.id,
        );
        const currentRemaining = (this.db.one<any>(
          'SELECT remaining_mg FROM spool WHERE id=?',
          item.id,
        )?.remaining_mg ?? 0) as number;
        const delta = item.remainingMg - currentRemaining;
        let transactionId: string | null = null;
        if (delta !== 0)
          transactionId = this.change(
            item.id,
            batch,
            delta,
            'backup_restore',
            'manual',
            note,
            null,
            null,
            null,
            productId,
            { skip: true },
          );
        const after = this.spoolDisplayState(item.id);
        this.logSpoolChange({
          spoolId: item.id,
          action: 'backup_restore',
          source: 'backup',
          before,
          after,
          changedFields: this.diffStates(before ?? {}, after ?? {}),
          deltaMg: delta !== 0 ? delta : null,
          transactionId,
          relatedId: backup.summary.id,
          notes: note,
        });
        restored.push({
          spoolId: item.id,
          label: change.label,
          deltaMg: delta !== 0 ? delta : null,
        });
      }
      for (const conflict of plan.conflicts) {
        if (input.conflictMode === 'override' && conflict.reason === 'missing') {
          const item = backup.payload.spools.find((s) => s.id === conflict.spoolId)!;
          const productId = this.product(item.product);
          this.db.run(
            'INSERT INTO spool(id,product_id,remaining_mg,empty_mg,price_cents,purchased_at,opened_at,location,notes,status,cloud_spool_id,cloud_keep_local,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
            item.id,
            productId,
            0,
            item.emptyMg,
            item.priceCents,
            item.purchasedAt,
            item.openedAt,
            item.location,
            item.notes,
            item.status,
            item.cloudSpoolId,
            item.cloudKeepLocal ? 1 : 0,
            item.createdAt,
          );
          let transactionId: string | null = null;
          if (item.remainingMg !== 0)
            transactionId = this.change(
              item.id,
              batchBase + offset++,
              item.remainingMg,
              'backup_restore',
              'manual',
              note,
              null,
              null,
              null,
              productId,
              { skip: true },
            );
          const after = this.spoolDisplayState(item.id);
          this.logSpoolChange({
            spoolId: item.id,
            action: 'backup_restore',
            source: 'backup',
            before: {},
            after,
            deltaMg: item.remainingMg !== 0 ? item.remainingMg : null,
            transactionId,
            relatedId: backup.summary.id,
            notes: note,
          });
          restored.push({
            spoolId: item.id,
            label: conflict.label,
            deltaMg: item.remainingMg !== 0 ? item.remainingMg : null,
          });
        } else {
          skipped.push({
            spoolId: conflict.spoolId,
            label: conflict.label,
            reason: conflict.message,
          });
        }
      }
      if (restored.length) this.db.run("DELETE FROM settings WHERE id='spool-comparison'");
      const result: SpoolRestoreResult = {
        requestId: input.requestId,
        backupId: backup.summary.id,
        mode: input.conflictMode,
        restored,
        skipped,
        restoredCount: restored.length,
        skippedCount: skipped.length,
        autoBackupId,
        restoredAt: stamp,
      };
      this.db.run(
        'INSERT INTO spool_restore_log(id,backup_id,request_id,mode,restored_count,skipped_count,result_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
        randomUUID(),
        backup.summary.id,
        input.requestId,
        input.conflictMode,
        restored.length,
        skipped.length,
        JSON.stringify(result),
        stamp,
      );
      return result;
    });
  }

  printers(accountPhone: string | null = null): Printer[] {
    const rows = accountPhone
      ? this.db.all<any>('SELECT * FROM printer WHERE account_phone=? ORDER BY name', accountPhone)
      : this.db.all<any>('SELECT * FROM printer ORDER BY name');
    return rows.map(({ account_phone: _accountPhone, ...p }) => ({
      ...camel(p),
      extruders: this.db
        .all<any>('SELECT * FROM printer_extruder WHERE printer_id=?', p.id)
        .map(camel),
      slots: this.db
        .all<any>(
          'SELECT s.*,a.spool_id FROM printer_slot s LEFT JOIN slot_assignment a ON a.slot_id=s.id AND a.unassigned_at IS NULL WHERE s.printer_id=? ORDER BY s.rowid',
          p.id,
        )
        .map(camel),
    }));
  }
  private createDefaultPrinterTopology(printerId: string, model: string) {
    if (model === 'A1 mini') {
      const extruder = randomUUID();
      this.db.run('INSERT INTO printer_extruder VALUES(?,?,?,0)', extruder, printerId, '喷嘴');
      for (let i = 1; i <= 4; i++)
        this.db.run(
          'INSERT INTO printer_slot VALUES(?,?,?,?,?)',
          randomUUID(),
          printerId,
          extruder,
          `AMS lite · ${i}`,
          'ams_lite',
        );
      this.db.run(
        'INSERT INTO printer_slot VALUES(?,?,?,?,?)',
        randomUUID(),
        printerId,
        extruder,
        '外置料卷',
        'external',
      );
    } else if (model === 'X2D') {
      for (const name of ['左主喷嘴 · 直驱', '右辅助喷嘴 · 远程挤出'])
        this.db.run('INSERT INTO printer_extruder VALUES(?,?,?,0)', randomUUID(), printerId, name);
    }
  }
  addPrinter(raw: unknown, accountPhone = '') {
    const input = printerSchema.parse(raw);
    return this.db.transaction(() => {
      const id = randomUUID();
      this.db.run(
        'INSERT INTO printer(id,name,model,serial,connection,account_phone) VALUES(?,?,?,?,?,?)',
        id,
        input.name,
        input.model,
        input.serial || null,
        input.connection,
        accountPhone,
      );
      this.createDefaultPrinterTopology(id, input.model);
      return required(this.printers(accountPhone || null).find((p) => p.id === id));
    });
  }
  bindPrintersToAccount(accountPhone: string) {
    this.db.run("UPDATE printer SET account_phone=? WHERE account_phone=''", accountPhone);
  }
  syncCloudPrinters(
    accountPhone: string,
    devices: {
      serial: string;
      name: string | null;
      model: string;
      modelCode: string | null;
      online: boolean | null;
      printStatus: string | null;
    }[],
  ) {
    return this.db.transaction(() => {
      let added = 0;
      let updated = 0;
      const serials: string[] = [];
      for (const device of devices) {
        const serial = device.serial.trim();
        if (!serial) continue;
        serials.push(serial);
        const model = (device.model || '').trim().slice(0, 100) || '未知设备';
        const cloudName = (device.name || '').trim().slice(0, 100) || model;
        const existing = this.db.one<any>('SELECT id FROM printer WHERE serial=?', serial);
        if (existing) {
          this.db.run(
            "UPDATE printer SET connection='cloud',account_phone=? WHERE id=?",
            accountPhone,
            existing.id,
          );
          updated++;
        } else {
          const id = randomUUID();
          this.db.run(
            'INSERT INTO printer(id,name,model,serial,connection,account_phone) VALUES(?,?,?,?,?,?)',
            id,
            cloudName,
            model,
            serial,
            'cloud',
            accountPhone,
          );
          this.createDefaultPrinterTopology(id, model);
          added++;
        }
      }
      return { added, updated, total: serials.length, serials };
    });
  }
  editPrinter(id: string, raw: unknown) {
    const input = printerSchema.parse(raw);
    const existing = required(this.db.one<any>('SELECT model FROM printer WHERE id=?', id));
    if (existing.model !== input.model)
      throw new DomainError('已有设备不能改变机型，请新增正确机型的设备');
    this.db.run(
      'UPDATE printer SET name=?,model=?,serial=?,connection=? WHERE id=?',
      input.name,
      input.model,
      input.serial || null,
      input.connection,
      id,
    );
    return this.printers();
  }
  addSlot(printerId: string, raw: unknown) {
    const input = z
      .object({
        name: z.string().min(1).max(100),
        kind: z.enum(['ams', 'ams_lite', 'external', 'unknown']),
        extruderId: z.string().nullable(),
      })
      .parse(raw);
    required(this.db.one('SELECT id FROM printer WHERE id=?', printerId));
    if (input.extruderId)
      required(
        this.db.one(
          'SELECT id FROM printer_extruder WHERE id=? AND printer_id=?',
          input.extruderId,
          printerId,
        ),
        '喷嘴不属于此设备',
      );
    this.db.run(
      'INSERT INTO printer_slot VALUES(?,?,?,?,?)',
      randomUUID(),
      printerId,
      input.extruderId,
      input.name,
      input.kind,
    );
    return this.printers();
  }
  assign(slotId: string, raw: unknown) {
    const input = z.object({ spoolId: z.string().nullable() }).parse(raw);
    return this.db.transaction(() => {
      required(this.db.one('SELECT id FROM printer_slot WHERE id=?', slotId));
      if (input.spoolId) {
        const spool = this.spool(input.spoolId);
        if (spool.status === 'archived') throw new DomainError('已归档料卷不能绑定');
        const installed = this.db.one<any>(
          'SELECT slot_id FROM slot_assignment WHERE spool_id=? AND unassigned_at IS NULL',
          input.spoolId,
        );
        if (installed && installed.slot_id !== slotId)
          throw new DomainError('此料卷已安装在其他槽位，请先解绑');
      }
      const time = now();
      this.db.run(
        'UPDATE slot_assignment SET unassigned_at=? WHERE slot_id=? AND unassigned_at IS NULL',
        time,
        slotId,
      );
      if (input.spoolId)
        this.db.run(
          'INSERT INTO slot_assignment VALUES(?,?,?,?,NULL)',
          randomUUID(),
          slotId,
          input.spoolId,
          time,
        );
      return this.printers();
    });
  }
  assignments() {
    return this.db
      .all<any>(
        'SELECT a.*,s.name AS slot_name,p.name AS printer_name FROM slot_assignment a JOIN printer_slot s ON s.id=a.slot_id JOIN printer p ON p.id=s.printer_id ORDER BY a.assigned_at DESC',
      )
      .map(camel);
  }
  transactions(): Transaction[] {
    return this.db
      .all<any>(
        // jobProjectTitle 仅用于展示（模型名称 [项目名称]），jobName 保持原始任务名。
        "SELECT t.*,p.name AS product_name,p.brand,p.material,p.color_hex,j.name AS job_name,pr.name AS printer_name,(SELECT a.raw_json FROM print_archive a WHERE a.source='bambu_cloud' AND a.external_id=j.external_id AND a.external_device_id=j.external_device_id LIMIT 1) AS archive_raw_json FROM inventory_transaction t JOIN spool s ON s.id=t.spool_id JOIN filament_product p ON p.id=t.product_id LEFT JOIN print_job j ON j.id=t.job_id LEFT JOIN printer pr ON pr.id=j.printer_id ORDER BY t.rowid DESC",
      )
      .map((row: any) => {
        const { archive_raw_json: archiveRawJson, ...transactionRow } = row;
        return {
          ...camel(transactionRow),
          jobProjectTitle: projectTitleFromRaw(safeJsonParse(archiveRawJson ?? '', null)),
        };
      });
  }
  preferences() {
    return JSON.parse(
      required(this.db.one<any>("SELECT value FROM settings WHERE id='preferences'")).value,
    );
  }
  setPreferences(raw: unknown) {
    const input = z
      .object({
        lowStockMg: z.number().int().min(0).max(100_000_000),
        locale: z.literal('zh-CN'),
        timezone: z.string().refine((s) => {
          try {
            new Intl.DateTimeFormat('zh-CN', { timeZone: s });
            return true;
          } catch {
            return false;
          }
        }, '无效时区'),
      })
      .parse(raw);
    this.db.run("UPDATE settings SET value=? WHERE id='preferences'", JSON.stringify(input));
    return input;
  }
  syncState() {
    return camel(required(this.db.one("SELECT * FROM sync_state WHERE id='bambu_cloud'")));
  }
}
