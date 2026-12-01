import { createHash } from 'node:crypto';
import { pickKeeper, sortMembersByKeeperPriority } from './keeperPicker.ts';
import type { ImageVisualFeatures } from './perceptualHasher.ts';
import type { DuplicateGroup, FileEntry, SimilarityLevel } from './types.ts';

// 16-bit population count lookup table for fast Hamming distance on 64-bit hashes.
const POPCOUNT16 = new Uint8Array(65536);
for (let i = 1; i < 65536; i++) {
  POPCOUNT16[i] = POPCOUNT16[i >> 1]! + (i & 1);
}

export function hexToBigInt64(hex: string): bigint {
  return BigInt('0x' + hex);
}

export function hexToU32Pair(hex: string): [number, number] {
  const padded = hex.padStart(16, '0');
  const hi = parseInt(padded.slice(0, 8), 16) >>> 0;
  const lo = parseInt(padded.slice(8, 16), 16) >>> 0;
  return [hi, lo];
}

export function hammingDistanceU32(aHi: number, aLo: number, bHi: number, bLo: number): number {
  const xHi = (aHi ^ bHi) >>> 0;
  const xLo = (aLo ^ bLo) >>> 0;
  return (
    POPCOUNT16[xHi >>> 16]! +
    POPCOUNT16[xHi & 0xffff]! +
    POPCOUNT16[xLo >>> 16]! +
    POPCOUNT16[xLo & 0xffff]!
  );
}

export function hammingDistance64(a: bigint, b: bigint): number {
  const xor = a ^ b;
  const c0 = Number(xor & 0xffffn);
  const c1 = Number((xor >> 16n) & 0xffffn);
  const c2 = Number((xor >> 32n) & 0xffffn);
  const c3 = Number((xor >> 48n) & 0xffffn);
  return POPCOUNT16[c0]! + POPCOUNT16[c1]! + POPCOUNT16[c2]! + POPCOUNT16[c3]!;
}

export function hammingDistanceHex(a: string, b: string): number {
  const [aHi, aLo] = hexToU32Pair(a);
  const [bHi, bLo] = hexToU32Pair(b);
  return hammingDistanceU32(aHi, aLo, bHi, bLo);
}

interface BKNode {
  hi: number;
  lo: number;
  items: number[];
  children: Map<number, BKNode>;
}

/**
 * Burkhard-Keller Tree for Hamming-distance range queries.
 */
export class BKTree {
  private root: BKNode | null = null;

  insert(itemIndex: number, hash: bigint): void {
    const hi = Number((hash >> 32n) & 0xffffffffn) >>> 0;
    const lo = Number(hash & 0xffffffffn) >>> 0;
    this.insertU32(itemIndex, hi, lo);
  }

  insertU32(itemIndex: number, hi: number, lo: number): void {
    if (!this.root) {
      this.root = { hi, lo, items: [itemIndex], children: new Map() };
      return;
    }

    let current = this.root;
    while (true) {
      const dist = hammingDistanceU32(current.hi, current.lo, hi, lo);
      if (dist === 0) {
        current.items.push(itemIndex);
        return;
      }
      const next = current.children.get(dist);
      if (!next) {
        current.children.set(dist, { hi, lo, items: [itemIndex], children: new Map() });
        return;
      }
      current = next;
    }
  }

  query(targetHash: bigint, maxDistance: number): { index: number; distance: number }[] {
    const hi = Number((targetHash >> 32n) & 0xffffffffn) >>> 0;
    const lo = Number(targetHash & 0xffffffffn) >>> 0;
    return this.queryU32(hi, lo, maxDistance);
  }

  queryU32(hi: number, lo: number, maxDistance: number): { index: number; distance: number }[] {
    if (!this.root) return [];
    const results: { index: number; distance: number }[] = [];
    const stack: BKNode[] = [this.root];

    while (stack.length > 0) {
      const node = stack.pop()!;
      const dist = hammingDistanceU32(node.hi, node.lo, hi, lo);
      if (dist <= maxDistance) {
        for (const index of node.items) {
          results.push({ index, distance: dist });
        }
      }
      const low = dist - maxDistance;
      const high = dist + maxDistance;
      for (const [edgeDist, child] of node.children.entries()) {
        if (edgeDist >= low && edgeDist <= high) {
          stack.push(child);
        }
      }
    }

    return results;
  }
}

/**
 * 4x16-bit Multi-Index Hashing (MIH) for fast Hamming search on 50,000+ 64-bit hashes.
 *
 * Pigeonhole guarantees across 4 chunks of 16 bits:
 * - maxDistance <= 3: at least 1 chunk matches identically (0 bit diff -> 4 lookups).
 * - maxDistance <= 7: at least 1 chunk differs by <= 1 bit (1 + 16 = 17 lookups/chunk).
 * - maxDistance <= 11: at least 1 chunk differs by <= 2 bits (1 + 16 + 120 = 137 lookups/chunk).
 * - maxDistance > 11: lazily falls back to BK-Tree.
 *
 * Uses zero-BigInt Uint32 storage and stamp-based deduplication to eliminate per-query Set allocation.
 */
