import { z } from 'zod';
export const id = z.string().min(1).max(160);
export const weight = z.number().int().min(0).max(100_000_000);
export const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const materialTypes = ['PLA', 'PLA+', 'PLA Matte', 'PETG', 'ABS', 'ASA', 'TPU', 'PA', 'PC'];
export const weightSource = z.enum(['cloud_report', 'slicer_estimate', 'manual', 'weighed']);
export const printStatus = z.enum(['printing', 'completed', 'failed', 'cancelled', 'unknown']);
export const productSchema = z.object({
  brand: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(160),
  material: z.string().trim().min(1).max(80),
  subtype: z.string().max(80).default(''),
  colorName: z.string().max(80).default(''),
  colorHex: color,
  colorCode: z.string().max(80).default(''),
  netMg: weight.refine((n) => n > 0),
});
export const spoolSchema = z.object({
  product: productSchema,
  remainingMg: weight,
  emptyMg: weight.nullable().default(null),
  priceCents: z.number().int().min(0).max(100_000_000).nullable().default(null),
  purchasedAt: z.string().max(30).nullable().default(null),
  openedAt: z.string().max(30).nullable().default(null),
  location: z.string().max(160).default(''),
  notes: z.string().max(2000).default(''),
  status: z.enum(['sealed', 'opened', 'empty', 'archived']).default('opened'),
  count: z.number().int().min(1).max(100).default(1),
});
export const spoolEditSchema = spoolSchema
  .omit({ remainingMg: true, count: true })
  .extend({ expectedVersion: z.number().int().min(0) });
export const allocationSchema = z.object({
  materialId: id,
  spoolId: id,
  amountMg: weight,
  source: z.enum(['manual', 'weighed']).default('manual'),
});
export const reviewSchema = z.object({
  requestId: z.string().uuid(),
  expectedVersion: z.number().int().min(0),
  mode: z.enum(['confirm', 'correct']).default('confirm'),
  allocations: z.array(allocationSchema).min(1).max(200),
  acknowledgeIncomplete: z.boolean().default(false),
  acknowledgeNonSuccess: z.boolean().default(false),
  notes: z.string().max(2000).default(''),
});
export const undoSchema = z.object({
  requestId: z.string().uuid(),
  expectedVersion: z.number().int().min(0),
  notes: z.string().max(2000).default(''),
});
export const materialSchema = z.object({
  material: z.string().max(80).nullable().default(null),
  colorHex: color.nullable().default(null),
  colorName: z.string().max(80).nullable().default(null),
  suggestedMg: weight.nullable().default(null),
  source: weightSource,
  sourceSlot: z.string().max(120).nullable().default(null),
  sourceNozzle: z.string().max(120).nullable().default(null),
});
export const jobSchema = z.object({
  name: z.string().trim().min(1).max(300),
  printerId: id.nullable().default(null),
  startedAt: z.iso.datetime().nullable().default(null),
  finishedAt: z.iso.datetime().nullable().default(null),
  durationSeconds: z.number().int().min(0).nullable().default(null),
  printStatus: printStatus.default('unknown'),
  totalMg: weight.nullable().default(null),
  materials: z.array(materialSchema).max(100),
  incomplete: z.boolean().default(false),
  notes: z.string().max(2000).default(''),
});
export const printerSchema = z.object({
  name: z.string().trim().min(1).max(100),
  model: z.string().trim().min(1).max(100),
  serial: z.string().max(100).nullable().default(null),
  connection: z.enum(['manual', 'cloud', 'lan']).default('manual'),
});
export const sourceLabels: Record<string, string> = {
  manual: '手动输入',
  weighed: '实际称重',
  cloud_report: '云端任务报告',
  slicer_estimate: '切片估算',
  bambu_cloud: '拓竹云端 · 实验性',
  three_mf: '3MF 切片文件',
};
export const printLabels: Record<string, string> = {
  printing: '打印中',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
  unknown: '未知',
};
// 从拓竹云端原始任务数据中提取所属打印项目名称（仅用于展示，不改动任何存储数据）。
// synDesignTitle 为设计/项目名（如「极简Xbox手柄支架」），designTitle 作为回退来源。
export function projectTitleFromRaw(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const probe = raw as Record<string, unknown>;
  for (const key of ['synDesignTitle', 'designTitle']) {
    const value = probe[key];
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 300);
  }
  return null;
}
// 统一展示格式：模型名称 [项目名称]。已带相同后缀、或项目名与模型名相同（追加只会
// 产生 "X [X]" 冗余）时不重复追加。
export function formatJobDisplayName(name: string, projectTitle?: string | null): string {
  const title = typeof projectTitle === 'string' ? projectTitle.trim() : '';
  if (!title || title === name.trim() || name.includes(`[${title}]`)) return name;
  return `${name} [${title}]`;
}
export const reviewLabels: Record<string, string> = {
  pending: '待核对',
  reviewed: '已核对',
  ignored: '已跳过',
  awaiting_data: '待获取数据',
  error: '存在异常',
};
export const transactionLabels: Record<string, string> = {
  initial: '新增库存',
  consumption: '打印消耗',
  manual: '手动扣减',
  calibration: '重量校准',
  restore: '库存恢复',
  correction: '打印任务更正',
  backup_restore: '备份恢复',
};
export type Product = z.infer<typeof productSchema> & { id: string };
export type Spool = Omit<z.infer<typeof spoolSchema>, 'product' | 'count'> & {
  id: string;
  productId: string;
  product: Product;
  version: number;
  createdAt: string;
  installed: string[];
  cloudSpoolId: number | null;
  lastChangeBatch: number | null;
};
export type Material = z.infer<typeof materialSchema> & { id: string; jobId: string };
export type Allocation = z.infer<typeof allocationSchema>;
export type Review = {
  id: string;
  jobId: string;
  kind: string;
  createdAt: string;
  notes: string;
  allocations: Allocation[];
};
export type ArchiveMaterial = {
  material: string | null;
  colorHex: string | null;
  suggestedMg: number | null;
  sourceSlot: string | null;
};
export type PrintArchiveRecord = {
  id: string;
  source: string;
  externalId: string | null;
  externalDeviceId: string;
  deviceModel: string | null;
  deviceName: string | null;
  taskName: string;
  projectTitle: string | null;
  printStatus: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationSeconds: number | null;
  totalMg: number | null;
  materials: ArchiveMaterial[];
  thumbnail: string | null;
  fetchedAt: string;
};
export type PrintArchiveDetail = PrintArchiveRecord & { raw: unknown };
export type PrintArchivePage = {
  total: number;
  archivedTotal: number;
  limit: number;
  offset: number;
  items: PrintArchiveRecord[];
};

