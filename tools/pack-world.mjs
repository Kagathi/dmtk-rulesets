#!/usr/bin/env node
/**
 * Pack a world for the registry (app 1.1.0 — the worlds lane).
 *
 *   node tools/pack-world.mjs <exported.dmtkworld> --id the-vale --version 1.0.0
 *        [--official] [--cover cover.webp --cover-credit "Kagathi"]
 *        [--changelog "The first edition: Eastdale and its districts…"] [--fresh-start]
 *
 *   node tools/pack-world.mjs --backfill-file-bytes
 *
 * Takes a world the app exported (World settings → Export world file…) and:
 *   1. checks it as a registry world (`world-rules.mjs`: size, images only, license, genre, nothing
 *      marked Personal use) — and refuses, saying why, if it isn't one;
 *   2. copies it to its immutable address, `worlds/<id>/<id>-<version>.dmtkworld` — refusing to
 *      overwrite a version that's already published (a new edition is a new version);
 *   3. writes the INDEX ENTRY into `worlds.json` FROM THE FILE'S OWN MANIFEST — never by hand, so
 *      the card can't say something the file doesn't — plus `fileBytes`, the download's size, from
 *      the file it has just copied (the manifest can't hold it: it sits inside the file it would
 *      measure);
 *   4. adds the version's section to `worlds/<id>/CHANGELOG.md`.
 *
 * A NEW VERSION MUST BE THE SAME WORLD (the app's v1.1.0 review, R11): it must share row ids with
 * the version published before it, because a DM's update matches rows by those ids. One exported
 * from a restored backup or another machine shares none and is refused, saying why. `--fresh-start`
 * is the deliberate exception: the entry records `freshStart: true`, the validator accepts it, and
 * the app offers that version as a separate world rather than an update.
 *
 * `--backfill-file-bytes` (app 1.1.0 — starter-world.md, "The size on the card is the DOWNLOAD's")
 * gives every entry published before `fileBytes` existed its download size, read from its file on
 * disk. It writes that ONE field into those entries and touches nothing else — no other field, no
 * other entry, no file under worlds/ (a published version is immutable). An entry that already has
 * the field is left as it is; `validate.mjs` says if one is wrong.
 *
 * Versioning rule (AUTHORING.md): patch = prose fixes · minor = new content · major = restructuring.
 * Then run `node tools/validate.mjs`. Nothing here pushes.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  FRESH_START_HINT,
  entryFromManifest,
  imageType,
  previousEntry,
  readWorldFile,
  sharesRowIds,
  worldFilePath,
} from './world-rules.mjs';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name) => args.includes(`--${name}`);
const die = (m) => {
  console.error(`✗ ${m}`);
  process.exit(1);
};

const ROOT = process.cwd();
const indexPath = join(ROOT, 'worlds.json');

/** An entry with `fileBytes` placed right after `sizeBytes` (its sibling), every other key in place. */
function withFileBytes(entry, fileBytes) {
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (k === 'fileBytes') continue;
    out[k] = v;
    if (k === 'sizeBytes') out.fileBytes = fileBytes;
  }
  if (!('fileBytes' in out)) out.fileBytes = fileBytes;
  return out;
}

if (has('backfill-file-bytes')) {
  if (!existsSync(indexPath))
    die('no worlds.json here — run this from the root of the registry repo');
  const index = JSON.parse(readFileSync(indexPath, 'utf8'));
  const missing = [];
  const filled = [];
  index.entries = index.entries.map((entry) => {
    if (entry.fileBytes != null) return entry;
    const abs = join(ROOT, entry.file ?? '');
    if (!entry.file || !existsSync(abs)) {
      missing.push(`${entry.id}@${entry.version} (${entry.file ?? 'no file'})`);
      return entry;
    }
    const fileBytes = statSync(abs).size;
    filled.push(`${entry.id}@${entry.version}: ${fileBytes} bytes`);
    return withFileBytes(entry, fileBytes);
  });
  // All or nothing: an entry whose file isn't here can't be measured, so nothing is written.
  if (missing.length) die(`can't measure, so nothing was written:\n  - ${missing.join('\n  - ')}`);
  if (!filled.length) {
    console.log('✓ every world entry already has fileBytes — nothing to do');
    process.exit(0);
  }
  writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);
  console.log(`✓ wrote fileBytes into ${filled.length} entr${filled.length === 1 ? 'y' : 'ies'}:`);
  for (const f of filled) console.log(`  ${f}`);
  console.log('  next: node tools/validate.mjs');
  process.exit(0);
}

