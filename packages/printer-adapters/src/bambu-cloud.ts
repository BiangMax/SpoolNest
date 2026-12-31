import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readTelemetry } from './telemetry';
import { jobSchema, mg } from '../../shared/src';
import type { CloudArchiveRecord, ImportedJob, PrinterAdapter } from './index';
const scalar = z.union([z.string().min(1), z.number().int().safe()]);
const detail = z
  .object({
    ams: scalar.optional(),
    weight: z.union([z.number(), z.string()]).nullable().optional(),
    filamentType: z.string().optional(),
    targetFilamentType: z.string().optional(),
    sourceColor: z.string().optional(),
    targetColor: z.string().optional(),
  })
  .passthrough();
const task = z
  .object({
    id: scalar,
    deviceId: scalar,
    deviceModel: z.string().max(120).nullable().optional(),
    deviceName: z.string().max(120).nullable().optional(),
    title: z.string().optional(),
    designTitle: z.string().optional(),
    startTime: z
      .union([z.string().min(1), z.number().int().safe()])
      .nullable()
      .optional(),
    endTime: z
      .union([z.string().min(1), z.number().int().safe()])
      .nullable()
      .optional(),
    weight: z.union([z.number(), z.string()]).nullable().optional(),
    status: z.number().optional(),
    costTime: z.number().nullable().optional(),
    amsDetailMapping: z.array(detail).nullable().optional(),
    amsMapping2: z.array(z.unknown()).nullable().optional(),
    cover: z.string().nullable().optional(),
  })
  .passthrough();
function amount(value: unknown) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? mg(n) : null;
}
function date(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const normalized =
    /^\d{4}-\d\d-\d\dT/.test(value) && !/(Z|[+-]\d\d:\d\d)$/.test(value) ? null : value;
  if (!normalized) return null;
  const d = new Date(normalized);
  return Number.isNaN(d.valueOf()) ? null : d.toISOString();
}
function hex(value: unknown) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/^#/, '').slice(0, 6);
  return /^[0-9a-f]{6}$/i.test(cleaned) ? `#${cleaned}` : null;
}
const filamentHit = z
  .object({
    id: z.number().int().safe(),
    filamentVendor: z.string().max(100).nullable().optional(),
    filamentName: z.string().max(160).nullable().optional(),
    filamentType: z.string().max(80).nullable().optional(),
    color: z.string().max(40).nullable().optional(),
    netWeight: z.union([z.number(), z.string()]).nullable().optional(),
    totalNetWeight: z.union([z.number(), z.string()]).nullable().optional(),
    note: z.string().max(2000).nullable().optional(),
    inPrinter: z.boolean().nullable().optional(),
    depleted: z.boolean().nullable().optional(),
    devId: z.string().max(120).nullable().optional(),
    amsId: z.number().int().nullable().optional(),
    slotId: z.union([z.number().int().safe(), z.string()]).nullable().optional(),
  })
  .passthrough();
export type CloudFilament = {
  id: number;
  vendor: string | null;
  name: string | null;
  material: string | null;
  color: string | null;
  remainingMg: number | null;
  totalNetWeightMg: number | null;
  note: string | null;
  inPrinter: boolean;
  depleted: boolean;
  deviceId: string | null;
  amsId: number | null;
  slot: string | null;
};
export type CloudDevice = {
  serial: string;
  name: string | null;
  model: string;
  modelCode: string | null;
  online: boolean | null;
  printStatus: string | null;
};
const bindDevice = z
  .object({
    dev_id: z.string().trim().min(1).max(100),
    name: z.string().max(120).nullable().optional(),
    dev_product_name: z.string().max(120).nullable().optional(),
    dev_model_name: z.string().max(120).nullable().optional(),
    online: z.unknown().optional(),
    print_status: z.string().max(60).nullable().optional(),
  })
  .passthrough();
