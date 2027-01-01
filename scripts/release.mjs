#!/usr/bin/env node
// Release helper. `prepare X.Y` bumps the version and drafts docs/releases/vX.Y.md from the PRs
// merged since the last tag; `check X.Y` is the gate before tagging (and in the release workflow);
// `notes X.Y` prints the notes as the release workflow publishes them (the GitHub release text).
// A patch release, a fix shipped on top of X.Y, is X.Y.Z everywhere X.Y goes (Z ≥ 1).
// `prepare` also records when each published release went out in docs/releases/dates.json, which
// the app's What's new shows. The steps around it live in the `release` skill
// (.claude/skills/release/SKILL.md).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isNewer, parseNotes, stripComments } from "./release-notes.mjs";
import {
  checkVersions,
  isPublicVersion,
  readVersions,
  setVersion,
  storedVersion,
} from "./version.mjs";

export { isNewer };

export const NOTES_DIR = "docs/releases";
const MIGRATIONS_DIR = "src-tauri/src/db/migrations";
const DRAFT_START = "<!-- DRAFT";
const DRAFT_END = "DRAFT -->";
/** PRs that don't change what someone using the app sees: listed apart in the draft. */
const BEHIND_THE_SCENES = /^(ci|build|chore|test|docs|refactor|perf\(ci\)|release)(\(.*?\))?!?:/i;

/** "0.8" or "v0.8" → { version: "0.8", tag: "v0.8" }; a patch release "0.8.1" likewise. */
export function parseVersion(input) {
  const version = String(input ?? "").replace(/^v/, "");
  if (!isPublicVersion(version)) {
    throw new Error(`not a MAJOR.MINOR or MAJOR.MINOR.PATCH (PATCH ≥ 1) version: ${input}`);
  }
  return { version, tag: `v${version}` };
}

export const notesPath = (root, tag) => path.join(root, NOTES_DIR, `${tag}.md`);
export const datesPath = (root) => path.join(root, NOTES_DIR, "dates.json");

/**
 * `recorded` ("X.Y" or "X.Y.Z" → ISO time) plus the published releases it lacks, newest version
 * first.
 * `releases`: GitHub's [{ tagName, publishedAt, isDraft }]. A recorded date is kept as it is.
 */
export function mergeReleaseDates(recorded, releases) {
  const dates = { ...recorded };
  for (const { tagName, publishedAt, isDraft } of releases) {
    const version = /^v(.+)$/.exec(tagName ?? "")?.[1];
    if (version && isPublicVersion(version) && publishedAt && !isDraft && !dates[version])
      dates[version] = publishedAt;
  }
  return Object.fromEntries(
    Object.entries(dates).sort(([a], [b]) => (isNewer(a, b) ? -1 : isNewer(b, a) ? 1 : 0)),
  );
}

/** `file` relative to the repo, with `/` on every OS (for messages). */
const shown = (root, file) => path.relative(root, file).split(path.sep).join("/");

/** The PR a first-parent commit merged: squash merges end in "(#65)", merge commits start "Merge pull request #62". */
function prNumberOf(subject) {
  const m = /^Merge pull request #(\d+)/.exec(subject) ?? /\(#(\d+)\)\s*$/.exec(subject);
  return m ? Number(m[1]) : null;
}

/** PR numbers from first-parent commit subjects, oldest first. */
export function prNumbersFromSubjects(subjects) {
  const seen = new Set();
  const out = [];
  for (const s of [...subjects].reverse()) {
    const number = prNumberOf(s);
    if (number && !seen.has(number)) {
      seen.add(number);
      out.push(number);
    }
  }
  return out;
}

/** The draft notes for `tag`. `prs`: [{ number, title, url }]; `migrations`: added migration files. */
export function draftNotes({ tag, prevTag, prs, migrations }) {
  const features = prs.filter((p) => !BEHIND_THE_SCENES.test(p.title));
  const internal = prs.filter((p) => BEHIND_THE_SCENES.test(p.title));
  const item = (p) => `- #${p.number} ${p.title}\n  ${p.url}`;
  const lines = [
    `<!-- Release notes for ${tag}. The release workflow publishes this file as the GitHub release text.`,
    `     Write for people using the app: a one-line lead, then a bold heading per area with bullets`,
    `     on what they can do now. Keep the Heads-up if there is one. Remove every TODO and the DRAFT`,
    `     block; \`npm run release:check -- ${tag.slice(1)}\` fails while either is left. -->`,
    "",
    "TODO: one line on what this release is about.",
    "",
    "**TODO: an area (e.g. Compose)**",
    "- TODO",
    "",
  ];
  if (migrations.length > 0) {
    const names = migrations.map((m) => `\`${path.basename(m)}\``).join(", ");
    lines.push(
      "**Heads-up**",
      `- This version updates the local mail cache (${names}). Once it has run, older versions can't open the cache, so keep auto-update on.`,
      "",
    );
  }
  lines.push(`${DRAFT_START}: merged since ${prevTag ?? "the first commit"}. Delete this block.`);
  lines.push(...(features.length > 0 ? features.map(item) : ["(no app changes found)"]));
  if (internal.length > 0)
    lines.push("Behind the scenes (usually left out):", ...internal.map(item));
  lines.push(DRAFT_END, "");
  return lines.join("\n");
}