export type PrinterMatchStatus = 'matched' | 'unbound' | 'missing_info' | 'ambiguous' | 'unmatched';
export type Job = Omit<z.infer<typeof jobSchema>, 'materials'> & {
  id: string;
  source: string;
  externalId: string | null;
  externalDeviceId: string;
  externalDeviceModel: string | null;
  printerMatchStatus: PrinterMatchStatus;
  reviewStatus: string;
  version: number;
  createdAt: string;
  materials: Material[];
  reviews: Review[];
  printerName: string | null;
  projectTitle: string | null;
  slotSnapshot: SlotBinding[];
  thumbnail: string | null;
};
export type SlotBinding = {
  slotId: string;
  slotName: string;
  spoolId: string;
  extruderId: string | null;
  assignedAt: string;
  unassignedAt: string | null;
};
export type PrinterPresence = {
  checkedAt: string | null;
  online: Record<string, boolean>;
};
export type Printer = z.infer<typeof printerSchema> & {
  id: string;
  lastSyncAt: string | null;
  status: string;
  extruders: { id: string; name: string; mappingVerified: number }[];
  slots: {
    id: string;
    name: string;
    kind: string;
    extruderId: string | null;
    spoolId: string | null;
  }[];
};
export type Transaction = {
  id: string;
  spoolId: string;
  jobId: string | null;
  reviewId: string | null;
  kind: string;
  deltaMg: number;
  beforeMg: number;
  afterMg: number;
  source: string;
  notes: string;
  createdAt: string;
  productName: string;
  brand: string;
  material: string;
  colorHex: string;
  printerName: string | null;
  costCents: number | null;
  jobName: string | null;
  jobProjectTitle: string | null;
};
export type SyncState = {
  status: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  error: string | null;
  cursor: string | null;
  configured: boolean;
  enabled: boolean;
  region: string;
  loggedIn: boolean;
  loginExpired: boolean;
  account: {
    phoneMasked: string;
    loggedInAt: string;
    expiresAt: string | null;
  } | null;
  authSource: 'account' | 'environment' | 'none';
};
export const spoolComparisonSchema = z.object({
  id: z.string(),
  comparedAt: z.string().datetime(),
  added: z.number().int(),
  linkedCount: z.number().int(),
  localCount: z.number().int(),
  cloudCount: z.number().int(),
  warnings: z.array(z.string()),
  localOnly: z.array(
    z.object({
      spoolId: z.string(),
      label: z.string(),
      localRemainingMg: z.number(),
      expectedVersion: z.number(),
      reason: z.enum(['unlinked', 'not_returned']),
      kept: z.boolean(),
    }),
  ),
  differences: z.array(
    z.object({
      spoolId: z.string(),
      label: z.string(),
      localRemainingMg: z.number(),
      expectedVersion: z.number(),
      cloudRemainingMg: z.number(),
    }),
  ),
});
export type SpoolComparison = z.infer<typeof spoolComparisonSchema>;
export const restockInput = z.object({
  material: z.string().min(1).max(80),
  colorHex: z
    .string()
    .regex(/^#[0-9a-f]{6}$/i)
    .transform((x) => x.toUpperCase()),
  minimumMg: z.number().int().min(0).max(1_000_000_000).nullable(),
  ordered: z.boolean(),
  expectedVersion: z.number().int().nonnegative(),
});
export type RestockItem = {
  material: string;
  colorHex: string;
  colorName: string;
  remainingMg: number;
  sealed: number;
  count: number;
  minimumMg: number | null;
  ordered: boolean;
  version: number;
};
export type BackupCounts = { spools: number; jobs: number; transactions: number };
export type BackupPreview = {
  capturedAt: string | null;
  current: BackupCounts;
  incoming: BackupCounts;
  ticket: string;
};
export type Overview = {
  spoolComparison?: SpoolComparison | null;
  restock?: RestockItem[];
  hasPreviousBackup?: boolean;
  backupFormat?: 'db' | 'sql';
  spools: Spool[];
  jobs: Job[];
  printers: Printer[];
  transactions: Transaction[];
  sync: SyncState;
  settings: { lowStockMg: number; locale: string; timezone: string };
};
export const mg = (grams: number) => Math.round(grams * 1000);
export const grams = (value: number) =>
  new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 }).format((value || 0) / 1000);
