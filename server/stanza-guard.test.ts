import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { EventEmitter } from 'node:events';
import { installMessageAck, installOfflineBatchPump, installOfflineFlushWatchdog, installStatusAck } from './stanza-guard.ts';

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

describe('installOfflineBatchPump', () => {
  it('asks for the next offline batch when offline frames go quiet, stops on ib offline', () => {
    const { sock, ws } = fakeSock();
    const sent: any[] = [];
    (sock as any).sendNode = async (n: any) => {
      sent.push(n);
    };
    let pending: (() => void) | null = null;
    const timers = { set: ((fn: () => void) => ((pending = fn), 1)) as any, clear: (() => (pending = null)) as any };
    installOfflineBatchPump(sock as any, quiet, { quietMs: 10 }, timers);
    ws.emit('frame', { tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: { count: '300' } }] });
    ws.emit('frame', { tag: 'message', attrs: { offline: '1' } });
    (pending as any)?.();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].content[0].tag, 'offline_batch');
    ws.emit('frame', { tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: '300' } }] });
    assert.equal(pending, null);
  });
});

describe('installMessageAck', () => {
  it('sends one plain ack (code 0, no content) per inbound message stanza after the delay', async () => {
    const { sock, ws, acks } = fakeSock();
    const pending: Array<() => void> = [];
    const stats = installMessageAck(sock as any, quiet, 10, { set: ((fn: () => void) => (pending.push(fn), 1)) as any });
    const frame = { tag: 'message', attrs: { id: 'M1', from: '123@g.us', participant: '9@lid', type: 'media' }, content: [{ tag: 'enc' }] };
    ws.emit('frame', frame);
    ws.emit('frame', frame);
    ws.emit('frame', { tag: 'receipt', attrs: { id: 'R1', from: 'x' } });
    assert.equal(pending.length, 1);
    pending.forEach((fn) => fn());
    await new Promise((r) => setImmediate(r));
    assert.equal(acks.length, 1);
    assert.equal(acks[0].code, 0);
    assert.equal(acks[0].node.attrs.id, 'M1');
    assert.equal(acks[0].node.content, undefined);
    assert.equal(stats.acked, 1);
  });

  it('skips acks once the connection closed', async () => {
    const { sock, ws, ev, acks } = fakeSock();
    const pending: Array<() => void> = [];
    installMessageAck(sock as any, quiet, 10, { set: ((fn: () => void) => (pending.push(fn), 1)) as any });
    ws.emit('frame', { tag: 'message', attrs: { id: 'M2', from: 'a@s.whatsapp.net' } });
    ev.emit('connection.update', { connection: 'close' });
    pending.forEach((fn) => fn());
    await new Promise((r) => setImmediate(r));
    assert.equal(acks.length, 0);
  });
});
