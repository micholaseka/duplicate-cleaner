import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findExactDuplicates } from '../../src/engine/exactHasher.ts';
import {
  computeDHashFrom9x8,
  extractPerceptualFeatures,
  parseExifDateFromBuffer,
  type ImageVisualFeatures,
} from '../../src/engine/perceptualHasher.ts';
import { scanFolders } from '../../src/engine/scanner.ts';
import {
  BKTree,
  buildDuplicateGroups,
  hammingDistanceHex,
  MultiIndexHash64,
  SIMILARITY_THRESHOLDS,
} from '../../src/engine/similarity.ts';
import { groupBySize } from '../../src/engine/sizeGrouper.ts';
import type { FileEntry } from '../../src/engine/types.ts';
import { runCalibration } from '../tools/calibrate.ts';
import { generateFixtures } from '../tools/makeFixtures.ts';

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

function makeImageEntry(id: string, width: number, height: number, size = 1000): FileEntry {
  return {
    id,
    path: `/photos/${id}.jpg`,
    name: `${id}.jpg`,
    size,
    mtimeMs: 1000,
    ext: 'jpg',
    kind: 'image',
    width,
    height,
  };
}

function makeFeat(dhash: string, width = 1000, height = 800): ImageVisualFeatures {
  return {
    dhash,
    width,
    height,
    lumaHist: [0.1, 0.2, 0.2, 0.2, 0.1, 0.1, 0.05, 0.05],
    meanRgb: [0.4, 0.45, 0.5],
    lumaStdDev: 0.2,
  };
}

