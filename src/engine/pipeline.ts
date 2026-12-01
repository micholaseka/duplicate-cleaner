import { findExactDuplicates } from './exactHasher.ts';
import { extractPerceptualFeatures, type ImageVisualFeatures } from './perceptualHasher.ts';
import { scanFolders } from './scanner.ts';
import { buildDuplicateGroups } from './similarity.ts';
import { groupBySize } from './sizeGrouper.ts';
import type {
  DuplicateGroup,
  FileEntry,
  ScanOptions,
  ScanProgress,
  SimilarityLevel,
} from './types.ts';

export interface ScanPipelineSnapshot {
  entries: FileEntry[];
  exactGroups: FileEntry[][];
  featuresById: Map<string, ImageVisualFeatures>;
}

export interface ScanPipelineResult {
  groups: DuplicateGroup[];
  snapshot: ScanPipelineSnapshot;
  errors: { path: string; message: string }[];
  aborted: boolean;
}

export interface RunPipelineHooks {
  signal?: AbortSignal;
  onProgress?: (progress: ScanProgress) => void;
}

export async function runScanPipeline(
  options: ScanOptions,
  hooks: RunPipelineHooks = {},
): Promise<ScanPipelineResult> {
  const { signal, onProgress } = hooks;
  const allErrors: { path: string; message: string }[] = [];

  const scanRes = await scanFolders(
    {
      folders: options.folders,
      excludeFolders: options.excludeFolders,
      includeHidden: options.includeHidden,
    },
    { signal, onProgress },
  );
  allErrors.push(...scanRes.errors);

  if (scanRes.aborted) {
    return {
      groups: [],
      snapshot: { entries: [], exactGroups: [], featuresById: new Map() },
      errors: allErrors,
      aborted: true,
    };
  }

  onProgress?.({ phase: 'grouping', processed: 0, total: scanRes.entries.length });
  const sizeBuckets = groupBySize(scanRes.entries);
  onProgress?.({
    phase: 'grouping',
    processed: scanRes.entries.length,
    total: scanRes.entries.length,
  });

  const exactRes = await findExactDuplicates(sizeBuckets, { signal, onProgress });
  allErrors.push(...exactRes.errors);

  if (exactRes.aborted) {
    return {
      groups: [],
      snapshot: { entries: scanRes.entries, exactGroups: [], featuresById: new Map() },
      errors: allErrors,
      aborted: true,
    };
  }

  const perceptualRes = await extractPerceptualFeatures(scanRes.entries, {
    signal,
    onProgress,
  });
  allErrors.push(...perceptualRes.errors);

  if (perceptualRes.aborted) {
    return {
      groups: [],
      snapshot: {
        entries: scanRes.entries,
        exactGroups: exactRes.exactGroups,
        featuresById: perceptualRes.featuresById,
      },
      errors: allErrors,
      aborted: true,
    };
  }

  onProgress?.({ phase: 'clustering', processed: 0, total: 1 });
  const groups = buildDuplicateGroups(
    scanRes.entries,
    exactRes.exactGroups,
    perceptualRes.featuresById,
    { similarity: options.similarity },
  );
  onProgress?.({ phase: 'clustering', processed: 1, total: 1 });
  onProgress?.({ phase: 'done', processed: 1, total: 1 });

  return {
    groups,
    snapshot: {
      entries: scanRes.entries,
      exactGroups: exactRes.exactGroups,
      featuresById: perceptualRes.featuresById,
    },
    errors: allErrors,
    aborted: false,
  };
}

/**
 * Re-clusters groups instantaneously from cached scan snapshot when the user
 * moves the "Seberapa mirip?" slider without re-scanning disk (F-09).
 */
export function reclusterFromSnapshot(
  snapshot: ScanPipelineSnapshot,
  similarity: SimilarityLevel,
): DuplicateGroup[] {
  return buildDuplicateGroups(snapshot.entries, snapshot.exactGroups, snapshot.featuresById, {
    similarity,
  });
}
