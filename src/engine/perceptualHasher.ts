import sharp from 'sharp';
import type { FileEntry, ScanProgress } from './types.ts';

export interface ImageVisualFeatures {
  dhash: string; // 16-char hex (64-bit)
  variants?: string[]; // [rot90, rot180, rot270, flipH] 16-char hex each
  width: number;
  height: number;
  exifDate?: string;
  lumaHist: number[]; // 8-bin normalized luminance histogram
  meanRgb: [number, number, number]; // normalized [0..1]
  lumaStdDev: number; // normalized [0..0.5]
}

export interface ComputeFeaturesOptions {
  includeVariants?: boolean;
}

/**
 * Extracts EXIF DateTimeOriginal (0x9003) or DateTime (0x0132) ASCII string
 * from a raw JPEG/TIFF EXIF buffer without external parser dependencies.
 */
export function parseExifDateFromBuffer(exifBuf: Buffer | undefined): string | undefined {
  if (!exifBuf || exifBuf.length < 16) return undefined;
  const text = exifBuf.toString('latin1');
  // EXIF timestamps always follow "YYYY:MM:DD HH:MM:SS"
  const match = /\b((?:19|20)\d{2}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})\b/.exec(text);
  if (!match) return undefined;
  const [, year, month, day, hour, min, sec] = match;
  const iso = `${year}-${month}-${day}T${hour}:${min}:${sec}`;
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toISOString();
}

/**
 * Computes a 64-bit difference hash (dHash) from a 9x8 single-channel greyscale buffer.
 * Each of the 8 rows compares pixel(x, y) > pixel(x + 1, y) for x in 0..7.
 */
export function computeDHashFrom9x8(pixels: Uint8Array): string {
  if (pixels.length < 72) {
    throw new Error(`Expected 72 pixels for 9x8 dHash, got ${pixels.length}`);
  }
  let hash = 0n;
  let bitIndex = 0n;
  for (let y = 0; y < 8; y++) {
    const rowOffset = y * 9;
    for (let x = 0; x < 8; x++) {
      const left = pixels[rowOffset + x]!;
      const right = pixels[rowOffset + x + 1]!;
      if (left > right) {
        hash |= 1n << bitIndex;
      }
      bitIndex++;
    }
  }
  return hash.toString(16).padStart(16, '0');
}

function computeVisualStatsFromRgb32x32(rgbPixels: Uint8Array): {
  lumaHist: number[];
  meanRgb: [number, number, number];
  lumaStdDev: number;
} {
  const pixelCount = Math.floor(rgbPixels.length / 3);
  const hist = [0, 0, 0, 0, 0, 0, 0, 0];
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumLuma = 0;
  let sumLumaSq = 0;

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 3;
    const r = rgbPixels[idx]! / 255;
    const g = rgbPixels[idx + 1]! / 255;
    const b = rgbPixels[idx + 2]! / 255;
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;

    sumR += r;
    sumG += g;
    sumB += b;
    sumLuma += luma;
    sumLumaSq += luma * luma;

    const bin = Math.min(7, Math.floor(luma * 8));
    hist[bin]!++;
  }

  const denom = Math.max(1, pixelCount);
  const meanLuma = sumLuma / denom;
  const variance = Math.max(0, sumLumaSq / denom - meanLuma * meanLuma);

  return {
    lumaHist: hist.map((count) => count / denom),
    meanRgb: [sumR / denom, sumG / denom, sumB / denom],
    lumaStdDev: Math.sqrt(variance),
  };
}

async function dhashFromOrientedBuffer(
  orientedPngOrRaw: Buffer,
  rawInfo: { width: number; height: number; channels: 1 | 2 | 3 | 4 },
  transform: 'none' | 'rot90' | 'rot180' | 'rot270' | 'flipH',
): Promise<string> {
  let pipeline = sharp(orientedPngOrRaw, { raw: rawInfo });
  if (transform === 'rot90') pipeline = pipeline.rotate(90);
  else if (transform === 'rot180') pipeline = pipeline.rotate(180);
  else if (transform === 'rot270') pipeline = pipeline.rotate(270);
  else if (transform === 'flipH') pipeline = pipeline.flop();

  const { data } = await pipeline
    .greyscale()
    .resize(9, 8, { fit: 'fill', kernel: sharp.kernel.lanczos3 })
    .raw()
    .toBuffer({ resolveWithObject: true });

  return computeDHashFrom9x8(data);
}

