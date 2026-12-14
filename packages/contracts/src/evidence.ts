import type { Protocol } from './protocol.js';
export { artifactLimits } from './protocol.js';

export interface EvidenceRef {
  run_id: string;
  kind: 'metrics' | 'execution' | 'logs' | 'source' | 'checkpoint';
  artifact: string;
  sha256: string;
  captured_at: string;
}

export interface Provenance {
  source_digest: string;
  files: string[];
  git_commit: string | null;
  git_dirty: boolean | null;
  platform: string;
  captured_at: string;
}

export interface DiffStats {
  lines_added: number;
  lines_removed: number;
  files_changed: number;
  patch_path?: string;
}

/**
 * First-class immutable checkpoint reference.
 */
export interface CheckpointRef {
  run_id: string;
  step: number;
  path: string;
  sha256: string;
}

export function validateCheckpointRef(value: unknown): CheckpointRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('checkpoint_ref must be an object');
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(['run_id', 'step', 'path', 'sha256']);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`Unknown checkpoint_ref field: ${key}`);
  }
  if (typeof obj.run_id !== 'string' || !obj.run_id.trim()) {
    throw new Error('checkpoint_ref.run_id must be a nonempty string');
  }
  if (typeof obj.step !== 'number' || !Number.isSafeInteger(obj.step) || obj.step < 0) {
    throw new Error('checkpoint_ref.step must be a nonnegative safe integer');
  }
  if (typeof obj.path !== 'string' || !obj.path.trim() || obj.path.includes('\0') || obj.path.startsWith('/') || obj.path.includes('\\')) {
    throw new Error('checkpoint_ref.path must be a canonical relative path');
  }
  if (obj.path.split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error('checkpoint_ref.path must not contain traversal segments');
  }
  if (typeof obj.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(obj.sha256)) {
    throw new Error('checkpoint_ref.sha256 must be a 64-character hex SHA-256 digest');
  }
  return {
    run_id: obj.run_id.trim(),
    step: obj.step,
    path: obj.path,
    sha256: obj.sha256.toLowerCase(),
  };
}

export interface CapturedFile {
  path: string;
  role: 'specification' | 'log' | 'source' | 'output' | 'metrics' | 'environment' | 'checkpoint';
  size_bytes: number;
  sha256: string;
  captured_path: string;
}

export interface ArtifactCapture {
  manifest: string;
  sha256: string;
  captured_at: string;
  status: 'complete' | 'error';
  errors: string[];
}

export interface CaptureManifest {
  schema_version: 1;
  run_id: string;
  captured_at: string;
  content_digest: string;
  command: string[];
  protocol: Protocol;
  source: Provenance | null;
  environment: Record<string, unknown>;
  files: CapturedFile[];
  errors: string[];
}