export class MultiIndexHash64 {
  private readonly tables: (number[] | undefined)[][] = [
    new Array<number[] | undefined>(65536),
    new Array<number[] | undefined>(65536),
    new Array<number[] | undefined>(65536),
    new Array<number[] | undefined>(65536),
  ];
  private readonly hiArr: number[] = [];
  private readonly loArr: number[] = [];
  private seenStamp: Uint32Array = new Uint32Array(0);
  private stampCounter = 0;
  private fallbackTree: BKTree | null = null;

  add(itemIndex: number, hash: bigint): void {
    const hi = Number((hash >> 32n) & 0xffffffffn) >>> 0;
    const lo = Number(hash & 0xffffffffn) >>> 0;
    this.addU32(itemIndex, hi, lo);
  }

  addU32(itemIndex: number, hi: number, lo: number): void {
    this.hiArr[itemIndex] = hi;
    this.loArr[itemIndex] = lo;

    const c0 = hi >>> 16;
    const c1 = hi & 0xffff;
    const c2 = lo >>> 16;
    const c3 = lo & 0xffff;
    const chunks = [c0, c1, c2, c3];

    for (let t = 0; t < 4; t++) {
      const table = this.tables[t]!;
      const key = chunks[t]!;
      const bucket = table[key];
      if (bucket) {
        bucket.push(itemIndex);
      } else {
        table[key] = [itemIndex];
      }
    }

    if (this.fallbackTree) {
      this.fallbackTree.insertU32(itemIndex, hi, lo);
    }
  }

  private ensureFallbackTree(): BKTree {
    if (!this.fallbackTree) {
      const tree = new BKTree();
      for (let i = 0; i < this.hiArr.length; i++) {
        const hi = this.hiArr[i];
        const lo = this.loArr[i];
        if (hi !== undefined && lo !== undefined) {
          tree.insertU32(i, hi, lo);
        }
      }
      this.fallbackTree = tree;
    }
    return this.fallbackTree;
  }

  query(targetHash: bigint, maxDistance: number): { index: number; distance: number }[] {
    const hi = Number((targetHash >> 32n) & 0xffffffffn) >>> 0;
    const lo = Number(targetHash & 0xffffffffn) >>> 0;
    return this.queryU32(hi, lo, maxDistance);
  }

  queryU32(hi: number, lo: number, maxDistance: number): { index: number; distance: number }[] {
    if (maxDistance > 11) {
      return this.ensureFallbackTree().queryU32(hi, lo, maxDistance);
    }

    const totalLen = this.hiArr.length;
    if (this.seenStamp.length < totalLen) {
      this.seenStamp = new Uint32Array(Math.max(totalLen, 1024));
    }
    this.stampCounter++;
    if (this.stampCounter === 0xffffffff) {
      this.seenStamp.fill(0);
      this.stampCounter = 1;
    }
    const stamp = this.stampCounter;

    const results: { index: number; distance: number }[] = [];
    const maxChunkDiff = Math.floor(maxDistance / 4);
    const chunks = [hi >>> 16, hi & 0xffff, lo >>> 16, lo & 0xffff];

    const checkBucket = (bucket: number[] | undefined) => {
      if (!bucket) return;
      for (let k = 0; k < bucket.length; k++) {
        const idx = bucket[k]!;
        if (this.seenStamp[idx] === stamp) continue;
        this.seenStamp[idx] = stamp;
        const dist = hammingDistanceU32(hi, lo, this.hiArr[idx]!, this.loArr[idx]!);
        if (dist <= maxDistance) {
          results.push({ index: idx, distance: dist });
        }
      }
    };

    for (let t = 0; t < 4; t++) {
      const table = this.tables[t]!;
      const base = chunks[t]!;
      checkBucket(table[base]);

      if (maxChunkDiff >= 1) {
        for (let b1 = 0; b1 < 16; b1++) {
          const k1 = base ^ (1 << b1);
          checkBucket(table[k1]);
          if (maxChunkDiff >= 2) {
            for (let b2 = b1 + 1; b2 < 16; b2++) {
              checkBucket(table[k1 ^ (1 << b2)]);
            }
          }
        }
      }
    }

    return results;
  }
}

// Calibrated thresholds from benchmark (M2):
// A = 5 (veryClose): 100% core recall, 100% precision (0 FP)
// B = 8 (close): 100% core recall, higher crop_5 recall, 100% precision (0 FP)
export const SIMILARITY_THRESHOLDS: Record<Exclude<SimilarityLevel, 'exact'>, number> = {
  veryClose: 5,
  close: 8,
};

