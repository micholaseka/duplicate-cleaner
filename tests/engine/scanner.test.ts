import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isSystemDirectory, scanFolders, validateScanFolder } from '../../src/engine/scanner.ts';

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

describe('scanner (F-02, F-13)', () => {
  it('rejects system directories on Linux and Windows paths', () => {
    expect(isSystemDirectory('/')).toBe(true);
    expect(isSystemDirectory('/usr')).toBe(true);
    expect(isSystemDirectory('/etc/nginx')).toBe(true);
    expect(isSystemDirectory('C:\\')).toBe(true);
    expect(isSystemDirectory('C:\\Windows')).toBe(true);
    expect(isSystemDirectory('D:\\Program Files\\App')).toBe(true);
    expect(isSystemDirectory('/home/user/Photos')).toBe(false);
    expect(isSystemDirectory('D:\\Photos\\Vacation')).toBe(false);
  });

  it('validates missing or non-directory targets with clear error', async () => {
    const dir = await makeTempDir('val-');
    const filePath = join(dir, 'file.txt');
    await writeFile(filePath, 'hello');

    const missing = await validateScanFolder(join(dir, 'does-not-exist'));
    expect(missing.ok).toBe(false);

    const notDir = await validateScanFolder(filePath);
    expect(notDir.ok).toBe(false);

    const sys = await validateScanFolder('/etc');
    expect(sys.ok).toBe(false);

    const valid = await validateScanFolder(dir);
    expect(valid.ok).toBe(true);
  });

  it('skips symlinks, zero-byte files, hidden files, and excluded folders', async () => {
    const root = await makeTempDir('scan-');
    const sub = join(root, 'sub');
    const excluded = join(root, 'ignored');
    const hiddenDir = join(root, '.secret');
    await mkdir(sub);
    await mkdir(excluded);
    await mkdir(hiddenDir);

    await writeFile(join(root, 'photo.JPG'), 'abc');
    await writeFile(join(sub, 'doc.pdf'), 'pdfdata');
    await writeFile(join(root, 'empty.jpg'), '');
    await writeFile(join(root, '.hidden.jpg'), 'hidden');
    await writeFile(join(hiddenDir, 'nested.jpg'), 'hidden-dir');
    await writeFile(join(excluded, 'skipme.jpg'), 'excluded');
    await symlink(join(root, 'photo.JPG'), join(root, 'link.jpg'));
    await symlink(sub, join(root, 'linkdir'));

    const res = await scanFolders({
      folders: [root, sub], // Overlapping folder check
      excludeFolders: [excluded],
      includeHidden: false,
    });

    expect(res.aborted).toBe(false);
    expect(res.skippedEmpty).toBe(1);
    expect(res.skippedSymlinks).toBe(2);
    expect(res.skippedHidden).toBe(2); // .hidden.jpg + .secret
    expect(res.entries.map((e) => e.name).sort()).toEqual(['doc.pdf', 'photo.JPG']);

    const photo = res.entries.find((e) => e.name === 'photo.JPG')!;
    expect(photo.kind).toBe('image');
    expect(photo.ext).toBe('jpg');

    const doc = res.entries.find((e) => e.name === 'doc.pdf')!;
    expect(doc.kind).toBe('other');
  });

  it('includes hidden files when includeHidden is true', async () => {
    const root = await makeTempDir('hidden-');
    await writeFile(join(root, '.dot.png'), '123');
    const res = await scanFolders({
      folders: [root],
      excludeFolders: [],
      includeHidden: true,
    });
    expect(res.entries.map((e) => e.name)).toEqual(['.dot.png']);
  });

  it('continues scanning when a subfolder is unreadable', async () => {
    if (process.getuid && process.getuid() === 0) return; // root bypasses chmod 000

    const root = await makeTempDir('perm-');
    const locked = join(root, 'locked');
    await mkdir(locked);
    await writeFile(join(root, 'ok.jpg'), 'ok');
    await writeFile(join(locked, 'secret.jpg'), 'nope');
    await chmod(locked, 0o000);

    try {
      const res = await scanFolders({
        folders: [root],
        excludeFolders: [],
        includeHidden: false,
      });
      expect(res.entries.map((e) => e.name)).toEqual(['ok.jpg']);
      expect(res.errors.length).toBe(1);
    } finally {
      await chmod(locked, 0o755);
    }
  });

  it('supports aborting scan via AbortSignal', async () => {
    const root = await makeTempDir('abort-');
    await writeFile(join(root, 'a.jpg'), '1');
    const controller = new AbortController();
    controller.abort();

    const res = await scanFolders(
      { folders: [root], excludeFolders: [], includeHidden: false },
      { signal: controller.signal },
    );
    expect(res.aborted).toBe(true);
    expect(res.entries).toHaveLength(0);
  });

  it('handles 10,000 files without errors or crash (F-02)', async () => {
    const root = await makeTempDir('scale-');
    const bucketCount = 20;
    const perBucket = 500; // 20 * 500 = 10,000 files

    await Promise.all(
      Array.from({ length: bucketCount }, async (_, b) => {
        const dir = join(root, `dir-${b}`);
        await mkdir(dir);
        await Promise.all(
          Array.from({ length: perBucket }, (__, f) =>
            writeFile(join(dir, `img-${f}.jpg`), `x${b}`),
          ),
        );
      }),
    );

    let progressCalls = 0;
    const res = await scanFolders(
      { folders: [root], excludeFolders: [], includeHidden: false },
      {
        onProgress: () => {
          progressCalls++;
        },
      },
    );

    expect(res.aborted).toBe(false);
    expect(res.errors).toHaveLength(0);
    expect(res.entries).toHaveLength(10_000);
    expect(progressCalls).toBeGreaterThan(10);
  });
});
