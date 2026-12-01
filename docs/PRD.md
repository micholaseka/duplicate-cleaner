# PRD: Duplicate Cleaner (nama kerja)

Versi 1.0 · Desember 2026 · Pemilik produk: Miko · Status: siap dibangun

## 0. Cara membaca dokumen ini (untuk AI agent)

- Dokumen ini adalah **sumber kebenaran tunggal**. Jika ada konflik antara kode dan dokumen ini, berhenti dan tanya pemilik. Jangan menebak.
- Kerjakan **per milestone (bagian 15) secara berurutan**. Jangan lompat ke UI sebelum engine lolos tes.
- Setiap fitur punya ID (F-xx) dan kriteria selesai. Fitur dianggap selesai **hanya jika semua kriterianya lolos**.
- **WAJIB** = tidak boleh dilanggar. **SEBAIKNYA** = boleh diubah jika ada alasan yang ditulis.
- Nilai bertanda **\[KALIBRASI\]** harus ditentukan dari benchmark di folder tes. Jangan dikarang atau disalin dari tutorial.
- Setelah selesai satu milestone, tulis ringkasan singkat: apa yang dibuat, apa yang dites, apa yang belum.

## 1. Ringkasan produk

Aplikasi desktop lintas platform (semua distro Linux dan Windows) untuk menemukan dan membersihkan file duplikat, terutama foto. Aplikasi ini bisa dipakai orang awam tanpa panduan.

Tiga nilai jual utama:

1. **Akurat.** Menemukan foto yang sama walau sudah di-resize, dikompres (misalnya lewat WhatsApp), atau diputar.
2. **Mudah.** UI hanya 4 langkah, tanpa istilah teknis.
3. **Aman.** Tidak ada file hilang permanen tanpa konfirmasi, dan selalu ada Undo.

## 2. Masalah dan tujuan

**Masalah**

- Aplikasi duplicate finder open source yang ada punya mesin yang bagus tetapi UI rumit. Pengguna baru harus bertanya ke AI hanya untuk menjalankannya.
- Sebagian duplikat tidak terdeteksi, karena tool hanya membandingkan isi file (hash). Foto yang sudah diubah ukuran atau kompresinya punya hash berbeda.

**Tujuan dan cara ukur**

| ID | Tujuan | Cara ukur |
| --- | --- | --- |
| G1 | Duplikat persis terdeteksi sempurna | Pada folder tes: recall 100%, false positive 0 |
| G2 | Foto mirip terdeteksi akurat | Pada folder tes: recall ≥ 95% untuk resize, kompres, rotasi; precision ≥ 98% \[KALIBRASI\] |
| G3 | Orang awam bisa selesai tanpa bantuan | 5 dari 5 penguji awam menyelesaikan alur scan sampai bersihkan dalam ≤ 3 menit tanpa bertanya |
| G4 | Aman | 0 file hilang permanen tanpa konfirmasi; Undo selalu tersedia |
| G5 | Satu kode, dua OS | Build CI lolos di Linux dan Windows |

**Bukan tujuan (non-goals) untuk v1**

- Sinkronisasi cloud, aplikasi mobile.
- Deteksi video yang mirip.
- AI embedding (CLIP). Ditunda ke v2, hanya ditambah jika benchmark menunjukkan masih banyak duplikat lolos.
- Edit foto, ganti nama file, atau mengatur folder.

## 3. Pengguna

- **Utama:** orang awam (orang tua, teman) dengan ribuan foto menumpuk. Tidak paham istilah teknis. Takut salah hapus.
- **Sekunder:** pengguna Linux dan Windows yang ingin membersihkan disk.
- **Skenario inti:** "Aku mau bersihin folder Foto, tapi aku nggak mau salah hapus."

## 4. Prinsip produk (WAJIB)

1. **Aman dulu.** Tidak ada hapus permanen. Semua penghapusan lewat Karantina lalu Trash sistem.
2. **Tidak ada auto-delete.** Selalu ada layar tinjau dan dialog konfirmasi.
3. **Tidak ada istilah teknis di UI.** Tulis "Foto mirip", bukan "Hamming distance".
4. **Setiap kelompok duplikat menyisakan minimal 1 file.** Tidak boleh ada jalur kode yang menghapus semua anggota kelompok.
5. **Scan hanya membaca.** Scan tidak boleh mengubah, memindah, atau menulis ke folder pengguna.
6. **Engine terpisah dari UI.** Folder `engine` tidak boleh meng-import Electron atau React.
7. **UI tidak boleh freeze.** Semua proses berat berjalan di worker thread.

