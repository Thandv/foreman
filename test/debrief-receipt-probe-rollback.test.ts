import { scratchDir } from './env.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/queue.ts';
import { openLedgerForReceipt } from '../src/debrief.ts';

test('openLedgerForReceipt: a probe write that ends the transaction names its own cause, not the failed rollback', () => {
  const home = scratchDir('foreman-probe-rollback-');
  try {
    const file = path.join(home, 'foreman.db');
    new Store(file).close();
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TRIGGER t BEFORE INSERT ON receipts BEGIN SELECT RAISE(ROLLBACK, 'stand-in for disk full'); END;");
    raw.close();
    assert.throws(
      () => openLedgerForReceipt(file),
      (err: Error) => err.message.includes('stand-in for disk full') && !err.message.includes('no transaction is active'),
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
