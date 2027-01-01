import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { DurableDatabase } from '../apps/cloudflare/storage';
import { Store } from '../apps/server/src/service';
import type { SqlValue } from '../apps/server/src/storage';

afterEach(() => vi.unstubAllGlobals());

it('exports a portable SQLite backup from the Durable Object storage adapter', () => {
  const source = new DatabaseSync(':memory:');
  source.exec('PRAGMA foreign_keys=ON');
  const db = new DurableDatabase(
    {
      sql: {
        exec(sql, ...args) {
          if (/^SELECT\b/i.test(sql.trim())) {
            return {
              toArray: () => source.prepare(sql).all(...args) as Record<string, SqlValue>[],
            };
          }
          if (args.length) source.prepare(sql).run(...args);
          else source.exec(sql);
          return { toArray: () => [] };
        },
      },
      transactionSync(fn) {
        source.exec('BEGIN');
        try {
          const result = fn();
          source.exec('COMMIT');
          return result;
        } catch (error) {
          source.exec('ROLLBACK');
          throw error;
        }
      },
    },
    (name) => readFileSync(new URL(`../apps/server/migrations/${name}`, import.meta.url), 'utf8'),
  );
  try {
    new Store(db).addSpools({
      product: {
        brand: "Test's",
        name: 'PLA',
        material: 'PLA',
        colorHex: '#ffffff',
        netMg: 1000000,
      },
      remainingMg: 800000,
    });
    expect(db.one('SELECT remaining_mg FROM spool')).toEqual({ remaining_mg: 800000 });
    expect(db.one('SELECT COUNT(*) AS n FROM inventory_transaction')).toEqual({ n: 1 });
    // 存储边界契约：字符串绑定值中的 NUL 会被剥除（node:sqlite / DO SQL 读取 TEXT
    // 时都会在第一个 NUL 处截断），确保备份 SQL 文本可移植、各平台行为一致。
    const notes = '备注\0打印';
    const stored = '备注打印';
    db.run('UPDATE spool SET notes=?', notes);
    expect(db.one('SELECT hex(notes) AS notes FROM spool')).toEqual({
      notes: Buffer.from(stored).toString('hex').toUpperCase(),
    });
    const snapshot = db.backup().toString();
    const before = db.fingerprint();
    expect(db.verify(snapshot).counts).toEqual({ spools: 1, jobs: 0, transactions: 1 });
    expect(() => db.verify(snapshot.replace('COMMIT;', ''))).toThrow();
    expect(db.fingerprint()).toBe(before);
    db.run('UPDATE spool SET notes=?', 'updated');
    expect(() => db.restore(snapshot, before)).toThrow('重新验证');
    expect(db.hasPreviousBackup()).toBe(false);
    const updated = db.fingerprint();
    expect(() => db.restore(snapshot.replace('COMMIT;', ''), updated)).toThrow();
    expect(db.fingerprint()).toBe(updated);
    expect(db.hasPreviousBackup()).toBe(false);
    db.restore(snapshot, updated);
    expect(db.previousBackup().toString()).toContain("'updated'");
    expect(db.fingerprint()).toBe(before);
    expect(() => db.run('DELETE FROM inventory_transaction')).toThrow('append-only');
    const restored = new DatabaseSync(':memory:');
    try {
      restored.exec(db.backup().toString());
      expect(restored.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
      expect(restored.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      expect(restored.prepare('SELECT brand FROM filament_product').get()).toEqual({
        brand: "Test's",
      });
      expect(restored.prepare('SELECT hex(notes) AS notes, remaining_mg FROM spool').get()).toEqual(
        {
          notes: Buffer.from(stored).toString('hex').toUpperCase(),
          remaining_mg: 800000,
        },
      );
      expect(restored.prepare('SELECT COUNT(*) AS n FROM inventory_transaction').get()).toEqual({
        n: 1,
      });
    } finally {
      restored.close();
    }
  } finally {
    source.close();
  }
});