// 把外部来源上报的克数（数字或数字字符串）保守换算为整数毫克；缺失或非法一律返回 null。
export function mgFromGrams(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 100000 ? mg(n) : null;
}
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
// 待人工核对的任务状态（含旧数据中可能出现的 error）；前端计数、筛选与徽标共用。
export function isPendingReview(status: string) {
  return status === 'pending' || status === 'awaiting_data' || status === 'error';
}

export type PrinterTemperature = {
  name: string;
  current: number | null;
  target: number | null;
};
export type FeederTelemetry = {
  id: number;
  slots: {
    number: number;
    occupied: boolean | null;
    material: string | null;
    colorHex: string | null;
  }[];
};
export type Ams2ProTelemetry = FeederTelemetry & {
  temperature: number | null;
  humidityPercent: number | null;
  dryingStatus: number;
  dryingMinutes: number | null;
};
export type PrinterTelemetry = {
  reportedAt: string;
  state: string;
  progress: number | null;
  remainingMinutes: number | null;
  layer: number | null;
  layers: number | null;
  temperatures: PrinterTemperature[];
  ams2Pro?: Ams2ProTelemetry[];
  bmcu?: FeederTelemetry[];
};

export const spoolChangeActionLabels: Record<string, string> = {
  create: '新增料卷',
  edit: '编辑信息',
  weight: '调整重量',
  calibrate: '校准/调整重量',
  review_deduct: '核对扣减',
  review_correct: '核对更正',
  review_restore: '撤销/恢复库存',
  cloud_sync: '云端库存同步',
  archive: '归档料卷',
  keep: '保留在库',
  backup_restore: '恢复备份',
};
export const spoolChangeSourceLabels: Record<string, string> = {
  manual: '手动',
  weighed: '称重',
  cloud_report: '云端报告',
  cloud_sync: '云端同步',
  backup: '备份恢复',
  review: '人工核对',
  import: '导入',
};
export const spoolFieldLabels: Record<string, string> = {
  brand: '品牌',
  name: '名称',
  material: '材质',
  subtype: '子类',
  colorName: '颜色名称',
  colorHex: '颜色',
  colorCode: '色号',
  netMg: '标称净重',
  remainingMg: '剩余重量',
  emptyMg: '空盘重量',
  priceCents: '购入价格',
  purchasedAt: '购入日期',
  openedAt: '开封日期',
  location: '存放位置',
  notes: '备注',
  status: '状态',
  cloudSpoolId: '云端关联',
  cloudKeepLocal: '保留在库',
};
export const spoolStatusLabels: Record<string, string> = {
  sealed: '未开封',
  opened: '已开封',
  empty: '已用尽',
  archived: '已归档',
};
export type SpoolChangeEntry = {
  id: string;
  spoolId: string;
  action: string;
  source: string;
  changedFields: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  deltaMg: number | null;
  transactionId: string | null;
  relatedId: string | null;
  result: string;
  error: string;
  notes: string;
  createdAt: string;
};
export type SpoolBackupSummary = {
  id: string;
  label: string;
  note: string;
  kind: string;
  spoolCount: number;
  activeCount: number;
  totalRemainingMg: number;
  checksum: string;
  createdAt: string;
};
export type SpoolBackupFieldChange = {
  field: string;
  label: string;
  before: unknown;
  after: unknown;
};
export type SpoolBackupChange = {
  spoolId: string;
  label: string;
  changes: SpoolBackupFieldChange[];
  changedAfterBackup: boolean;
};
export type SpoolBackupConflict = {
  spoolId: string;
  label: string;
  reason: string;
  message: string;
};
export type SpoolBackupPreview = {
  backupId: string;
  label: string;
  createdAt: string;
  backupSpoolCount: number;
  changes: SpoolBackupChange[];
  conflicts: SpoolBackupConflict[];
  unchangedCount: number;
  newSpoolCount: number;
  totalAbsDeltaMg: number;
  previewToken: string;
  issuedAt: string;
  expiresAt: string;
};
export type SpoolRestoreResult = {
  requestId: string;
  backupId: string;
  mode: string;
  restored: { spoolId: string; label: string; deltaMg: number | null }[];
  skipped: { spoolId: string; label: string; reason: string }[];
  restoredCount: number;
  skippedCount: number;
  autoBackupId: string | null;
  restoredAt: string;
};
