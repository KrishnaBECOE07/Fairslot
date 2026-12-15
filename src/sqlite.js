import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tenants } from './scenario.js';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const operations = readFileSync(new URL('./migrations/002-operations.sqlite.sql', import.meta.url), 'utf8');
const metrics = readFileSync(new URL('./migrations/003-metrics.sql', import.meta.url), 'utf8');
const profiles = readFileSync(new URL('./migrations/004-cost-profiles.sql', import.meta.url), 'utf8');

export class SQLite {
  constructor(filename, clock) {
    this.db = new DatabaseSync(filename, { timeout: 2_000 });
    this.statements = new Map();
    this.now = clock;
    this.tenantOrder = 'rowid';
    this.pending = Promise.resolve();
    try {
      // The jobs table is rebuilt in v2 while job_events keeps its existing foreign key.
      this.db.exec('PRAGMA foreign_keys = OFF');
      this.db.exec('BEGIN IMMEDIATE');
      const { user_version: version } = this.one('PRAGMA user_version');
      if (version > 4) throw new Error('The FairSlot database was migrated by a newer coordinator.');
      this.db.exec(schema);
      if (!this.all('PRAGMA table_info(workers)').some(({ name }) => name === 'slots')) {
        this.db.exec('ALTER TABLE workers ADD COLUMN slots INTEGER CHECK (slots BETWEEN 1 AND 64)');
      }
      if (version < 2) {
        this.db.exec(operations);
        this.db.exec(schema);
        if (this.one('PRAGMA foreign_key_check')) throw new Error('The SQLite migration found broken references.');
      }
      if (version < 3) {
        this.db.exec(metrics);
      }
      if (version < 4) {
        this.db.exec(profiles);
        this.db.exec('PRAGMA user_version = 4');
      }
      for (const { id, name, weight, max_running } of tenants) {
        this.run('INSERT OR IGNORE INTO tenants (id, name, weight, max_running) VALUES (?, ?, ?, ?)',
          id, name, weight, max_running);
      }
      this.db.exec('COMMIT');
      this.db.exec('PRAGMA foreign_keys = ON');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  statement(sql) {
    if (!this.statements.has(sql)) this.statements.set(sql, this.db.prepare(sql));
    return this.statements.get(sql);
  }

  one(sql, ...params) { return this.statement(sql).get(...params); }
  all(sql, ...params) { return this.statement(sql).all(...params); }
  run(sql, ...params) { return this.statement(sql).run(...params).changes; }

  transaction(work, { readOnly = false } = {}) {
    // Awaited ledger operations must hold exclusive use of this connection until commit.
    const result = this.pending.then(async () => {
      this.db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
      try {
        const value = await work(this);
        this.db.exec('COMMIT');
        return value;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    });
    this.pending = result.catch(() => {});
    return result;
  }

  async close() {
    await this.pending;
    this.db.close();
  }
}
