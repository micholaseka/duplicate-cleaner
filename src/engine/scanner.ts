import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { extname, isAbsolute, normalize, resolve } from 'node:path';
import type { FileEntry, FileKind, ScanOptions, ScanProgress } from './types.ts';

export const IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'bmp',
  'gif',
  'tiff',
  'tif',
  'heic',
  'heif',
]);

const POSIX_FORBIDDEN_EXACT = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/proc',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
]);

const POSIX_FORBIDDEN_PREFIXES = [
  '/bin/',
  '/boot/',
  '/dev/',
  '/etc/',
  '/lib/',
  '/lib64/',
  '/proc/',
  '/sbin/',
  '/sys/',
  '/usr/',
];

const WINDOWS_FORBIDDEN_SEGMENTS = [
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'system volume information',
  '$recycle.bin',
];

export function isSystemDirectory(targetPath: string): boolean {
  const normalizedPosix = targetPath.replace(/\\/g, '/').replace(/\/+$/, '') || '/';

  if (POSIX_FORBIDDEN_EXACT.has(normalizedPosix)) {
    return true;
  }
  for (const prefix of POSIX_FORBIDDEN_PREFIXES) {
    if (normalizedPosix.startsWith(prefix)) {
      return true;
    }
  }

  // Check Windows paths regardless of host OS so tests cover both platforms.
  const winDriveRoot = /^[a-zA-Z]:\\?$/;
  if (winDriveRoot.test(targetPath.trim())) {
    return true;
  }

  const winMatch = /^([a-zA-Z]):[\\/](.+)$/.exec(targetPath.trim());
  if (winMatch && winMatch[2]) {
    const firstSegment = winMatch[2].split(/[\\/]/)[0]?.toLowerCase() ?? '';
    if (WINDOWS_FORBIDDEN_SEGMENTS.includes(firstSegment)) {
      return true;
    }
  }

  return false;
}

function normalizeForComparison(p: string): string {
  const resolved = normalize(resolve(p));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathExcluded(candidatePath: string, excludeFolders: string[]): boolean {
  if (excludeFolders.length === 0) return false;
  const candidate = normalizeForComparison(candidatePath);
  const sep = process.platform === 'win32' ? '\\' : '/';

  for (const rawExcluded of excludeFolders) {
    if (!rawExcluded.trim()) continue;
    const excluded = normalizeForComparison(rawExcluded);
    if (candidate === excluded) return true;
    const prefix = excluded.endsWith(sep) ? excluded : excluded + sep;
    if (candidate.startsWith(prefix)) return true;
  }
  return false;
}

export async function validateScanFolder(
  folderPath: string,
): Promise<{ ok: true; resolved: string } | { ok: false; reason: string }> {
  if (!folderPath || !folderPath.trim()) {
    return { ok: false, reason: 'Folder path is empty.' };
  }

  if (isSystemDirectory(folderPath)) {
    return { ok: false, reason: `System folder cannot be scanned: ${folderPath}` };
  }

  const resolved = isAbsolute(folderPath) ? normalize(folderPath) : resolve(folderPath);
  if (isSystemDirectory(resolved)) {
    return { ok: false, reason: `System folder cannot be scanned: ${resolved}` };
  }

  try {
    const stat = await lstat(resolved);
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: `Symlink folders are not allowed: ${resolved}` };
    }
    if (!stat.isDirectory()) {
      return { ok: false, reason: `Path is not a directory: ${resolved}` };
    }
    // Verify directory is readable by listing once
    await readdir(resolved);
    return { ok: true, resolved };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `Cannot access folder "${resolved}": ${message}` };
  }
}

export function createFileId(filePath: string): string {
  return createHash('sha256').update(filePath).digest('hex').slice(0, 16);
}

export function classifyFileKind(ext: string): FileKind {
  return IMAGE_EXTENSIONS.has(ext) ? 'image' : 'other';
}

export interface ScanError {
  path: string;
  message: string;
}

export interface ScanResult {
  entries: FileEntry[];
  errors: ScanError[];
  skippedHidden: number;
  skippedSymlinks: number;
  skippedEmpty: number;
  aborted: boolean;
}

export interface ScanHooks {
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
}

export async function scanFolders(
  options: Pick<ScanOptions, 'folders' | 'excludeFolders' | 'includeHidden'>,
  hooks: ScanHooks = {},
): Promise<ScanResult> {
  const { signal, onProgress } = hooks;
  const entries: FileEntry[] = [];
  const errors: ScanError[] = [];
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  const queue: string[] = [];

  let skippedHidden = 0;
  let skippedSymlinks = 0;
  let skippedEmpty = 0;

  for (const folder of options.folders) {
    if (signal?.aborted) {
      return { entries, errors, skippedHidden, skippedSymlinks, skippedEmpty, aborted: true };
    }
    const validation = await validateScanFolder(folder);
    if (!validation.ok) {
      errors.push({ path: folder, message: validation.reason });
      continue;
    }
    const normalizedDir = normalizeForComparison(validation.resolved);
    if (
      !seenDirs.has(normalizedDir) &&
      !isPathExcluded(validation.resolved, options.excludeFolders)
    ) {
      seenDirs.add(normalizedDir);
      queue.push(validation.resolved);
    }
  }

  let processed = 0;

  while (queue.length > 0) {
    if (signal?.aborted) {
      return { entries, errors, skippedHidden, skippedSymlinks, skippedEmpty, aborted: true };
    }

    const currentDir = queue.pop()!;
    let dirents;
    try {
      dirents = await readdir(currentDir, { withFileTypes: true });
    } catch (err) {
      errors.push({
        path: currentDir,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    for (const dirent of dirents) {
      if (signal?.aborted) {
        return { entries, errors, skippedHidden, skippedSymlinks, skippedEmpty, aborted: true };
      }

      if (dirent.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }

      if (!options.includeHidden && dirent.name.startsWith('.')) {
        skippedHidden++;
        continue;
      }

      const fullPath = resolve(currentDir, dirent.name);

      if (dirent.isDirectory()) {
        if (isSystemDirectory(fullPath) || isPathExcluded(fullPath, options.excludeFolders)) {
          continue;
        }
        const normalizedDir = normalizeForComparison(fullPath);
        if (!seenDirs.has(normalizedDir)) {
          seenDirs.add(normalizedDir);
          queue.push(fullPath);
        }
        continue;
      }

      if (!dirent.isFile()) {
        continue;
      }

      const normalizedFile = normalizeForComparison(fullPath);
      if (seenFiles.has(normalizedFile)) {
        continue;
      }
      seenFiles.add(normalizedFile);

      try {
        const stat = await lstat(fullPath);
        if (stat.isSymbolicLink()) {
          skippedSymlinks++;
          continue;
        }
        if (!stat.isFile()) {
          continue;
        }
        if (stat.size === 0) {
          skippedEmpty++;
          continue;
        }

        const ext = extname(dirent.name).replace(/^\./, '').toLowerCase();
        entries.push({
          id: createFileId(fullPath),
          path: fullPath,
          name: dirent.name,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          ext,
          kind: classifyFileKind(ext),
        });
      } catch (err) {
        errors.push({
          path: fullPath,
          message: err instanceof Error ? err.message : String(err),
        });
      }

      processed++;
      if (onProgress && processed % 100 === 0) {
        onProgress({ phase: 'scanning', processed, total: 0 });
      }
    }
  }

  onProgress?.({ phase: 'scanning', processed: entries.length, total: entries.length });

  return {
    entries,
    errors,
    skippedHidden,
    skippedSymlinks,
    skippedEmpty,
    aborted: false,
  };
}
