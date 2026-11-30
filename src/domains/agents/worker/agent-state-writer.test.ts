import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it } from 'node:test';
import { createJsonStore } from '../../../lib/json-store';
import type { Agent } from '../../../types';
import {
  appendLog,
  appendLogBlock,
  appendRawLog,
  EventWriter,
  updateAgentRecord,
} from './agent-state-writer';

function makeStore(status: Agent['status']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-state-writer-'));
  return createJsonStore<{ agents: Agent[] }>(
    path.join(dir, 'agents.json'),
    { agents: [{ agentId: 'agent1', status, turnCount: 0 } as Agent] },
    fs,
  );
}

describe('updateAgentRecord', () => {
  it('never moves a record out of cancelled, but applies the rest of the patch', () => {
    const store = makeStore('cancelled');
    updateAgentRecord(store, 'agent1', { status: 'repairing', turnCount: 2 });
    const agent = store.load().agents[0];
    assert.equal(agent.status, 'cancelled');
    assert.equal(agent.turnCount, 2);
  });

  it('applies status changes for a run that is not cancelled', () => {
    const store = makeStore('processing');
    updateAgentRecord(store, 'agent1', { status: 'verifying' });
    assert.equal(store.load().agents[0].status, 'verifying');
  });

  it('redacts secrets in the error field', () => {
    const store = makeStore('processing');
    updateAgentRecord(store, 'agent1', {
      error: `push failed: https://x-access-token:${TOKEN}@github.com/o/n.git`,
    });
    const error = store.load().agents[0].error ?? '';
    assert.ok(!error.includes(TOKEN));
    assert.match(error, /x-access-token:\*\*\*@/);
  });
});

const TOKEN = 'ghs_abcdefghijklmnopqrstuvwxyz0123';

describe('redact on write', () => {
  function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-state-redact-'));
  }

  it('EventWriter never writes a token to events.ndjson', () => {
    const dir = tempDir();
    try {
      const eventsPath = path.join(dir, 'events.ndjson');
      const writer = new EventWriter(eventsPath);
      const event = writer.write('tool.end', {
        output: `GH_TOKEN=${TOKEN}`,
        nested: { args: ['--token', TOKEN] },
      });
      const raw = fs.readFileSync(eventsPath, 'utf8');
      assert.ok(!raw.includes(TOKEN));
      assert.deepEqual(JSON.parse(raw).payload, {
        output: 'GH_TOKEN=***',
        nested: { args: ['--token', '***'] },
      });
      assert.ok(!JSON.stringify(event).includes(TOKEN));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appendLog, appendLogBlock and appendRawLog redact', () => {
    const dir = tempDir();
    try {
      const logPath = path.join(dir, 'worker.log');
      appendLog(logPath, `token ${TOKEN}`);
      appendLogBlock(logPath, 'output:', `line one\nBearer ${TOKEN}`);
      appendRawLog(logPath, Buffer.from(`serve> ${TOKEN}\n`, 'utf8'));
      const raw = fs.readFileSync(logPath, 'utf8');
      assert.ok(!raw.includes(TOKEN));
      assert.equal(raw.match(/\*\*\*/g)?.length, 3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
