import { findExactDuplicates } from './exactHasher.ts';
import { scanFolders } from './scanner.ts';
import { groupBySize } from './sizeGrouper.ts';

function parseArgs(argv: string[]): {
  folders: string[];
  excludeFolders: string[];
  includeHidden: boolean;
} {
  const folders: string[] = [];
  const excludeFolders: string[] = [];
  let includeHidden = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--include-hidden') {
      includeHidden = true;
    } else if (arg === '--exclude') {
      const next = argv[++i];
      if (next) excludeFolders.push(next);
    } else if (!arg.startsWith('-')) {
      folders.push(arg);
    }
  }

  return { folders, excludeFolders, includeHidden };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.folders.length === 0) {
    console.error(
      'Usage: node src/engine/cli.ts <folder> [moreFolders...] [--include-hidden] [--exclude <dir>]',
    );
    process.exitCode = 1;
    return;
  }

  const scan = await scanFolders(args);
  const sizeBuckets = groupBySize(scan.entries);
  const exact = await findExactDuplicates(sizeBuckets);

  let reclaimable = 0;
  for (const group of exact.exactGroups) {
    const unitSize = group[0]?.size ?? 0;
    reclaimable += unitSize * (group.length - 1);
  }

  console.log(`Scanned files: ${scan.entries.length}`);
  console.log(`Size-matched candidates: ${sizeBuckets.reduce((acc, g) => acc + g.length, 0)}`);
  console.log(`Exact duplicate groups: ${exact.exactGroups.length}`);
  console.log(`Reclaimable bytes: ${formatBytes(reclaimable)}`);

  if (scan.errors.length + exact.errors.length > 0) {
    console.log(`Errors: ${scan.errors.length + exact.errors.length}`);
  }

  for (let i = 0; i < exact.exactGroups.length; i++) {
    const group = exact.exactGroups[i]!;
    console.log(`\n[Group ${i + 1}] ${group.length} files x ${formatBytes(group[0]?.size ?? 0)}`);
    for (const member of group) {
      console.log(`  - ${member.path}`);
    }
  }
}

void main();
