export type FileKind = 'image' | 'other';

export interface FileEntry {
  id: string; // hash dari path
  path: string; // path absolut
  name: string;
  size: number; // byte
  mtimeMs: number; // waktu modifikasi
  ext: string; // huruf kecil, tanpa titik
  kind: FileKind;
  width?: number; // hanya gambar
  height?: number;
  exifDate?: string; // ISO, jika ada
  sha256?: string;
  dhash?: string; // 64 bit, hex 16 karakter
  readError?: string; // diisi jika file tidak bisa dibaca
}

export type MatchType = 'exact' | 'similar';

export interface DuplicateGroup {
  id: string;
  matchType: MatchType;
  members: FileEntry[];
  keeperId: string; // id file yang disimpan
  distance?: number; // jarak Hamming maksimum dalam grup
  reclaimableBytes: number; // total ukuran non-keeper
}

export interface CleanReportItem {
  originalPath: string;
  quarantinePath: string;
  size?: number;
}

export interface CleanReport {
  id: string;
  createdAt: string;
  movedCount: number;
  freedBytes: number;
  items: CleanReportItem[];
}

export type SimilarityLevel = 'exact' | 'veryClose' | 'close';

export interface ScanOptions {
  folders: string[];
  excludeFolders: string[];
  includeHidden: boolean;
  similarity: SimilarityLevel;
}

export type ScanPhase = 'scanning' | 'grouping' | 'hashing' | 'perceptual' | 'clustering' | 'done';

export interface ScanProgress {
  phase: ScanPhase;
  processed: number;
  total: number;
}
