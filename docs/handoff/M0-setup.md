# Handoff M0 — Setup Proyek & Fondasi

## Tujuan
Menyiapkan repository, struktur proyek sesuai `docs/PRD.md` bagian 6, aturan isolasi `src/engine/`, pipeline lint/format/typecheck/test/build, skeleton Electron + React + Tailwind v4, serta konfigurasi CI GitHub Actions lintas OS (Linux & Windows) dan arsitektur (`x64` & `arm64`).

## Apa yang Sudah Dikerjakan
- Inisialisasi Git di root workspace dan menyalin PRD ke `docs/PRD.md`.
- Membuat `package.json` menggunakan `npm` dengan stack utama:
  - Electron `^45.5.0`, `electron-vite ^6.0.0`, `electron-builder ^26.18.0`
  - React `^19.3.1`, Vite `8.x`, Tailwind CSS v4 (`@tailwindcss/vite`), Zustand `^5.1.0`
  - Engine dependencies: `sharp ^0.35.6`, `better-sqlite3 ^13.2.0`
  - Tooling: TypeScript `^5.9.3` (strict + `noUncheckedIndexedAccess`), ESLint `^10`, `typescript-eslint ^8.74.0`, Prettier `^3.8.1`, Vitest `^5.1.2`
- Konfigurasi isolasi engine di `eslint.config.mjs`: melarang `src/engine/**` meng-import `electron`, `react`, atau `react-dom`.
- Membuat `tsconfig.json` (project references `tsconfig.node.json` & `tsconfig.web.json`), `electron.vite.config.ts`, `electron-builder.yml` (dengan `asarUnpack` untuk `sharp`, `@img/*`, dan `better-sqlite3`), dan `.github/workflows/ci.yml`.
- Skeleton Hello World:
  - `src/engine/types.ts` (kontrak tipe data dari PRD bagian 10)
  - `src/main/index.ts` (window dengan `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`)
  - `src/preload/index.ts` (`contextBridge` dengan `ping`)
  - `src/renderer/` (React + Tailwind + kerangka `i18n/id.json` & `en.json`)
  - `tests/engine/smoke.test.ts`

## Verifikasi & Hasil Tes
Semua perintah berikut berjalan sukses (exit code 0):
- `npm run lint` -> lolos tanpa error/warning
- `npm run format:check` -> lolos
- `npm run typecheck` -> lolos (`tsconfig.node.json` dan `tsconfig.web.json`)
- `npm test` -> 1 file test, 3/3 test lolos (`sharp` in-memory PNG, `better-sqlite3` in-memory DB, tipe `FileEntry`)
- `npm run build` -> menghasilkan `out/main/index.js`, `out/preload/index.js`, dan `out/renderer/`
- `ELECTRON_RUN_AS_NODE=1 npx electron -e "..."` -> kedua native module `sharp` dan `better-sqlite3` berhasil di-load oleh runtime Electron v45.5.0.

## Catatan Penting untuk Lanjutan (AI / Developer Lain)
1. **Batas Versi TypeScript**: `typescript-eslint@8.74.0` membatasi peer dependency `typescript` ke `<6.1.0`. Jangan upgrade ke TypeScript 7 (`tsgo`) sebelum `typescript-eslint` mendukungnya.
2. **Peringatan Sharp di Electron Linux**: Saat Electron memuat `sharp`, muncul warning `[SharpElectronLinux] Warning: Binaries provided by Electron for use on Linux may be incompatible with sharp`. Saat mengimplementasikan `worker.ts` dan preview gambar di M4, uji pemrosesan gambar nyata di dalam Electron GUI Linux (bukan hanya Vitest di Node) untuk memastikan tidak ada segfault allocator/libvips; jika bermasalah pada AppImage/Linux tertentu, pertimbangkan menjalankan worker via `utilityProcess` atau child Node/konfigurasi `LD_PRELOAD` / `sharp.concurrency()`.
3. **CI Matrix ARM64**: `.github/workflows/ci.yml` mendefinisikan job `package` dengan `ubuntu-22.04-arm` dan `windows-11-arm` (hanya jalan pada tag `v*` atau `workflow_dispatch`). Jika repo GitHub berada di paket/organisasi tanpa runner ARM64 hosted, sesuaikan strategi runner ARM64 tersebut sebelum rilis tag.
4. **Direktori Ter-gitignore**: `tests/fixtures/` dan `tests/source-photos/` di-gitignore; aset foto lokal pengguna untuk kalibrasi M2 akan diletakkan di `tests/source-photos/`.
5. **Milestone Berikutnya**: M1 Engine exact (`scanner.ts`, `sizeGrouper.ts`, `exactHasher.ts`, CLI/pipeline exact) untuk memenuhi F-02 dan F-03.