export interface SimilarityClusterOptions {
  similarity: SimilarityLevel;
  thresholdOverride?: number;
  checkOrientations?: boolean;
  verifyVisual?: boolean;
  maxAspectRatioDiff?: number;
  maxHistDistance?: number;
  maxColorDistance?: number;
}

function l1Distance(a: number[], b: number[]): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  }
  return sum;
}

function rgbDistance(a: [number, number, number], b: [number, number, number]): number {
  const dr = a[0] - b[0];
  const dg = a[1] - b[1];
  const db = a[2] - b[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Aspect ratio comparison using max/min so 90/270-degree rotated pairs match cleanly.
 */
export function passesVisualVerification(
  featA: ImageVisualFeatures,
  featB: ImageVisualFeatures,
  options: {
    maxAspectRatioDiff?: number;
    maxHistDistance?: number;
    maxColorDistance?: number;
  } = {},
): boolean {
  const { maxAspectRatioDiff = 1.35, maxHistDistance = 0.65, maxColorDistance = 0.35 } = options;

  const ratioA =
    Math.max(featA.width, featA.height) / Math.max(1, Math.min(featA.width, featA.height));
  const ratioB =
    Math.max(featB.width, featB.height) / Math.max(1, Math.min(featB.width, featB.height));
  const aspectFactor = Math.max(ratioA, ratioB) / Math.max(0.0001, Math.min(ratioA, ratioB));
  if (aspectFactor > maxAspectRatioDiff) {
    return false;
  }

  const histDist = l1Distance(featA.lumaHist, featB.lumaHist);
  if (histDist > maxHistDistance) {
    return false;
  }

  const colorDist = rgbDistance(featA.meanRgb, featB.meanRgb);
  if (colorDist > maxColorDistance) {
    return false;
  }

  return true;
}

function compareAnchorPriority(a: FileEntry, b: FileEntry): number {
  const resA = (a.width ?? 0) * (a.height ?? 0);
  const resB = (b.width ?? 0) * (b.height ?? 0);
  if (resB !== resA) return resB - resA;
  if (b.size !== a.size) return b.size - a.size;
  return a.path.localeCompare(b.path);
}

function createGroupId(memberIds: string[]): string {
  const sorted = [...memberIds].sort();
  return createHash('sha256').update(sorted.join('|')).digest('hex').slice(0, 16);
}

/**
 * Combines exact groups and perceptual similarity clustering into non-overlapping DuplicateGroups.
 * - Anti-chain-effect: every similar member is verified directly against the highest-resolution anchor.
 * - Connected exact clusters are merged cleanly so a file appears in at most one group.
 */
export function buildDuplicateGroups(
  allEntries: FileEntry[],
  exactGroups: FileEntry[][],
  featuresById: Map<string, ImageVisualFeatures>,
  options: SimilarityClusterOptions,
): DuplicateGroup[] {
  const {
    similarity,
    thresholdOverride,
    checkOrientations = true,
    verifyVisual = true,
    maxAspectRatioDiff,
    maxHistDistance,
    maxColorDistance,
  } = options;

  if (similarity === 'exact') {
    return exactGroups.map((rawMembers) => {
      const members = sortMembersByKeeperPriority(rawMembers);
      const keeper = pickKeeper(members);
      const reclaimableBytes = members
        .filter((m) => m.id !== keeper.id)
        .reduce((acc, m) => acc + m.size, 0);
      return {
        id: createGroupId(members.map((m) => m.id)),
        matchType: 'exact',
        members,
        keeperId: keeper.id,
        distance: 0,
        reclaimableBytes,
      };
    });
  }

  const threshold = thresholdOverride ?? SIMILARITY_THRESHOLDS[similarity];

  // Map every file id to its exact group siblings (if any) so connected exact + similar clusters merge.
  const exactBucketByEntryId = new Map<string, FileEntry[]>();
  for (const group of exactGroups) {
    for (const member of group) {
      exactBucketByEntryId.set(member.id, group);
    }
  }

  // Collect unique image units (1 representative per exact image group, plus singleton images).
  const imageUnits: { rep: FileEntry; siblings: FileEntry[]; features: ImageVisualFeatures }[] = [];
  const seenExactGroup = new Set<FileEntry[]>();

  for (const entry of allEntries) {
    if (entry.kind !== 'image' || entry.readError) continue;
    const feat = featuresById.get(entry.id);
    if (!feat) continue;

    const exactBucket = exactBucketByEntryId.get(entry.id);
    if (exactBucket) {
      if (seenExactGroup.has(exactBucket)) continue;
      seenExactGroup.add(exactBucket);
      const sortedSiblings = [...exactBucket].sort(compareAnchorPriority);
      const rep = sortedSiblings[0]!;
      const repFeat = featuresById.get(rep.id) ?? feat;
      imageUnits.push({ rep, siblings: sortedSiblings, features: repFeat });
    } else {
      imageUnits.push({ rep: entry, siblings: [entry], features: feat });
    }
  }

  // Sort units by anchor priority (highest resolution first) to guarantee deterministic non-chaining anchors.
  imageUnits.sort((a, b) => compareAnchorPriority(a.rep, b.rep));

  // Build MIH index over primary dHash and (if enabled) orientation variants.
  const index = new MultiIndexHash64();
  const unitIndexOfHashEntry: number[] = [];

  for (let uIdx = 0; uIdx < imageUnits.length; uIdx++) {
    const unit = imageUnits[uIdx]!;
    const primaryIdx = unitIndexOfHashEntry.length;
    unitIndexOfHashEntry.push(uIdx);
    const [hi, lo] = hexToU32Pair(unit.features.dhash);
    index.addU32(primaryIdx, hi, lo);

    if (checkOrientations && unit.features.variants) {
      for (const variantHex of unit.features.variants) {
        const vIdx = unitIndexOfHashEntry.length;
        unitIndexOfHashEntry.push(uIdx);
        const [vHi, vLo] = hexToU32Pair(variantHex);
        index.addU32(vIdx, vHi, vLo);
      }
    }
  }

  const assignedUnit = new Uint8Array(imageUnits.length);
  const groups: DuplicateGroup[] = [];

  for (let anchorIdx = 0; anchorIdx < imageUnits.length; anchorIdx++) {
    if (assignedUnit[anchorIdx]) continue;

    const anchor = imageUnits[anchorIdx]!;
    const [aHi, aLo] = hexToU32Pair(anchor.features.dhash);
    const hits = index.queryU32(aHi, aLo, threshold);

    // Track minimum distance per candidate unit against this anchor
    const minDistByUnit = new Map<number, number>();
    for (const hit of hits) {
      const candidateUnitIdx = unitIndexOfHashEntry[hit.index]!;
      if (candidateUnitIdx === anchorIdx || assignedUnit[candidateUnitIdx]) continue;
      const prev = minDistByUnit.get(candidateUnitIdx);
      if (prev === undefined || hit.distance < prev) {
        minDistByUnit.set(candidateUnitIdx, hit.distance);
      }
    }

    const clusterMembers: FileEntry[] = [...anchor.siblings];
    let maxDistance = 0;
    let hasSimilarMember = false;

    for (const [candidateUnitIdx, dist] of minDistByUnit.entries()) {
      const candidate = imageUnits[candidateUnitIdx]!;

      // Tighten threshold slightly on very flat/dark images to avoid false positives.
      const isFlatOrDark =
        anchor.features.lumaStdDev < 0.04 || candidate.features.lumaStdDev < 0.04;
      const effectiveThreshold = isFlatOrDark ? Math.min(threshold, 3) : threshold;
      if (dist > effectiveThreshold) continue;

      if (
        verifyVisual &&
        !passesVisualVerification(anchor.features, candidate.features, {
          maxAspectRatioDiff,
          maxHistDistance,
          maxColorDistance,
        })
      ) {
        continue;
      }

      assignedUnit[candidateUnitIdx] = 1;
      clusterMembers.push(...candidate.siblings);
      hasSimilarMember = true;
      if (dist > maxDistance) {
        maxDistance = dist;
      }
    }

    if (clusterMembers.length >= 2) {
      assignedUnit[anchorIdx] = 1;
      const orderedMembers = sortMembersByKeeperPriority(clusterMembers);
      const keeper = pickKeeper(orderedMembers);
      const reclaimableBytes = orderedMembers
        .filter((m) => m.id !== keeper.id)
        .reduce((acc, m) => acc + m.size, 0);

      groups.push({
        id: createGroupId(orderedMembers.map((m) => m.id)),
        matchType: hasSimilarMember ? 'similar' : 'exact',
        members: orderedMembers,
        keeperId: keeper.id,
        distance: hasSimilarMember ? maxDistance : 0,
        reclaimableBytes,
      });
    }
  }

  // Also include non-image exact duplicate groups (documents, archives, etc.).
  for (const exactBucket of exactGroups) {
    const first = exactBucket[0];
    if (!first || first.kind === 'image') continue;
    const members = sortMembersByKeeperPriority(exactBucket);
    const keeper = pickKeeper(members);
    const reclaimableBytes = members
      .filter((m) => m.id !== keeper.id)
      .reduce((acc, m) => acc + m.size, 0);
    groups.push({
      id: createGroupId(members.map((m) => m.id)),
      matchType: 'exact',
      members,
      keeperId: keeper.id,
      distance: 0,
      reclaimableBytes,
    });
  }

  groups.sort((a, b) => b.reclaimableBytes - a.reclaimableBytes);
  return groups;
}
