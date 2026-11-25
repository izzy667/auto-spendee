// Build script for the Auto Spendee Chrome extension.
// Bundles the TypeScript entry points with esbuild and copies static assets
// (manifest, popup HTML, icons) from public/ into dist/.
import esbuild from 'esbuild';
import { cp, rm, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const outdir = path.join(root, 'dist');
const watch = process.argv.includes('--watch');

const entryPoints = [
  path.join(root, 'src/background.ts'),
  path.join(root, 'src/content.ts'),
  path.join(root, 'src/popup.ts'),
  path.join(root, 'src/options.ts'),
  path.join(root, 'src/main-world.ts'),
];

// Content scripts and the classic MV3 service worker are not ES modules, so we
// emit self-contained IIFE bundles that are safe to load as plain scripts.
const buildOptions = {
  entryPoints,
  outdir,
  bundle: true,
  format: 'iife',
  target: 'chrome110',
  logLevel: 'info',
  sourcemap: watch ? 'inline' : false,
};

async function copyStatic() {
  await cp(path.join(root, 'public'), outdir, { recursive: true });
}

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });
await copyStatic();

if (watch) {
  const ctx = await esbuild.context(buildOptions);
  await ctx.watch();
  console.log('Watching for changes… (static assets copied once at startup)');
} else {
  await esbuild.build(buildOptions);
  console.log('Build complete → dist/');
}