const src = args.find((a) => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--'));
const id = flag('id');
const version = flag('version');
if (!src || !id || !version)
  die('usage: node tools/pack-world.mjs <file.dmtkworld> --id <id> --version <x.y.z>');
if (!/^[a-z0-9][a-z0-9.\-_]*$/i.test(id) || !/^\d+\.\d+\.\d+$/.test(version))
  die('the id is letters, digits, dots, dashes and underscores; the version is x.y.z');
if (!existsSync(src)) die(`${src} not found`);

const bytes = new Uint8Array(readFileSync(src));
const { problems, manifest } = readWorldFile(bytes);
if (problems.length) die(`${src} can't be published:\n  - ${problems.join('\n  - ')}`);

const rel = worldFilePath(id, version);
const dest = join(ROOT, rel);
if (existsSync(dest)) die(`${rel} is already published — a new edition is a new version`);

let coverRel = null;
const cover = flag('cover');
if (cover) {
  const c = new Uint8Array(readFileSync(cover));
  if (imageType(c) !== 'webp') die(`${cover} must be a WebP image`);
  if (!flag('cover-credit')) die('a cover needs --cover-credit: who made the art');
  coverRel = rel.replace(/\.dmtkworld$/, '.cover.webp');
}

const index = existsSync(indexPath)
  ? JSON.parse(readFileSync(indexPath, 'utf8'))
  : { formatVersion: 1, entries: [] };

// The same world as the version before it, or a deliberate fresh start (R11).
const prev = previousEntry(index.entries, id, version);
const freshStart = has('fresh-start');
if (prev && !freshStart) {
  const prevAbs = join(ROOT, prev.file ?? '');
  if (!prev.file || !existsSync(prevAbs))
    die(
      `can't compare with ${id} ${prev.version}: its file isn't here (${prev.file ?? 'no file'})`
    );
  if (!sharesRowIds(new Uint8Array(readFileSync(prevAbs)), bytes))
    die(`${src} can't be published as ${id} ${version}: ${FRESH_START_HINT}`);
}

mkdirSync(dirname(dest), { recursive: true });
copyFileSync(src, dest);
if (coverRel) copyFileSync(cover, join(ROOT, coverRel));

const entry = withFileBytes(
  {
    id,
    version,
    ...entryFromManifest(manifest),
    dmtk_official: has('official'),
    file: rel,
    ...(coverRel ? { hasCover: true, coverCredit: flag('cover-credit') } : {}),
    changelogExcerpt: flag('changelog') ?? '',
    ...(prev && freshStart ? { freshStart: true } : {}),
    updatedAt: Date.now(),
  },
  statSync(dest).size // the download, measured from the file now at its address
);
const ordered = Object.fromEntries(
  ['id', 'name', 'summary', 'description', 'version']
    .filter((k) => k in entry)
    .map((k) => [k, entry[k]])
    .concat(
      Object.entries(entry).filter(
        ([k]) => !['id', 'name', 'summary', 'description', 'version'].includes(k)
      )
    )
);

index.entries.push(ordered);
writeFileSync(indexPath, `${JSON.stringify(index, null, 2)}\n`);

const changelog = join(dirname(dest), 'CHANGELOG.md');
const section = `## ${version}\n\n${flag('changelog') ?? 'Published.'}\n`;
const before = existsSync(changelog)
  ? readFileSync(changelog, 'utf8')
  : `# ${entry.name} — changelog\n\n`;
const [head, ...rest] = before.split(/\n(?=## )/);
writeFileSync(changelog, [head.trimEnd(), '', section, ...rest].join('\n').trimEnd() + '\n');

console.log(`✓ packed ${entry.name} ${version} → ${rel}`);
console.log('  next: node tools/validate.mjs');