describe('perceptualHasher & similarity (F-04, F-11, F-12)', () => {
  it('computes deterministic 64-bit dHash from 9x8 greyscale pixels', () => {
    const pixels = new Uint8Array(72);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 9; x++) {
        pixels[y * 9 + x] = 200 - x * 20; // strictly decreasing -> all bits 1
      }
    }
    expect(computeDHashFrom9x8(pixels)).toBe('ffffffffffffffff');

    const flat = new Uint8Array(72).fill(100);
    expect(computeDHashFrom9x8(flat)).toBe('0000000000000000');
  });

  it('parses EXIF timestamp to ISO string when present', () => {
    const buf = Buffer.from('Exif\0\0....2025:07:14 09:30:15\0');
    const parsed = parseExifDateFromBuffer(buf);
    expect(parsed).toBeDefined();
    expect(parsed!.startsWith('2025-07-14T')).toBe(true);
    expect(parseExifDateFromBuffer(undefined)).toBeUndefined();
  });

  it('matches MultiIndexHash64 and BKTree exactly against brute-force Hamming search', () => {
    const mih = new MultiIndexHash64();
    const bk = new BKTree();
    const hashes: bigint[] = [];

    for (let i = 0; i < 300; i++) {
      const h = (BigInt((i * 2654435761) >>> 0) << 32n) | BigInt((i * 2246822519) >>> 0);
      hashes.push(h);
      mih.add(i, h);
      bk.insert(i, h);
    }

    // Add deliberate near-neighbors at distances 1, 5, 8, 11
    const target = hashes[0]!;
    hashes.push(target ^ 0x1n); // dist 1
    mih.add(300, hashes[300]!);
    bk.insert(300, hashes[300]!);

    hashes.push(target ^ 0x1fn); // dist 5
    mih.add(301, hashes[301]!);
    bk.insert(301, hashes[301]!);

    hashes.push(target ^ 0xffn); // dist 8
    mih.add(302, hashes[302]!);
    bk.insert(302, hashes[302]!);

    hashes.push(target ^ 0x7ffn); // dist 11
    mih.add(303, hashes[303]!);
    bk.insert(303, hashes[303]!);

    for (const radius of [3, 5, 8, 11, 14]) {
      const mihIds = mih
        .query(target, radius)
        .map((r) => r.index)
        .sort((a, b) => a - b);
      const bkIds = bk
        .query(target, radius)
        .map((r) => r.index)
        .sort((a, b) => a - b);
      expect(mihIds).toEqual(bkIds);
      expect(mihIds).toContain(0);
      if (radius >= 8) expect(mihIds).toContain(302);
      if (radius >= 11) expect(mihIds).toContain(303);
    }
  });

  it('prevents chain-effect clustering against highest-resolution anchor', () => {
    // A (largest res) -> B is dist 4 from A -> C is dist 4 from B, dist 8 from A.
    const a = makeImageEntry('A', 4000, 3000, 5000);
    const b = makeImageEntry('B', 2000, 1500, 2000);
    const c = makeImageEntry('C', 1000, 750, 1000);

    const hashA = '0000000000000000';
    const hashB = '000000000000000f'; // 4 bits diff from A
    const hashC = '00000000000000ff'; // 4 bits diff from B, 8 bits diff from A

    expect(hammingDistanceHex(hashA, hashB)).toBe(4);
    expect(hammingDistanceHex(hashB, hashC)).toBe(4);
    expect(hammingDistanceHex(hashA, hashC)).toBe(8);

    const features = new Map<string, ImageVisualFeatures>([
      ['A', makeFeat(hashA, 4000, 3000)],
      ['B', makeFeat(hashB, 2000, 1500)],
      ['C', makeFeat(hashC, 1000, 750)],
    ]);

    const groups = buildDuplicateGroups([a, b, c], [], features, {
      similarity: 'veryClose', // threshold = 5
      checkOrientations: false,
    });

    expect(groups).toHaveLength(1);
    const memberIds = groups[0]!.members.map((m) => m.id).sort();
    expect(memberIds).toEqual(['A', 'B']); // C must NOT chain into the group
  });

  it('merges connected exact and similar clusters without duplicating files across groups', () => {
    const a = makeImageEntry('A', 2000, 1500, 4000);
    const b = makeImageEntry('B', 2000, 1500, 4000); // exact copy of A
    const c = makeImageEntry('C', 1000, 750, 1200); // compressed similar to A
    const doc1 = {
      id: 'D1',
      path: '/docs/r.pdf',
      name: 'r.pdf',
      size: 500,
      mtimeMs: 1000,
      ext: 'pdf',
      kind: 'other' as const,
    };
    const doc2 = { ...doc1, id: 'D2', path: '/docs/r-copy.pdf', name: 'r-copy.pdf' };

    const features = new Map<string, ImageVisualFeatures>([
      ['A', makeFeat('1111222233334444', 2000, 1500)],
      ['B', makeFeat('1111222233334444', 2000, 1500)],
      ['C', makeFeat('1111222233334445', 1000, 750)],
    ]);

    const similarGroups = buildDuplicateGroups(
      [a, b, c, doc1, doc2],
      [
        [a, b],
        [doc1, doc2],
      ],
      features,
      { similarity: 'veryClose', checkOrientations: false },
    );

    expect(similarGroups).toHaveLength(2);
    const imageGroup = similarGroups.find((g) => g.members[0]?.kind === 'image')!;
    expect(imageGroup.members.map((m) => m.id).sort()).toEqual(['A', 'B', 'C']);

    // In 'exact' mode, only exact clusters remain and C is excluded.
    const exactOnly = buildDuplicateGroups(
      [a, b, c, doc1, doc2],
      [
        [a, b],
        [doc1, doc2],
      ],
      features,
      { similarity: 'exact' },
    );
    expect(exactOnly).toHaveLength(2);
    const exactImg = exactOnly.find((g) => g.members[0]?.kind === 'image')!;
    expect(exactImg.members.map((m) => m.id).sort()).toEqual(['A', 'B']);
  });

  it('marks unreadable HEIC files with readError instead of silently skipping (F-12)', async () => {
    const dir = await makeTempDir('heic-');
    await writeFile(join(dir, 'corrupt.heic'), 'not-a-valid-heic-stream');

    const scan = await scanFolders({
      folders: [dir],
      excludeFolders: [],
      includeHidden: false,
    });
    expect(scan.entries).toHaveLength(1);

    const res = await extractPerceptualFeatures(scan.entries);
    expect(res.errors).toHaveLength(1);
    expect(scan.entries[0]!.readError).toContain('HEIC');
  });

  it('achieves >= 95% core recall and >= 98% precision on M2 calibration fixture (G2)', async () => {
    const outDir = await makeTempDir('calib-');
    const { summaries } = await runCalibration({ outputDir: outDir });

    const veryCloseSummary = summaries.find(
      (s) => s.threshold === SIMILARITY_THRESHOLDS.veryClose,
    )!;
    const closeSummary = summaries.find((s) => s.threshold === SIMILARITY_THRESHOLDS.close)!;

    expect(veryCloseSummary.overallCoreRecall).toBeGreaterThanOrEqual(0.95);
    expect(veryCloseSummary.precision).toBeGreaterThanOrEqual(0.98);
    expect(closeSummary.overallCoreRecall).toBeGreaterThanOrEqual(0.95);
    expect(closeSummary.precision).toBeGreaterThanOrEqual(0.98);
  }, 30_000);

  it('runs full M1+M2 pipeline end-to-end on generated fixture folder without overlapping members', async () => {
    const fixtureDir = await makeTempDir('e2e-fixture-');
    await generateFixtures({ outputDir: fixtureDir });

    const scan = await scanFolders({
      folders: [fixtureDir],
      excludeFolders: [join(fixtureDir, '_synthetic-source')],
      includeHidden: false,
    });

    const sizeBuckets = groupBySize(scan.entries);
    const exact = await findExactDuplicates(sizeBuckets);
    const perceptual = await extractPerceptualFeatures(scan.entries);
    const groups = buildDuplicateGroups(scan.entries, exact.exactGroups, perceptual.featuresById, {
      similarity: 'veryClose',
    });

    expect(groups.length).toBeGreaterThanOrEqual(20);

    // Every file appears in at most one group, and every group keeps >= 1 file.
    const seenIds = new Set<string>();
    for (const g of groups) {
      expect(g.members.length).toBeGreaterThanOrEqual(2);
      expect(g.members.some((m) => m.id === g.keeperId)).toBe(true);
      for (const m of g.members) {
        expect(seenIds.has(m.id)).toBe(false);
        seenIds.add(m.id);
      }
    }
  }, 30_000);
});
