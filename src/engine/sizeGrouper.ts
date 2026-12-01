import type { FileEntry } from './types.ts';

/**
 * Groups readable non-empty files by exact byte size.
 * Files with a unique size cannot be exact duplicates and are discarded.
 */
export function groupBySize(entries: FileEntry[]): FileEntry[][] {
  const bySize = new Map<number, FileEntry[]>();

  for (const entry of entries) {
    if (entry.readError || entry.size <= 0) {
      continue;
    }
    const existing = bySize.get(entry.size);
    if (existing) {
      existing.push(entry);
    } else {
      bySize.set(entry.size, [entry]);
    }
  }

  const buckets: FileEntry[][] = [];
  for (const group of bySize.values()) {
    if (group.length >= 2) {
      buckets.push(group);
    }
  }

  // Deterministic ordering: largest sizes first, then path lexicographically within each bucket.
  buckets.sort((a, b) => (b[0]?.size ?? 0) - (a[0]?.size ?? 0));
  for (const bucket of buckets) {
    bucket.sort((a, b) => a.path.localeCompare(b.path));
  }

  return buckets;
}
