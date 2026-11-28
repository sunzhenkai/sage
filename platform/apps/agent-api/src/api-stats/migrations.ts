import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const API_STATS_MIGRATION_VERSION = '001_api_access_logs' as const;
export const API_STATS_MIGRATION_URL = new URL('../../migrations/001_api_access_logs.sql', import.meta.url);
export const API_STATS_MIGRATION_CHECKSUM = '50ebeb964e55f49cc16ecab38f69c257db3c9cb5d0083b33799cb981e3038da5' as const;

export async function loadApiStatsMigration(): Promise<{ readonly version: string; readonly sql: string; readonly checksumSha256: string }> {
  const sql = await readFile(API_STATS_MIGRATION_URL, 'utf8');
  const checksumSha256 = createHash('sha256').update(sql).digest('hex');
  if (checksumSha256 !== API_STATS_MIGRATION_CHECKSUM) {
    throw new Error(`Migration ${API_STATS_MIGRATION_VERSION} checksum mismatch`);
  }
  return { version: API_STATS_MIGRATION_VERSION, sql, checksumSha256 };
}