/** Why `text` can't be published yet; [] when it can. */
export function checkNotes(text) {
  if (text == null) return ["no release notes file"];
  const errors = [];
  if (text.includes(DRAFT_START)) errors.push("the DRAFT block is still there");
  const visible = stripComments(text);
  if (/\bTODO\b/.test(visible)) errors.push("a TODO is left");
  if (!visible.trim()) errors.push("the notes are empty");
  // The app shows the notes too (Settings › About), with only the format release-notes.mjs reads.
  if (!errors.length) errors.push(...parseNotes(text).errors);
  return errors;
}

/** The notes as published: without the writing guide and other HTML comments. */
export const publishedNotes = (text) => stripComments(text).trim().concat("\n");

/** Everything that must hold before `tag` is pushed. */
export function checkRelease(root, input) {
  const { tag } = parseVersion(input);
  const file = notesPath(root, tag);
  const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  return [
    ...checkVersions(root, tag),
    ...checkNotes(text).map((e) => `${shown(root, file)}: ${e}`),
  ];
}

// ---- CLI (shells out to git and gh; the functions above are pure) ----

const sh = (root, cmd, args) =>
  execFileSync(cmd, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

function lastTag(root) {
  try {
    return sh(root, "git", ["describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD"]);
  } catch {
    return null;
  }
}

function repoUrl(root) {
  const remote = sh(root, "git", ["remote", "get-url", "origin"]);
  const m = /github\.com[:/](.+?)(?:\.git)?$/.exec(remote);
  return m ? `https://github.com/${m[1]}` : null;
}

/** The subject of the commit that merged PR `number`, not of one that only mentions it. */
export function subjectOf(subjects, number) {
  return subjects.find((s) => prNumberOf(s) === number) ?? "";
}

function mergedPrs(root, prevTag) {
  const range = prevTag ? [`${prevTag}..HEAD`] : ["HEAD"];
  const subjects = sh(root, "git", ["log", "--first-parent", "--format=%s", ...range])
    .split("\n")
    .filter(Boolean);
  const base = repoUrl(root);
  return prNumbersFromSubjects(subjects).map((number) => {
    try {
      const pr = JSON.parse(sh(root, "gh", ["pr", "view", String(number), "--json", "title,url"]));
      return { number, title: pr.title, url: pr.url };
    } catch {
      // No gh or no network: fall back to the commit subject.
      const subject = subjectOf(subjects, number);
      return {
        number,
        title: subject.replace(/\s*\(#\d+\)\s*$/, ""),
        url: `${base}/pull/${number}`,
      };
    }
  });
}

function addedMigrations(root, prevTag) {
  if (!prevTag) return [];
  return sh(root, "git", [
    "diff",
    "--name-only",
    "--diff-filter=A",
    `${prevTag}..HEAD`,
    "--",
    MIGRATIONS_DIR,
  ])
    .split("\n")
    .filter((f) => f.endsWith(".sql"));
}

/** Adds the published releases' dates to docs/releases/dates.json; how many it added. */
function recordReleaseDates(root) {
  const file = datesPath(root);
  const recorded = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
  const releases = JSON.parse(
    sh(root, "gh", ["release", "list", "-L", "1000", "--json", "tagName,publishedAt,isDraft"]),
  );
  const dates = mergeReleaseDates(recorded, releases);
  fs.writeFileSync(file, `${JSON.stringify(dates, null, 2)}\n`);
  return Object.keys(dates).length - Object.keys(recorded).length;
}

function prepare(root, input, { force = false } = {}) {
  const { version, tag } = parseVersion(input);
  const current = readVersions(root).packageJson;
  if (!isNewer(storedVersion(version), current))
    throw new Error(`${tag} isn't newer than ${current}`);
  if (sh(root, "git", ["status", "--porcelain"])) throw new Error("commit or stash changes first");
  const file = notesPath(root, tag);
  if (fs.existsSync(file) && !force) throw new Error(`${shown(root, file)} exists (--force)`);

  const prevTag = lastTag(root);
  const prs = mergedPrs(root, prevTag);
  const migrations = addedMigrations(root, prevTag);
  setVersion(root, version);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, draftNotes({ tag, prevTag, prs, migrations }));
  let dated;
  try {
    dated = recordReleaseDates(root);
  } catch (e) {
    console.warn(`Couldn't read release dates from GitHub (${e.message.split("\n")[0]}).`);
  }

  const rel = shown(root, file);
  console.log(
    `Version set to ${storedVersion(version)} in package.json, package-lock.json, Cargo.toml, Cargo.lock, tauri.conf.json.`,
  );
  console.log(`Drafted ${rel} from ${prs.length} PRs since ${prevTag ?? "the start"}.`);
  if (dated) console.log(`Recorded ${dated} release dates in ${shown(root, datesPath(root))}.`);
  if (migrations.length)
    console.log(`New migrations since ${prevTag}: ${migrations.join(", ")} (Heads-up added).`);
  console.log(`\nNext: write the notes, then \`npm run release:check -- ${version}\`.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const [command, version, ...flags] = process.argv.slice(2);
  try {
    if (command === "prepare" && version) {
      prepare(root, version, { force: flags.includes("--force") });
    } else if (command === "check" && version) {
      const errors = checkRelease(root, version);
      if (errors.length) {
        console.error(errors.join("\n"));
        process.exit(1);
      }
      console.log(`${parseVersion(version).tag} is ready to tag`);
    } else if (command === "notes" && version) {
      process.stdout.write(
        publishedNotes(fs.readFileSync(notesPath(root, parseVersion(version).tag), "utf8")),
      );
    } else {
      console.error("usage: release.mjs prepare X.Y[.Z] [--force] | check X.Y[.Z] | notes X.Y[.Z]");
      process.exit(2);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
