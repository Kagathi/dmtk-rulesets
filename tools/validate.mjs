#!/usr/bin/env node
/**
 * Registry CI validator for the public `dmtk-rulesets` repo.
 *
 * Runs in GitHub Actions on every PR. It performs the STRUCTURAL + policy checks
 * that must gate a submission early:
 *   - index.json parses and every entry has the required fields;
 *   - each entry's `file` follows the immutable naming `<kind-dir>/<id>/<id>-<ver>.dmtk`
 *     (`rulesets/` for ruleset|extension, `content/` for a content package);
 *   - each referenced .dmtk is a zip of JSON ONLY (no HTML/scripts ride the registry);
 *   - a ruleset carries `profile.json`, a content package carries `content.json`;
 *     either way its id/version match the entry (and the file name);
 *   - the §4.2 license gate: any reference card carrying rule TEXT (a non-empty
 *     `body`), or any monster, requires a license.json in that .dmtk;
 *   - nothing marked Personal use — neither the entry's license nor the package's license.json
 *     (a book a DM bought stays on their machine; the app's own export refuses it too);
 *   - a package using a creature, item or `content.json` key an older app doesn't know (a
 *     package's `name`, say) says so in its `minAppVersion` (those schemas are strict: an older
 *     app refuses the WHOLE package);
 *   - a world entry in `worlds.json` carries `fileBytes`, and it is its file's real length;
 *   - a world's new version shares row ids with the version before it, unless its entry says
 *     `freshStart` (the app updates a DM's copy by those ids — the app's v1.1.0 review, R11);
 *   - a CHANGELOG.md section exists for the version.
 *
 * The DEEP schema validation (formulas compile, refs resolve, no cycles) is the
 * APP's job on install (it runs the authoritative `rulesetProfileV1`), so this
 * validator intentionally does not duplicate that schema — no drift to maintain.
 *
 * Usage: `node tools/validate.mjs` (validates the whole repo). Requires `fflate`.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import {
  WORLD_FILE_RE,
  PERSONAL_USE_ID,
  WORLD_GENRES,
  FRESH_START_HINT,
  entryFromManifest,
  imageType,
  previousEntry,
  readWorldFile,
  sharesRowIds,
} from './world-rules.mjs';

const ROOT = process.argv[2] ?? process.cwd();
const errors = [];
const fail = (m) => errors.push(m);

const FILE_RE = /^(rulesets|content)\/([a-z0-9][a-z0-9.\-_]*)\/\2-([a-z0-9][a-z0-9.\-_]*)\.dmtk$/i;

/**
 * Keys added to the STRICT content schemas after the first content package shipped, and the app
 * version that first reads each. An app older than that refuses the whole package, so a package
 * using one must say `minAppVersion` at least that — the index is what stops an older app
 * offering it. Add a row whenever `contentMonsterSchema`, `catalogItemSchema` or
 * `contentManifestSchema` (the package's own `content.json`) gains a key.
 */
const KEYS_NEED_APP = {
  manifest: { name: '1.1.0' },
  monsters: { kind: '1.0.0', source: '1.1.0' },
  items: { price: '1.1.0' },
};

/** The app's cap on a content package's `name` (`contentManifestSchema`). */
const PACKAGE_NAME_MAX = 80;

