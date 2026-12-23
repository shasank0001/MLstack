import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Control, formatting, bidirectional, and non-ASCII space characters disallowed in canonical paths. */
export const AMBIGUOUS_PATH_RE =
  /[\x00-\x1F\x7F\u00A0\u061C\u2000-\u200F\u202A-\u202F\u205F\u2066-\u2069\u3000\uFEFF]/;

/** Filenames and extensions that commonly hold secrets, credentials, or private keys. */
export const SECRET_FILE_RE =
  /(?:^\.env(?:\.|$)|^\.npmrc$|^\.netrc$|^\.pypirc$|^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$|\.(?:pem|key|p12|pfx|jks|keystore)$|(?:secret|credential|password|passwd|private[_-]?key|oauth[_-]?creds?|api[_-]?key))/i;

/** Protected repository and user-secret directory segments never allowed in specs or dataset reads. */
export const PROTECTED_PATH_SEGMENTS = new Set(['.mlstack', '.git', '.ssh', '.aws']);

export function isForbiddenSecretSegment(segment: string): boolean {
  if (!segment) return true;
  if (PROTECTED_PATH_SEGMENTS.has(segment)) return true;
  return SECRET_FILE_RE.test(segment);
}

export function assertNoSecretPathSegments(relativePath: string, label = 'Project'): void {
  const norm = relativePath.replace(/\\/g, '/');
  for (const part of norm.split('/')) {
    if (isForbiddenSecretSegment(part)) {
      throw new Error(`${label} path cannot reference protected or secret files: ${norm}`);
    }
  }
}

export interface SafeProjectPathOptions {
  label?: string;
  requireExisting?: boolean;
}

/**
 * Validate and resolve a project-relative path, rejecting traversal, symlinks,
 * ambiguous Unicode, `.mlstack`/`.git`/`.ssh`/`.aws`, and secret/credential filenames.
 */
export function assertSafeProjectPath(
  projectRoot: string,
  rawPath: string,
  options: SafeProjectPathOptions = {},
): { abs: string; rel: string } {
  const label = options.label ?? 'Project';
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new Error(`${label} path must be a canonical project-relative path`);
  }
  if (rawPath !== rawPath.trim() || AMBIGUOUS_PATH_RE.test(rawPath) || rawPath !== rawPath.normalize('NFC')) {
    throw new Error(`${label} path contains ambiguous Unicode or control characters`);
  }
  const trimmed = rawPath.trim();
  const rawSegments = trimmed.split('/');
  if (!trimmed || isAbsolute(trimmed) || rawSegments.some(p => !p || p === '.' || p === '..')) {
    throw new Error(`${label} path must be a canonical project-relative path outside .mlstack`);
  }
  const realRoot = realpathSync(projectRoot);
  const candidate = resolve(realRoot, trimmed);
  const rel = relative(realRoot, candidate);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
    throw new Error(`${label} path escapes project root`);
  }
  const normRel = rel.replace(/\\/g, '/');
  const segments = normRel.split('/');

  // Walk every segment via lstatSync first so symlink errors surface directly.
  let cur = realRoot;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]!);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`${label} path must not contain symlinks: ${normRel}`);
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new Error(`Invalid parent path component in ${label.toLowerCase()} path: ${normRel}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (options.requireExisting) throw error;
        break;
      }
      throw error;
    }
  }

  assertNoSecretPathSegments(normRel, label);

  if (options.requireExisting || existsSync(candidate)) {
    const realTarget = realpathSync(candidate);
    const realRel = relative(realRoot, realTarget);
    if (realRel.startsWith(`..${sep}`) || realRel === '..' || isAbsolute(realRel)) {
      throw new Error(`Canonical ${label.toLowerCase()} path escapes project root`);
    }
    return { abs: realTarget, rel: normRel };
  }

  // Resolve existing ancestor to guard against symlinked parent directories for non-existent outputs.
  let ancestor = candidate;
  while (!existsSync(ancestor)) ancestor = resolve(ancestor, '..');
  const actualAncestor = realpathSync(ancestor);
  const actualRel = relative(realRoot, actualAncestor);
  if (actualRel === '..' || actualRel.startsWith(`..${sep}`) || isAbsolute(actualRel)) {
    throw new Error(`Symlink escapes project root in ${label.toLowerCase()} path`);
  }
  return { abs: resolve(actualAncestor, relative(ancestor, candidate)), rel: normRel };
}
