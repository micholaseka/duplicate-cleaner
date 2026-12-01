import { describe, expect, it } from 'vitest';
import { pickKeeper } from '../../src/engine/keeperPicker.ts';
import type { FileEntry } from '../../src/engine/types.ts';

function makeEntry(overrides: Partial<FileEntry> & { id: string }): FileEntry {
  return {
    path: `/photos/${overrides.id}.jpg`,
    name: `${overrides.id}.jpg`,
    size: 1000,
    mtimeMs: 2_000_000,
    ext: 'jpg',
    kind: 'image',
    width: 1920,
    height: 1080,
    ...overrides,
  };
}

describe('keeperPicker (F-05)', () => {
  it('1. prefers highest pixel resolution', () => {
    const low = makeEntry({ id: 'low', width: 800, height: 600, size: 999999 });
    const high = makeEntry({ id: 'high', width: 4000, height: 3000, size: 1000 });
    expect(pickKeeper([low, high]).id).toBe('high');
  });

  it('2. prefers largest file size when resolution ties', () => {
    const small = makeEntry({ id: 'small', size: 100_000 });
    const big = makeEntry({ id: 'big', size: 500_000 });
    expect(pickKeeper([small, big]).id).toBe('big');
  });

  it('3. prefers file with EXIF date when resolution and size tie', () => {
    const noExif = makeEntry({ id: 'noExif', mtimeMs: 1000 });
    const withExif = makeEntry({
      id: 'withExif',
      mtimeMs: 9000,
      exifDate: '2024-05-01T10:00:00.000Z',
    });
    expect(pickKeeper([noExif, withExif]).id).toBe('withExif');
  });

  it('4. prefers oldest mtimeMs when resolution, size, and EXIF presence tie', () => {
    const newer = makeEntry({ id: 'newer', mtimeMs: 5_000_000, exifDate: '2024-01-01T00:00:00Z' });
    const older = makeEntry({ id: 'older', mtimeMs: 1_000_000, exifDate: '2024-01-01T00:00:00Z' });
    expect(pickKeeper([newer, older]).id).toBe('older');
  });

  it('5. prefers shortest path when all metadata rules tie', () => {
    const deep = makeEntry({ id: 'deep', path: '/a/very/long/nested/folder/photo.jpg' });
    const shallow = makeEntry({ id: 'shallow', path: '/a/photo.jpg' });
    expect(pickKeeper([deep, shallow]).id).toBe('shallow');
  });

  it('6. breaks remaining ties lexicographically and deterministically regardless of input order', () => {
    const a = makeEntry({ id: 'a', path: '/p/a.jpg' });
    const b = makeEntry({ id: 'b', path: '/p/b.jpg' });
    const c = makeEntry({ id: 'c', path: '/p/c.jpg' });

    expect(pickKeeper([c, b, a]).id).toBe('a');
    expect(pickKeeper([b, a, c]).id).toBe('a');
    expect(pickKeeper([a, c, b]).id).toBe('a');
  });
});
