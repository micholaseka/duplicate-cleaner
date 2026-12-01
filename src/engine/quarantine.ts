import { randomUUID } from 'node:crypto';
import { access, copyFile, lstat, mkdir, rename, statfs, unlink } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { computeFullSha256 } from './exactHasher.ts';
import type { CleanReport, CleanReportItem, FileEntry } from './types.ts';

export const DEFAULT_RETENTION_DAYS = 30;
export const DEFAULT_DISK_BUFFER_BYTES = 500 * 1024 * 1024; // 500 MB

export type QuarantineItemStatus = 'quarantined' | 'restored' | 'purged';

export interface StoredQuarantineItem {
  id: number;
  reportId: string;
  originalPath: string;
  quarantinePath: string;
  size: number;
  sha256: string;
  status: QuarantineItemStatus;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface StoredCleanReport extends CleanReport {
  items: (CleanReportItem & {
    size: number;
    status: QuarantineItemStatus;
  })[];
}

export interface CleanGroupRequest {
  groupId: string;
  members: FileEntry[];
  deleteIds: string[];
}

export interface SkippedGroupReason {
  groupId: string;
  reason: string;
}

export interface CleanApplyResult {
  report: CleanReport;
  skippedGroups: SkippedGroupReason[];
  errors: { path: string; message: string }[];
}

export interface RestoreResult {
  reportId: string;
  restoredCount: number;
  restoredItems: {
    originalPath: string;
    restoredPath: string;
    renamedDueToConflict: boolean;
  }[];
  errors: { path: string; message: string }[];
}

export interface PurgeResult {
  purgedCount: number;
  freedQuarantineBytes: number;
  errors: { path: string; message: string }[];
}

export type TrashItemFn = (targetPath: string) => Promise<void>;

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function resolveNonOverwritingRestorePath(originalPath: string): Promise<{
  targetPath: string;
  renamed: boolean;
}> {
  if (!(await pathExists(originalPath))) {
    return { targetPath: originalPath, renamed: false };
  }

  const dir = dirname(originalPath);
  const ext = extname(originalPath);
  const base = basename(originalPath, ext);

  let attempt = 1;
  while (true) {
    const suffix = attempt === 1 ? ' (restored)' : ` (restored ${attempt})`;
    const candidate = join(dir, `${base}${suffix}${ext}`);
    if (!(await pathExists(candidate))) {
      return { targetPath: candidate, renamed: true };
    }
    attempt++;
  }
}

/**
 * Moves a file safely across same or different filesystems:
 * 1. Tries atomic rename first.
 * 2. On EXDEV (cross-disk), copies to a temp file at destination, verifies size + SHA-256,
 *    renames temp -> destination, then removes source only after verification succeeds.
 */
export async function safeMoveFile(
  sourcePath: string,
  destPath: string,
  options: { forceCrossDeviceCopy?: boolean } = {},
): Promise<{ size: number; sha256: string }> {
  await mkdir(dirname(destPath), { recursive: true });
  const srcStat = await lstat(sourcePath);
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    throw new Error(`Refusing to move non-regular file or symlink: ${sourcePath}`);
  }

  const sha256 = await computeFullSha256(sourcePath);

  if (!options.forceCrossDeviceCopy) {
    try {
      await rename(sourcePath, destPath);
      return { size: srcStat.size, sha256 };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EXDEV') {
        throw err;
      }
    }
  }

  const tempDest = `${destPath}.tmp-${randomUUID()}`;
  try {
    await copyFile(sourcePath, tempDest);
    const copiedStat = await lstat(tempDest);
    if (copiedStat.size !== srcStat.size) {
      throw new Error(
        `Cross-device copy size mismatch for ${sourcePath}: expected ${srcStat.size}, got ${copiedStat.size}`,
      );
    }
    const copiedHash = await computeFullSha256(tempDest);
    if (copiedHash !== sha256) {
      throw new Error(`Cross-device copy SHA-256 mismatch for ${sourcePath}`);
    }
    await rename(tempDest, destPath);
  } catch (err) {
    // Clean up incomplete temporary destination file on failure
    if (await pathExists(tempDest)) {
      await unlink(tempDest).catch(() => {});
    }
    throw err;
  }

  // Only reached after destination file is verified identical on disk.
  await unlink(sourcePath);
  return { size: srcStat.size, sha256 };
}

