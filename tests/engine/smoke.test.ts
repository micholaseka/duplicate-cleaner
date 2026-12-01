import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import type { FileEntry } from '../../src/engine/types';

describe('M0 smoke check', () => {
  it('loads sharp and creates an in-memory image', async () => {
    const buf = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 3,
        background: { r: 120, g: 180, b: 220 },
      },
    })
      .png()
      .toBuffer();

    const meta = await sharp(buf).metadata();
    expect(meta.width).toBe(16);
    expect(meta.height).toBe(16);
  });

  it('loads better-sqlite3 in memory', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE test (id INTEGER PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO test (name) VALUES (?)').run('ok');
    const row = db.prepare('SELECT name FROM test WHERE id = 1').get() as { name: string };
    expect(row.name).toBe('ok');
    db.close();
  });

  it('has valid engine FileEntry type shape', () => {
    const entry: FileEntry = {
      id: 'abc',
      path: '/tmp/sample.jpg',
      name: 'sample.jpg',
      size: 1024,
      mtimeMs: 1000,
      ext: 'jpg',
      kind: 'image',
    };
    expect(entry.kind).toBe('image');
  });
});
