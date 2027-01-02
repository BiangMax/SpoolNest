import { grams, spoolFieldLabels, spoolStatusLabels } from '../../../../packages/shared/src';
import { date } from './format';

const MG_FIELDS = new Set(['remainingMg', 'emptyMg', 'netMg']);
const PRICE_FIELDS = new Set(['priceCents']);
const DATE_FIELDS = new Set(['purchasedAt', 'openedAt']);

export function spoolFieldLabel(field: string) {
  if (field === '__restore') return '重建料卷';
  return spoolFieldLabels[field] || field;
}

export function formatSpoolFieldValue(field: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return '未设置';
  if (field === 'status') return spoolStatusLabels[String(value)] || String(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (MG_FIELDS.has(field)) return typeof value === 'number' ? `${grams(value)} g` : String(value);
  if (PRICE_FIELDS.has(field))
    return typeof value === 'number' ? `¥${(value / 100).toFixed(2)}` : String(value);
  if (DATE_FIELDS.has(field))
    return typeof value === 'string' ? (value.length <= 10 ? value : date(value)) : String(value);
  return String(value);
}
