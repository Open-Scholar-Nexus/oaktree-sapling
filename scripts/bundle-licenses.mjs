#!/usr/bin/env node
/**
 * Writes dist/THIRD-PARTY-LICENSES.txt: the license of every npm package esbuild put into
 * dist/cli.cjs, so the copyright and license texts travel with the bundle. Reads the metafile
 * `npm run bundle` writes, takes each input under node_modules/, and copies the package's
 * LICENSE, LICENCE, COPYING and NOTICE files, with a source link from its `repository` field.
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

/** Where the package's source is, from its `repository` field, as a URL where it can be one. */
function sourceField(pkg) {
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (!repo) return undefined;
  const url = repo
    .replace(/^git\+/, '')
    .replace(/^(?:git|ssh):\/\/(?:git@)?/, 'https://')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/^(?:github:)?([\w.-]+\/[\w.-]+)$/, 'https://github.com/$1')
    .replace(/\.git$/, '');
  return pkg.repository?.directory ? `${url} (${pkg.repository.directory})` : url;
}

// Packages whose `license` field is wrong; the text replaces it.
const LICENSE_FIXES = {
  // Its LICENSE offers the CPAL v1 or later, or the AGPL v3 or later; oak takes the CPAL.
  citeproc: 'CPAL-1.0-or-later OR AGPL-3.0-or-later, used under the CPAL',
};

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
  const license = LICENSE_FIXES[pkg.name] ?? licenseField(pkg);
  if (files.length === 0) (license ? noFile : noInfo).push(id);
  const texts = files.map((f) => readFileSync(join(abs, f), 'utf8').trim());
  entries.set(id, { license: license ?? 'unknown', source: sourceField(pkg), texts });
}

if (noInfo.length > 0) {
  console.error(`No license file or license field: ${noInfo.join(', ')}`);
  process.exit(1);
}

const sorted = [...entries].sort(([a], [b]) => a.localeCompare(b));
const rule = '-'.repeat(80);
const body = sorted
  .map(([id, { license, source, texts }]) =>
    [
      rule,
      id,
      `License: ${license}`,
      ...(source ? [`Source: ${source}`] : []),
      '',
      texts.length > 0 ? texts.join('\n\n') : '(The package ships no license file.)',
    ].join('\n'),
  )
  .join('\n\n');
writeFileSync(
  out,
  `Third-party npm packages bundled into dist/cli.cjs, each with its version, license and source.\n\n${body}\n`,
);

console.error(`Wrote ${sorted.length} package licenses to dist/THIRD-PARTY-LICENSES.txt`);
if (noFile.length > 0) {
  console.error(`No license file, license field only: ${noFile.join(', ')}`);
}