export async function getAvailableDiskSpaceBytes(targetDir: string): Promise<number> {
  await mkdir(targetDir, { recursive: true });
  const stats = await statfs(targetDir);
  return Number(stats.bavail) * Number(stats.bsize);
}

export class QuarantineManager {
  private readonly db: Database.Database;
  readonly quarantineDir: string;
  private readonly diskBufferBytes: number;
  private readonly retentionDays: number;
  private readonly forceCrossDeviceCopy: boolean;

  constructor(options: {
    dbPath: string;
    quarantineDir: string;
    diskBufferBytes?: number;
    retentionDays?: number;
    forceCrossDeviceCopy?: boolean;
  }) {
    this.quarantineDir = resolve(options.quarantineDir);
    this.diskBufferBytes = options.diskBufferBytes ?? DEFAULT_DISK_BUFFER_BYTES;
    this.retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    this.forceCrossDeviceCopy = options.forceCrossDeviceCopy ?? false;

    this.db = new Database(options.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS clean_reports (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        moved_count INTEGER NOT NULL,
        freed_bytes INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS quarantine_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_id TEXT NOT NULL,
        original_path TEXT NOT NULL,
        quarantine_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        FOREIGN KEY (report_id) REFERENCES clean_reports(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_qitems_report ON quarantine_items(report_id);
      CREATE INDEX IF NOT EXISTS idx_qitems_status_created ON quarantine_items(status, created_at_ms);
    `);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Validates requests, checks keeper integrity and free disk space,
   * moves non-keeper files into Quarantine, and persists a CleanReport.
   */
  async applyClean(
    requests: CleanGroupRequest[],
    options: { nowMs?: number } = {},
  ): Promise<CleanApplyResult> {
    const nowMs = options.nowMs ?? Date.now();
    const reportId = randomUUID();
    const createdAt = new Date(nowMs).toISOString();
    const skippedGroups: SkippedGroupReason[] = [];
    const errors: { path: string; message: string }[] = [];

    // Step 1: Hard invariant check — NEVER allow deleting all members of any group.
    const verifiedMoves: { entry: FileEntry; groupId: string }[] = [];
    const groupPlans: {
      groupId: string;
      keepers: FileEntry[];
      toDelete: FileEntry[];
    }[] = [];

    for (const req of requests) {
      if (req.members.length < 2) {
        skippedGroups.push({
          groupId: req.groupId,
          reason: 'Group has fewer than 2 members.',
        });
        continue;
      }

      const memberById = new Map(req.members.map((m) => [m.id, m]));
      const uniqueDeleteIds = Array.from(new Set(req.deleteIds));
      if (uniqueDeleteIds.length === 0) continue;

      for (const id of uniqueDeleteIds) {
        if (!memberById.has(id)) {
          throw new Error(`Invalid deleteId "${id}" for group "${req.groupId}"`);
        }
      }

      const deleteSet = new Set(uniqueDeleteIds);
      const keepers = req.members.filter((m) => !deleteSet.has(m.id));
      const toDelete = req.members.filter((m) => deleteSet.has(m.id));

      if (keepers.length < 1) {
        throw new Error(
          `Safety violation: group "${req.groupId}" must retain at least 1 keeper file.`,
        );
      }

      groupPlans.push({ groupId: req.groupId, keepers, toDelete });
    }

    // Step 2: Verify every keeper still exists on disk & matches size before touching any files (Q14).
    for (const plan of groupPlans) {
      let allKeepersIntact = true;
      for (const keeper of plan.keepers) {
        try {
          const stat = await lstat(keeper.path);
          if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== keeper.size) {
            allKeepersIntact = false;
            break;
          }
        } catch {
          allKeepersIntact = false;
          break;
        }
      }

      if (!allKeepersIntact) {
        skippedGroups.push({
          groupId: plan.groupId,
          reason: 'Keeper file was deleted or modified externally; group skipped for safety.',
        });
        continue;
      }

      for (const entry of plan.toDelete) {
        verifiedMoves.push({ entry, groupId: plan.groupId });
      }
    }

    if (verifiedMoves.length === 0) {
      const emptyReport: CleanReport = {
        id: reportId,
        createdAt,
        movedCount: 0,
        freedBytes: 0,
        items: [],
      };
      return { report: emptyReport, skippedGroups, errors };
    }

    // Step 3: Check free disk space in quarantineDir before moving any file (Q10).
    const requiredBytes = verifiedMoves.reduce((acc, item) => acc + item.entry.size, 0);
    const availableBytes = await getAvailableDiskSpaceBytes(this.quarantineDir);
    if (availableBytes < requiredBytes + this.diskBufferBytes) {
      throw new Error(
        `Insufficient disk space for quarantine: need ${requiredBytes + this.diskBufferBytes} bytes (including safety buffer), available ${availableBytes} bytes.`,
      );
    }

    const batchDir = join(this.quarantineDir, reportId);
    await mkdir(batchDir, { recursive: true });

    const movedItems: {
      originalPath: string;
      quarantinePath: string;
      size: number;
      sha256: string;
    }[] = [];

    for (let i = 0; i < verifiedMoves.length; i++) {
      const { entry } = verifiedMoves[i]!;
      const ext = extname(entry.name);
      const safeName = `${String(i + 1).padStart(4, '0')}-${entry.id}${ext}`;
      const quarantinePath = join(batchDir, safeName);

      try {
        const currentStat = await lstat(entry.path);
        if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
          errors.push({ path: entry.path, message: 'Skipped non-regular file.' });
          continue;
        }
        const moved = await safeMoveFile(entry.path, quarantinePath, {
          forceCrossDeviceCopy: this.forceCrossDeviceCopy,
        });
        movedItems.push({
          originalPath: entry.path,
          quarantinePath,
          size: moved.size,
          sha256: moved.sha256,
        });
      } catch (err) {
        errors.push({
          path: entry.path,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const freedBytes = movedItems.reduce((acc, item) => acc + item.size, 0);
    const movedCount = movedItems.length;

    const report: CleanReport = {
      id: reportId,
      createdAt,
      movedCount,
      freedBytes,
      items: movedItems.map((m) => ({
        originalPath: m.originalPath,
        quarantinePath: m.quarantinePath,
        size: m.size,
      })),
    };

    if (movedCount > 0) {
      const insertReport = this.db.prepare(
        `INSERT INTO clean_reports (id, created_at, created_at_ms, moved_count, freed_bytes)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const insertItem = this.db.prepare(
        `INSERT INTO quarantine_items (report_id, original_path, quarantine_path, size, sha256, status, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, 'quarantined', ?, ?)`,
      );

      const tx = this.db.transaction(() => {
        insertReport.run(reportId, createdAt, nowMs, movedCount, freedBytes);
        for (const item of movedItems) {
          insertItem.run(
            reportId,
            item.originalPath,
            item.quarantinePath,
            item.size,
            item.sha256,
            nowMs,
            nowMs,
          );
        }
      });
      tx();
    }

    return { report, skippedGroups, errors };
  }

  /**
   * Restores all quarantined items belonging to a CleanReport back to their original paths.
   * Never overwrites an existing file at the destination path.
   */
  async restoreReport(reportId: string, options: { nowMs?: number } = {}): Promise<RestoreResult> {
    const nowMs = options.nowMs ?? Date.now();
    const rows = this.db
      .prepare(
        `SELECT id, original_path as originalPath, quarantine_path as quarantinePath, size, sha256
         FROM quarantine_items
         WHERE report_id = ? AND status = 'quarantined'
         ORDER BY id ASC`,
      )
      .all(reportId) as {
      id: number;
      originalPath: string;
      quarantinePath: string;
      size: number;
      sha256: string;
    }[];

    const restoredItems: RestoreResult['restoredItems'] = [];
    const errors: RestoreResult['errors'] = [];
    const updateStatus = this.db.prepare(
      `UPDATE quarantine_items SET status = 'restored', updated_at_ms = ? WHERE id = ?`,
    );

    for (const row of rows) {
      try {
        if (!(await pathExists(row.quarantinePath))) {
          errors.push({
            path: row.quarantinePath,
            message: 'Quarantined file is missing from disk.',
          });
          continue;
        }
        const { targetPath, renamed } = await resolveNonOverwritingRestorePath(row.originalPath);
        await safeMoveFile(row.quarantinePath, targetPath, {
          forceCrossDeviceCopy: this.forceCrossDeviceCopy,
        });
        updateStatus.run(nowMs, row.id);
        restoredItems.push({
          originalPath: row.originalPath,
          restoredPath: targetPath,
          renamedDueToConflict: renamed,
        });
      } catch (err) {
        errors.push({
          path: row.originalPath,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      reportId,
      restoredCount: restoredItems.length,
      restoredItems,
      errors,
    };
  }

  async purgeExpired(
    trashItem: TrashItemFn,
    options: { nowMs?: number } = {},
  ): Promise<PurgeResult> {
    const nowMs = options.nowMs ?? Date.now();
    const cutoffMs = nowMs - this.retentionDays * 24 * 60 * 60 * 1000;
    const rows = this.db
      .prepare(
        `SELECT id, quarantine_path as quarantinePath, size
         FROM quarantine_items
         WHERE status = 'quarantined' AND created_at_ms <= ?`,
      )
      .all(cutoffMs) as { id: number; quarantinePath: string; size: number }[];

    return this.purgeRows(rows, trashItem, nowMs);
  }

  async purgeReport(
    reportId: string,
    trashItem: TrashItemFn,
    options: { nowMs?: number } = {},
  ): Promise<PurgeResult> {
    const nowMs = options.nowMs ?? Date.now();
    const rows = this.db
      .prepare(
        `SELECT id, quarantine_path as quarantinePath, size
         FROM quarantine_items
         WHERE report_id = ? AND status = 'quarantined'`,
      )
      .all(reportId) as { id: number; quarantinePath: string; size: number }[];

    return this.purgeRows(rows, trashItem, nowMs);
  }

  async purgeAllQuarantined(
    trashItem: TrashItemFn,
    options: { nowMs?: number } = {},
  ): Promise<PurgeResult> {
    const nowMs = options.nowMs ?? Date.now();
    const rows = this.db
      .prepare(
        `SELECT id, quarantine_path as quarantinePath, size
         FROM quarantine_items
         WHERE status = 'quarantined'`,
      )
      .all() as { id: number; quarantinePath: string; size: number }[];

    return this.purgeRows(rows, trashItem, nowMs);
  }

  private async purgeRows(
    rows: { id: number; quarantinePath: string; size: number }[],
    trashItem: TrashItemFn,
    nowMs: number,
  ): Promise<PurgeResult> {
    let purgedCount = 0;
    let freedQuarantineBytes = 0;
    const errors: { path: string; message: string }[] = [];
    const markPurged = this.db.prepare(
      `UPDATE quarantine_items SET status = 'purged', updated_at_ms = ? WHERE id = ?`,
    );

    for (const row of rows) {
      try {
        if (await pathExists(row.quarantinePath)) {
          await trashItem(row.quarantinePath);
        }
        markPurged.run(nowMs, row.id);
        purgedCount++;
        freedQuarantineBytes += row.size;
      } catch (err) {
        errors.push({
          path: row.quarantinePath,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { purgedCount, freedQuarantineBytes, errors };
  }

  listReports(limit = 50): StoredCleanReport[] {
    const reportRows = this.db
      .prepare(
        `SELECT id, created_at as createdAt, moved_count as movedCount, freed_bytes as freedBytes
         FROM clean_reports
         ORDER BY created_at_ms DESC
         LIMIT ?`,
      )
      .all(limit) as {
      id: string;
      createdAt: string;
      movedCount: number;
      freedBytes: number;
    }[];

    const selectItems = this.db.prepare(
      `SELECT original_path as originalPath, quarantine_path as quarantinePath, size, status
       FROM quarantine_items
       WHERE report_id = ?
       ORDER BY id ASC`,
    );

    return reportRows.map((r) => {
      const items = selectItems.all(r.id) as {
        originalPath: string;
        quarantinePath: string;
        size: number;
        status: QuarantineItemStatus;
      }[];
      return {
        ...r,
        items,
      };
    });
  }

  getQuarantineStats(): { activeCount: number; activeBytes: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as activeCount, COALESCE(SUM(size), 0) as activeBytes
         FROM quarantine_items
         WHERE status = 'quarantined'`,
      )
      .get() as { activeCount: number; activeBytes: number };
    return row;
  }
}
