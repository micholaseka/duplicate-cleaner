# Handoff M2 — Engine Perseptual, Indeks 50k, Clustering, & Kalibrasi (F-04, fondasi F-11/F-12)

## Tujuan
Menemukan foto yang mirip secara visual meskipun sudah di-resize, dikompresi (WhatsApp), diputar (90/180/270/EXIF), atau dicerminkan (flip), sambil menjaga false positive rendah (Precision >= 98%), mencegah efek rantai clustering, menjaga performa untuk 50.000+ foto, dan mengkalibrasi threshold `A` & `B`.

## Apa yang Sudah Dikerjakan
- `src/engine/perceptualHasher.ts`:
  - `computeDHashFrom9x8` (64-bit difference hash hex 16 karakter) + `parseExifDateFromBuffer` (ekstrak EXIF DateTimeOriginal/DateTime tanpa parser eksternal).
  - `computeImageFeatures`: decode 1x dari disk dengan `.rotate()` (auto-EXIF), koreksi swap `width`/`height` untuk EXIF orientation 5..8, menghasilkan dHash utama, 4 varian orientasi (`rot90`, `rot180`, `rot270`, `flipH`), histogram luminance 8-bin, rata-rata sRGB, dan standar deviasi luminance (`lumaStdDev`) dari intermediate buffer 128x128 & 32x32.
  - `extractPerceptualFeatures`: batch processing dengan concurrency terbatas + error handling khusus `.heic`/`.heif` agar selalu ditandai `readError` (tidak dilewati diam-diam).
- `src/engine/similarity.ts`:
  - `MultiIndexHash64`: indeks 4x16-bit Multi-Index Hashing (pigeonhole) dengan penyimpanan `Uint32` + popcount 16-bit lookup table (`zero-BigInt` di hot loop) dan fallback lazy `BKTree` untuk radius > 11.
  - `passesVisualVerification`: cek rasio aspek memakai `max(w,h)/min(w,h)` (agar rotasi 90/270 tetap valid), jarak L1 histogram luminance, dan jarak RGB rata-rata; plus pengetatan otomatis (`min(threshold, 3)`) untuk foto sangat gelap/datar (`lumaStdDev < 0.04`).
  - `buildDuplicateGroups`: mengurutkan kandidat berdasarkan resolusi tertinggi sebagai anchor anti-chain-effect, menggabungkan kluster `exact` (SHA-256) dan `similar` (dHash) yang saling terhubung ke dalam satu `DuplicateGroup` (keputusan Q2), serta meneruskan grup exact dokumen non-gambar.
  - Menetapkan `SIMILARITY_THRESHOLDS`: `veryClose = 5`, `close = 8`.
- `tests/tools/makeFixtures.ts` & `tests/tools/calibrate.ts`:
  - Generator fixture deterministik (otomatis memakai `tests/source-photos/diverse` & `hard-negatives` bila masing-masing >= 20 file tersedia, atau mode sintetis untuk CI) dengan 11 variasi per foto dan pelaporan tabel Precision/Recall (`npm run calibrate`, `npm run fixtures`).
- `docs/benchmark-m2.md` & `docs/PRD.md`: mencatat hasil kalibrasi (`A = 5`, `B = 8`, Core Recall 100%, Precision 100%) dan benchmark 50.000 hash.

## Verifikasi & Hasil Tes
- `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run build` -> semua lolos.
- `npm test` -> 4 file, **20/20 test lolos**, termasuk `tests/engine/perceptual.test.ts` (8 tests: dHash deterministik, parser EXIF, ekuivalensi `MultiIndexHash64` vs `BKTree`, anti-chain-effect, penggabungan exact+similar tanpa file ganda, penandaan error HEIC, target G2 pada fixture, dan integrasi end-to-end M1+M2).
- `npm run calibrate` -> Core Recall 100.0%, Precision 100.00% pada `T=5` dan `T=8`.
- Benchmark 50.000 hash 64-bit -> build 63.6 ms, 50k query `T=5` dalam 648 ms, `T=8` dalam 4.32 s.

## Catatan Penting untuk Lanjutan (AI / Developer Lain)
1. **Status Dukungan HEIC di `sharp` Prebuilt**: Terverifikasi di mesin ini bahwa `sharp.format.heif.input.fileSuffix` hanya menyertakan `[ '.avif' ]` (codec HEVC untuk `.heic` iPhone tidak di-bundle di libvips prebuilt). Saat ini file `.heic` yang gagal didekode ditandai eksplisit pada `readError` (lolos bagian pertama F-12). Di **M5**, tambahkan fallback decoder (mis. `heic-decode`) di `perceptualHasher.ts` bila ingin memproses `.heic` iPhone secara penuh.
2. **Kenapa Pakai 4x16-bit MIH + `Uint32` (bukan 8x8-bit atau BigInt)**: Pada `N = 50.000`, 8x8-bit hanya punya 256 bucket sehingga tiap bucket rata-rata berisi ~195 item dan di radius 8 meledak ke ratusan juta evaluasi. 4x16-bit punya 65.536 bucket (~0.76 item/bucket) dan array `Uint32` menghilangkan alokasi `BigInt` & `Set` per query. Jangan ubah kembali ke `BigInt` di hot loop `queryU32`.
3. **Kalibrasi Foto Nyata Lokal**: Setelah Anda meletakkan 20 foto beragam di `tests/source-photos/diverse/` dan 20 hard negatives di `tests/source-photos/hard-negatives/`, jalankan `npm run calibrate` dan sesuaikan `SIMILARITY_THRESHOLDS` di `src/engine/similarity.ts` bila perlu.
4. **Milestone Berikutnya**: **M3 Keamanan data** (`keeperPicker.ts`, `quarantine.ts`, `pipeline.ts`, proteksi ruang disk & Undo persisten SQLite) untuk memenuhi F-05, F-07, F-08.
