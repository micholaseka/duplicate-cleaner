# Handoff M1 — Engine Exact (F-02, F-03, fondasi F-13)

## Tujuan
Membangun lapisan engine murni TypeScript/Node untuk:
- **F-02 (Scan rekursif):** menelusuri folder target secara aman, mengabaikan symlink, file 0 byte, file/folder tersembunyi (kecuali diaktifkan), folder sistem OS, dan folder yang dikecualikan (`excludeFolders`), sambil menjaga ketahanan terhadap error per-file dan mendukung pembatalan (`AbortSignal`).
- **F-03 (Duplikat persis):** menyaring kandidat lewat pengelompokan ukuran (`sizeGrouper.ts`) lalu hashing 2 tahap (`exactHasher.ts`: 64 KB pertama -> full SHA-256 streaming) agar recall 100% dan 0 false positive dengan I/O minimal.
- **CLI M1:** antarmuka baris perintah (`src/engine/cli.ts`) untuk verifikasi engine exact sebelum masuk M2/UI.

## Apa yang Sudah Dikerjakan
- `src/engine/scanner.ts`:
  - `validateScanFolder`, `isSystemDirectory` (cakupan POSIX & Windows drive/system folders), `isPathExcluded`.
  - `scanFolders`: iteratif queue-based traversal (menghindari stack overflow pada pohon direktori dalam), deduplikasi folder/file tumpang tindih, klasifikasi `image` vs `other` (`jpg, jpeg, png, webp, bmp, gif, tiff, tif, heic, heif`), progress callback per 100 file, `AbortSignal`.
- `src/engine/sizeGrouper.ts`:
  - `groupBySize`: membuang entry 0-byte, error, dan ukuran unik; output terurut deterministik (ukuran terbesar dulu, lalu path).
- `src/engine/exactHasher.ts`:
  - `computeHeadHash` (64 KB pertama dengan `fs.open` + `read`) dan `computeFullSha256` (streaming 256 KB chunk, mendukung `AbortSignal`).
  - `findExactDuplicates`: concurrency worker pool (default 8) untuk mencegah `EMFILE`; optimasi file `<= 64 KB` langsung memakai `headHash` sebagai `sha256` tanpa membaca ulang dari disk.
- `src/engine/cli.ts`:
  - Script `npm run cli -- <folder> [--include-hidden] [--exclude <dir>]` memanfaatkan Node 26 native TypeScript execution.
- `tsconfig.node.json`: mengaktifkan `allowImportingTsExtensions: true` agar import `.ts` di `src/engine/` kompatibel serentak dengan `tsc`, `vitest`, `electron-vite`, dan `node`.

## Verifikasi & Hasil Tes
- `npm run lint` -> lolos (aturan isolasi `src/engine/` bebas `electron`/`react` aktif)
- `npm run format:check` -> lolos
- `npm run typecheck` -> lolos
- `npm test` -> 3 file test, **12/12 test lolos**:
  - `tests/engine/smoke.test.ts` (3 tests)
  - `tests/engine/scanner.test.ts` (7 tests: penolakan folder sistem Linux/Windows, validasi error folder, skip symlink/0-byte/hidden/excluded + dedup overlapping folders, `includeHidden: true`, lanjut saat subfolder `chmod 000`, `AbortSignal`, skala 10.000 file)
  - `tests/engine/exactHasher.test.ts` (2 tests: jebakan file berukuran sama & 64 KB head sama tapi byte akhir beda -> 0 false positive + verifikasi `hashedFullCount` melewatkan file beda head; recall 100% pada 10 pasang identik + 10 non-duplikat)
- `npm run cli -- docs` -> berjalan tanpa error.

## Catatan Penting untuk Lanjutan (AI / Developer Lain)
1. **Konvensi Import di `src/engine/`**: Gunakan ekstensi `.ts` pada relative import di dalam `src/engine/` (`import ... from './types.ts'`) agar CLI dan skrip Node 26 dapat dijalankan langsung tanpa build tambahan, sementara `electron-vite` dan `vitest` tetap menanganinya secara normal.
2. **Validasi `excludeFolders` Lintas OS**: `isPathExcluded` dan `isSystemDirectory` menangani separator dan case-insensitivity Windows/Linux. Saat membuat UI M4, path yang dipilih user cukup dikirim apa adanya dalam `ScanOptions.folders` dan `ScanOptions.excludeFolders`.
3. **Warning `MODULE_TYPELESS_PACKAGE_JSON` di CLI**: Sengaja belum menambahkan `"type": "module"` di `package.json` agar konfigurasi CommonJS/ESM Electron preload dan `electron-builder` tetap aman sampai M4/M6 teruji penuh.
4. **Status F-13 (Kecualikan folder)**: Logika pengecualian folder di engine sudah ada dan teruji di `scanner.test.ts`; tinggal menyambungkan UI pengaturannya di M4/M5.
5. **Milestone Berikutnya**: **M2 Engine perseptual** (`perceptualHasher.ts`, `similarity.ts`, `tests/tools/makeFixtures.ts`, kalibrasi threshold A & B menggunakan foto lokal di `tests/source-photos/` serta fixture sintetis untuk CI).