## 5. Tech stack

| Bagian | Pilihan |
| --- | --- |
| Bahasa | TypeScript, mode strict |
| Shell desktop | Electron (versi stabil terbaru) |
| UI | React + Vite + Tailwind CSS |
| State UI | Zustand |
| Baca dan olah gambar | `sharp` |
| Hash penuh | `crypto` bawaan Node (streaming, SHA-256) |
| Proses paralel | `worker_threads` |
| Cache hash | `better-sqlite3` |
| Test | Vitest |
| Lint dan format | ESLint + Prettier |
| Packaging | `electron-builder` (NSIS `.exe`, AppImage, `.deb`) |
| CI | GitHub Actions, matrix `ubuntu-22.04` dan `windows-latest` |

Catatan: build AppImage dilakukan di Ubuntu 22.04 supaya kompatibel dengan distro yang lebih lama.

## 6. Struktur proyek

```
duplicate-cleaner/
  src/
    engine/                 # murni TS/Node. DILARANG import electron atau react
      types.ts              # semua tipe data
      scanner.ts            # jalan rekursif, kumpulkan FileEntry
      sizeGrouper.ts        # kelompokkan per ukuran
      exactHasher.ts        # SHA-256 streaming (2 tahap)
      perceptualHasher.ts   # dHash 64-bit
      similarity.ts         # jarak Hamming + clustering
      keeperPicker.ts       # pilih file yang disimpan
      quarantine.ts         # karantina, restore, purge
      cache.ts              # cache hash di SQLite
      pipeline.ts           # menyambung semua tahap
      worker.ts             # entry worker thread
    main/                   # proses utama Electron
      index.ts
      ipc.ts                # semua handler IPC
      workerBridge.ts       # komunikasi ke worker
    preload/
      index.ts              # contextBridge, API terbatas
    renderer/               # React
      App.tsx
      screens/              # PickFolder, Scanning, Review, Done
      components/
      store/
      i18n/                 # id.json, en.json
  tests/
    engine/                 # unit test engine
    tools/makeFixtures.ts   # pembuat folder tes
    fixtures/               # hasil generate, jangan di-commit besar
  docs/PRD.md
  electron-builder.yml
  package.json
```

## 7. Cara kerja engine (pipeline)

Urutan tahap tidak boleh dibalik. Tahap awal murah dan menyaring sebelum tahap mahal.

1. **Scan.** Jalan rekursif di folder pilihan. Abaikan symlink, folder sistem, dan file 0 byte. File tersembunyi diabaikan secara default. Hasilnya daftar `FileEntry`. Error pada satu file dicatat, scan tidak berhenti.
2. **Kelompok per ukuran.** File dengan ukuran unik tidak mungkin duplikat persis, jadi keluar dari tahap exact.
3. **Hash persis (2 tahap).** Hash 64 KB pertama dulu. Hanya yang cocok lanjut ke hash penuh SHA-256. Hash sama berarti `ExactGroup`.
4. **Hash perseptual (hanya gambar).** Format: jpg, jpeg, png, webp, bmp, gif, tiff, heic. Langkah per gambar:
   - Baca dengan `sharp` dan panggil `.rotate()` tanpa argumen agar orientasi EXIF diterapkan.
   - Ubah ke grayscale, resize ke 9x8 piksel.
   - Bandingkan piksel bersebelahan jadi 64 bit (dHash).
   - P1: simpan juga hash untuk rotasi 90, 180, 270 derajat dan versi cermin.
5. **Cari yang mirip.** Hitung jarak Hamming antar hash. Jangan bandingkan semua pasangan secara naif. Pakai BK-tree atau indexing berbasis bit supaya 50.000 foto tetap cepat.
6. **Clustering.** Pasangan yang lolos threshold digabung jadi kelompok. WAJIB cegah efek rantai (A mirip B, B mirip C, tapi A tidak mirip C): setiap anggota harus lolos threshold terhadap anggota acuan kelompok (file beresolusi tertinggi).
7. **Verifikasi tambahan (P1).** Untuk kandidat, cek rasio aspek dan perbedaan histogram warna agar foto gelap atau hitam-putih yang beda tidak salah digabung.
8. **Pilih keeper.** Urutan prioritas, deterministik: resolusi tertinggi, ukuran file terbesar, punya tanggal EXIF, tanggal modifikasi tertua, path terpendek. Hasil yang sama untuk input yang sama.
9. **Keluaran.** Daftar `DuplicateGroup` dikirim ke UI.

