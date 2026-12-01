import { mkdir, readdir, rm, copyFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import sharp from 'sharp';

export interface FixtureManifest {
  rootDir: string;
  originals: string[];
  hardNegatives: string[];
  variantsByOriginal: Map<string, { kind: string; path: string }[]>;
  sourceMode: 'local-photos' | 'synthetic';
}

const SUPPORTED_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tiff', '.tif', '.bmp']);

async function listImages(dir: string): Promise<string[]> {
  try {
    const items = await readdir(dir, { withFileTypes: true });
    return items
      .filter((d) => d.isFile() && SUPPORTED_EXT.has(extname(d.name).toLowerCase()))
      .map((d) => join(dir, d.name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Deterministic pseudo-random generator for reproducible synthetic photos.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type SyntheticTheme = 'landscape' | 'portrait' | 'dark' | 'bw' | 'screenshot' | 'geometric';

function buildSyntheticSvg(index: number, theme: SyntheticTheme, seed: number): string {
  const rand = mulberry32(seed);
  const w = 1600;
  const h = 1080;
  const shapes: string[] = [];

  if (theme === 'landscape') {
    const hue1 = Math.floor(rand() * 360);
    const hue2 = (hue1 + 40 + Math.floor(rand() * 140)) % 360;
    const sunX = 200 + Math.floor(rand() * 1200);
    const sunY = 120 + Math.floor(rand() * 300);
    const peak1 = 350 + Math.floor(rand() * 450);
    const peak2 = 420 + Math.floor(rand() * 480);
    const peakX = 400 + Math.floor(rand() * 800);
    shapes.push(
      `<defs><linearGradient id="sky" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="hsl(${hue1},70%,58%)"/><stop offset="100%" stop-color="hsl(${hue2},65%,28%)"/></linearGradient></defs>`,
      `<rect width="${w}" height="${h}" fill="url(#sky)"/>`,
      `<circle cx="${sunX}" cy="${sunY}" r="${65 + Math.floor(rand() * 45)}" fill="hsl(${(hue1 + 180) % 360},90%,75%)"/>`,
      `<polygon points="0,${h} ${peakX},${peak1} ${w},${h}" fill="hsl(${hue2},40%,18%)"/>`,
      `<polygon points="0,${h} ${Math.floor(peakX * 0.45)},${peak2} ${Math.floor(peakX * 1.2)},${h}" fill="hsl(${hue1},35%,14%)"/>`,
    );
  } else if (theme === 'portrait') {
    const bgHue = Math.floor(rand() * 360);
    const cx = 500 + Math.floor(rand() * 600);
    const cy = 320 + Math.floor(rand() * 200);
    const headR = 120 + Math.floor(rand() * 50);
    shapes.push(
      `<rect width="${w}" height="${h}" fill="hsl(${bgHue},35%,${25 + Math.floor(rand() * 35)}%)"/>`,
      `<rect x="${cx - 340}" y="120" width="680" height="860" rx="28" fill="hsl(${(bgHue + 120) % 360},40%,48%)"/>`,
      `<circle cx="${cx}" cy="${cy}" r="${headR}" fill="hsl(28,55%,72%)"/>`,
      `<ellipse cx="${cx}" cy="${cy + 330}" rx="230" ry="200" fill="hsl(${(bgHue + 210) % 360},65%,32%)"/>`,
    );
  } else if (theme === 'dark') {
    const moonX = 200 + Math.floor(rand() * 1200);
    const moonY = 120 + Math.floor(rand() * 320);
    shapes.push(`<rect width="${w}" height="${h}" fill="#090c16"/>`);
    shapes.push(`<circle cx="${moonX}" cy="${moonY}" r="55" fill="#e5e9f0"/>`);
    for (let s = 0; s < 18; s++) {
      const sx = Math.floor(rand() * w);
      const sy = Math.floor(rand() * (h * 0.7));
      const sr = 4 + Math.floor(rand() * 10);
      shapes.push(`<circle cx="${sx}" cy="${sy}" r="${sr}" fill="#cbd5e1" opacity="0.8"/>`);
    }
    const buildY = 620 + Math.floor(rand() * 200);
    shapes.push(
      `<rect x="${Math.floor(rand() * 700)}" y="${buildY}" width="420" height="${h - buildY}" fill="#1e293b"/>`,
    );
  } else if (theme === 'bw') {
    shapes.push(`<rect width="${w}" height="${h}" fill="#f1f5f9"/>`);
    for (let k = 0; k < 10; k++) {
      const rx = Math.floor(rand() * (w - 300));
      const ry = Math.floor(rand() * (h - 220));
      const rw = 120 + Math.floor(rand() * 380);
      const rh = 90 + Math.floor(rand() * 300);
      const shade = Math.floor(rand() * 180);
      shapes.push(
        `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="rgb(${shade},${shade},${shade})"/>`,
      );
    }
  } else if (theme === 'screenshot') {
    const accent = `hsl(${Math.floor(rand() * 360)},75%,50%)`;
    const isDarkUi = rand() > 0.5;
    const bg = isDarkUi ? '#0f172a' : '#f8fafc';
    const card = isDarkUi ? '#1e293b' : '#ffffff';
    const sidebarW = 240 + Math.floor(rand() * 120);
    shapes.push(
      `<rect width="${w}" height="${h}" fill="${bg}"/>`,
      `<rect x="0" y="0" width="${sidebarW}" height="${h}" fill="${accent}"/>`,
    );
    for (let c = 0; c < 6; c++) {
      const cx = sidebarW + 60 + (c % 2) * 560;
      const cy = 80 + Math.floor(c / 2) * 300;
      const cw = 320 + Math.floor(rand() * 180);
      shapes.push(`<rect x="${cx}" y="${cy}" width="${cw}" height="210" rx="16" fill="${card}"/>`);
    }
  } else {
    const bgHue = Math.floor(rand() * 360);
    shapes.push(`<rect width="${w}" height="${h}" fill="hsl(${bgHue},30%,22%)"/>`);
    for (let g = 0; g < 12; g++) {
      const x1 = Math.floor(rand() * w);
      const y1 = Math.floor(rand() * h);
      const x2 = Math.floor(rand() * w);
      const y2 = Math.floor(rand() * h);
      const x3 = Math.floor(rand() * w);
      const y3 = Math.floor(rand() * h);
      const hue = Math.floor(rand() * 360);
      shapes.push(
        `<polygon points="${x1},${y1} ${x2},${y2} ${x3},${y3}" fill="hsl(${hue},72%,55%)" opacity="0.85"/>`,
      );
    }
  }

  // Unique asymmetric marker block per image index to simulate real-world visual variance.
  const markerX = 80 + ((index * 173) % (w - 300));
  const markerY = 90 + ((index * 211) % (h - 240));
  shapes.push(
    `<rect x="${markerX}" y="${markerY}" width="180" height="120" fill="hsl(${(seed * 37) % 360},85%,60%)" stroke="#111" stroke-width="8"/>`,
  );

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${shapes.join('')}</svg>`;
}

async function generateSyntheticSourceSet(targetDir: string): Promise<{
  originals: string[];
  hardNegatives: string[];
}> {
  const diverseDir = join(targetDir, 'diverse');
  const hardDir = join(targetDir, 'hard-negatives');
  await mkdir(diverseDir, { recursive: true });
  await mkdir(hardDir, { recursive: true });

  const themes: SyntheticTheme[] = [
    'landscape',
    'portrait',
    'dark',
    'bw',
    'screenshot',
    'geometric',
  ];

  const originals: string[] = [];
  const hardNegatives: string[] = [];

  for (let i = 0; i < 20; i++) {
    const theme = themes[i % themes.length]!;
    const svgOrig = buildSyntheticSvg(i, theme, 1000 + i * 97);
    const origPath = join(diverseDir, `orig-${String(i + 1).padStart(2, '0')}-${theme}.jpg`);
    await sharp(Buffer.from(svgOrig)).jpeg({ quality: 95 }).toFile(origPath);
    originals.push(origPath);

    // Hard negative: same theme, completely different geometry & seed.
    const svgHard = buildSyntheticSvg(i + 100, theme, 9000 + i * 131);
    const hardPath = join(hardDir, `hard-${String(i + 1).padStart(2, '0')}-${theme}.jpg`);
    await sharp(Buffer.from(svgHard)).jpeg({ quality: 95 }).toFile(hardPath);
    hardNegatives.push(hardPath);
  }

  return { originals, hardNegatives };
}

export async function generateFixtures(
  options: {
    outputDir?: string;
    sourceDir?: string;
    clean?: boolean;
  } = {},
): Promise<FixtureManifest> {
  const rootDir = resolve(options.outputDir ?? 'tests/fixtures/generated');
  const sourceRoot = resolve(options.sourceDir ?? 'tests/source-photos');

  if (options.clean ?? true) {
    await rm(rootDir, { recursive: true, force: true });
  }

  const origOutDir = join(rootDir, 'originals');
  const varOutDir = join(rootDir, 'variants');
  const hardOutDir = join(rootDir, 'hard-negatives');
  await mkdir(origOutDir, { recursive: true });
  await mkdir(varOutDir, { recursive: true });
  await mkdir(hardOutDir, { recursive: true });

  const localDiverse = await listImages(join(sourceRoot, 'diverse'));
  const localHard = await listImages(join(sourceRoot, 'hard-negatives'));

  let sourceMode: 'local-photos' | 'synthetic' = 'synthetic';
  let sourceOriginals: string[];
  let sourceHard: string[];

  if (localDiverse.length >= 20 && localHard.length >= 20) {
    sourceMode = 'local-photos';
    sourceOriginals = localDiverse.slice(0, 20);
    sourceHard = localHard.slice(0, 20);
  } else {
    const synSourceDir = join(rootDir, '_synthetic-source');
    const generated = await generateSyntheticSourceSet(synSourceDir);
    sourceOriginals = generated.originals;
    sourceHard = generated.hardNegatives;
  }

  const originals: string[] = [];
  const hardNegatives: string[] = [];
  const variantsByOriginal = new Map<string, { kind: string; path: string }[]>();

  for (let i = 0; i < sourceOriginals.length; i++) {
    const src = sourceOriginals[i]!;
    const tag = `photo-${String(i + 1).padStart(2, '0')}`;
    const ext = extname(src).toLowerCase() || '.jpg';
    const destOrig = join(origOutDir, `${tag}${ext}`);
    await copyFile(src, destOrig);
    originals.push(destOrig);

    const meta = await sharp(src).rotate().metadata();
    const width = meta.width ?? 1600;
    const height = meta.height ?? 1080;

    const variants: { kind: string; path: string }[] = [];

    const pResize50 = join(varOutDir, `${tag}__resize_50.jpg`);
    await sharp(src)
      .rotate()
      .resize(Math.max(16, Math.round(width * 0.5)), Math.max(16, Math.round(height * 0.5)))
      .jpeg({ quality: 90 })
      .toFile(pResize50);
    variants.push({ kind: 'resize_50', path: pResize50 });

    const pResize25 = join(varOutDir, `${tag}__resize_25.jpg`);
    await sharp(src)
      .rotate()
      .resize(Math.max(16, Math.round(width * 0.25)), Math.max(16, Math.round(height * 0.25)))
      .jpeg({ quality: 90 })
      .toFile(pResize25);
    variants.push({ kind: 'resize_25', path: pResize25 });

    const pJpeg70 = join(varOutDir, `${tag}__jpeg_q70.jpg`);
    await sharp(src).rotate().jpeg({ quality: 70 }).toFile(pJpeg70);
    variants.push({ kind: 'jpeg_q70', path: pJpeg70 });

    const pJpeg40 = join(varOutDir, `${tag}__jpeg_q40.jpg`);
    await sharp(src).rotate().jpeg({ quality: 40 }).toFile(pJpeg40);
    variants.push({ kind: 'jpeg_q40', path: pJpeg40 });

    const pWhatsapp = join(varOutDir, `${tag}__whatsapp.jpg`);
    await sharp(src)
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 75 })
      .toFile(pWhatsapp);
    variants.push({ kind: 'whatsapp', path: pWhatsapp });

    const crop5W = Math.max(16, Math.round(width * 0.9));
    const crop5H = Math.max(16, Math.round(height * 0.9));
    const pCrop5 = join(varOutDir, `${tag}__crop_5.jpg`);
    await sharp(src)
      .rotate()
      .extract({
        left: Math.round(width * 0.05),
        top: Math.round(height * 0.05),
        width: crop5W,
        height: crop5H,
      })
      .jpeg({ quality: 90 })
      .toFile(pCrop5);
    variants.push({ kind: 'crop_5', path: pCrop5 });

    const crop20W = Math.max(16, Math.round(width * 0.6));
    const crop20H = Math.max(16, Math.round(height * 0.6));
    const pCrop20 = join(varOutDir, `${tag}__crop_20.jpg`);
    await sharp(src)
      .rotate()
      .extract({
        left: Math.round(width * 0.2),
        top: Math.round(height * 0.2),
        width: crop20W,
        height: crop20H,
      })
      .jpeg({ quality: 90 })
      .toFile(pCrop20);
    variants.push({ kind: 'crop_20', path: pCrop20 });

    const pRot90 = join(varOutDir, `${tag}__rot_90.jpg`);
    await sharp(src).rotate().rotate(90).jpeg({ quality: 90 }).toFile(pRot90);
    variants.push({ kind: 'rot_90', path: pRot90 });

    const pRot180 = join(varOutDir, `${tag}__rot_180.jpg`);
    await sharp(src).rotate().rotate(180).jpeg({ quality: 90 }).toFile(pRot180);
    variants.push({ kind: 'rot_180', path: pRot180 });

    const pFlipH = join(varOutDir, `${tag}__flip_h.jpg`);
    await sharp(src).rotate().flop().jpeg({ quality: 90 }).toFile(pFlipH);
    variants.push({ kind: 'flip_h', path: pFlipH });

    const pExifRot = join(varOutDir, `${tag}__exif_rot_90.jpg`);
    await sharp(src)
      .rotate()
      .rotate(270)
      .withExif({ IFD0: { Orientation: '6' } })
      .jpeg({ quality: 90 })
      .toFile(pExifRot);
    variants.push({ kind: 'exif_rot_90', path: pExifRot });

    variantsByOriginal.set(destOrig, variants);
  }

  for (let i = 0; i < sourceHard.length; i++) {
    const src = sourceHard[i]!;
    const ext = extname(src).toLowerCase() || '.jpg';
    const dest = join(hardOutDir, `hard-${String(i + 1).padStart(2, '0')}${ext}`);
    await copyFile(src, dest);
    hardNegatives.push(dest);
  }

  return {
    rootDir,
    originals,
    hardNegatives,
    variantsByOriginal,
    sourceMode,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void generateFixtures().then((manifest) => {
    console.log(
      `Generated fixtures (${manifest.sourceMode}) at ${manifest.rootDir}: ${manifest.originals.length} originals, ${manifest.hardNegatives.length} hard negatives.`,
    );
  });
}
