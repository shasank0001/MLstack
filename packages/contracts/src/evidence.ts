import type { Protocol } from './protocol.js';
export { artifactLimits, validateCheckpointRef, type CheckpointRef } from './protocol.js';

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