export async function computeImageFeatures(
  filePath: string,
  options: ComputeFeaturesOptions = {},
): Promise<ImageVisualFeatures> {
  const { includeVariants = true } = options;

  const base = sharp(filePath, { failOn: 'error' });
  const meta = await base.metadata();

  if (!meta.width || !meta.height) {
    throw new Error('Missing image dimensions in metadata');
  }

  // Orientation 5..8 swaps width and height after auto-EXIF .rotate()
  const needsDimensionSwap =
    meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
  const width = needsDimensionSwap ? meta.height : meta.width;
  const height = needsDimensionSwap ? meta.width : meta.height;
  const exifDate = parseExifDateFromBuffer(meta.exif);

  // Decode once after applying EXIF orientation into a compact 128x128 RGB buffer
  // so variants and stats never re-decode the full-resolution source file.
  const workSize = 128;
  const { data: workBuf, info: workInfo } = await sharp(filePath, { failOn: 'error' })
    .rotate()
    .resize(workSize, workSize, { fit: 'fill' })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });

  const rawInfo = {
    width: workInfo.width,
    height: workInfo.height,
    channels: workInfo.channels as 1 | 2 | 3 | 4,
  };

  const dhash = await dhashFromOrientedBuffer(workBuf, rawInfo, 'none');

  let variants: string[] | undefined;
  if (includeVariants) {
    variants = await Promise.all([
      dhashFromOrientedBuffer(workBuf, rawInfo, 'rot90'),
      dhashFromOrientedBuffer(workBuf, rawInfo, 'rot180'),
      dhashFromOrientedBuffer(workBuf, rawInfo, 'rot270'),
      dhashFromOrientedBuffer(workBuf, rawInfo, 'flipH'),
    ]);
  }

  const { data: statsBuf } = await sharp(workBuf, { raw: rawInfo })
    .resize(32, 32, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { lumaHist, meanRgb, lumaStdDev } = computeVisualStatsFromRgb32x32(statsBuf);

  return {
    dhash,
    variants,
    width,
    height,
    exifDate,
    lumaHist,
    meanRgb,
    lumaStdDev,
  };
}

export interface PerceptualBatchOptions {
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
  concurrency?: number;
  includeVariants?: boolean;
}

export interface PerceptualBatchResult {
  featuresById: Map<string, ImageVisualFeatures>;
  errors: { path: string; message: string }[];
  aborted: boolean;
}

export async function extractPerceptualFeatures(
  entries: FileEntry[],
  options: PerceptualBatchOptions = {},
): Promise<PerceptualBatchResult> {
  const { signal, onProgress, concurrency = 4, includeVariants = true } = options;
  const imageEntries = entries.filter((e) => e.kind === 'image' && !e.readError);
  const featuresById = new Map<string, ImageVisualFeatures>();
  const errors: { path: string; message: string }[] = [];

  if (imageEntries.length === 0) {
    return { featuresById, errors, aborted: false };
  }

  let index = 0;
  let processed = 0;
  const total = imageEntries.length;
  const workerCount = Math.min(Math.max(1, concurrency), total);

  const runners = Array.from({ length: workerCount }, async () => {
    while (index < total) {
      if (signal?.aborted) return;
      const entry = imageEntries[index++];
      if (!entry) break;
      try {
        const feat = await computeImageFeatures(entry.path, { includeVariants });
        entry.width = feat.width;
        entry.height = feat.height;
        entry.exifDate = feat.exifDate;
        entry.dhash = feat.dhash;
        featuresById.set(entry.id, feat);
      } catch (err) {
        const rawMessage = err instanceof Error ? err.message : String(err);
        const message =
          entry.ext === 'heic' || entry.ext === 'heif'
            ? `Format ${entry.ext.toUpperCase()} tidak bisa didekode: ${rawMessage}`
            : rawMessage;
        entry.readError = message;
        errors.push({ path: entry.path, message });
      }
      processed++;
      if (onProgress && (processed % 10 === 0 || processed === total)) {
        onProgress({ phase: 'perceptual', processed, total });
      }
    }
  });

  await Promise.all(runners);

  if (signal?.aborted) {
    return { featuresById, errors, aborted: true };
  }

  return { featuresById, errors, aborted: false };
}
