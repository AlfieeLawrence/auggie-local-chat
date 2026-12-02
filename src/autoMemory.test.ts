import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AutoMemory, STATE_MD_MAX_ENTRIES } from './autoMemory';

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'auggie-auto-memory-'));
}

async function main(): Promise<void> {
  // T6.1 — CSV header & escaping
  {
    const root = tempRoot();
    const memory = new AutoMemory(root, '/workspace/demo');
    await memory.appendEvent({
      sessionId: 's1',
      turnId: 't1',
      eventType: 'route',
      appMode: 'interactive',
      autoMode: 'auto',
      fromModel: '',
      toModel: 'grok-4.7',
      effort: 'low',
      reason: 'Said "hello, world"\nand more',
      creditDelta: null,
      status: 'pass',
    });
    const csv = fs.readFileSync(memory.eventsPath, 'utf8');
    assert.ok(
      csv.startsWith(
        'timestamp,session_id,turn_id,event_type,app_mode,auto_mode,from_model,to_model,effort,reason,credit_delta,status\n',
      ),
    );
    assert.ok(csv.includes('""hello, world""'));
    assert.ok(csv.includes('\nand more"'));
    console.log('T6.1 CSV Header & Escaping: PASS');
  }

  // T6.2 — Interrupt status cancelled
  {
    const root = tempRoot();
    const memory = new AutoMemory(root, '/workspace/demo');
    await memory.appendEvent({
      sessionId: 's1',
      turnId: 't-cancel',
      eventType: 'route',
      appMode: 'interactive',
      autoMode: 'auto',
      fromModel: '',
      toModel: 'grok-4.7',
      effort: 'medium',
      reason: 'user interrupt',
      creditDelta: null,
      status: 'cancelled',
    });
    const row = fs
      .readFileSync(memory.eventsPath, 'utf8')
      .trim()
      .split(/\r?\n/)
      .find((line) => line.includes('t-cancel'));
    assert.ok(row);
    assert.match(row!, /,cancelled$/);
    assert.doesNotMatch(row!, /,fail$/);
    console.log('T6.2 Interrupt Cancelled: PASS');
  }

  // T6.3 — Real credit deltas only
  {
    const root = tempRoot();
    const memory = new AutoMemory(root, '/workspace/demo');
    await memory.appendEvent({
      sessionId: 's1',
      turnId: 't-credit',
      eventType: 'route',
      appMode: 'interactive',
      autoMode: 'auto',
      fromModel: '',
      toModel: 'grok-4.7',
      effort: 'low',
      reason: 'no credits yet',
      creditDelta: null,
      status: 'pass',
    });
    const row = fs.readFileSync(memory.eventsPath, 'utf8').trim().split(/\r?\n/)[1];
    assert.ok(!/usd|quota|\$/i.test(row));
    assert.match(row, /,,pass$/);
    console.log('T6.3 Credit Deltas: PASS');
  }

  // T6.4 — state.md cap & format
  {
    const root = tempRoot();
    const memory = new AutoMemory(root, '/workspace/demo');
    await memory.updateState({
      turnId: 't-state',
      filesTouched: ['a.ts', 'b.ts'],
      whatChanged: 'Renamed helper',
      why: 'Clearer API',
      openEdgeCases: 'Watch callers',
    });
    const state = memory.readState();
    const bullets = state.split('\n').filter((line) => line.startsWith('- '));
    assert.ok(bullets.length <= 5);
    assert.match(state, /^## /m);
    assert.ok(memory.stateSnippet().includes('Renamed helper'));
    console.log('T6.4 state.md Cap: PASS');
  }

  // T6.5 — Concurrent write queue
  {
    const root = tempRoot();
    const memory = new AutoMemory(root, '/workspace/concurrent');
    await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        Promise.all([
          memory.appendEvent({
            sessionId: 's1',
            turnId: `t-${index}`,
            eventType: 'subtask_route',
            appMode: 'interactive',
            autoMode: 'auto',
            fromModel: '',
            toModel: 'grok-4.7',
            effort: 'low',
            reason: `concurrent-${index}`,
            creditDelta: index,
            status: 'pass',
          }),
          memory.updateState({
            turnId: `t-${index}`,
            filesTouched: [`f${index}.ts`],
            whatChanged: `change ${index}`,
            why: `why ${index}`,
          }),
        ]),
      ),
    );
    // Drain the serialized queue.
    await memory.appendEvent({
      sessionId: 's1',
      turnId: 'flush',
      eventType: 'route',
      appMode: 'interactive',
      autoMode: 'auto',
      fromModel: '',
      toModel: 'grok-4.7',
      effort: 'low',
      reason: 'flush',
      creditDelta: null,
      status: 'pass',
    });
    const lines = fs.readFileSync(memory.eventsPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines[0].startsWith('timestamp,'), true);
    const concurrentRows = lines.slice(1).filter((line) => line.includes('concurrent-'));
    assert.equal(concurrentRows.length, 10);
    const state = memory.readState();
    assert.match(state, /## /);
    assert.match(state, /- Files touched:/);
    console.log('T6.5 Concurrent Writes: PASS');
  }

  // T6.6 — memoryEnabled false
  {
    const root = tempRoot();
    const memory = new AutoMemory(root, '/workspace/off', { enabled: false });
    await memory.appendEvent({
      sessionId: 's1',
      turnId: 't-off',
      eventType: 'route',
      appMode: 'interactive',
      autoMode: 'auto',
      fromModel: '',
      toModel: 'grok-4.7',
      effort: 'low',
      reason: 'should not write',
      creditDelta: 1,
      status: 'pass',
    });
    await memory.updateState({
      turnId: 't-off',
      filesTouched: ['x.ts'],
      whatChanged: 'nope',
      why: 'disabled',
    });
    assert.equal(fs.existsSync(memory.eventsPath), false);
    assert.equal(fs.existsSync(memory.statePath), false);
    console.log('T6.6 memoryEnabled false: PASS');
  }

  // T6.7 — No-workspace hash (Cosmos)
  {
    const root = tempRoot();
    const memory = new AutoMemory(root, undefined);
    await memory.appendEvent({
      sessionId: 'cosmos',
      turnId: 't1',
      eventType: 'route',
      appMode: 'interactive',
      autoMode: 'auto',
      fromModel: '',
      toModel: 'grok-4.7',
      effort: 'low',
      reason: 'cosmos',
      creditDelta: null,
      status: 'pass',
    });
    assert.ok(fs.existsSync(memory.eventsPath));
    assert.match(memory.directory.replace(/\\/g, '/'), /auto-memory\/[a-f0-9]{16}$/);
    console.log('T6.7 No-Workspace Hash: PASS');
  }

  // T6.8 — Rolling state.md window
  {
    const root = tempRoot();
    const memory = new AutoMemory(root, '/workspace/state-cap');
    for (let index = 0; index < 30; index++) {
      await memory.updateState({
        turnId: `t-${index}`,
        filesTouched: [`f${index}.ts`],
        whatChanged: `change ${index}`,
        why: `reason ${index}`,
      });
    }
    const state = memory.readState();
    const headings = state.split('\n').filter((line) => line.startsWith('## '));
    assert.ok(headings.length <= STATE_MD_MAX_ENTRIES);
    assert.ok(state.length <= 4_200);
    assert.match(state, /change 29/);
    assert.ok(!/change 0\b/.test(state));
    console.log('T6.8 Bounded state.md: PASS');
  }

  console.log('autoMemory.test.ts: all assertions passed');
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
