import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isUsableWaVersion, resolveWaWebVersion } from './wa-version.ts';

const LIVE: [number, number, number] = [2, 3000, 1056633114];
const REPO: [number, number, number] = [2, 3000, 1043857760];

describe('isUsableWaVersion', () => {
  it('accepts a 2.3000.x triple', () => {
    assert.equal(isUsableWaVersion([2, 3000, 1056633114]), true);
  });

  it('rejects incomplete or non-WA triples', () => {
    assert.equal(isUsableWaVersion([2, 3000]), false);
    assert.equal(isUsableWaVersion([2, 2413, 1]), false);
    assert.equal(isUsableWaVersion('2.3000.1'), false);
    assert.equal(isUsableWaVersion(null), false);
  });
});

describe('resolveWaWebVersion', () => {
  it('prefers the live web.whatsapp.com revision over the Baileys repo JSON', async () => {
    const resolved = await resolveWaWebVersion({
      fetchLatestWaWebVersion: async () => ({ version: LIVE, isLatest: true }),
      fetchLatestBaileysVersion: async () => {
        throw new Error('repo fetch should not be called when live succeeds');
      },
    });
    assert.deepEqual(resolved, { version: LIVE, source: 'wa-web' });
  });

  it('falls back to the Baileys repo version when the live fetch errors (stale default)', async () => {
    const resolved = await resolveWaWebVersion({
      fetchLatestWaWebVersion: async () => ({ version: REPO, isLatest: false, error: new Error('timeout') }),
      fetchLatestBaileysVersion: async () => ({ version: REPO, isLatest: true }),
    });
    assert.equal(resolved.source, 'baileys-repo');
    assert.deepEqual(resolved.version, REPO);
    assert.ok(resolved.fallbackError);
  });

  it('falls back when live reports isLatest:true but returns an unusable version', async () => {
    const resolved = await resolveWaWebVersion({
      fetchLatestWaWebVersion: async () => ({ version: [2, 3000], isLatest: true }),
      fetchLatestBaileysVersion: async () => ({ version: REPO, isLatest: true }),
    });
    assert.deepEqual(resolved, { version: REPO, source: 'baileys-repo', fallbackError: undefined });
  });

  it('throws when neither fetcher returns a usable version', async () => {
    await assert.rejects(
      () =>
        resolveWaWebVersion({
          fetchLatestWaWebVersion: async () => ({ error: new Error('sw.js') }),
          fetchLatestBaileysVersion: async () => ({ error: new Error('repo'), isLatest: false }),
        }),
      /Could not resolve a WhatsApp Web version/
    );
  });
});
