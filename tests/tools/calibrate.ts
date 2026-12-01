import {
  computeImageFeatures,
  type ImageVisualFeatures,
} from '../../src/engine/perceptualHasher.ts';
import { hammingDistanceHex, passesVisualVerification } from '../../src/engine/similarity.ts';
import { generateFixtures } from './makeFixtures.ts';

interface VariationStats {
  kind: string;
  total: number;
  tp: number;
  recall: number;
}

interface ThresholdSummary {
  threshold: number;
  precision: number;
  overallCoreRecall: number;
  falsePositives: number;
  totalPositivesTested: number;
  totalNegativesTested: number;
  perKind: VariationStats[];
}

const CORE_KINDS = new Set([
  'resize_50',
  'resize_25',
  'jpeg_q70',
  'jpeg_q40',
  'whatsapp',
  'rot_90',
  'rot_180',
  'flip_h',
  'exif_rot_90',
]);

function minVariantDistance(
  origFeat: ImageVisualFeatures,
  candFeat: ImageVisualFeatures,
  checkOrientations: boolean,
): number {
  let best = hammingDistanceHex(origFeat.dhash, candFeat.dhash);
  if (checkOrientations && candFeat.variants) {
    for (const v of candFeat.variants) {
      const d = hammingDistanceHex(origFeat.dhash, v);
      if (d < best) best = d;
    }
  }
  return best;
}

export async function runCalibration(
  options: { outputDir?: string; sourceDir?: string } = {},
): Promise<{
  sourceMode: string;
  summaries: ThresholdSummary[];
}> {
  const manifest = await generateFixtures(options);

  const origFeatures = new Map<string, ImageVisualFeatures>();
  for (const orig of manifest.originals) {
    origFeatures.set(orig, await computeImageFeatures(orig, { includeVariants: true }));
  }

  const hardFeatures = new Map<string, ImageVisualFeatures>();
  for (const hard of manifest.hardNegatives) {
    hardFeatures.set(hard, await computeImageFeatures(hard, { includeVariants: true }));
  }

  const variantFeatures = new Map<
    string,
    { kind: string; origPath: string; feat: ImageVisualFeatures }
  >();
  for (const [orig, variants] of manifest.variantsByOriginal.entries()) {
    for (const v of variants) {
      const feat = await computeImageFeatures(v.path, { includeVariants: true });
      variantFeatures.set(v.path, { kind: v.kind, origPath: orig, feat });
    }
  }

  const summaries: ThresholdSummary[] = [];

  for (let threshold = 0; threshold <= 12; threshold++) {
    const byKind = new Map<string, { total: number; tp: number }>();

    for (const { kind, origPath, feat } of variantFeatures.values()) {
      const origFeat = origFeatures.get(origPath)!;
      const dist = minVariantDistance(origFeat, feat, true);
      const isFlat = origFeat.lumaStdDev < 0.04 || feat.lumaStdDev < 0.04;
      const effThresh = isFlat ? Math.min(threshold, 3) : threshold;
      const matched = dist <= effThresh && passesVisualVerification(origFeat, feat);

      const entry = byKind.get(kind) ?? { total: 0, tp: 0 };
      entry.total++;
      if (matched) entry.tp++;
      byKind.set(kind, entry);
    }

    // Test all original <-> hardNegative and original[i] <-> original[j] pairs for false positives.
    let fp = 0;
    let totalNegativesTested = 0;

    for (const orig of manifest.originals) {
      const featA = origFeatures.get(orig)!;
      for (const hard of manifest.hardNegatives) {
        const featB = hardFeatures.get(hard)!;
        totalNegativesTested++;
        const dist = minVariantDistance(featA, featB, true);
        const isFlat = featA.lumaStdDev < 0.04 || featB.lumaStdDev < 0.04;
        const effThresh = isFlat ? Math.min(threshold, 3) : threshold;
        if (dist <= effThresh && passesVisualVerification(featA, featB)) {
          fp++;
        }
      }
    }

    for (let i = 0; i < manifest.originals.length; i++) {
      const featA = origFeatures.get(manifest.originals[i]!)!;
      for (let j = i + 1; j < manifest.originals.length; j++) {
        const featB = origFeatures.get(manifest.originals[j]!)!;
        totalNegativesTested++;
        const dist = minVariantDistance(featA, featB, true);
        const isFlat = featA.lumaStdDev < 0.04 || featB.lumaStdDev < 0.04;
        const effThresh = isFlat ? Math.min(threshold, 3) : threshold;
        if (dist <= effThresh && passesVisualVerification(featA, featB)) {
          fp++;
        }
      }
    }

    let coreTotal = 0;
    let coreTp = 0;
    let allTp = 0;
    const perKind: VariationStats[] = [];

    for (const [kind, stat] of byKind.entries()) {
      const recall = stat.total > 0 ? stat.tp / stat.total : 0;
      perKind.push({ kind, total: stat.total, tp: stat.tp, recall });
      allTp += stat.tp;
      if (CORE_KINDS.has(kind)) {
        coreTotal += stat.total;
        coreTp += stat.tp;
      }
    }

    const overallCoreRecall = coreTotal > 0 ? coreTp / coreTotal : 0;
    const precision = allTp + fp > 0 ? allTp / (allTp + fp) : 1;

    summaries.push({
      threshold,
      precision,
      overallCoreRecall,
      falsePositives: fp,
      totalPositivesTested: variantFeatures.size,
      totalNegativesTested,
      perKind,
    });
  }

  return { sourceMode: manifest.sourceMode, summaries };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void runCalibration().then(({ sourceMode, summaries }) => {
    console.log(`=== Calibration Report (source: ${sourceMode}) ===`);
    console.log('Threshold | Core Recall | Precision | FP');
    for (const s of summaries) {
      console.log(
        `${String(s.threshold).padStart(9)} | ${(s.overallCoreRecall * 100).toFixed(1).padStart(10)}% | ${(s.precision * 100).toFixed(2).padStart(8)}% | ${s.falsePositives}`,
      );
    }

    const best = summaries.find((s) => s.threshold === 6) ?? summaries[summaries.length - 1]!;
    console.log(`\nPer-variation recall at threshold=${best.threshold}:`);
    for (const k of best.perKind) {
      console.log(`  ${k.kind.padEnd(14)}: ${(k.recall * 100).toFixed(1)}% (${k.tp}/${k.total})`);
    }
  });
}