**Preset slider "Seberapa mirip?"**

| Posisi di UI | Perilaku |
| --- | --- |
| Sama persis | Hanya duplikat persis (hash penuh) |
| Mirip banget | Jarak Hamming ≤ 5 (hasil kalibrasi awal M2; lihat `docs/benchmark-m2.md`) |
| Agak mirip | Jarak Hamming ≤ 8 (hasil kalibrasi awal M2; lihat `docs/benchmark-m2.md`) |

Nilai awal untuk benchmark: A = 4, B = 8. Hasil kalibrasi M2 menetapkan **A = 5** dan **B = 8** pada fixture baseline (`docs/benchmark-m2.md`); kalibrasi ulang dapat dijalankan dengan `npm run calibrate` setelah mengisi `tests/source-photos/`.

Dokumen non-gambar (pdf, docx, zip, dan lain-lain) hanya dicek duplikat persis di v1.

## 8. Alur UI (4 layar)

Bahasa default: Indonesia. Struktur teks siap untuk Inggris lewat i18n.

**Layar 1: Pilih Folder**

- Satu tombol besar "Pilih Folder" dan area drag and drop.
- Daftar folder yang baru dipakai.
- Satu kalimat penjelasan. Pengaturan lanjutan disembunyikan.

**Layar 2: Mencari**

- Progress bar dan teks "Sedang mencari foto kembar...".
- Jumlah file yang sudah diperiksa. Tombol "Batal".
- Tidak menampilkan istilah teknis.

**Layar 3: Periksa Hasil**

- Ringkasan atas: "Ditemukan 124 kelompok, kamu bisa hemat 2,3 GB".
- Kiri: daftar kelompok. Kanan: foto berdampingan dengan label "Disimpan" (hijau) dan "Dihapus" (merah muda) yang sudah dipilihkan otomatis.
- Pengguna bisa mengganti pilihan dengan satu klik. Klik foto untuk memperbesar.
- Slider "Seberapa mirip?" dengan 3 posisi.
- Tab filter: Foto, Dokumen, Semua.
- Tombol utama "Bersihkan (2,3 GB)".

**Layar 4: Selesai**

- "Berhasil membersihkan 312 file, hemat 2,3 GB".
- Tombol "Urungkan" yang menonjol. Tombol "Cari lagi".

**Dialog konfirmasi** muncul sebelum membersihkan: jumlah file, total ukuran, dan teks bahwa file bisa dikembalikan.

**Aksesibilitas:** font minimal 16px, kontras warna sesuai WCAG AA, bisa dioperasikan dengan keyboard, tombol cukup besar.

## 9. Fitur dan kriteria selesai

| ID | Fitur | Prioritas | Selesai jika |
| --- | --- | --- | --- |
| F-01 | Pilih folder | P0 | Dialog native dan drag and drop berfungsi; folder yang tidak bisa dibaca ditolak dengan pesan jelas |
| F-02 | Scan rekursif | P0 | 10.000 file diproses tanpa UI freeze; symlink diabaikan; satu file error tidak menghentikan scan |
| F-03 | Duplikat persis | P0 | Recall 100% dan 0 false positive pada fixture |
| F-04 | Foto mirip (dHash) | P0 | Memenuhi target G2 pada fixture |
| F-05 | Pilih keeper otomatis | P0 | Deterministik; unit test untuk tiap aturan prioritas |
| F-06 | Tinjau berdampingan | P0 | Pengguna bisa mengubah pilihan per file; perubahan tersimpan di state |
| F-07 | Karantina dan Undo | P0 | File dipindah ke Karantina; Undo mengembalikan ke path asli; jika path asli terisi, beri nama baru, jangan menimpa |
| F-08 | Konfirmasi dan ringkasan hemat | P0 | Angka hemat sama dengan total ukuran file yang dipindahkan |
| F-09 | Slider kemiripan | P0 | Mengubah slider menghitung ulang kelompok dari hash tersimpan, tanpa scan ulang |
| F-10 | Cache hash | P1 | Scan ulang folder yang sama minimal 5x lebih cepat; file yang berubah dihitung ulang |
| F-11 | Rotasi dan cermin | P1 | Foto yang diputar 90, 180, 270 atau dicermin terdeteksi pada fixture |
| F-12 | Dukungan HEIC | P1 | HEIC terbaca atau diberi tanda "tidak bisa dibaca", tidak dilewati diam-diam |
| F-13 | Kecualikan folder | P1 | Folder yang dikecualikan tidak pernah ikut scan |
| F-14 | Bahasa Indonesia dan Inggris | P1 | Semua teks UI lewat i18n; tidak ada teks hardcode |
| F-15 | Ekspor laporan CSV | P2 | CSV berisi grup, path, ukuran, dan status |

