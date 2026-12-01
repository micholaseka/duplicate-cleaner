# Handoff M3 — Keamanan Data, Keeper Picker, Karantina, & Pipeline (F-05, F-07, F-08, F-09)

## Tujuan
Menjamin tidak ada kehilangan data atau penghapusan permanen yang tidak disengaja:
- **F-05 (Pilih keeper otomatis):** memilih file utama yang disimpan secara deterministik berdasarkan resolusi, ukuran, keberadaan EXIF, tanggal modifikasi tertua, dan panjang path.
- **F-07 (Karantina dan Undo):** memindahkan file yang dihapus ke folder Karantina (`userData`), menyimpan riwayat `CleanReport` secara persisten di SQLite untuk Undo lintas sesi, mendukung pemindahan lintas partisi/drive dengan verifikasi ukuran & SHA-256, mengembalikan file tanpa menimpa path yang sudah terisi, dan membuang item > 30 hari via callback Trash sistem.
- **F-08 (Konfirmasi dan ringkasan hemat):** memastikan `freedBytes` selalu sama persis dengan total ukuran byte file yang berhasil dipindahkan.
- **F-09 (Pipeline & Recluster instan):** menyatukan M1+M2+M3 dalam `runScanPipeline` dan menyediakan `reclusterFromSnapshot` saat slider digeser.

## Apa yang Sudah Dikerjakan
- `src/engine/keeperPicker.ts`:
  - `compareKeeperPriority`, `pickKeeper`, `sortMembersByKeeperPriority` dengan urutan prioritas PRD 7.8 dan tie-breaker leksikografis.
  - Terintegrasi ke `src/engine/similarity.ts` untuk `keeperId` setiap `DuplicateGroup`.
- `src/engine/quarantine.ts`:
  - `QuarantineManager` dengan SQLite (`clean_reports` dan `quarantine_items`, mode WAL & foreign keys) untuk Undo lintas sesi.
  - Hard safety invariant: menolak keras jika ada grup yang seluruh anggotanya masuk `deleteIds` (minimal 1 keeper harus tersisa).
  - Pre-flight check sebelum memindahkan file:
    1. Verifikasi file keeper masih ada dan berukuran sama di disk (keputusan Q14 — bila keeper hilang/berubah, grup dilewati demi keamanan).
    2. Cek ruang bebas disk di direktori Karantina memakai `fs.statfs` dengan margin aman default 500 MB (keputusan Q10).
  - `safeMoveFile`: `rename` atomik pada filesystem sama; pada `EXDEV` (lintas disk) atau mode verifikasi salin -> cek ukuran & SHA-256 -> rename temp -> baru hapus sumber.
  - `restoreReport` + `resolveNonOverwritingRestorePath`: mengembalikan file ke `originalPath`, atau membuat `nama (restored).ext` / `nama (restored N).ext` bila path asli sudah dipakai file lain.
  - `purgeExpired`, `purgeReport`, `purgeAllQuarantined`: menerima callback `TrashItemFn` yang di M4 akan diisi `shell.trashItem` dari Electron main process (menjaga `src/engine/` bebas `electron`).
- `src/engine/pipeline.ts`:
  - `runScanPipeline(options, hooks)` dan `reclusterFromSnapshot(snapshot, similarity)`.

## Verifikasi & Hasil Tes
- `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run build` -> semua lolos.
- `npm test` -> 6 file test, **32/32 test lolos**:
  - `tests/engine/keeperPicker.test.ts` (6 tests: menguji setiap aturan prioritas 1–6 & determinisme permutasi input)
  - `tests/engine/quarantine.test.ts` (6 tests: Karantina + `freedBytes` akurat + cross-device copy SHA-256 + Undo lintas sesi setelah reopen DB + non-overwriting restore `(restored)` + tolak penghapusan semua anggota grup + skip grup jika keeper hilang eksternal + tolak saat ruang disk kurang + purge >30 hari + integrasi end-to-end `runScanPipeline` & `reclusterFromSnapshot`)

