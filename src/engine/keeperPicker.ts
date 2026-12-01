import type { FileEntry } from './types.ts';

/**
 * Deterministic comparator for selecting which file to keep in a duplicate group.
 * Priority (PRD 7.8):
 * 1. Highest resolution (width * height)
 * 2. Largest file size (bytes)
 * 3. Has EXIF timestamp
 * 4. Oldest modification timestamp (smaller mtimeMs)
 * 5. Shortest path string
 * 6. Lexicographical path tie-breaker
 */
export function compareKeeperPriority(a: FileEntry, b: FileEntry): number {
  const resA = (a.width ?? 0) * (a.height ?? 0);
  const resB = (b.width ?? 0) * (b.height ?? 0);
  if (resB !== resA) return resB - resA;

  if (b.size !== a.size) return b.size - a.size;

  const hasExifA = a.exifDate ? 1 : 0;
  const hasExifB = b.exifDate ? 1 : 0;
  if (hasExifB !== hasExifA) return hasExifB - hasExifA;

  if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;

  if (a.path.length !== b.path.length) return a.path.length - b.path.length;

  return a.path.localeCompare(b.path);
}

/**
 * Returns the FileEntry that should be kept automatically from a non-empty group.
 */
export function pickKeeper(members: FileEntry[]): FileEntry {
  if (members.length === 0) {
    throw new Error('Cannot pick keeper from an empty group');
  }
  let best = members[0]!;
  for (let i = 1; i < members.length; i++) {
    const candidate = members[i]!;
    if (compareKeeperPriority(candidate, best) < 0) {
      best = candidate;
    }
  }
  return best;
}

export function sortMembersByKeeperPriority(members: FileEntry[]): FileEntry[] {
  return [...members].sort(compareKeeperPriority);
}
