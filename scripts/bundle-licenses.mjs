#!/usr/bin/env node
/**
 * Writes dist/THIRD-PARTY-LICENSES.txt: the license of every npm package esbuild put into
 * dist/cli.cjs, so the copyright and license texts travel with the bundle. Reads the metafile
 * `npm run bundle` writes, takes each input under node_modules/, and copies the package's
 * LICENSE, LICENCE, COPYING and NOTICE files.
 *
 *   node scripts/bundle-licenses.mjs [metafile]    # default dist/meta.json
 *
 * Fails when a package has neither a license file nor a `license` field in its package.json.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const engineDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const metafile = resolve(engineDir, process.argv[2] ?? 'dist/meta.json');
const out = join(engineDir, 'dist', 'THIRD-PARTY-LICENSES.txt');

const { inputs } = JSON.parse(readFileSync(metafile, 'utf8'));

// The package dir is the path up to the last node_modules/ segment plus the package name.
const pkgDirs = new Set();
for (const input of Object.keys(inputs)) {
  const m = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
  if (m && !input.startsWith('(disabled):')) pkgDirs.add(m[1]);
}

/** The `license` field as text; older packages use an object or a `licenses` array. */
function licenseField(pkg) {
  const one = (l) => (typeof l === 'string' ? l : l?.type);
  if (pkg.license) return one(pkg.license);
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map(one).filter(Boolean).join(' OR ');
  return undefined;
}

const entries = new Map();
const noFile = [];
const noInfo = [];
for (const dir of pkgDirs) {
  const abs = join(engineDir, dir);
  const pkg = JSON.parse(readFileSync(join(abs, 'package.json'), 'utf8'));
  const id = `${pkg.name}@${pkg.version}`;
  if (entries.has(id)) continue;
  const files = readdirSync(abs)
    .filter((f) => /^(licen[cs]e|copying|notice)([.-]|$)/i.test(f))
    .sort();
  const license = licenseField(pkg);
  if (files.length === 0) (license ? noFile : noInfo).push(id);
  const texts = files.map((f) => readFileSync(join(abs, f), 'utf8').trim());
  entries.set(id, { license: license ?? 'unknown', texts });
}

if (noInfo.length > 0) {
  console.error(`No license file or license field: ${noInfo.join(', ')}`);
  process.exit(1);
}

const sorted = [...entries].sort(([a], [b]) => a.localeCompare(b));
const rule = '-'.repeat(80);
const body = sorted
  .map(([id, { license, texts }]) =>
    [
      rule,
      id,
      `License: ${license}`,
      '',
      texts.length > 0 ? texts.join('\n\n') : '(The package ships no license file.)',
    ].join('\n'),
  )
  .join('\n\n');
writeFileSync(
  out,
  `Third-party software bundled into dist/cli.cjs, with each package's license.\n\n${body}\n`,
);

console.error(`Wrote ${sorted.length} package licenses to dist/THIRD-PARTY-LICENSES.txt`);
if (noFile.length > 0) {
  console.error(`No license file, license field only: ${noFile.join(', ')}`);
}
