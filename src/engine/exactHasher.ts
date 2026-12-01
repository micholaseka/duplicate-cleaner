import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileEntry, ScanProgress } from './types.ts';

export const HEAD_HASH_BYTES = 64 * 1024;
const FULL_HASH_CHUNK_BYTES = 256 * 1024;

export async function computeHeadHash(
  filePath: string,
  maxBytes = HEAD_HASH_BYTES,
): Promise<string> {
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    let totalRead = 0;
    while (totalRead < maxBytes) {
      const { bytesRead } = await handle.read(buffer, totalRead, maxBytes - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    return createHash('sha256').update(buffer.subarray(0, totalRead)).digest('hex');
  } finally {
    await handle.close();
  }
}

export async function computeFullSha256(filePath: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) {
    throw new Error('Aborted');
  }

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath, { highWaterMark: FULL_HASH_CHUNK_BYTES });
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      stream.destroy();
      cleanup();
      rejectPromise(new Error('Aborted'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    stream.on('data', (chunk) => {
      hash.update(chunk);
    });

    stream.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    });

    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(hash.digest('hex'));
    });
  });
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let index = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);

  const runners = Array.from({ length: workerCount }, async () => {
    while (index < items.length) {
      if (signal?.aborted) return;
      const current = items[index++];
      if (current !== undefined) {
        await worker(current);
      }
    }
  });

  await Promise.all(runners);
}

export interface ExactHashOptions {
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
  concurrency?: number;
}

export interface ExactHashResult {
  exactGroups: FileEntry[][];
  hashedHeadCount: number;
  hashedFullCount: number;
  errors: { path: string; message: string }[];
  aborted: boolean;
}

export async function findExactDuplicates(
  sizeBuckets: FileEntry[][],
  options: ExactHashOptions = {},
): Promise<ExactHashResult> {
  const { signal, onProgress, concurrency = 8 } = options;
  const errors: { path: string; message: string }[] = [];
  const headEntries = sizeBuckets.flat();
  const totalCandidates = headEntries.length;

  if (totalCandidates === 0) {
    return { exactGroups: [], hashedHeadCount: 0, hashedFullCount: 0, errors, aborted: false };
  }

  const headHashes = new Map<string, string>();
  let hashedHeadCount = 0;
  let processed = 0;

  await runWithConcurrency(
    headEntries,
    concurrency,
    async (entry) => {
      if (signal?.aborted) return;
      try {
        const headHash = await computeHeadHash(entry.path);
        headHashes.set(entry.id, headHash);
        hashedHeadCount++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        entry.readError = message;
        errors.push({ path: entry.path, message });
      }
      processed++;
      if (onProgress && processed % 50 === 0) {
        onProgress({ phase: 'hashing', processed, total: totalCandidates });
      }
    },
    signal,
  );

  if (signal?.aborted) {
    return { exactGroups: [], hashedHeadCount, hashedFullCount: 0, errors, aborted: true };
  }

  // Sub-group by (size, headHash)
  const fullCandidates: FileEntry[] = [];
  for (const bucket of sizeBuckets) {
    const byHead = new Map<string, FileEntry[]>();
    for (const entry of bucket) {
      const h = headHashes.get(entry.id);
      if (!h) continue;
      const group = byHead.get(h);
      if (group) {
        group.push(entry);
      } else {
        byHead.set(h, [entry]);
      }
    }
    for (const subGroup of byHead.values()) {
      if (subGroup.length >= 2) {
        fullCandidates.push(...subGroup);
      }
    }
  }

  let hashedFullCount = 0;
  let fullProcessed = 0;
  const fullTotal = fullCandidates.length;

  await runWithConcurrency(
    fullCandidates,
    concurrency,
    async (entry) => {
      if (signal?.aborted) return;
      if (entry.sha256) return;
      try {
        // Optimization: files <= HEAD_HASH_BYTES already had their full contents hashed.
        if (entry.size <= HEAD_HASH_BYTES) {
          const precomputed = headHashes.get(entry.id);
          if (precomputed) {
            entry.sha256 = precomputed;
            hashedFullCount++;
            return;
          }
        }
        entry.sha256 = await computeFullSha256(entry.path, signal);
        hashedFullCount++;
      } catch (err) {
        if (signal?.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        entry.readError = message;
        errors.push({ path: entry.path, message });
      }
      fullProcessed++;
      if (onProgress && fullProcessed % 25 === 0) {
        onProgress({ phase: 'hashing', processed: fullProcessed, total: fullTotal });
      }
    },
    signal,
  );

  if (signal?.aborted) {
    return { exactGroups: [], hashedHeadCount, hashedFullCount, errors, aborted: true };
  }

  const bySha256 = new Map<string, FileEntry[]>();
  for (const entry of fullCandidates) {
    if (!entry.sha256 || entry.readError) continue;
    const list = bySha256.get(entry.sha256);
    if (list) {
      list.push(entry);
    } else {
      bySha256.set(entry.sha256, [entry]);
    }
  }

  const exactGroups: FileEntry[][] = [];
  for (const group of bySha256.values()) {
    if (group.length >= 2) {
      group.sort((a, b) => a.path.localeCompare(b.path));
      exactGroups.push(group);
    }
  }

  exactGroups.sort((a, b) => (b[0]?.size ?? 0) - (a[0]?.size ?? 0));
  onProgress?.({ phase: 'hashing', processed: fullTotal, total: fullTotal });

  return {
    exactGroups,
    hashedHeadCount,
    hashedFullCount,
    errors,
    aborted: false,
  };
}
