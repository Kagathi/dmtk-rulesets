/**
 * The worlds lane's rules for the registry (app 1.1.0 — `worlds-lane-build.md` step 11), shared by
 * the pack tool and the validator so the two can never disagree.
 *
 * A world is a `.dmtkworld` file the app exported. Its INDEX ENTRY is generated FROM the file's own
 * manifest by `pack-world.mjs` — one source — and the validator compares every published entry
 * back against its file's manifest, so a hand-edited mismatch fails.
 *
 * THE GENRE LIST IS THE APP'S (the DM, 2026-10-24: one list, in the app, that these tools use).
 * `world-genres.json` beside this file is WRITTEN by the app repo's `pnpm registry:tools` from
 * `WORLD_GENRES` in `@dmtk/shared` (`worldCard.ts`), and the app's gate fails if the two differ.
 * Never edit it here: change the app's list and run the sync.
 */
import { readFileSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';

export const WORLD_GENRES = JSON.parse(
  readFileSync(new URL('./world-genres.json', import.meta.url), 'utf8')
).genres;

/** A registry world is at most 25 MB — art is the whole size story. */
export const WORLD_MAX_BYTES = 25 * 1024 * 1024;

/** `worlds/<id>/<id>-<version>.dmtkworld`, the immutable address the app derives. */
export const WORLD_FILE_RE =
  /^worlds\/([a-z0-9][a-z0-9.\-_]*)\/\1-([a-z0-9][a-z0-9.\-_]*)\.dmtkworld$/i;

/**
 * The license id the app gives content a DM owns but may not share (`PERSONAL_USE_LICENSE_ID` in
 * `@dmtk/shared`). The registry refuses it everywhere: a world's rows, a ruleset, a content package.
 */
export const PERSONAL_USE_ID = 'personal-use';

export const worldFilePath = (id, version) => `worlds/${id}/${id}-${version}.dmtkworld`;

/** What an image is, by its bytes — the only media a registry world may carry. */
export function imageType(b) {
  const s = (i, n) => String.fromCharCode(...b.slice(i, i + n));
  if (b.length > 12 && s(0, 4) === 'RIFF' && s(8, 4) === 'WEBP') return 'webp';
  if (b.length > 8 && b[0] === 0x89 && s(1, 3) === 'PNG') return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  return null;
}

/**
 * Read a `.dmtkworld` and say what's wrong with it as a registry world, or nothing. Returns the
 * manifest too, so the pack tool can build the entry from it.
 */
export function readWorldFile(bytes) {
  const problems = [];
  let files;
  try {
    files = unzipSync(bytes);
  } catch {
    return { problems: ['is not a world file (not a zip)'], manifest: null };
  }
  if (bytes.byteLength > WORLD_MAX_BYTES)
    problems.push(`is ${(bytes.byteLength / 1048576).toFixed(1)} MB; the cap is 25 MB`);
  const json = (name) => {
    if (!files[name]) return null;
    try {
      return JSON.parse(strFromU8(files[name]));
    } catch {
      problems.push(`${name} is not valid JSON`);
      return null;
    }
  };
  const manifest = json('manifest.json');
  if (!manifest) problems.push('has no readable manifest.json');
  if (!json('world.json')) problems.push('has no readable world.json');
  for (const name of Object.keys(files)) {
    if (name.endsWith('.json')) continue;
    if (name.startsWith('media/')) {
      if (!imageType(files[name]))
        problems.push(`${name} is not a WebP, PNG or JPEG image — only images ride the registry`);
      continue;
    }
    problems.push(`carries a file the registry doesn't take: ${name}`);
  }
  // Nothing a DM bought for their own table may be published (the personal-use gate).
  for (const table of ['items.json', 'monsters.json']) {
    const rows = json(table) ?? [];
    for (const r of Array.isArray(rows) ? rows : []) {
      if (r?.licenseJson?.id === PERSONAL_USE_ID)
        problems.push(`${table} carries "${r.name}", marked Personal use — it can't be published`);
    }
  }
  if (manifest) {
    if (!manifest.license?.id)
      problems.push('declares no license — set one on World settings and export again');
    // The world ITSELF marked Personal use (the app's v1.1.0 review, P2): its rows were checked,
    // its own license wasn't.
    else if (manifest.license.id === PERSONAL_USE_ID)
      problems.push("is marked Personal use — it can't be published");
    if (manifest.genre && !WORLD_GENRES.includes(manifest.genre))
      problems.push(`genre "${manifest.genre}" isn't one of: ${WORLD_GENRES.join(', ')}`);
  }
  return { problems, manifest };
}

/** The fields an index entry takes from its file's manifest — the pack writes, the validator compares. */
export function entryFromManifest(manifest) {
  return {
    name: manifest.world?.name ?? '',
    summary: manifest.summary ?? '',
    description: manifest.world?.description ?? '',
    ...(manifest.genre ? { genre: manifest.genre } : {}),
    ...(manifest.flavor ? { flavor: manifest.flavor } : {}),
    author: manifest.author ?? '',
    license: {
      id: manifest.license?.id ?? '',
      ...(manifest.license?.attribution ? { attribution: manifest.license.attribution } : {}),
    },
    ...(manifest.minAppVersion ? { minAppVersion: manifest.minAppVersion } : {}),
    contents: manifest.contents ?? {},
    sizeBytes: manifest.sizeBytes ?? 0,
    contentFor: manifest.contentFor ?? [],
    ...(manifest.calendars ? { calendars: manifest.calendars } : {}),
    ...(manifest.contentNotes ? { contentNotes: manifest.contentNotes } : {}),
  };
}

/** The tables a world update matches row by row — the app's `TABLES` in `worldUpdate.ts`. */
const MATCHED_TABLES = [
  'media.json',
  'notes.json',
  'npcs.json',
  'monsters.json',
  'items.json',
  'hotspots.json',
  'shop-items.json',
  'rumors.json',
];

/** Every row id a world file holds, as `<table>:<id>`. */
export function rowIdsOf(bytes) {
  const files = unzipSync(bytes);
  const ids = new Set();
  for (const name of MATCHED_TABLES) {
    if (!files[name]) continue;
    let rows;
    try {
      rows = JSON.parse(strFromU8(files[name]));
    } catch {
      continue;
    }
    for (const r of Array.isArray(rows) ? rows : []) if (r?.id != null) ids.add(`${name}:${r.id}`);
  }
  return ids;
}

/**
 * WHETHER A NEW VERSION IS THE SAME WORLD'S (app 1.1.0 — the v1.1.0 review's R11). The app updates
 * a DM's copy by matching rows on the author's ids across versions. A version exported from a
 * restored backup, another machine or a library-installed copy mints fresh ids, so every DM would
 * see everything removed and everything new, and an update would duplicate the world. Two versions
 * that both hold rows must share at least one id — the app's own `versionsShareRows`, here.
 */
export function sharesRowIds(previousBytes, nextBytes) {
  const before = rowIdsOf(previousBytes);
  const after = rowIdsOf(nextBytes);
  if (before.size === 0 || after.size === 0) return true;
  for (const id of after) if (before.has(id)) return true;
  return false;
}

/** x.y.z compared as numbers. */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** The newest version of `id` published before `version`, from an index's entries, or null. */
export function previousEntry(entries, id, version) {
  return (
    entries
      .filter((e) => e.id === id && compareVersions(e.version, version) < 0)
      .sort((x, y) => compareVersions(y.version, x.version))[0] ?? null
  );
}

export const FRESH_START_HINT =
  'it shares no pages with the version before it, so every DM updating would get a second copy ' +
  'of the world inside theirs. Export the new version from the SAME world you exported the last ' +
  'one from (not a restored backup or another machine). If starting afresh is deliberate, pack ' +
  'it with --fresh-start: DMs will be offered it as a separate world instead of an update.';
