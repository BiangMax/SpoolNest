import Fastify from 'fastify';
import multipart from '@fastify/multipart';
import staticFiles from '@fastify/static';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { backup } from 'node:sqlite';
import { z, ZodError } from 'zod';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { Database, DomainError } from './database';
import { Store } from './service';
import { createThumbnailLookup } from './job-thumbnails';
import type { WorkspaceStorage } from './storage';
import { BambuCloudAdapter, parse3mf } from '../../../packages/printer-adapters/src';
import {
  BambuLoginError,
  loginBambuWithSmsCode,
  maskChinaPhone,
  normalizeChinaPhone,
  sendBambuSmsCode,
} from '../../../packages/printer-adapters/src';
import type { BackupCounts, PrinterTelemetry } from '../../../packages/shared/src';
type CloudRecovery = {
  verify(source: string): Promise<{ counts: BackupCounts; capturedAt: string | null }>;
  counts(): BackupCounts;
  fingerprint(): string;
  restore(source: string, fingerprint: string): unknown;
  previousBackup(): Buffer;
  hasPreviousBackup(): boolean;
};
type StoredCloudLogin = {
  token: string;
  phone: string;
  loggedInAt: string;
  expiresAt: string | null;
  sessionHashes: string[];
};
type StoredCloudConfig = {
  ownerPhone: string | null;
  login: StoredCloudLogin | null;
};
function readCloudConfig(db: WorkspaceStorage): StoredCloudConfig {
  let ownerPhone: string | null = null;
  let login: StoredCloudLogin | null = null;
  try {
    const row = db.one<{ configuration: string }>(
      "SELECT configuration FROM integration_config WHERE id='bambu_cloud'",
    );
    const config = row ? JSON.parse(row.configuration || '{}') : {};
    if (typeof config?.ownerPhone === 'string') ownerPhone = normalizeChinaPhone(config.ownerPhone);
    const value = config?.login;
    if (
      value &&
      typeof value.token === 'string' &&
      value.token.trim() &&
      typeof value.phone === 'string' &&
      typeof value.loggedInAt === 'string'
    ) {
      login = {
        token: value.token,
        phone: value.phone,
        loggedInAt: value.loggedInAt,
        expiresAt: typeof value.expiresAt === 'string' ? value.expiresAt : null,
        sessionHashes: Array.isArray(value.sessionHashes)
          ? value.sessionHashes.filter((item: unknown): item is string => typeof item === 'string')
          : [],
      };
      if (!ownerPhone) ownerPhone = normalizeChinaPhone(value.phone);
    }
  } catch {
    // Corrupt or older configuration is treated as no saved login.
  }
  return { ownerPhone, login };
}
function loginFresh(login: StoredCloudLogin | null) {
  return !!login && (!login.expiresAt || Date.parse(login.expiresAt) > Date.now());
}
function retryableCloudRead(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  if (!message) return true;
  if (message.includes('认证') || message.includes('未配置') || message.includes('响应过大'))
    return false;
  const status = /HTTP (\d{3})/.exec(message)?.[1];
  if (status) return Number(status) >= 500 || status === '429';
  return true;
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hashSession = (value: string) => createHash('sha256').update(value).digest('hex');
function cookieSession(header: string | undefined) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() !== 'spoolnest_session') continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}
function hasSessionCookie(cookie: string | undefined, login: StoredCloudLogin | null) {
  if (!loginFresh(login) || !login) return false;
  const value = cookieSession(cookie);
  if (!value) return false;
  const actual = Buffer.from(hashSession(value));
  return login.sessionHashes.some((stored) => {
    const expected = Buffer.from(stored);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
}
function sessionCookieHeader(value: string, maxAge: number, secure: boolean) {
  return `spoolnest_session=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}
export type AppOptions = {
  databasePath?: string;
  adminToken?: string;
  experimental?: boolean;
  bambuToken?: string;
  region?: 'cn' | 'global';
  publicOrigin?: string;
  serveStatic?: boolean;
  recovery?: CloudRecovery;
  backupFormat?: 'db' | 'sql';
  requireAccountSession?: boolean;
};
export function createApp(options: AppOptions = {}) {
  const db = new Database(options.databasePath ?? './data/spoolnest.db');
  return createStorageApp(options, db, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spoolnest-backup-'));
    const path = join(dir, 'backup.db');
    try {
      await backup(db.raw, path);
      return await readFile(path);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

export function createStorageApp<T extends WorkspaceStorage>(
  options: AppOptions,
  db: T,
  backupDatabase: () => Promise<Buffer>,
) {
  const backupFormat = options.backupFormat ?? 'db';
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
  const store = new Store(db);
  const adapter = new BambuCloudAdapter(options.bambuToken, options.region);
  const initialCloud = readCloudConfig(db);
  let ownerPhone = initialCloud.ownerPhone;
  let loginSession = initialCloud.login;
  let authSource: 'account' | 'environment' | 'none' = options.bambuToken ? 'environment' : 'none';
  if (loginFresh(loginSession)) {
    adapter.setToken(loginSession!.token);
    authSource = 'account';
  }
  // 账号登录过期后不再沿用旧令牌冒充环境令牌：有环境令牌则回退，否则清空适配器凭据。
  function ensureAdapterAuth() {
    if (loginFresh(loginSession)) {
      if (authSource !== 'account') {
        adapter.setToken(loginSession!.token);
        authSource = 'account';
      }
      return;
    }
    if (authSource !== 'account') return;
    if (options.bambuToken) {
      adapter.setToken(options.bambuToken);
      authSource = 'environment';
    } else {
      adapter.disconnect();
      authSource = 'none';
    }
  }
  const thumbnails = createThumbnailLookup(adapter);
  const readings = new Map<
    string,
    { until: number; result: ReturnType<typeof adapter.telemetry> }
  >();
  const lastTelemetry = new Map<string, PrinterTelemetry>();
  const telemetryKey = (serial: string, model: string) => `${serial}|${model}`;
  const isTelemetry = (value: unknown): value is PrinterTelemetry => {
    if (!value || typeof value !== 'object') return false;
    const probe = value as Partial<PrinterTelemetry>;
    return (
      typeof probe.reportedAt === 'string' &&
      typeof probe.state === 'string' &&
      Array.isArray(probe.temperatures)
    );
  };
  function rememberTelemetry(serial: string, model: string, value: PrinterTelemetry) {
    const key = telemetryKey(serial, model);
    lastTelemetry.set(key, value);
    try {
      db.run(
        'INSERT INTO settings(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
        'telemetry:' + key,
        JSON.stringify(value),
      );
    } catch {
      // Keeping the snapshot in memory still covers the current service process.
    }
  }
  function storedTelemetry(serial: string, model: string): PrinterTelemetry | null {
    const key = telemetryKey(serial, model);
    const cached = lastTelemetry.get(key);
    if (cached) return cached;
    try {
      const row = db.one<{ value: string }>(
        'SELECT value FROM settings WHERE id=?',
        'telemetry:' + key,
      );
      if (!row) return null;
      const parsed = JSON.parse(row.value);
      if (!isTelemetry(parsed)) return null;
      lastTelemetry.set(key, parsed);
      return parsed;
    } catch {
      return null;
    }
  }
  let syncing = false;
  db.run(
    "UPDATE sync_state SET status='failed',error='上次同步被中断，可继续历史批次或重新刷新' WHERE status='syncing'",
  );
  try {
    // Repair jobs imported before their printer record existed (exact serial match only).
    store.linkUnassignedCloudJobs();
  } catch {
    // A repair failure must not prevent the workspace from starting.
  }
  try {
    // Existing cloud jobs have no raw payload yet; keep them in long-term archive too.
    store.backfillArchiveFromJobs();
  } catch {
    // Archive backfill must not prevent the workspace from starting.
  }
  const syncState = () => {
    ensureAdapterAuth();
    const fresh = loginFresh(loginSession);
    const account = fresh
      ? {
          phoneMasked: maskChinaPhone(loginSession!.phone),
          loggedInAt: loginSession!.loggedInAt,
          expiresAt: loginSession!.expiresAt,
        }
      : null;
    return {
      ...store.syncState(),
      configured: adapter.configured,
      enabled:
        !!db.one<any>("SELECT enabled FROM integration_config WHERE id='bambu_cloud'")?.enabled &&
        (!!options.experimental || fresh),
      region: adapter.region,
      loggedIn: fresh,
      loginExpired: !!loginSession && !fresh,
      account,
      authSource: fresh
        ? ('account' as const)
        : authSource === 'environment'
          ? ('environment' as const)
          : ('none' as const),
    };
  };
  function loginError(error: unknown) {
    if (error instanceof BambuLoginError) return new DomainError(error.message, error.statusCode);
    return new DomainError('登录请求失败，请稍后重试', 502);
  }
  async function syncPrintersFromCloud() {
    if (!adapter.configured) return { added: 0, updated: 0, total: 0, serials: [], warnings: [] };
    const { devices, warnings } = await adapter.devices();
    const result = store.syncCloudPrinters(ownerPhone || '', devices);
    store.linkUnassignedCloudJobs();
    return { ...result, warnings };
  }
  app.addHook('onClose', async () => db.close());
  app.addHook('onRequest', async (req, reply) => {
    // API paths and generated asset names are ASCII; reject alternate encodings before guards.
    const rawPath = req.raw.url?.split('?')[0] || '/';
    if (
      rawPath.includes('%') ||
      rawPath.includes('\\') ||
      rawPath.includes('//') ||
      rawPath.split('/').some((segment) => segment === '.' || segment === '..')
    )
      return reply.code(400).send({ message: '请求路径必须使用规范形式' });
    let host: string;
    try {
      host = new URL(`http://${req.headers.host}`).hostname;
    } catch {
      return reply.code(403).send({ message: '无效的 Host' });
    }
    const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
    if (options.publicOrigin) allowedHosts.add(new URL(options.publicOrigin).hostname);
    if (!host || !allowedHosts.has(host))
      return reply.code(403).send({ message: 'Host 不受信任，请配置 PUBLIC_ORIGIN' });
    const origin = req.headers.origin;
    const allowedOrigins = new Set([
      `http://${req.headers.host}`,
      'http://127.0.0.1:5173',
      'http://localhost:5173',
    ]);
    if (options.publicOrigin) allowedOrigins.add(options.publicOrigin);
    if (origin && !allowedOrigins.has(origin))
      return reply.code(403).send({ message: '拒绝跨源请求' });
    const apiPath = req.url.split('?')[0];
    let adminAuthorized = false;
    if (apiPath.startsWith('/api/') && apiPath !== '/api/health' && options.adminToken) {
      const actual = Buffer.from(req.headers.authorization?.replace(/^Bearer /, '') || '');
      const expected = Buffer.from(options.adminToken);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
        return reply.code(401).send({ code: 'admin_required', message: '请输入管理员访问令牌' });
      adminAuthorized = true;
    }
    const publicApi = apiPath === '/api/health' || apiPath.startsWith('/api/integration/login/');
    if (
      options.requireAccountSession &&
      !adminAuthorized &&
      apiPath.startsWith('/api/') &&
      !publicApi &&
      !hasSessionCookie(req.headers.cookie, loginSession)
    )
      return reply.code(401).send({ code: 'login_required', message: '请先登录拓竹账号' });
  });
  app.addHook('onSend', async (req, reply, payload) => {
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Frame-Options', 'DENY');
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    return payload;
  });
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ZodError)
      return reply
        .code(400)
        .send({ message: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('；') });
    if (error instanceof DomainError)
      return reply.code(error.statusCode).send({ message: error.message });
    const e = error as Error & { code?: string; statusCode?: number };
    if (e.code?.startsWith('SQLITE_CONSTRAINT') || e.message?.includes('UNIQUE constraint'))
      return reply.code(409).send({ message: '记录冲突，可能存在重复序列号或绑定' });
    if (e.statusCode && e.statusCode < 500)
      return reply.code(e.statusCode).send({ message: e.message });
    return reply
      .code(500)
      .send({ message: '操作失败；数据未确认时不会扣减库存。请检查服务配置。' });
  });
  app.register(multipart, { limits: { fileSize: 32 * 1024 * 1024, files: 1, fields: 5 } });
  app.get('/api/health', async () => ({ status: 'ok', version: '0.1.0' }));
  app.get('/api/overview', async () => {
    const account = ownerPhone || null;
    const state = syncState();
    if (state.enabled && !store.printers(account).length) {
      try {
        await syncPrintersFromCloud();
      } catch {
        // Keep the workspace usable even when the cloud device list is temporarily unavailable.
      }
    }
    return {
      hasPreviousBackup: options.recovery?.hasPreviousBackup() ?? false,
      spoolComparison: store.comparison(),
      restock: store.restock(),
      spools: store.spools(),
      jobs: store.jobs(),
      printers: store.printers(account),
      transactions: store.transactions(),
      sync: syncState(),
      settings: store.preferences(),
      backupFormat,
    };
  });
  app.put('/api/restock', async (req) => store.updateRestock(req.body));
  app.get('/api/spools', async () => store.spools());
  app.post('/api/spools', async (req, reply) => reply.code(201).send(store.addSpools(req.body)));
  app.put<{ Params: { id: string } }>('/api/spools/:id', async (req) =>
    store.editSpool(req.params.id, req.body),
  );
  app.post<{ Params: { id: string } }>('/api/spools/:id/calibrate', async (req) =>
    store.calibrate(req.params.id, req.body),
  );
  app.post<{ Params: { id: string } }>('/api/spools/:id/cloud-decision', async (req) =>
    store.decideCloudSpool(req.params.id, req.body),
  );
  app.get<{ Params: { id: string } }>('/api/spools/:id/history', async (req) =>
    store.spoolHistory(req.params.id, req.query ?? {}),
  );
  app.get('/api/spool-backups', async () => store.listSpoolBackups());
  app.post('/api/spool-backups', async (req, reply) =>
    reply.code(201).send(store.createSpoolBackup(req.body ?? {})),
  );
  app.get<{ Params: { id: string } }>('/api/spool-backups/:id', async (req) =>
    store.spoolBackup(req.params.id),
  );
  app.delete<{ Params: { id: string } }>('/api/spool-backups/:id', async (req) =>
    store.deleteSpoolBackup(req.params.id),
  );
  app.post<{ Params: { id: string } }>('/api/spool-backups/:id/preview', async (req) =>
    store.previewSpoolBackupRestore(req.params.id),
  );
  app.post<{ Params: { id: string } }>('/api/spool-backups/:id/restore', async (req) =>
    store.restoreSpoolBackup(req.params.id, req.body ?? {}),
  );
  app.get('/api/jobs', async () => store.jobs());
  app.get('/api/archive', async (req) => {
    const query = z
      .object({
        q: z.string().max(200).optional(),
        status: z.string().max(32).optional(),
        from: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .catch(undefined),
        to: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .catch(undefined),
        limit: z.coerce.number().int().min(1).max(100).optional().catch(undefined),
        offset: z.coerce.number().int().min(0).optional().catch(undefined),
      })
      .parse(req.query ?? {});
    return store.archiveRecords(query);
  });
  app.get<{ Params: { id: string } }>('/api/archive/:id', async (req) =>
    store.archiveRecord(req.params.id),
  );
  app.get<{ Params: { id: string } }>('/api/jobs/:id/thumbnail', async (req) => {
    const job = db.one<{ external_id: string; external_device_id: string }>(
      "SELECT external_id,external_device_id FROM print_job WHERE id=? AND source='bambu_cloud'",
      req.params.id,
    );
    const state = syncState();
    if (!job || !state.enabled || !state.configured) return { thumbnail: null };
    return { thumbnail: await thumbnails.find(job.external_id, job.external_device_id) };
  });
  app.post('/api/jobs', async (req, reply) => reply.code(201).send(store.addJob(req.body).job));
  app.post<{ Params: { id: string } }>('/api/jobs/:id/review', async (req) =>
    store.review(req.params.id, req.body),
  );
  app.post<{ Params: { id: string } }>('/api/jobs/:id/undo', async (req) =>
    store.undo(req.params.id, req.body),
  );
  app.patch<{ Params: { id: string } }>('/api/jobs/:id', async (req) =>
    store.setJobStatus(req.params.id, req.body),
  );
  app.post<{ Params: { id: string } }>('/api/jobs/:id/duplicate', async (req) => {
    const old = store.job(req.params.id);
    return store.addJob({
      ...old,
      name: `${old.name} · 再次打印`,
      startedAt: null,
      finishedAt: null,
      printStatus: 'unknown',
      notes: '用户明确创建新一次打印；沿用建议用量，仍须人工核对。',
      materials: old.materials.map((m) => ({ ...m, source: m.source })),
    }).job;
  });
  app.post('/api/import/3mf', async (req, reply) => {
    const file = await req.file();
    if (!file || !file.filename.toLowerCase().endsWith('.3mf'))
      throw new DomainError('请选择 .3mf 切片文件');
    const buffer = await file.toBuffer();
    let jobs;
    try {
      jobs = await parse3mf(buffer, file.filename);
    } catch (e) {
      throw new DomainError((e as Error).message);
    }
    const printerId =
      typeof (file.fields.printerId as any)?.value === 'string'
        ? (file.fields.printerId as any).value
        : null;
    let created = 0;
    const imported = [];
    for (const job of jobs) {
      const result = store.addJob(
        { ...job, printerId: printerId || null },
        'three_mf',
        job.externalId,
        job.externalDeviceId,
      );
      if (result.created) created++;
      imported.push(result.job);
    }
    return reply.send({ created, duplicates: jobs.length - created, jobs: imported });
  });
  app.get('/api/printers', async () => store.printers(ownerPhone || null));
  app.post('/api/printers/sync', async () => {
    const state = syncState();
    if (!state.enabled || !state.configured) throw new DomainError('拓竹云端未连接', 409);
    try {
      return await syncPrintersFromCloud();
    } catch (error) {
      const message = (error as Error).message;
      throw new DomainError(
        message.includes('认证')
          ? '认证失效，请重新登录拓竹账号'
          : message.includes('HTTP')
            ? message
            : '暂时无法读取云端设备列表，请稍后重试',
        502,
      );
    }
  });
  app.get('/api/printers/presence', async () => {
    const state = syncState();
    const local = ownerPhone
      ? db.all<{ id: string; serial: string }>(
          "SELECT id,serial FROM printer WHERE serial IS NOT NULL AND serial <> '' AND account_phone=?",
          ownerPhone,
        )
      : db.all<{ id: string; serial: string }>(
          "SELECT id,serial FROM printer WHERE serial IS NOT NULL AND serial <> ''",
        );
    if (!state.enabled || !state.configured || !local.length)
      return { checkedAt: null, online: {} };
    try {
      const { devices } = await adapter.testConnection();
      const bySerial = new Map(devices.map((d) => [d.serial, d.online]));
      const online: Record<string, boolean> = {};
      for (const p of local) {
        const value = bySerial.get(p.serial);
        if (value !== undefined) online[p.id] = value;
      }
      return { checkedAt: new Date().toISOString(), online };
    } catch {
      throw new DomainError('暂时无法读取拓竹云端设备状态', 503);
    }
  });
  app.get<{ Params: { id: string } }>('/api/printers/:id/telemetry', async (req) => {
    const state = syncState();
    if (!state.enabled || !state.configured) throw new DomainError('拓竹云端未连接', 409);
    const printer = db.one<{ serial: string | null; model: string }>(
      'SELECT serial,model FROM printer WHERE id=?',
      req.params.id,
    );
    if (!printer?.serial) throw new DomainError('设备未关联云端', 404);
    const key = JSON.stringify([printer.serial, printer.model]);
    const now = Date.now();
    for (const [k, v] of readings) if (v.until <= now) readings.delete(k);
    let entry = readings.get(key);
    if (!entry) {
      entry = { until: now + 35_000, result: adapter.telemetry(printer.serial, printer.model) };
      readings.set(key, entry);
    }
    try {
      const data = await entry.result;
      if (!adapter.configured) throw new Error();
      rememberTelemetry(printer.serial, printer.model, data);
      return data;
    } catch {
      throw new DomainError('暂时无法读取设备遥测', 503);
    }
  });
  app.get<{ Params: { id: string } }>('/api/printers/:id/telemetry/last', async (req) => {
    const state = syncState();
    if (!state.enabled || !state.configured) throw new DomainError('拓竹云端未连接', 409);
    const printer = db.one<{ serial: string | null; model: string }>(
      'SELECT serial,model FROM printer WHERE id=?',
      req.params.id,
    );
    if (!printer?.serial) throw new DomainError('设备未关联云端', 404);
    return { telemetry: storedTelemetry(printer.serial, printer.model) };
  });
  app.post('/api/printers', async (req) => {
    const printer = store.addPrinter(req.body, ownerPhone || '');
    store.linkUnassignedCloudJobs();
    return printer;
  });
  app.put<{ Params: { id: string } }>('/api/printers/:id', async (req) => {
    const printer = store.editPrinter(req.params.id, req.body);
    store.linkUnassignedCloudJobs();
    return printer;
  });
  app.post<{ Params: { id: string } }>('/api/printers/:id/slots', async (req) =>
    store.addSlot(req.params.id, req.body),
  );
  app.put<{ Params: { id: string } }>('/api/slots/:id/assignment', async (req) =>
    store.assign(req.params.id, req.body),
  );
  app.get('/api/assignments', async () => store.assignments());
  app.get('/api/transactions', async () => store.transactions());
  app.put('/api/settings', async (req) => store.setPreferences(req.body));
  app.get('/api/sync', async () => syncState());
  app.post('/api/integration/enable', async (req) => {
    const body = z.object({ acknowledgeExperimental: z.literal(true) }).parse(req.body);
    if (!options.experimental || !options.bambuToken)
      throw new DomainError(
        '请先在服务环境中设置 BAMBU_EXPERIMENTAL=true 和 BAMBU_ACCESS_TOKEN，再重启服务',
      );
    db.run("UPDATE integration_config SET enabled=1 WHERE id='bambu_cloud'");
    db.run("UPDATE sync_state SET status='ready',error=NULL WHERE id='bambu_cloud'");
    if (authSource === 'none') {
      adapter.setToken(options.bambuToken);
      authSource = 'environment';
    }
    return syncState();
  });
  app.post('/api/integration/login/sms', async (req) => {
    const raw = req.body as any;
    if (!raw || raw.acknowledgeExperimental !== true)
      throw new DomainError('请先阅读并勾选了解实验性接口风险', 400);
    const body = z
      .object({
        phone: z.string().trim().min(1, '请输入手机号').max(20, '手机号格式不正确'),
      })
      .parse(raw);
    if (adapter.region !== 'cn')
      throw new DomainError('手机验证码登录仅支持中国区账号；全球区账号请使用环境令牌', 400);
    const phone = normalizeChinaPhone(body.phone);
    if (!phone) throw new DomainError('请输入正确的 11 位中国区手机号', 400);
    if (ownerPhone && ownerPhone !== phone)
      throw new DomainError('此工作空间仅允许已绑定的拓竹账号登录', 403);
    try {
      const result = await sendBambuSmsCode(phone);
      return { sent: true, phoneMasked: maskChinaPhone(result.phone) };
    } catch (error) {
      throw loginError(error);
    }
  });
  app.post('/api/integration/login/verify', async (req, reply) => {
    const raw = req.body as any;
    if (!raw || raw.acknowledgeExperimental !== true)
      throw new DomainError('请先阅读并勾选了解实验性接口风险', 400);
    const body = z
      .object({
        phone: z.string().trim().min(1, '请输入手机号').max(20, '手机号格式不正确'),
        code: z
          .string()
          .trim()
          .regex(/^\d{6}$/, '请输入 6 位数字验证码'),
      })
      .parse(raw);
    if (adapter.region !== 'cn')
      throw new DomainError('手机验证码登录仅支持中国区账号；全球区账号请使用环境令牌', 400);
    const phone = normalizeChinaPhone(body.phone);
    if (!phone) throw new DomainError('请输入正确的 11 位中国区手机号', 400);
    if (ownerPhone && ownerPhone !== phone)
      throw new DomainError('此工作空间仅允许已绑定的拓竹账号登录', 403);
    if (syncing) throw new DomainError('同步进行中，请稍后再登录', 409);
    let result: Awaited<ReturnType<typeof loginBambuWithSmsCode>>;
    try {
      result = await loginBambuWithSmsCode(phone, body.code);
    } catch (error) {
      throw loginError(error);
    }
    if (syncing) throw new DomainError('同步进行中，请稍后再登录', 409);
    const now = new Date();
    const sessionValue = randomBytes(32).toString('base64url');
    const session: StoredCloudLogin = {
      token: result.accessToken,
      phone,
      loggedInAt: now.toISOString(),
      expiresAt:
        result.expiresIn === null
          ? null
          : new Date(now.getTime() + result.expiresIn * 1000).toISOString(),
      sessionHashes: [hashSession(sessionValue)],
    };
    const nextOwner = ownerPhone || phone;
    const config: StoredCloudConfig = { ownerPhone: nextOwner, login: session };
    db.transaction(() => {
      db.run(
        "UPDATE integration_config SET enabled=1,configuration=? WHERE id='bambu_cloud'",
        JSON.stringify(config),
      );
      store.bindPrintersToAccount(nextOwner);
      db.run("UPDATE sync_state SET status='ready',error=NULL,cursor=NULL WHERE id='bambu_cloud'");
    });
    ownerPhone = nextOwner;
    loginSession = session;
    adapter.setToken(session.token);
    authSource = 'account';
    thumbnails.clear();
    readings.clear();
    try {
      await syncPrintersFromCloud();
    } catch {
      // Login still succeeds when the bound-device list cannot be read right now.
    }
    const maxAge = session.expiresAt
      ? Math.max(1, Math.floor((Date.parse(session.expiresAt) - Date.now()) / 1000))
      : 30 * 24 * 60 * 60;
    const secure = !!options.publicOrigin?.startsWith('https://') || req.protocol === 'https';
    reply.header('Set-Cookie', sessionCookieHeader(sessionValue, maxAge, secure));
    return syncState();
  });
  app.post('/api/integration/disconnect', async (req, reply) => {
    if (syncing) throw new DomainError('同步进行中，请结束后断开', 409);
    adapter.disconnect();
    authSource = 'none';
    thumbnails.clear();
    readings.clear();
    loginSession = null;
    const config: StoredCloudConfig = { ownerPhone, login: null };
    db.transaction(() => {
      db.run(
        "UPDATE integration_config SET enabled=0,configuration=? WHERE id='bambu_cloud'",
        JSON.stringify(config),
      );
      db.run(
        "UPDATE sync_state SET status='unavailable',error=NULL,cursor=NULL WHERE id='bambu_cloud'",
      );
    });
    const secure = !!options.publicOrigin?.startsWith('https://') || req.protocol === 'https';
    reply.header('Set-Cookie', sessionCookieHeader('', 0, secure));
    return syncState();
  });
  app.post('/api/sync', async (req) => {
    const input = z.object({ resume: z.boolean().default(false) }).parse(req.body ?? {});
    const state = syncState();
    if (!state.enabled || !state.configured)
      throw new DomainError('拓竹云端尚未启用。可先使用 3MF 导入或手动添加任务。', 409);
    if (syncing) throw new DomainError('已有同步正在进行', 409);
    syncing = true;
    let offset = input.resume ? Number(state.cursor || 0) : 0;
    let created = 0,
      duplicates = 0,
      archived = 0,
      archiveDuplicates = 0,
      archiveUpgraded = 0;
    const warnings: string[] = [];
    async function historyPage(pageOffset: number) {
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await adapter.history(pageOffset);
        } catch (error) {
          lastError = error;
          if (!retryableCloudRead(error) || attempt === 2) throw error;
          await wait(150 * (attempt + 1));
        }
      }
      throw lastError;
    }
    db.run(
      "UPDATE sync_state SET status='syncing',last_attempt_at=?,error=NULL WHERE id='bambu_cloud'",
      new Date().toISOString(),
    );
    try {
      const seenPages = new Set<string>();
      for (let page = 0; page < 5; page++) {
        const result = await historyPage(offset);
        const fingerprint = result.jobs
          .map((j) => `${j.externalDeviceId}:${j.externalId}`)
          .join('|');
        if (fingerprint && seenPages.has(fingerprint)) throw new Error('云端返回重复分页，已停止');
        seenPages.add(fingerprint);
        warnings.push(...result.warnings);
        // Archive every fetched record first so cloud-side expiry can never lose history.
        if (result.records?.length) {
          const archivedPage = store.archiveCloudRecords(result.records);
          archived += archivedPage.archived;
          archiveDuplicates += archivedPage.duplicates;
          archiveUpgraded += archivedPage.upgraded;
        }
        for (const job of result.jobs) {
          const printer = store.resolveCloudJobPrinter(
            job.externalDeviceId,
            job.externalDeviceModel ?? null,
          );
          const saved = store.addJob(
            { ...job, printerId: printer?.id ?? null },
            'bambu_cloud',
            job.externalId,
            job.externalDeviceId,
            job.thumbnail,
            job.externalDeviceModel ?? null,
          );
          saved.created ? created++ : duplicates++;
          if (printer)
            db.run(
              'UPDATE printer SET last_sync_at=? WHERE id=?',
              new Date().toISOString(),
              printer.id,
            );
        }
        const cursor = result.nextOffset;
        db.run(
          "UPDATE sync_state SET cursor=? WHERE id='bambu_cloud'",
          cursor === null ? null : String(cursor),
        );
        if (cursor === null) break;
        offset = cursor;
      }
      const partial = !!store.syncState().cursor || warnings.length > 0;
      db.run(
        "UPDATE sync_state SET status=?,last_success_at=?,error=? WHERE id='bambu_cloud'",
        partial ? 'partial' : 'success',
        new Date().toISOString(),
        warnings.length ? warnings.join('；') : null,
      );
      return {
        created,
        duplicates,
        archived,
        archiveDuplicates,
        archiveUpgraded,
        warnings,
        state: syncState(),
      };
    } catch (e) {
      const message = (e as Error).message;
      const safe = message.includes('认证')
        ? '认证失效，请重新登录拓竹账号或更新令牌'
        : message.includes('HTTP')
          ? message
          : '云端请求失败或响应格式不兼容，请检查网络与授权';
      db.run(
        "UPDATE sync_state SET status=?,error=? WHERE id='bambu_cloud'",
        message.includes('认证')
          ? 'auth_expired'
          : created || archived || store.syncState().cursor
            ? 'partial'
            : 'failed',
        safe,
      );
      throw new DomainError(safe, 502);
    } finally {
      syncing = false;
    }
  });
  app.post('/api/sync/spools', async () => {
    const state = syncState();
    if (!state.enabled || !state.configured)
      throw new DomainError('拓竹云端尚未启用；CSV 与手动录入仍可正常使用。', 409);
    if (syncing) throw new DomainError('已有同步正在进行', 409);
    syncing = true;
    try {
      const result = await adapter.filament();
      return store.syncCloudSpools(result.spools, result.warnings);
    } catch (e) {
      const message = (e as Error).message;
      throw new DomainError(
        message.includes('认证')
          ? '认证失效，请重新登录拓竹账号或更新令牌；未更改任何库存'
          : message.includes('HTTP')
            ? message
            : '云端请求失败或响应格式不兼容，未更改任何库存',
        502,
      );
    } finally {
      syncing = false;
    }
  });
  app.get('/api/export/spools.csv', async (req, reply) => {
    const rows = store.spools().map((s) => ({
      spoolId: s.id,
      brand: s.product.brand,
      productName: s.product.name,
      material: s.product.material,
      subtype: s.product.subtype,
      colorName: s.product.colorName,
      colorHex: s.product.colorHex,
      colorCode: s.product.colorCode,
      netG: s.product.netMg / 1000,
      remainingG: s.remainingMg / 1000,
      emptyG: s.emptyMg === null ? '' : s.emptyMg / 1000,
      price: s.priceCents === null ? '' : s.priceCents / 100,
      purchasedAt: s.purchasedAt ?? '',
      openedAt: s.openedAt ?? '',
      location: s.location,
      status: s.status,
      notes: s.notes,
    }));
    const columns = [
      'spoolId',
      'brand',
      'productName',
      'material',
      'subtype',
      'colorName',
      'colorHex',
      'colorCode',
      'netG',
      'remainingG',
      'emptyG',
      'price',
      'purchasedAt',
      'openedAt',
      'location',
      'status',
      'notes',
    ];
    const safe = rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => [
          k,
          typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v,
        ]),
      ),
    );
    return reply
      .type('text/csv; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="spoolnest-spools.csv"')
      .send('\uFEFF' + stringify(safe, { header: true, columns }));
  });
  app.post('/api/import/csv', async (req) => {
    const file = await req.file();
    if (!file) throw new DomainError('请选择 CSV 文件');
    const content = await file.toBuffer();
    if (content.length > 2 * 1024 * 1024) throw new DomainError('CSV 超过 2MB');
    let rows: any[];
    try {
      rows = parse(content, {
        columns: true,
        bom: true,
        skip_empty_lines: true,
        max_record_size: 10000,
      });
    } catch {
      throw new DomainError('CSV 格式不正确');
    }
    if (rows.some((r) => r.spoolId))
      throw new DomainError(
        '检测到已有料卷 ID。CSV 仅新增；为避免重复库存，请先移除 spoolId 列并确认这是新料卷。数据库恢复请使用备份恢复命令。',
      );
    const numeric = (s: any) => (s === '' || s === undefined ? null : Number(s));
    const inputs = rows.map((r) => ({
      product: {
        brand: r.brand,
        name: r.productName,
        material: r.material,
        subtype: r.subtype || '',
        colorName: r.colorName || '',
        colorHex: r.colorHex,
        colorCode: r.colorCode || '',
        netMg: Math.round(Number(r.netG) * 1000),
      },
      remainingMg: Math.round(Number(r.remainingG) * 1000),
      emptyMg: numeric(r.emptyG) === null ? null : Math.round(Number(r.emptyG) * 1000),
      priceCents: numeric(r.price) === null ? null : Math.round(Number(r.price) * 100),
      purchasedAt: r.purchasedAt || null,
      openedAt: r.openedAt || null,
      location: r.location || '',
      status: r.status || 'opened',
      notes: r.notes || '',
    }));
    return { created: store.importSpools(inputs).length };
  });
  const recovery = options.recovery;
  if (recovery) {
    let preview: { ticket: string; digest: string; fingerprint: string; expires: number } | null =
      null;
    async function uploaded(req: import('fastify').FastifyRequest) {
      const part = await req.file({ limits: { fileSize: 16 * 1024 * 1024, files: 1 } });
      if (!part) throw new DomainError('请选择云端 SQL 备份文件');
      return (await part.toBuffer()).toString('utf8');
    }
    app.post('/api/backup/verify', async (req) => {
      const source = await uploaded(req);
      let verified;
      try {
        verified = await recovery.verify(source);
      } catch {
        throw new DomainError('验证失败。请检查备份是否完整，且由兼容版本的 SpoolNest 云端导出。');
      }
      const ticket = randomUUID();
      preview = {
        ticket,
        digest: createHash('sha256').update(source).digest('hex'),
        fingerprint: recovery.fingerprint(),
        expires: Date.now() + 15 * 60 * 1000,
      };
      return {
        ticket,
        capturedAt: verified.capturedAt,
        current: recovery.counts(),
        incoming: verified.counts,
      };
    });
    app.post('/api/backup/restore', async (req) => {
      const source = await uploaded(req);
      if (syncing) throw new DomainError('正在同步，请稍后重新验证', 409);
      if (
        !preview ||
        preview.ticket !== req.headers['x-restore-ticket'] ||
        preview.expires < Date.now() ||
        preview.digest !== createHash('sha256').update(source).digest('hex')
      )
        throw new DomainError('文件或验证凭据已变更，请重新验证', 409);
      const result = recovery.restore(source, preview.fingerprint);
      preview = null;
      return result;
    });
    app.get('/api/backup/previous', async (req, reply) =>
      reply
        .type('application/sql')
        .header('Content-Disposition', 'attachment; filename="spoolnest-before-restore.sql"')
        .send(recovery.previousBackup()),
    );
  }
  app.get('/api/backup', async (req, reply) =>
    reply
      .type(backupFormat === 'sql' ? 'application/sql' : 'application/octet-stream')
      .header(
        'Content-Disposition',
        `attachment; filename="spoolnest-${new Date().toISOString().slice(0, 10)}.${backupFormat}"`,
      )
      .send(await backupDatabase()),
  );
  if (options.serveStatic !== false && existsSync(resolve('dist/web/index.html'))) {
    app.register(staticFiles, { root: resolve('dist/web') });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api/')
        ? reply.code(404).send({ message: '接口不存在' })
        : reply.sendFile('index.html'),
    );
  }
  return { app, db, store };
}
