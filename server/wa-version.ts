/** Resolve a WhatsApp Web version that WhatsApp will actually accept.

`fetchLatestBaileysVersion()` reads Baileys' repo JSON and reports `isLatest: true`
even when that revision is weeks behind. WhatsApp then rejects the socket with
close 405 (client too old). `fetchLatestWaWebVersion()` reads the live
client_revision from web.whatsapp.com/sw.js.
*/
export type WaVersion = [number, number, number];

export type VersionFetchResult = {
  version?: number[];
  isLatest?: boolean;
  error?: unknown;
};

export type VersionSource = 'wa-web' | 'baileys-repo';

export type ResolvedWaVersion = {
  version: WaVersion;
  source: VersionSource;
  fallbackError?: unknown;
};

export function isUsableWaVersion(version: unknown): version is WaVersion {
  return (
    Array.isArray(version) &&
    version.length === 3 &&
    version.every((n) => Number.isInteger(n) && n >= 0) &&
    version[0] === 2 &&
    version[1] === 3000 &&
    Number(version[2]) > 0
  );
}

function fetchFailed(result: VersionFetchResult | undefined): boolean {
  return !result || Boolean(result.error) || result.isLatest === false || !isUsableWaVersion(result.version);
}

export async function resolveWaWebVersion(fetchers: {
  fetchLatestWaWebVersion: () => Promise<VersionFetchResult>;
  fetchLatestBaileysVersion: () => Promise<VersionFetchResult>;
}): Promise<ResolvedWaVersion> {
  const live = await fetchers.fetchLatestWaWebVersion();
  if (!fetchFailed(live) && isUsableWaVersion(live.version)) {
    return { version: live.version, source: 'wa-web' };
  }
  const repo = await fetchers.fetchLatestBaileysVersion();
  if (isUsableWaVersion(repo.version)) {
    return { version: repo.version, source: 'baileys-repo', fallbackError: live?.error };
  }
  throw new Error('Could not resolve a WhatsApp Web version');
}