/** Numeric x.y.z compare (a pre-release suffix is ignored): <0, 0, >0. */
function compareVersions(a, b) {
  const pa = String(a).split('-')[0].split('.').map(Number);
  const pb = String(b).split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function validateEntry(entry) {
  for (const field of ['id', 'name', 'version', 'kind', 'license', 'file']) {
    if (entry[field] == null) fail(`entry "${entry.id ?? '?'}" is missing "${field}"`);
  }
  if (entry.kind !== 'ruleset' && entry.kind !== 'extension' && entry.kind !== 'content')
    fail(`entry "${entry.id}" has invalid kind "${entry.kind}"`);
  if (!entry.license?.id) fail(`entry "${entry.id}" needs license.id`);
  else if (entry.license.id === PERSONAL_USE_ID)
    fail(`entry "${entry.id}" is marked Personal use — it can't be published`);
  const m = FILE_RE.exec(entry.file ?? '');
  if (!m) {
    fail(
      `entry "${entry.id}" file "${entry.file}" must be <rulesets|content>/<id>/<id>-<version>.dmtk`
    );
    return;
  }
  const [, dir, fileId, fileVer] = m;
  const expectedDir = entry.kind === 'content' ? 'content' : 'rulesets';
  if (dir !== expectedDir) {
    fail(`entry "${entry.id}" (kind ${entry.kind}) must live under ${expectedDir}/, not ${dir}/`);
  }
  if (fileId !== entry.id || fileVer !== entry.version) {
    fail(
      `entry "${entry.id}" file name (${fileId}-${fileVer}) disagrees with id/version (${entry.id}-${entry.version})`
    );
  }
  const abs = join(ROOT, entry.file);
  if (!existsSync(abs)) {
    fail(`entry "${entry.id}" file not found: ${entry.file}`);
    return;
  }
  validateDmtk(abs, entry);
  // A changelog section for this version must exist.
  const changelog = join(dirname(abs), 'CHANGELOG.md');
  if (!existsSync(changelog))
    fail(`entry "${entry.id}" is missing ${dir}/${entry.id}/CHANGELOG.md`);
  else if (!readFileSync(changelog, 'utf8').includes(entry.version)) {
    fail(`entry "${entry.id}" CHANGELOG.md has no section for ${entry.version}`);
  }
}

/** Cover art (v1.0.0 — ruleset-covers.md Q1): WebP, PNG or JPEG, at most 256 KB, by its bytes. */
const COVER_FILES = ['cover.webp', 'cover.png', 'cover.jpg', 'cover.jpeg'];
const COVER_MAX_BYTES = 256 * 1024;
function coverType(b) {
  const s = (i, n) => String.fromCharCode(...b.slice(i, i + n));
  if (b.length > 12 && s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return 'webp';
  if (b.length > 8 && b[0] === 0x89 && s(1, 3) === 'PNG') return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  return null;
}
function coverProblem(bytes) {
  if (bytes.length > COVER_MAX_BYTES)
    return `is ${Math.ceil(bytes.length / 1024)} KB; the cap is 256 KB`;
  if (!coverType(bytes)) return 'is not a WebP, PNG or JPEG image';
  return null;
}

function validateDmtk(abs, entry) {
  let files;
  try {
    files = unzipSync(new Uint8Array(readFileSync(abs)));
  } catch {
    fail(`entry "${entry.id}" is not a valid .dmtk (zip)`);
    return;
  }
  const names = Object.keys(files);
  // JSON-only: nothing but *.json rides the registry (covers reference/ + monsters/) — with ONE
  // exception, the cover art at the zip root (v1.0.0, ruleset-covers.md), checked below.
  for (const name of names) {
    if (!name.endsWith('.json') && !COVER_FILES.includes(name))
      fail(`entry "${entry.id}" contains a non-JSON file: ${name}`);
  }
  const coverName = COVER_FILES.find((n) => names.includes(n));
  if (coverName) {
    const why = coverProblem(files[coverName]);
    if (why) fail(`entry "${entry.id}" ${coverName}: ${why}`);
    let meta;
    try {
      meta = names.includes('cover.json') ? JSON.parse(strFromU8(files['cover.json'])) : null;
    } catch {
      meta = null;
    }
    if (!meta || typeof meta.credit !== 'string' || !meta.credit.trim())
      fail(`entry "${entry.id}" has a cover but no cover.json naming who made the art`);
  }

  // Root descriptor: profile.json for a ruleset/extension, content.json for a
  // content package. Exactly one, matching the entry's kind.
  const root = entry.kind === 'content' ? 'content.json' : 'profile.json';
  if (!names.includes(root)) {
    fail(`entry "${entry.id}" (kind ${entry.kind}) has no ${root}`);
    return;
  }
  let descriptor;
  try {
    descriptor = JSON.parse(strFromU8(files[root]));
  } catch {
    fail(`entry "${entry.id}" ${root} is not valid JSON`);
    return;
  }
  if (descriptor.id !== entry.id) fail(`entry "${entry.id}" ${root} id is "${descriptor.id}"`);
  if (descriptor.version !== entry.version)
    fail(`entry "${entry.id}" ${root} version is "${descriptor.version}"`);
  if (entry.kind === 'content') {
    if (!descriptor.profileId) fail(`entry "${entry.id}" content.json has no profileId`);
    if (!descriptor.minProfileVersion)
      fail(`entry "${entry.id}" content.json has no minProfileVersion`);
    // Its name (v1.1.0, optional) is what lists call it — held to a title's bar: a real string
    // when present, within the app's cap.
    if (descriptor.name !== undefined) {
      if (typeof descriptor.name !== 'string' || !descriptor.name.trim())
        fail(`entry "${entry.id}" content.json has an empty name — give it one, or leave name out`);
      else if (descriptor.name.trim().length > PACKAGE_NAME_MAX)
        fail(`entry "${entry.id}" content.json name is over ${PACKAGE_NAME_MAX} characters`);
    }
  } else if (!Array.isArray(descriptor.attributes)) {
    fail(`entry "${entry.id}" profile.json has no attributes array`);
  }

  // License gate (§4.2): reproduced rule TEXT (a card `body`), any monster, OR any
  // item needs a license.json in the .dmtk. An items table IS the book's rules text —
  // its damage dice and costs are the part someone wrote and owns.
  const hasLicense = names.includes('license.json');
  // Personal use (the seat's default road): installable on the DM's own machine, never published.
  if (hasLicense) {
    let license = null;
    try {
      license = JSON.parse(strFromU8(files['license.json']));
    } catch {
      fail(`entry "${entry.id}" license.json is not valid JSON`);
    }
    if (license?.id === PERSONAL_USE_ID)
      fail(
        `entry "${entry.id}" license.json is Personal use — a book a DM bought can't be published`
      );
  }
  const hasMonsters = names.some((n) => n.startsWith('monsters/'));
  if (hasMonsters && !hasLicense) {
    fail(`entry "${entry.id}" carries monsters but the .dmtk has no license.json`);
  }
  const itemFiles = names.filter((n) => n.startsWith('items/'));
  if (itemFiles.length > 0 && !hasLicense) {
    fail(`entry "${entry.id}" carries items but the .dmtk has no license.json`);
  }
  // Shape check for items (v0.10.0, channel #3). The registry can't resolve targets
  // against the profile — that's the installing app's job, where the ruleset actually
  // is — so this checks only what is decidable from the file: a stable slug, a name,
  // and at least one target. An item that targets nothing lands nowhere.
  for (const name of itemFiles) {
    let item;
    try {
      item = JSON.parse(strFromU8(files[name]));
    } catch {
      fail(`entry "${entry.id}" ${name} is not valid JSON`);
      continue;
    }
    if (!item.slug) fail(`entry "${entry.id}" ${name} has no slug (the id a re-install lands on)`);
    if (!item.name) fail(`entry "${entry.id}" ${name} has no name`);
    if (!item.targets || Object.keys(item.targets).length === 0) {
      fail(`entry "${entry.id}" ${name} targets nothing — it would land nowhere`);
    }
  }
  // Newer keys need a newer app (KEYS_NEED_APP): the highest one used, against minAppVersion.
  let needs = null;
  for (const name of names) {
    const lane =
      entry.kind === 'content' && name === 'content.json'
        ? 'manifest'
        : name.startsWith('monsters/')
          ? 'monsters'
          : name.startsWith('items/')
            ? 'items'
            : null;
    if (!lane) continue;
    let row;
    try {
      row = JSON.parse(strFromU8(files[name]));
    } catch {
      continue; // reported above for items; a monster's parse is the app's to refuse
    }
    for (const [key, version] of Object.entries(KEYS_NEED_APP[lane])) {
      if (row?.[key] === undefined) continue;
      if (!needs || compareVersions(version, needs.version) > 0) needs = { key, version, name };
    }
  }
  if (needs && (!entry.minAppVersion || compareVersions(entry.minAppVersion, needs.version) < 0))
    fail(
      `entry "${entry.id}" uses "${needs.key}" (${needs.name}), which app ${needs.version} first reads — set minAppVersion to ${needs.version} or later (it says ${entry.minAppVersion ?? 'nothing'})`
    );

  for (const name of names) {
    if (!name.startsWith('reference/')) continue;
    let pack;
    try {
      pack = JSON.parse(strFromU8(files[name]));
    } catch {
      fail(`entry "${entry.id}" ${name} is not valid JSON`);
      continue;
    }
    const hasText =
      Array.isArray(pack.cards) &&
      pack.cards.some((c) => typeof c.body === 'string' && c.body.trim());
    if (hasText && !hasLicense) {
      fail(`entry "${entry.id}" ${name} reproduces rule text but the .dmtk has no license.json`);
    }
  }
}

const indexPath = join(ROOT, 'index.json');
if (!existsSync(indexPath)) {
  fail('index.json not found at the repo root');
} else {
  let index;
  try {
    index = readJson(indexPath);
  } catch {
    fail('index.json is not valid JSON');
  }
  if (index) {
    if (!Array.isArray(index.entries)) fail('index.json has no "entries" array');
    else {
      const seen = new Set();
      for (const entry of index.entries) {
        const key = `${entry.id}@${entry.version}`;
        if (seen.has(key)) fail(`duplicate entry ${key}`);
        seen.add(key);
        validateEntry(entry);
        // A cover beside the package (v1.0.0): present when the index says so, WebP, within the cap.
        if (entry.hasCover === true && typeof entry.file === 'string') {
          const beside = join(ROOT, entry.file.replace(/\.dmtk$/, '.cover.webp'));
          if (!existsSync(beside)) fail(`entry ${key} says hasCover but ${beside} is missing`);
          else {
            const bytes = new Uint8Array(readFileSync(beside));
            const why = coverProblem(bytes);
            if (why) fail(`entry ${key} cover ${why}`);
            else if (coverType(bytes) !== 'webp')
              fail(`entry ${key} cover beside the package must be WebP`);
          }
        }
      }
    }
  }
}

/**
 * THE WORLDS LANE (app 1.1.0): `worlds.json`, its own file — never part of index.json, which every
 * shipped app parses with a strict kind list. Absent is fine (no worlds yet). Each entry must point
 * at its immutable file, the file must pass as a registry world (`world-rules.mjs`), the entry must
 * say exactly what the file's own manifest says (pack-world writes it from there; a hand edit
 * fails here), and the version needs its changelog section.
 */
const worldsPath = join(ROOT, 'worlds.json');
if (existsSync(worldsPath)) {
  let worlds;
  try {
    worlds = readJson(worldsPath);
  } catch {
    fail('worlds.json is not valid JSON');
  }
  if (worlds && !Array.isArray(worlds.entries)) fail('worlds.json has no "entries" array');
  else if (worlds) {
    const seen = new Set();
    for (const entry of worlds.entries) {
      const key = `world ${entry.id}@${entry.version}`;
      if (seen.has(key)) fail(`duplicate ${key}`);
      seen.add(key);
      for (const field of [
        'id',
        'name',
        'version',
        'license',
        'file',
        'contents',
        'sizeBytes',
        'fileBytes',
      ])
        if (entry[field] == null)
          fail(
            field === 'fileBytes'
              ? `${key} is missing "fileBytes" (the download size) — run node tools/pack-world.mjs --backfill-file-bytes`
              : `${key} is missing "${field}"`
          );
      if (entry.license?.id === PERSONAL_USE_ID)
        fail(`${key} is marked Personal use — it can't be published`);
      if (entry.genre && !WORLD_GENRES.includes(entry.genre))
        fail(`${key} genre "${entry.genre}" isn't one of: ${WORLD_GENRES.join(', ')}`);
      const m = WORLD_FILE_RE.exec(entry.file ?? '');
      if (!m) {
        fail(`${key} file "${entry.file}" must be worlds/<id>/<id>-<version>.dmtkworld`);
        continue;
      }
      if (m[1] !== entry.id || m[2] !== entry.version)
        fail(`${key} file name (${m[1]}-${m[2]}) disagrees with its id and version`);
      const abs = join(ROOT, entry.file);
      if (!existsSync(abs)) {
        fail(`${key} file not found: ${entry.file}`);
        continue;
      }
      const fileData = new Uint8Array(readFileSync(abs));
      const { problems, manifest } = readWorldFile(fileData);
      for (const p of problems) fail(`${key} ${p}`);
      // The download size (v1.1.0): the index's own field, so it is checked against the file itself.
      if (entry.fileBytes != null && entry.fileBytes !== fileData.byteLength)
        fail(
          `${key} "fileBytes" says ${entry.fileBytes}, but its file is ${fileData.byteLength} bytes — re-pack, never hand-edit`
        );
      if (manifest) {
        const want = entryFromManifest(manifest);
        for (const [k, v] of Object.entries(want)) {
          if (JSON.stringify(entry[k] ?? null) !== JSON.stringify(v ?? null))
            fail(
              `${key} "${k}" says something its file's manifest doesn't — re-pack, never hand-edit`
            );
        }
      }
      if (entry.hasCover === true) {
        const beside = abs.replace(/\.dmtkworld$/, '.cover.webp');
        if (!existsSync(beside)) fail(`${key} says hasCover but its .cover.webp is missing`);
        else if (imageType(new Uint8Array(readFileSync(beside))) !== 'webp')
          fail(`${key} cover must be WebP`);
        if (!entry.coverCredit) fail(`${key} has a cover but no coverCredit`);
      }
      // The same world as the version before it, unless packed as a deliberate fresh start (R11).
      const prev = previousEntry(worlds.entries, entry.id, entry.version);
      if (prev && entry.freshStart !== true) {
        const prevAbs = join(ROOT, prev.file ?? '');
        if (prev.file && existsSync(prevAbs)) {
          if (!sharesRowIds(new Uint8Array(readFileSync(prevAbs)), fileData))
            fail(`${key} ${FRESH_START_HINT}`);
        } else fail(`${key} can't be compared with ${prev.version}: its file isn't here`);
      }
      const changelog = join(dirname(abs), 'CHANGELOG.md');
      if (
        !existsSync(changelog) ||
        !readFileSync(changelog, 'utf8').includes(`## ${entry.version}`)
      )
        fail(`${key} needs a "## ${entry.version}" section in worlds/${entry.id}/CHANGELOG.md`);
    }
  }
}

if (errors.length) {
  console.error(`✗ registry validation failed (${errors.length}):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log('✓ registry validation passed');
