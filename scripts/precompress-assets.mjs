#!/usr/bin/env node
/**
 * Precompress built static assets with brotli + gzip.
 *
 *   node scripts/precompress-assets.mjs [dir]     # dir defaults to `public`
 *
 * Only files under `<dir>/assets/` with a `.js`, `.css`, `.svg` or `.json`
 * extension are compressed. `index.html` is deliberately excluded: it is served
 * through the SPA fallback path and a stale `.br`/`.gz` sibling would be a
 * surprising edge case there.
 *
 * For every source file `x.js` we emit `x.js.gz` (level 9) and `x.js.br`
 * (brotli quality 11). Compressed siblings whose source file no longer exists
 * are removed, so a rebuild never leaves stale payloads behind.
 *
 * Writes are content-addressed: unchanged output is not rewritten, so running
 * the script twice leaves both bytes and mtimes untouched.
 *
 * Exit codes: 0 success, 1 failure (missing assets dir, I/O error).
 */

import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import zlib from 'node:zlib';

const DEFAULT_DIR = 'public';
const ASSET_DIR = 'assets';
const SOURCE_EXTENSIONS = new Set(['.js', '.css', '.svg', '.json']);
const COMPRESSED_EXTENSIONS = ['.gz', '.br'];
const SKIP_BASENAMES = new Set(['index.html']);

function isSourceFile(fileName) {
  if (SKIP_BASENAMES.has(fileName)) return false;
  return SOURCE_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

/** @returns {string[]} absolute paths, sorted for stable output */
function walkFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(absolute));
    } else if (entry.isFile()) {
      results.push(absolute);
    }
  }
  return results.sort();
}

function compress(source) {
  const buffer = readFileSync(source);
  const gzip = zlib.gzipSync(buffer, { level: 9 });
  const brotli = zlib.brotliCompressSync(buffer, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
  });
  return { buffer, gzip, brotli };
}

/** Only touch the file when the payload actually changed. */
function writeIfChanged(target, data) {
  if (existsSync(target)) {
    const current = readFileSync(target);
    if (current.length === data.length && current.equals(data)) return false;
  }
  writeFileSync(target, data);
  return true;
}

function percent(original, compressed) {
  if (original === 0) return '0.0%';
  return `${(((original - compressed) / original) * 100).toFixed(1)}%`;
}

function formatTable(rows) {
  const header = ['file', 'original', 'gzip', 'gzip%', 'br', 'br%'];
  const table = [
    header,
    ...rows.map((row) => [
      row.file,
      String(row.original),
      String(row.gzip),
      percent(row.original, row.gzip),
      String(row.br),
      percent(row.original, row.br),
    ]),
  ];
  const widths = header.map((_, index) =>
    Math.max(...table.map((row) => row[index].length)),
  );
  const lines = table.map((row, rowIndex) => {
    const cells = row.map((cell, index) => {
      const numeric = index > 0;
      const padded = numeric ? cell.padStart(widths[index]) : cell.padEnd(widths[index]);
      return rowIndex === 0 ? padded.toUpperCase() : padded;
    });
    return cells.join('  ').trimEnd();
  });
  return lines;
}

function main() {
  const rootArg = process.argv[2] ?? DEFAULT_DIR;
  const root = path.resolve(process.cwd(), rootArg);
  const assetsDir = path.join(root, ASSET_DIR);

  if (!existsSync(assetsDir) || !statSync(assetsDir).isDirectory()) {
    console.error(`[precompress] assets directory not found: ${assetsDir}`);
    return 1;
  }

  const files = walkFiles(assetsDir);
  const sourceFiles = files.filter((file) => isSourceFile(path.basename(file)));
  const sourceSet = new Set(sourceFiles);

  let removed = 0;
  for (const file of files) {
    const extension = path.extname(file).toLowerCase();
    if (!COMPRESSED_EXTENSIONS.includes(extension)) continue;
    const source = file.slice(0, -extension.length);
    if (!sourceSet.has(source)) {
      unlinkSync(file);
      removed += 1;
    }
  }

  const rows = [];
  let written = 0;
  for (const source of sourceFiles) {
    const { buffer, gzip, brotli } = compress(source);
    if (writeIfChanged(`${source}.gz`, gzip)) written += 1;
    if (writeIfChanged(`${source}.br`, brotli)) written += 1;
    rows.push({
      file: path.relative(root, source).split(path.sep).join('/'),
      original: buffer.length,
      gzip: gzip.length,
      br: brotli.length,
    });
  }

  if (rows.length === 0) {
    console.log(`[precompress] no compressible assets under ${assetsDir}`);
    return 0;
  }

  for (const line of formatTable(rows)) console.log(line);
  const totals = rows.reduce(
    (acc, row) => ({
      original: acc.original + row.original,
      gzip: acc.gzip + row.gzip,
      br: acc.br + row.br,
    }),
    { original: 0, gzip: 0, br: 0 },
  );
  console.log(
    `total ${totals.original}B -> gzip ${totals.gzip}B (${percent(
      totals.original,
      totals.gzip,
    )}) / br ${totals.br}B (${percent(totals.original, totals.br)}) | ` +
      `${rows.length} file(s), ${written} rewritten, ${removed} stale removed`,
  );
  return 0;
}

process.exitCode = main();
