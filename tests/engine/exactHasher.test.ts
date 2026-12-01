import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findExactDuplicates, HEAD_HASH_BYTES } from '../../src/engine/exactHasher.ts';
import { scanFolders } from '../../src/engine/scanner.ts';
import { groupBySize } from '../../src/engine/sizeGrouper.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir('/tmp/antigravity', { recursive: true });
  const dir = await mkdtemp(join('/tmp/antigravity', prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('sizeGrouper & exactHasher (F-03)', () => {
  it('filters out unique sizes and distinguishes files sharing the same 64KB head', async () => {
    const root = await makeTempDir('exact-');

    const sharedHead = Buffer.alloc(HEAD_HASH_BYTES, 0x41);
    const tailA = Buffer.from('TAIL-AAAA-1111');
    const tailB = Buffer.from('TAIL-BBBB-2222');

    // Exact pair (> 64KB)
    await writeFile(join(root, 'dup-1.jpg'), Buffer.concat([sharedHead, tailA]));
    await writeFile(join(root, 'dup-2.jpg'), Buffer.concat([sharedHead, tailA]));

    // Same size & same 64KB head, different tail -> MUST NOT match
    await writeFile(join(root, 'trap.jpg'), Buffer.concat([sharedHead, tailB]));

    // Same size, different 64KB head -> stops after stage 1 (not full-hashed)
    const diffHead = Buffer.alloc(HEAD_HASH_BYTES, 0x42);
    await writeFile(join(root, 'other-head.jpg'), Buffer.concat([diffHead, tailA]));

    // Small exact pair (<= 64KB) including non-image document
    await writeFile(join(root, 'note-a.pdf'), 'identical-pdf-content');
    await writeFile(join(root, 'note-b.pdf'), 'identical-pdf-content');

    // Unique size file
    await writeFile(join(root, 'unique.jpg'), 'unique-size-content-123');

    const scan = await scanFolders({
      folders: [root],
      excludeFolders: [],
      includeHidden: false,
    });

    const buckets = groupBySize(scan.entries);
    // unique.jpg dropped; two buckets remain (large 4 files, small 2 pdf files)
    expect(buckets).toHaveLength(2);

    const result = await findExactDuplicates(buckets);
    expect(result.aborted).toBe(false);
    expect(result.errors).toHaveLength(0);
    // Only 3 large files + 2 pdf files had matching head hashes -> hashedFullCount === 5 (other-head.jpg skipped!)
    expect(result.hashedHeadCount).toBe(6);
    expect(result.hashedFullCount).toBe(5);

    expect(result.exactGroups).toHaveLength(2);
    const largeNames = result.exactGroups[0]!.map((f) => f.name);
    const smallNames = result.exactGroups[1]!.map((f) => f.name);
    expect(largeNames).toEqual(['dup-1.jpg', 'dup-2.jpg']);
    expect(smallNames).toEqual(['note-a.pdf', 'note-b.pdf']);
  });

  it('produces 100% recall and 0 false positives across identical and distinct files', async () => {
    const root = await makeTempDir('recall-');

    for (let i = 0; i < 10; i++) {
      const payload = Buffer.from(`photo-series-${i}-` + 'x'.repeat(200));
      await writeFile(join(root, `orig-${i}.png`), payload);
      await writeFile(join(root, `copy-${i}.png`), payload);
      // Different content, same length
      const distinct = Buffer.from(`photo-differ-${i}-` + 'y'.repeat(200));
      await writeFile(join(root, `diff-${i}.png`), distinct);
    }

    const scan = await scanFolders({
      folders: [root],
      excludeFolders: [],
      includeHidden: false,
    });
    const buckets = groupBySize(scan.entries);
    const result = await findExactDuplicates(buckets);

    expect(result.exactGroups).toHaveLength(10);
    for (const group of result.exactGroups) {
      expect(group).toHaveLength(2);
      expect(group[0]!.sha256).toBe(group[1]!.sha256);
    }
  });
});