## Catatan Penting untuk Lanjutan (AI / Developer Lain)
1. **Injeksi `shell.trashItem` di M4**: `QuarantineManager` tidak pernah meng-import `electron`. Di `src/main/`, panggil `quarantineManager.purgeExpired((p) => shell.trashItem(p))` saat aplikasi siap (`app.whenReady()`).
2. **Keamanan IPC `clean:apply` di M4 (PRD Bagian 11)**: Main process wajib menyimpan `lastScanGroups` dari hasil scan terakhir di memori dan memvalidasi bahwa setiap `groupId` dan `deleteIds` yang dikirim renderer lewat IPC memang cocok dengan `lastScanGroups` (renderer tidak boleh mengirim path arbitrer dari luar hasil scan).
3. **Batas `deleteIds` per Grup (Q13)**: `QuarantineManager.applyClean` menerima array `deleteIds` (tidak dibatasi harus `members.length - 1`), sehingga pengguna di Layar 3 bebas memilih menyimpan lebih dari 1 foto per grup asalkan minimal 1 file tidak masuk `deleteIds`.

## Task Selanjutnya (Milestone 4 — UI, Worker, & IPC)
Buat branch baru `feat/m4-ui-and-worker` dari `main`, lalu kerjakan berurutan:
1. **Worker Thread & Bridge (`src/engine/worker.ts`, `src/main/workerBridge.ts`)**:
   - Jalankan `runScanPipeline` di `worker_threads` agar UI Electron tidak pernah freeze.
   - Simpan `ScanPipelineSnapshot` di worker/bridge untuk melayani `reclusterFromSnapshot(similarity)` (F-09) secara instan tanpa scan ulang.
   - Dukung pembatalan scan (`scan:cancel` -> `AbortController` / pesan worker).
2. **Main Process, IPC, & Preview Protocol (`src/main/ipc.ts`, `src/main/index.ts`, `src/main/settings.ts`, `src/preload/index.ts`)**:
   - Daftarkan semua kontrak IPC: `scan:start`, `scan:progress`, `scan:cancel`, `scan:result`, `scan:recluster`, `clean:apply`, `clean:undo`, `quarantine:list`, `quarantine:purge`, `settings:get`, `settings:set`, `dialog:pickFolders`.
   - Validasi input `clean:apply` terhadap `lastScanGroups` dan tolak folder sistem/tidak terbaca di `scan:start` (F-01).
   - Sediakan custom protocol aman (mis. `dc-thumb://`) memakai `sharp` + `.rotate()` untuk thumbnail & preview ukuran penuh (mendukung HEIC/TIFF/EXIF-rotate), terbatas hanya pada path yang valid.
   - Inisialisasi `QuarantineManager` di `app.getPath('userData')` dan jalankan `purgeExpired` ke `shell.trashItem` saat startup.
3. **Zustand Store & i18n (`src/renderer/store/`, `src/renderer/i18n/id.json`, `en.json`)**:
   - Semua teks UI wajib lewat `i18n` (default Bahasa Indonesia, siap ganti EN), tanpa istilah teknis ("Hamming", "dHash", "SHA-256").
4. **4 Layar UI + Dialog + Riwayat (`src/renderer/screens/`, `src/renderer/components/`)**:
   - Layar 1 (`PickFolder`): tombol besar "Pilih Folder", area drag-and-drop, daftar folder terbaru, opsi "+ Tambah folder" & "Mulai Cari", serta ikon Pengaturan (modal tersembunyi).
   - Layar 2 (`Scanning`): progress bar, jumlah file diperiksa, tombol "Batal".
   - Layar 3 (`Review`): ringkasan hemat, daftar kelompok kiri, panel foto berdampingan kanan dengan label "Disimpan"/"Dihapus" (toggle bebas minimal 1 disimpan), modal zoom foto, slider 3 posisi "Seberapa mirip?" (default `Mirip banget`, konfirmasi jika sudah ada edit manual), tab adaptif (`Semua` / `Foto` / `Dokumen`), dialog konfirmasi sebelum bersih.
   - Layar 4 (`Done`): ringkasan hasil, tombol menonjol "Urungkan", tombol "Cari lagi".
   - Modal/drawer ringkas "Riwayat & Karantina" untuk Undo lintas sesi atau buang ke Trash.
5. **Verifikasi M4**:
   - Unit/integration test untuk worker bridge, validasi IPC, dan alur state store; pastikan `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm test`, `npm run build` lolos dan uji manual Electron GUI di Linux.