const MODEL_CODES: Record<string, string> = {
  N1: 'A1 mini',
  N6: 'X2D',
  'N6-V2': 'X2D',
};
export function normalizeBambuModel(
  productName?: string | null,
  modelCode?: string | null,
  deviceName?: string | null,
): string {
  for (const label of [productName, deviceName]) {
    if (typeof label !== 'string') continue;
    if (/a1\s*mini/i.test(label)) return 'A1 mini';
    if (/x2d/i.test(label)) return 'X2D';
  }
  const code = typeof modelCode === 'string' ? modelCode.trim() : '';
  if (code && MODEL_CODES[code]) return MODEL_CODES[code];
  const product = typeof productName === 'string' ? productName.trim() : '';
  return (product || code || '未知设备').slice(0, 100);
}
export function parseCloudFilament(raw: unknown): CloudFilament | null {
  const r = filamentHit.safeParse(raw);
  if (!r.success) return null;
  const h = r.data;
  return {
    id: h.id,
    vendor: h.filamentVendor?.trim() || null,
    name: h.filamentName?.trim() || null,
    material: h.filamentType?.trim() || null,
    color: hex(h.color),
    remainingMg: amount(h.netWeight),
    totalNetWeightMg: amount(h.totalNetWeight),
    note: h.note?.trim() || null,
    inPrinter: !!h.inPrinter,
    depleted: !!h.depleted,
    deviceId: h.devId?.trim() || null,
    amsId: h.amsId ?? null,
    slot: h.slotId === undefined || h.slotId === null || h.slotId === '' ? null : String(h.slotId),
  };
}
export function parseCloudTask(raw: unknown): ImportedJob {
  const t = task.parse(raw);
  const materials = (t.amsDetailMapping || []).map((d) => {
    const index = Number(d.ams);
    const mapping =
      Number.isInteger(index) && index >= 0 && index < 254 ? t.amsMapping2?.[index] : null;
    const map = mapping as { amsId?: number; slotId?: number } | null;
    const sourceSlot =
      map && Number.isInteger(map.amsId) && Number.isInteger(map.slotId)
        ? `AMS ${map.amsId} / slot ${map.slotId}`
        : d.ams !== undefined
          ? `未验证来源索引 ${d.ams}`
          : null;
    return {
      material: d.filamentType || d.targetFilamentType || null,
      colorHex: hex(d.sourceColor || d.targetColor),
      colorName: null,
      suggestedMg: amount(d.weight),
      source: 'cloud_report' as const,
      sourceSlot,
      sourceNozzle: null,
    };
  });
  const totalMg = amount(t.weight);
  const durationSeconds =
    typeof t.costTime === 'number' &&
    Number.isInteger(t.costTime) &&
    t.costTime >= 0 &&
    t.costTime <= 60 * 60 * 24 * 7
      ? t.costTime
      : null;
  const incomplete =
    !materials.length ||
    materials.some((m) => m.suggestedMg === null) ||
    (totalMg !== null &&
      Math.abs(materials.reduce((sum, m) => sum + (m.suggestedMg || 0), 0) - totalMg) > 1000);
  return {
    ...jobSchema.parse({
      name: t.title || t.designTitle || `拓竹任务 ${t.id}`,
      startedAt: date(t.startTime),
      finishedAt: date(t.endTime),
      durationSeconds,
      // 实机对照（cn 区 2026-11-18，账号实测 8 条，与 Bambu Studio 打印历史逐条核对）：
      // status 2=成功、3=已取消。5=失败来自社区源码注释，本账号数据未出现，保留候选；
      // 旧社区注释的 4=完成与本账号实测矛盾，一律归入 unknown，不猜。
      printStatus:
        t.status === 2
          ? 'completed'
          : t.status === 3
            ? 'cancelled'
            : t.status === 5
              ? 'failed'
              : 'unknown',
      totalMg,
      materials,
      incomplete,
      notes: '社区接口报告；重量不代表打印机实测。喷嘴与槽位映射未经本机验证。',
    }),
    externalId: String(t.id),
    externalDeviceId: String(t.deviceId),
    externalDeviceModel: reportedDeviceModel(t.deviceModel, t.deviceName),
    thumbnail: t.cover && /^https:\/\//.test(t.cover) ? t.cover : null,
  };
}
function reportedDeviceModel(model?: string | null, name?: string | null) {
  const reported = model?.trim();
  if (reported) return normalizeBambuModel(reported);
  const fallback = name?.trim();
  if (!fallback) return null;
  const normalized = normalizeBambuModel(undefined, undefined, fallback);
  return normalized === '未知设备' ? null : normalized;
}
function scalarText(value: unknown) {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return null;
}
function archiveStatus(value: unknown) {
  if (value === 2) return 'completed';
  if (value === 3) return 'cancelled';
  if (value === 5) return 'failed';
  return 'unknown';
}
export function buildCloudArchiveRecord(
  raw: unknown,
  job: ImportedJob | null = null,
): CloudArchiveRecord {
  const probe =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const externalId = job?.externalId ?? scalarText(probe.id);
  const externalDeviceId = job?.externalDeviceId ?? scalarText(probe.deviceId) ?? '';
  const deviceName =
    typeof probe.deviceName === 'string' && probe.deviceName.trim()
      ? probe.deviceName.trim().slice(0, 120)
      : null;
  const deviceModel =
    job?.externalDeviceModel ??
    reportedDeviceModel(
      typeof probe.deviceModel === 'string' ? probe.deviceModel : null,
      deviceName,
    );
  const recordKey = externalId
    ? `task:${externalId}:${externalDeviceId}`
    : 'raw:' +
      createHash('sha256')
        .update(JSON.stringify(raw ?? null))
        .digest('hex');
  const materials =
    job?.materials.map((material) => ({
      material: material.material,
      colorHex: material.colorHex,
      suggestedMg: material.suggestedMg,
      sourceSlot: material.sourceSlot,
    })) ??
    (Array.isArray(probe.amsDetailMapping) ? probe.amsDetailMapping : []).map((entry) => {
      const item = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
      return {
        material:
          typeof item.filamentType === 'string'
            ? item.filamentType
            : typeof item.targetFilamentType === 'string'
              ? item.targetFilamentType
              : null,
        colorHex: hex(
          typeof item.sourceColor === 'string'
            ? item.sourceColor
            : typeof item.targetColor === 'string'
              ? item.targetColor
              : undefined,
        ),
        suggestedMg: amount(item.weight),
        sourceSlot: null,
      };
    });
  const title =
    typeof probe.title === 'string' && probe.title.trim()
      ? probe.title.trim()
      : typeof probe.designTitle === 'string' && probe.designTitle.trim()
        ? probe.designTitle.trim()
        : null;
  const costTime =
    typeof probe.costTime === 'number' &&
    Number.isInteger(probe.costTime) &&
    probe.costTime >= 0 &&
    probe.costTime <= 60 * 60 * 24 * 7
      ? probe.costTime
      : null;
  return {
    recordKey,
    externalId,
    externalDeviceId,
    deviceModel,
    deviceName,
    taskName:
      job?.name ?? (title?.slice(0, 300) || `拓竹任务 ${externalId ?? recordKey.slice(0, 12)}`),
    printStatus: job?.printStatus ?? archiveStatus(probe.status),
    startedAt: job?.startedAt ?? date(probe.startTime),
    finishedAt: job?.finishedAt ?? date(probe.endTime),
    durationSeconds: job?.durationSeconds ?? costTime,
    totalMg: job?.totalMg ?? amount(probe.weight),
    materials,
    thumbnail:
      job?.thumbnail ??
      (typeof probe.cover === 'string' && /^https:\/\//.test(probe.cover) ? probe.cover : null),
    raw,
  };
}
export class BambuCloudAdapter implements PrinterAdapter {
  readonly source = 'bambu_cloud';
  private token: string | undefined;
  constructor(
    token: string | undefined,
    readonly region: 'cn' | 'global' = 'cn',
  ) {
    this.token = token;
  }
  private mqttUsername?: string;
  async telemetry(serial: string, model: string) {
    if (!this.mqttUsername) {
      const { uid } = z
        .object({ uid: scalar })
        .parse(await this.get('/v1/design-user-service/my/preference'));
      if (!/^\d+$/.test(String(uid))) throw new Error('无法验证设备账号');
      this.mqttUsername = 'u_' + uid;
    }
    if (!this.token) throw new Error('未配置授权令牌');
    const host = this.region === 'cn' ? 'cn.mqtt.bambulab.com' : 'us.mqtt.bambulab.com';
    return readTelemetry(host, this.mqttUsername, this.token, serial, model);
  }
  setToken(token: string | undefined) {
    this.token = token;
    this.mqttUsername = undefined;
  }
  disconnect() {
    this.mqttUsername = undefined;
    this.token = undefined;
  }
  get configured() {
    return !!this.token;
  }
  private async get(path: string) {
    if (!this.token) throw new Error('未配置授权令牌；请在本机环境变量配置后重启');
    const base = this.region === 'cn' ? 'https://api.bambulab.cn' : 'https://api.bambulab.com';
    const res = await fetch(base + path, {
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(20000),
      // Workers only supports manual/follow; never forward the bearer token to a redirect.
      redirect: 'manual',
    });
    if (res.status === 401 || res.status === 403)
      throw new Error('认证失效，请重新授权；未更改任何库存');
    if (!res.ok) throw new Error(`云端请求失败（HTTP ${res.status}）`);
    const text = await res.text();
    if (text.length > 8_000_000) throw new Error('云端响应过大');
    return JSON.parse(text);
  }
  async devices() {
    const data = z
      .object({ devices: z.array(z.unknown()).max(100) })
      .parse(await this.get('/v1/iot-service/api/user/bind'));
    const devices: CloudDevice[] = [];
    const warnings: string[] = [];
    for (const raw of data.devices) {
      const parsed = bindDevice.safeParse(raw);
      if (!parsed.success) {
        warnings.push('一条云端设备记录缺少可靠标识或结构不兼容，已跳过');
        continue;
      }
      const d = parsed.data;
      devices.push({
        serial: d.dev_id,
        name: d.name?.trim() || null,
        model: normalizeBambuModel(d.dev_product_name, d.dev_model_name, d.name),
        modelCode: d.dev_model_name?.trim() || null,
        online: typeof d.online === 'boolean' ? d.online : null,
        printStatus: d.print_status?.trim() || null,
      });
    }
    return { devices, warnings };
  }
  async testConnection() {
    const { devices } = await this.devices();
    return {
      devices: devices
        .filter((device) => typeof device.online === 'boolean')
        .map((device) => ({ serial: device.serial, online: device.online as boolean })),
    };
  }
  async history(offset = 0) {
    const data = z
      .object({ hits: z.array(z.unknown()).max(100), total: z.number().optional() })
      .parse(await this.get(`/v1/user-service/my/tasks?limit=50&offset=${offset}`));
    const jobs: ImportedJob[] = [];
    const records: CloudArchiveRecord[] = [];
    const warnings: string[] = [];
    for (const raw of data.hits) {
      let job: ImportedJob | null = null;
      try {
        job = parseCloudTask(raw);
        jobs.push(job);
      } catch {
        warnings.push('一条云端任务缺少可靠 ID 或结构不兼容，已归档原始记录但未导入任务');
      }
      records.push(buildCloudArchiveRecord(raw, job));
    }
    return {
      jobs,
      records,
      warnings,
      nextOffset:
        data.hits.length === 50 &&
        (data.total === undefined || offset + data.hits.length < data.total)
          ? offset + data.hits.length
          : null,
    };
  }
  async filament() {
    // cn 区实机验证（2026-11-18）：该端点返回账户全部云端登记料卷（含手动录入的非
    // RFID 卷）；netWeight 为云端报告的剩余克数，非打印机实测。
    const data = z
      .object({ hits: z.array(z.unknown()).max(1000) })
      .parse(await this.get('/v1/design-user-service/my/filament/v2'));
    const spools: CloudFilament[] = [];
    const warnings: string[] = [];
    for (const raw of data.hits) {
      const parsed = parseCloudFilament(raw);
      if (parsed) spools.push(parsed);
      else warnings.push('一条云端库存条目结构不兼容，已跳过');
    }
    return { spools, warnings };
  }
}
