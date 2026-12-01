# Benchmark & Kalibrasi M2 (Engine Perseptual)

- **Tanggal:** Desember 2026
- **Sumber fixture:** `synthetic` (20 foto beragam x 11 variasi = 220 positif; 20 hard negatives + pasangan antar-asli = 590 negatif)
- **Catatan:** Saat `tests/source-photos/diverse/` dan `tests/source-photos/hard-negatives/` masing-masing diisi >= 20 foto nyata lokal, jalankan ulang `npm run calibrate` untuk mengkalibrasi ulang pada koleksi foto dunia nyata.

## Hasil Kalibrasi Threshold Hamming (`dHash` 64-bit + Orientasi + Verifikasi Visual)

| Threshold | Core Recall | Precision | False Positives (dari 590) | Catatan |
| --- | --- | --- | --- | --- |
| 0 | 71.7% | 100.00% | 0 | Terlalu ketat untuk kompresi/resize |
| 3 | 97.2% | 100.00% | 0 | Memenuhi G2, beberapa resize 25% hampir lolos |
| 4 | 99.4% | 100.00% | 0 | |
| **5 (A — Mirip banget)** | **100.0%** | **100.00%** | **0** | **Ditetapkan untuk `veryClose`** |
| 6 | 100.0% | 100.00% | 0 | |
| 7 | 100.0% | 100.00% | 0 | |
| **8 (B — Agak mirip)** | **100.0%** | **100.00%** | **0** | **Ditetapkan untuk `close`** |
| 9 | 100.0% | 98.48% | 3 | Mulai muncul false positive |
| 10 | 100.0% | 98.50% | 3 | |
| 12 | 100.0% | 98.02% | 4 | |

## Recall per Jenis Variasi

| Variasi | T = 5 (`veryClose`) | T = 8 (`close`) |
| --- | --- | --- |
| `resize_50` | 100.0% (20/20) | 100.0% (20/20) |
| `resize_25` | 100.0% (20/20) | 100.0% (20/20) |
| `jpeg_q70` | 100.0% (20/20) | 100.0% (20/20) |
| `jpeg_q40` | 100.0% (20/20) | 100.0% (20/20) |
| `whatsapp` (1600px, q75) | 100.0% (20/20) | 100.0% (20/20) |
| `rot_90` | 100.0% (20/20) | 100.0% (20/20) |
| `rot_180` | 100.0% (20/20) | 100.0% (20/20) |
| `flip_h` | 100.0% (20/20) | 100.0% (20/20) |
| `exif_rot_90` | 100.0% (20/20) | 100.0% (20/20) |
| `crop_5` | 35.0% (7/20) | 65.0% (13/20) |
| `crop_20` | 0.0% (0/20) | 0.0% (0/20) |

Catatan batas v1 sesuai PRD bagian 13: crop besar 20% tidak tertangkap dHash (kandidat evaluasi CLIP di v2).

## Benchmark Skalabilitas Indeks (50.000 Hash 64-bit)

Implementasi `MultiIndexHash64` (4x16-bit pigeonhole + Uint32 zero-BigInt hot loop):
- Build index 50.000 hash: **63.6 ms**
- 50.000 query radius `T = 5`: **648.1 ms**
- 50.000 query radius `T = 8`: **4.32 s**
