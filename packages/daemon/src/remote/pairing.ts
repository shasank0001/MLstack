import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;

export interface IssuedPairingGrant {
  code: string;
  created_at: string;
  expires_at: string;
  ttl_seconds: number;
}

export interface RedeemPairingResult {
  ok: boolean;
  reason?: string;
}

function hashCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

/**
 * Single-use, 5-minute TTL mobile pairing grant store persisted in `workbench.sqlite`
 * (`remote_pairing_grants` table). Stores only SHA-256 hashes of pairing codes and enforces
 * atomic single-use redemption so replayed or expired QR links always fail closed.
 */
export class PairingGrantStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS remote_pairing_grants(
        code_hash TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        redeemed_at TEXT,
        created_by TEXT NOT NULL
      );
    `);
  }

  pruneExpired(nowMs = Date.now()): void {
    const cutoff = new Date(nowMs - 60_000).toISOString();
    this.db.prepare('DELETE FROM remote_pairing_grants WHERE expires_at < ? OR redeemed_at IS NOT NULL').run(cutoff);
  }

  createGrant(options: { createdBy: string; ttlMs?: number; nowMs?: number }): IssuedPairingGrant {
    const nowMs = options.nowMs ?? Date.now();
    const ttlMs = Math.max(10_000, Math.min(15 * 60 * 1000, Math.floor(options.ttlMs ?? DEFAULT_PAIRING_TTL_MS)));
    this.pruneExpired(nowMs);
    const code = randomBytes(24).toString('base64url');
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    this.db
      .prepare('INSERT INTO remote_pairing_grants(code_hash, created_at, expires_at, redeemed_at, created_by) VALUES(?, ?, ?, NULL, ?)')
      .run(hashCode(code), createdAt, expiresAt, options.createdBy);
    return {
      code,
      created_at: createdAt,
      expires_at: expiresAt,
      ttl_seconds: Math.round(ttlMs / 1000),
    };
  }

  redeemGrant(rawCode: string, nowMs = Date.now()): RedeemPairingResult {
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (!code || code.length < 16 || code.length > 128 || /\s/.test(code)) {
      return { ok: false, reason: 'Invalid pairing code format.' };
    }
    const nowIso = new Date(nowMs).toISOString();
    const res = this.db
      .prepare(
        `UPDATE remote_pairing_grants
         SET redeemed_at = ?
         WHERE code_hash = ? AND redeemed_at IS NULL AND expires_at > ?`,
      )
      .run(nowIso, hashCode(code), nowIso);
    if (res.changes !== 1) {
      return { ok: false, reason: 'Pairing code is invalid, already used, or expired. Generate a new QR code on Desktop.' };
    }
    return { ok: true };
  }

  revokeAllPending(): number {
    const res = this.db.prepare('DELETE FROM remote_pairing_grants WHERE redeemed_at IS NULL').run();
    return Number(res.changes ?? 0);
  }

  pendingCount(nowMs = Date.now()): number {
    const nowIso = new Date(nowMs).toISOString();
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM remote_pairing_grants WHERE redeemed_at IS NULL AND expires_at > ?')
      .get(nowIso) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  }
}