## 10. Model data (TypeScript)

```ts
export interface FileEntry {
  id: string;              // hash dari path
  path: string;            // path absolut
  name: string;
  size: number;            // byte
  mtimeMs: number;         // waktu modifikasi
  ext: string;             // huruf kecil, tanpa titik
  kind: 'image' | 'other';
  width?: number;          // hanya gambar
  height?: number;
  exifDate?: string;       // ISO, jika ada
  sha256?: string;
  dhash?: string;          // 64 bit, hex 16 karakter
  readError?: string;      // diisi jika file tidak bisa dibaca
}

export type MatchType = 'exact' | 'similar';

export interface DuplicateGroup {
  id: string;
  matchType: MatchType;
  members: FileEntry[];
  keeperId: string;        // id file yang disimpan
  distance?: number;       // jarak Hamming maksimum dalam grup
  reclaimableBytes: number; // total ukuran non-keeper
}

export interface CleanReport {
  id: string;
  createdAt: string;
  movedCount: number;
  freedBytes: number;
  items: { originalPath: string; quarantinePath: string }[];
}

export interface ScanOptions {
  folders: string[];
  excludeFolders: string[];
  includeHidden: boolean;
  similarity: 'exact' | 'veryClose' | 'close';
}
```

## 11. Kontrak IPC

| Channel | Arah | Isi |
| --- | --- | --- |
| `scan:start` | renderer ke main | `ScanOptions` |
| `scan:progress` | main ke renderer | `{ phase, processed, total }` |
| `scan:cancel` | renderer ke main | tanpa isi |
| `scan:result` | main ke renderer | `DuplicateGroup[]` |
| `clean:apply` | renderer ke main | daftar file yang dipindah; mengembalikan `CleanReport` |
| `clean:undo` | renderer ke main | `reportId` |
| `settings:get` dan `settings:set` | dua arah | pengaturan pengguna |

Aturan: renderer hanya berbicara lewat preload dengan `contextBridge`. `contextIsolation` true, `nodeIntegration` false. Main WAJIB memvalidasi semua input dari renderer, termasuk memastikan path yang akan dipindah memang berasal dari hasil scan terakhir.

## 12. Keamanan dan keselamatan data

- Penghapusan hanya lewat Karantina di folder data aplikasi. Isi Karantina dibuang ke Trash sistem (`shell.trashItem`) setelah 30 hhari atau atas perintah pengguna. Tidak ada `fs.unlink` pada file pengguna.
- Pemindahan lintas disk dilakukan dengan salin, verifikasi ukuran dan hash, baru hapus sumber.
- Tolak folder sistem (misalnya `/`, `/usr`, `/etc`, `C:\Windows`) sebagai target scan.
- Jangan pernah mengikuti symlink.
- Aplikasi bekerja offline penuh. Tidak ada data foto yang dikirim ke mana pun.
- Tulis log operasi (lokal) untuk keperluan debug, tanpa isi file.

## 13. Pengujian dan akurasi

**Fixture (dibuat oleh `tests/tools/makeFixtures.ts`)**

- Ambil 20 foto asli yang beragam: potret, lanskap, gelap, hitam-putih, selfie, screenshot.
- Buat variasi dari tiap foto: resize 50% dan 25%; JPEG quality 70 dan 40; kompres ala WhatsApp (sisi panjang 1600 px, quality sekitar 75); crop 5% dan 20%; rotasi 90 dan 180; cermin; dengan dan tanpa orientasi EXIF.
- Siapkan juga **20 foto berbeda tetapi suasananya mirip** (hard negatives) agar false positive ikut terukur.

**Metrik**

- Precision dan recall per jenis variasi, dicetak sebagai tabel.
- Threshold A dan B dipilih dari hasil ini, lalu dicatat di dokumen dengan angkanya.
- Batas yang diterima untuk v1: crop besar (sekitar 20%) kemungkinan tidak tertangkap dHash. Catat hasilnya. Ini alasan CLIP dipertimbangkan di v2.

**Jenis tes**

