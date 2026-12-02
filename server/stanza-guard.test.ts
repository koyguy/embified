import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import { installOfflineFlushWatchdog, installStatusAck } from './stanza-guard.ts';

const quiet = { info() {}, warn() {} };

function fakeSock() {
  const ws = new EventEmitter();
  const ev = new EventEmitter() as EventEmitter & { flush: () => boolean; flushed: number };
  ev.flushed = 0;
  ev.flush = () => {
    ev.flushed++;
    return true;
  };
  const acks: any[] = [];
  const sock = {
    ws,
    ev,
    sendMessageAck: async (node: any, code?: number) => {
      acks.push({ node, code });
    },
  };
  return { sock, ws, ev, acks };
}

describe('installStatusAck', () => {
  it('acks live and offline <status> stanzas without an error code', async () => {
    const { sock, ws, acks } = fakeSock();
    const stats = installStatusAck(sock as any, quiet);
    ws.emit('CB:status', { tag: 'status', attrs: { id: 'A1', from: 'x@s.whatsapp.net', type: 'media' } });
    ws.emit('CB:status', { tag: 'status', attrs: { id: 'A2', from: 'y@s.whatsapp.net', type: 'text', offline: '1' } });
    await new Promise((r) => setImmediate(r));
    assert.equal(acks.length, 2);
    assert.equal(acks[0].node.attrs.id, 'A1');
    assert.equal(acks[0].code, undefined);
    assert.deepEqual(stats, { acked: 2, failed: 0, offline: 1 });
  });
});

describe('installOfflineFlushWatchdog', () => {
  function fakeTimers() {
    const pending: Array<() => void> = [];
    return {
      pending,
      set: ((fn: () => void) => {
        pending.push(fn);
        return pending.length as any;
      }) as any,
      clear: ((id: number) => {
        pending[id - 1] = () => {};
      }) as any,
    };
  }

  it('force-flushes when the offline backlog never completes', () => {
    const { sock, ev } = fakeSock();
    const t = fakeTimers();
    installOfflineFlushWatchdog(sock as any, quiet, 1000, t);
    ev.emit('connection.update', { connection: 'open' });
    t.pending.forEach((fn) => fn());
    assert.equal(ev.flushed, 1);
  });

  it('does nothing when the backlog completes', () => {
    const { sock, ev } = fakeSock();
    const t = fakeTimers();
    installOfflineFlushWatchdog(sock as any, quiet, 1000, t);
    ev.emit('connection.update', { connection: 'open' });
    ev.emit('connection.update', { receivedPendingNotifications: true });
    t.pending.forEach((fn) => fn());
    assert.equal(ev.flushed, 0);
  });
});
