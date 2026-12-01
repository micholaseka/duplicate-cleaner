import { access, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { reclusterFromSnapshot, runScanPipeline } from '../../src/engine/pipeline.ts';
import { QuarantineManager } from '../../src/engine/quarantine.ts';
import type { FileEntry } from '../../src/engine/types.ts';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir('/tmp/antigravity', { recursive: true });
  const dir = await mkdtemp(join('/tmp/antigravity', prefix));
  tempDirs.push(dir);
  return dir;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function makeEntryFromFile(id: string, filePath: string, size: number): FileEntry {
  return {
    id,
    path: filePath,
    name: filePath.split('/').pop()!,
    size,
    mtimeMs: 1000,
    ext: 'jpg',
    kind: 'image',
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('QuarantineManager & pipeline (F-07, F-08, F-09)', () => {
  it('moves selected duplicates to quarantine, computes exact freedBytes, and persists Undo across reopen', async () => {
    const root = await makeTempDir('q-persist-');
    const photosDir = join(root, 'photos');
    const dataDir = join(root, 'userdata');
    await mkdir(photosDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });

    const keepPath = join(photosDir, 'keep.jpg');
    const del1Path = join(photosDir, 'del1.jpg');
    const del2Path = join(photosDir, 'del2.jpg');

    await writeFile(keepPath, 'A'.repeat(500));
    await writeFile(del1Path, 'B'.repeat(300));
    await writeFile(del2Path, 'C'.repeat(200));

    const keepEntry = makeEntryFromFile('keep', keepPath, 500);
    const del1Entry = makeEntryFromFile('del1', del1Path, 300);
    const del2Entry = makeEntryFromFile('del2', del2Path, 200);

    const dbPath = join(dataDir, 'quarantine.db');
    const quarantineDir = join(dataDir, 'quarantine');

    const qm1 = new QuarantineManager({
      dbPath,
      quarantineDir,
      diskBufferBytes: 1024,
      forceCrossDeviceCopy: true, // exercise copy + SHA-256 verify + source removal
    });

    const res = await qm1.applyClean([
      {
        groupId: 'g1',
        members: [keepEntry, del1Entry, del2Entry],
        deleteIds: ['del1', 'del2'],
      },
    ]);

    expect(res.errors).toHaveLength(0);
    expect(res.skippedGroups).toHaveLength(0);
    expect(res.report.movedCount).toBe(2);
    expect(res.report.freedBytes).toBe(500);
    expect(await exists(keepPath)).toBe(true);
    expect(await exists(del1Path)).toBe(false);
    expect(await exists(del2Path)).toBe(false);
    expect(await exists(res.report.items[0]!.quarantinePath)).toBe(true);
    qm1.close();

    // Reopen in a fresh manager instance (simulates app restart)
    const qm2 = new QuarantineManager({
      dbPath,
      quarantineDir,
      diskBufferBytes: 1024,
    });
    const reports = qm2.listReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]!.id).toBe(res.report.id);

    // Put a conflicting file at del1Path to verify non-overwriting restore (F-07)
    await writeFile(del1Path, 'NEW_USER_FILE_DO_NOT_OVERWRITE');

    const undo = await qm2.restoreReport(res.report.id);
    expect(undo.errors).toHaveLength(0);
    expect(undo.restoredCount).toBe(2);

    const restoredDel1 = undo.restoredItems.find((i) => i.originalPath === del1Path)!;
    expect(restoredDel1.renamedDueToConflict).toBe(true);
    expect(restoredDel1.restoredPath).toBe(join(photosDir, 'del1 (restored).jpg'));
    expect(await readFile(del1Path, 'utf8')).toBe('NEW_USER_FILE_DO_NOT_OVERWRITE');
    expect(await readFile(restoredDel1.restoredPath, 'utf8')).toBe('B'.repeat(300));
    expect(await readFile(del2Path, 'utf8')).toBe('C'.repeat(200));

    expect(qm2.getQuarantineStats().activeCount).toBe(0);
    qm2.close();
  });

  it('rejects any attempt to delete all members of a group (Principle 4)', async () => {
    const root = await makeTempDir('q-invariant-');
    const p1 = join(root, 'a.jpg');
    const p2 = join(root, 'b.jpg');
    await writeFile(p1, '111');
    await writeFile(p2, '222');

    const qm = new QuarantineManager({
      dbPath: join(root, 'q.db'),
      quarantineDir: join(root, 'quarantine'),
      diskBufferBytes: 1024,
    });

    await expect(
      qm.applyClean([
        {
          groupId: 'g-bad',
          members: [makeEntryFromFile('a', p1, 3), makeEntryFromFile('b', p2, 3)],
          deleteIds: ['a', 'b'],
        },
      ]),
    ).rejects.toThrow(/at least 1 keeper/i);

    expect(await exists(p1)).toBe(true);
    expect(await exists(p2)).toBe(true);
    qm.close();
  });

  it('skips a group if its keeper disappeared externally before clean (Q14)', async () => {
    const root = await makeTempDir('q-missing-keeper-');
    const keeperPath = join(root, 'keeper.jpg');
    const dupPath = join(root, 'dup.jpg');
    await writeFile(keeperPath, 'keep');
    await writeFile(dupPath, 'dup');

    const keeper = makeEntryFromFile('k', keeperPath, 4);
    const dup = makeEntryFromFile('d', dupPath, 3);

    // External deletion of keeper
    await unlink(keeperPath);

    const qm = new QuarantineManager({
      dbPath: join(root, 'q.db'),
      quarantineDir: join(root, 'quarantine'),
      diskBufferBytes: 1024,
    });

    const res = await qm.applyClean([
      {
        groupId: 'g1',
        members: [keeper, dup],
        deleteIds: ['d'],
      },
    ]);

    expect(res.skippedGroups).toHaveLength(1);
    expect(res.report.movedCount).toBe(0);
    // Because keeper is gone, dup must NOT be deleted!
    expect(await exists(dupPath)).toBe(true);
    qm.close();
  });

  it('aborts clean before moving anything if free disk space buffer is insufficient (Q10)', async () => {
    const root = await makeTempDir('q-disk-');
    const p1 = join(root, 'a.jpg');
    const p2 = join(root, 'b.jpg');
    await writeFile(p1, '12345');
    await writeFile(p2, '12345');

    const qm = new QuarantineManager({
      dbPath: join(root, 'q.db'),
      quarantineDir: join(root, 'quarantine'),
      diskBufferBytes: Number.MAX_SAFE_INTEGER,
    });

    await expect(
      qm.applyClean([
        {
          groupId: 'g1',
          members: [makeEntryFromFile('a', p1, 5), makeEntryFromFile('b', p2, 5)],
          deleteIds: ['b'],
        },
      ]),
    ).rejects.toThrow(/Insufficient disk space/i);

    expect(await exists(p2)).toBe(true);
    qm.close();
  });

  it('purges only items older than 30 days via injected trashItem callback', async () => {
    const root = await makeTempDir('q-purge-');
    const k1 = join(root, 'k1.jpg');
    const d1 = join(root, 'd1.jpg');
    const k2 = join(root, 'k2.jpg');
    const d2 = join(root, 'd2.jpg');
    await writeFile(k1, 'keep1');
    await writeFile(d1, 'old-dup');
    await writeFile(k2, 'keep2');
    await writeFile(d2, 'new-dup');

    const qm = new QuarantineManager({
      dbPath: join(root, 'q.db'),
      quarantineDir: join(root, 'quarantine'),
      diskBufferBytes: 1024,
      retentionDays: 30,
    });

    const dayMs = 24 * 60 * 60 * 1000;
    const oldTime = 1_700_000_000_000;
    const recentTime = oldTime + 25 * dayMs;
    const checkNow = oldTime + 31 * dayMs;

    await qm.applyClean(
      [
        {
          groupId: 'g1',
          members: [makeEntryFromFile('k1', k1, 5), makeEntryFromFile('d1', d1, 7)],
          deleteIds: ['d1'],
        },
      ],
      { nowMs: oldTime },
    );
    await qm.applyClean(
      [
        {
          groupId: 'g2',
          members: [makeEntryFromFile('k2', k2, 5), makeEntryFromFile('d2', d2, 7)],
          deleteIds: ['d2'],
        },
      ],
      { nowMs: recentTime },
    );

    const trashed: string[] = [];
    const purgeRes = await qm.purgeExpired(
      async (p) => {
        trashed.push(p);
        await rm(p, { force: true });
      },
      { nowMs: checkNow },
    );

    expect(purgeRes.errors).toHaveLength(0);
    expect(purgeRes.purgedCount).toBe(1);
    expect(trashed).toHaveLength(1);
    expect(qm.getQuarantineStats().activeCount).toBe(1);
    qm.close();
  });

  it('runs full pipeline and supports instant slider re-clustering without rescanning (F-09)', async () => {
    const root = await makeTempDir('pipeline-');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#1e293b"/><circle cx="240" cy="220" r="130" fill="#38bdf8"/><rect x="420" y="280" width="260" height="190" fill="#f59e0b"/></svg>`;
    const orig = join(root, 'orig.jpg');
    const exactCopy = join(root, 'orig-copy.jpg');
    const smallCompressed = join(root, 'small-wa.jpg');

    await sharp(Buffer.from(svg)).jpeg({ quality: 95 }).toFile(orig);
    await writeFile(exactCopy, await readFile(orig));
    await sharp(orig).resize(400, 300).jpeg({ quality: 65 }).toFile(smallCompressed);

    const pipelineRes = await runScanPipeline({
      folders: [root],
      excludeFolders: [],
      includeHidden: false,
      similarity: 'veryClose',
    });

    expect(pipelineRes.aborted).toBe(false);
    expect(pipelineRes.groups).toHaveLength(1);
    expect(pipelineRes.groups[0]!.members).toHaveLength(3);

    const exactModeGroups = reclusterFromSnapshot(pipelineRes.snapshot, 'exact');
    expect(exactModeGroups).toHaveLength(1);
    expect(exactModeGroups[0]!.members).toHaveLength(2);
    expect(exactModeGroups[0]!.matchType).toBe('exact');
  });
});
