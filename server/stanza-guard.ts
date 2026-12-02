/** Guards for WhatsApp stanzas that Baileys 6.7.x does not handle.

WhatsApp is rolling out delivery of contacts' statuses (stories) as a top-level
`<status>` stanza instead of `<message>`. Baileys registers no `CB:status`
handler, so the stanza is never acked. The server then:
  - holds back every newer inbound message on this device (the offline batch
    never completes, so Baileys never gets `ib,,offline` and never flushes its
    connect-time event buffer -> messages.upsert never fires), and
  - ~50 min later ends the stream with `Stream Errored (ack)` (code 500),
    redelivers the same status on reconnect, and the loop repeats.
See WhiskeySockets/Baileys#2858 and PR #2883 (same plain ack, no error code).
*/

type Logger = { info: (o: any, m?: string) => void; warn: (o: any, m?: string) => void };

type Node = { tag: string; attrs: Record<string, string>; content?: unknown };

type SockLike = {
  ws: { on: (event: string, cb: (node: Node) => void) => void };
  ev: { on: (event: string, cb: (u: any) => void) => void; flush: () => boolean | void };
  sendMessageAck: (node: Node, errorCode?: number) => Promise<void>;
};

export type StatusAckStats = { acked: number; failed: number; offline: number };

/** Ack every top-level <status> stanza (live and offline) with a plain ack. */
export function installStatusAck(sock: SockLike, logger: Logger): StatusAckStats {
  const stats: StatusAckStats = { acked: 0, failed: 0, offline: 0 };
  sock.ws.on('CB:status', (node: Node) => {
    const offline = Boolean(node?.attrs?.offline);
    sock
      .sendMessageAck(node)
      .then(() => {
        stats.acked++;
        if (offline) stats.offline++;
        if (stats.acked === 1 || stats.acked % 50 === 0) {
          logger.info({ acked: stats.acked, offline: stats.offline, type: node?.attrs?.type }, 'acked <status> stanza');
        }
      })
      .catch((e: any) => {
        stats.failed++;
        logger.warn({ err: e?.message, id: node?.attrs?.id }, 'status stanza ack failed');
      });
  });
  return stats;
}

/**
 * If WhatsApp never signals that the offline backlog is done, Baileys keeps buffering
 * messages.upsert forever. After `ms` without receivedPendingNotifications, flush anyway
 * so already-decrypted messages are still saved, and log loudly.
 */
export function installOfflineFlushWatchdog(
  sock: SockLike,
  logger: Logger,
  ms = Number(process.env.OFFLINE_FLUSH_WATCHDOG_MS ?? 120_000),
  timers: { set: typeof setTimeout; clear: typeof clearTimeout } = { set: setTimeout, clear: clearTimeout }
) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let done = false;
  sock.ev.on('connection.update', (u: any) => {
    if (u?.receivedPendingNotifications) {
      done = true;
      if (timer) timers.clear(timer);
      timer = null;
      logger.info({}, 'offline backlog received');
      return;
    }
    if (u?.connection === 'open' && !done && !timer && ms > 0) {
      timer = timers.set(() => {
        timer = null;
        if (done) return;
        logger.warn({ afterMs: ms }, 'offline backlog never completed; force-flushing buffered events');
        try {
          sock.ev.flush();
        } catch {
          /* ignore */
        }
      }, ms);
    }
    if (u?.connection === 'close' && timer) {
      timers.clear(timer);
      timer = null;
    }
  });
}
