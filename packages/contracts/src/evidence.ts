import type { Protocol } from './protocol.js';

export interface EvidenceRef {
  run_id: string;
  kind: 'metrics' | 'execution' | 'logs' | 'source';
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
 * Extension point for Phase 2 immutable checkpoint references.
 */
export interface CheckpointRef {
  run_id: string;
  step: number;
  path: string;
  sha256: string;
}

export const artifactLimits = {
  files: 32,
  fileBytes: 64 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024,
};

export interface CapturedFile {
  path: string;
  role: 'specification' | 'log' | 'source' | 'output' | 'metrics' | 'environment';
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
