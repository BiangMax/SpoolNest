import type { z } from 'zod';
import { jobSchema } from '../../shared/src';
import type { CloudFilament } from './bambu-cloud';
export type ImportedJob = z.infer<typeof jobSchema> & {
  externalId: string;
  externalDeviceId: string;
  externalDeviceModel?: string | null;
  thumbnail: string | null;
};
export type CloudArchiveMaterial = {
  material: string | null;
  colorHex: string | null;
  suggestedMg: number | null;
  sourceSlot: string | null;
};
export type CloudArchiveRecord = {
  recordKey: string;
  externalId: string | null;
  externalDeviceId: string;
  deviceModel: string | null;
  deviceName: string | null;
  taskName: string;
  printStatus: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationSeconds: number | null;
  totalMg: number | null;
  materials: CloudArchiveMaterial[];
  thumbnail: string | null;
  raw: unknown;
};
export interface PrinterAdapter {
  readonly source: string;
  testConnection(): Promise<{ devices: unknown[] }>;
  history(offset: number): Promise<{
    jobs: ImportedJob[];
    records?: CloudArchiveRecord[];
    nextOffset: number | null;
    warnings: string[];
  }>;
  filament(): Promise<{ spools: CloudFilament[]; warnings: string[] }>;
  disconnect(): void;
}
export {
  BambuCloudAdapter,
  parseCloudTask,
  parseCloudFilament,
  normalizeBambuModel,
} from './bambu-cloud';
export type { CloudFilament, CloudDevice } from './bambu-cloud';
export { buildCloudArchiveRecord } from './bambu-cloud';
export {
  BambuLoginError,
  normalizeChinaPhone,
  maskChinaPhone,
  sendBambuSmsCode,
  loginBambuWithSmsCode,
} from './bambu-login';
export { parse3mf } from './three-mf';