- Unit test untuk setiap modul engine.
- Tes integrasi untuk pipeline end to end di fixture.
- Tes manual dengan 5 pengguna awam (target G3).
- CI menjalankan tes di Linux dan Windows.

## 14. Packaging dan distribusi

- Windows: installer NSIS `.exe`.
- Linux: AppImage (jalan di semua distro) dan `.deb`.
- Build otomatis di GitHub Actions saat tag rilis dibuat. Build Windows hanya bisa di runner Windows.
- Hindari path hardcode. Gunakan `path` dan `pathlib`-setara di Node, dan `app.getPath()` untuk folder data.
- Ukur ukuran installer dan catat di setiap rilis.

## 15. Roadmap milestone

| Milestone | Isi | Selesai jika | Perkiraan |
| --- | --- | --- | --- |
| M0 Setup | Repo, struktur folder, lint, CI kosong, hello world Electron | CI hijau di Linux dan Windows | Hari 1-2 |
| M1 Engine exact | scanner, sizeGrouper, exactHasher, CLI | F-02 dan F-03 lolos; tes lolos | Minggu 1 |
| M2 Engine perseptual | dHash, similarity, fixture, kalibrasi | F-04 lolos; tabel precision/recall tercatat; A dan B ditetapkan | Minggu 2 |
| M3 Keamanan data | keeperPicker, quarantine, Undo | F-05, F-07, F-08 lolos | Minggu 3 |
| M4 UI | 4 layar, IPC, worker, slider | F-01, F-06, F-09 lolos; alur lengkap jalan | Minggu 3-4 |
| M5 Penyempurnaan | cache, rotasi, HEIC, i18n, pengecualian folder | F-10 sampai F-14 lolos | Minggu 5 |
| M6 Rilis | Packaging, tes pengguna awam, dokumentasi | G3 tercapai; installer Linux dan Windows berjalan | Minggu 6 |

## 16. Risiko

| Risiko | Dampak | Mitigasi |
| --- | --- | --- |
| HEIC tidak terbaca oleh `sharp` bawaan | Foto iPhone terlewat | Verifikasi di M2; siapkan fallback decoder; tampilkan file yang tidak terbaca |
| False positive pada foto gelap atau hitam-putih | Foto berbeda dianggap sama | Verifikasi tambahan (F-04 P1), hard negatives di fixture, tidak ada auto-delete |
| Efek rantai di clustering | Kelompok terlalu besar | Validasi terhadap anggota acuan (bagian 7 langkah 6) |
| UI freeze pada folder besar | Pengalaman buruk | Worker thread, progress, tes 50.000 file |
| AppImage gagal di distro lama | Pengguna tidak bisa menjalankan | Build di Ubuntu 22.04, tes di beberapa distro |
| Salah hapus | Kehilangan foto kenangan | Karantina, Undo, konfirmasi, aturan minimal 1 file per grup |
| Crop berat tidak terdeteksi | Beberapa duplikat lolos | Catat sebagai batas v1; evaluasi CLIP di v2 |

## 17. Definition of Done untuk v1

- [ ] Semua fitur P0 lolos kriteria selesai.
- [ ] Target G1 sampai G5 tercapai dan angkanya tercatat.
- [ ] Tabel benchmark akurasi ada di repo.
- [ ] Tes lolos di Linux dan Windows lewat CI.
- [ ] Installer `.exe`, AppImage, dan `.deb` berhasil dijalankan di mesin bersih.
- [ ] 5 penguji awam menyelesaikan alur tanpa bantuan.
- [ ] Tidak ada jalur kode yang menghapus file secara permanen tanpa Karantina.

## 18. Glosarium

| Istilah | Arti sederhana |
| --- | --- |
| Hash (SHA-256) | Sidik jari isi file. Isi sama berarti sidik jari sama |
| Perceptual hash (dHash) | Sidik jari berdasarkan tampilan gambar, bukan isi file |
| Jarak Hamming | Jumlah bit yang beda di antara dua hash. Makin kecil, makin mirip |
| Keeper | File yang disimpan dalam satu kelompok duplikat |
| Karantina | Folder penampung sementara sebelum file benar-benar dibuang ke Trash |
| Worker thread | Pekerja terpisah supaya proses berat tidak membuat UI macet |
| Fixture | Folder tes berisi foto asli dan variasinya |
| Hard negative | Pasangan foto yang berbeda tetapi mirip, dipakai untuk menguji false positive |
| CLIP | Model AI yang memahami isi gambar. Ditunda ke v2 |
