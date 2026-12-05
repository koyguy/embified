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

/** Lightweight inbound frame stats (tag/class/offline only; never content) for diagnosing stalls. */
export function installFrameStats(sock: SockLike & { ws: { on: (e: string, cb: (n: any) => void) => void } }, logger: Logger, everyMs = 60_000) {
  if (process.env.FRAME_STATS === '0') return;
  let counts: Record<string, number> = {};
  let ticks = 0;
  sock.ws.on('frame', (f: any) => {
    if (!f || typeof f !== 'object' || !f.tag) return;
    let key = String(f.tag);
    if (f.tag === 'ib' && Array.isArray(f.content)) key += ':' + f.content.map((c: any) => c?.tag).join('+');
    if (f.tag === 'ack' || f.tag === 'notification' || f.tag === 'receipt') key += ':' + (f.attrs?.class || f.attrs?.type || '');
    if (f.attrs?.offline) key += ':offline';
    counts[key] = (counts[key] || 0) + 1;
    if (f.tag === 'stream:error') {
      const kids = Array.isArray(f.content) ? f.content.map((c: any) => ({ tag: c?.tag, class: c?.attrs?.class, type: c?.attrs?.type, offline: c?.attrs?.offline })) : undefined;
      logger.warn({ streamError: kids }, 'stream error detail');
    }
    if (f.tag === 'ib') logger.info({ ib: key, attrs: Array.isArray(f.content) ? f.content.map((c: any) => c?.attrs) : undefined }, 'ib frame');
  });
  const t = setInterval(() => {
    ticks++;
    if (Object.keys(counts).length) logger.info({ frames: counts }, 'inbound frame stats');
    counts = {};
    if (ticks > 30) clearInterval(t);
  }, everyMs);
  sock.ev.on('connection.update', (u: any) => {
    if (u?.connection === 'close') clearInterval(t);
  });
}

/**
 * WhatsApp delivers a large offline backlog in batches: after `<ib><offline_preview count=N/>`
 * the client asks for `<offline_batch count=100/>`, and must ask again for each next batch.
 * Baileys 6.7.x asks only once, so with a backlog > ~100 nodes delivery stops after the first
 * batch, `ib,,offline` never arrives and the rest (incl. new live messages) stays held back.
 * This pump asks for the next batch whenever offline frames go quiet before the backlog is done.
 */
export function installOfflineBatchPump(
  sock: SockLike & { sendNode: (n: any) => Promise<void> },
  logger: Logger,
  opts: { quietMs?: number; batch?: number; maxRequests?: number } = {},
  timers: { set: typeof setTimeout; clear: typeof clearTimeout } = { set: setTimeout, clear: clearTimeout }
) {
  const quietMs = opts.quietMs ?? Number(process.env.OFFLINE_BATCH_QUIET_MS ?? 3000);
  const batch = opts.batch ?? 100;
  const maxRequests = opts.maxRequests ?? 500;
  let active = false;
  let requests = 0;
  let received = 0;
  let expected = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    active = false;
    if (timer) timers.clear(timer);
    timer = null;
  };
  const arm = () => {
    if (!active) return;
    if (timer) timers.clear(timer);
    timer = timers.set(() => {
      timer = null;
      if (!active) return;
      if (requests >= maxRequests) {
        logger.warn({ requests, received, expected }, 'offline batch pump gave up');
        return stop();
      }
      requests++;
      if (requests === 1 || requests % 5 === 0) logger.info({ requests, received, expected }, 'requesting next offline batch');
      sock
        .sendNode({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: String(batch) } }] })
        .catch((e: any) => logger.warn({ err: e?.message }, 'offline batch request failed'));
      arm();
    }, quietMs);
  };

  sock.ws.on('frame', (f: any) => {
    if (!f || typeof f !== 'object') return;
    if (f.tag === 'ib' && Array.isArray(f.content)) {
      const tags = f.content.map((c: any) => c?.tag);
      if (tags.includes('offline_preview')) {
        const prev = f.content.find((c: any) => c?.tag === 'offline_preview');
        expected = Number(prev?.attrs?.count || 0);
        received = 0;
        requests = 0;
        active = true;
        arm();
      }
      if (tags.includes('offline')) {
        if (active) logger.info({ requests, received, expected }, 'offline backlog drained');
        stop();
      }
      return;
    }
    if (active && f.attrs?.offline) {
      received++;
      arm();
    }
  });
  sock.ev.on('connection.update', (u: any) => {
    if (u?.connection === 'close') stop();
  });
}

/**
 * Baileys 6.7.24 answers an inbound <message> only with a <receipt>, and sends nothing at all when
 * a message fails to decrypt and its retry budget is used up (sendRetryRequest returns early), when
 * an undecryptable message carries <unavailable>, or when handling throws. WhatsApp then waits for
 * an `<ack class="message">` and ~50 min later ends the stream: `Stream Errored (ack)` with
 * `{tag:"ack",class:"message",type:"media"|"text"}`. whatsmeow acks every message node after
 * handling it; we do the same: a plain ack (no error, no type, via sendMessageAck(node, 0)) for each
 * inbound message stanza, `delayMs` after it arrives so Baileys has decrypted it first. An extra ack
 * for a message that already got a receipt is harmless; nothing is dropped or NACKed.
 */
export function installMessageAck(
  sock: SockLike & { ws: SockLike['ws'] & { isOpen?: boolean } },
  logger: Logger,
  delayMs = Number(process.env.MESSAGE_ACK_DELAY_MS ?? 15_000),
  timers: { set: typeof setTimeout } = { set: setTimeout }
) {
  const stats = { acked: 0, failed: 0 };
  if (process.env.MESSAGE_ACK === '0') return stats;
  const seen = new Set<string>();
  let closed = false;
  sock.ev.on('connection.update', (u: any) => {
    if (u?.connection === 'close') closed = true;
  });
  sock.ws.on('frame', (f: any) => {
    if (!f || f.tag !== 'message' || !f.attrs?.id || !f.attrs?.from) return;
    const key = `${f.attrs.from}|${f.attrs.participant || ''}|${f.attrs.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > 5000) seen.delete(seen.values().next().value as string);
    const node: Node = { tag: 'message', attrs: { ...f.attrs }, content: undefined };
    timers.set(() => {
      if (closed || sock.ws.isOpen === false) return;
      sock
        .sendMessageAck(node, 0)
        .then(() => {
          stats.acked++;
          if (stats.acked === 1 || stats.acked % 100 === 0) logger.info({ acked: stats.acked }, 'acked <message> stanzas');
        })
        .catch((e: any) => {
          stats.failed++;
          logger.warn({ err: e?.message }, 'message stanza ack failed');
        });
    }, delayMs);
  });
  return stats;
}
