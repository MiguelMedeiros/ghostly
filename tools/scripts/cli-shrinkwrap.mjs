import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The CLI's npm-shrinkwrap.json, cut from the repository's package-lock.json: the packages the CLI's production
 * dependencies reach in that lockfile, at the versions, tarballs and integrity hashes the release was built and tested
 * with, laid out under the CLI. npm installs a published package's shrinkwrap as written (a global install too), so
 * `npm install -g @ghostlytools/cli@X` gets X's tree instead of whatever the registry's ranges resolve to that day,
 * and the root's `overrides` (which npm never applies to a published package) come along as the versions they chose.
 *
 * `npm shrinkwrap` does not work inside a workspace (it writes the root's lockfile), and re-resolving in a scratch
 * folder would pick new versions; so this walks the lockfile itself with Node's own lookup (a package's
 * `node_modules`, then each folder above it), keeps each package where the root's tree has it when it can, nests it
 * where the CLI's own copy of a name takes the top or where that lets it drop its own nested copies, and checks that
 * the moved tree resolves every dependency to the very package the lockfile resolves it to (or to another copy of the
 * same tarball, whose own dependencies resolve the same way). A package that only an optional peer names stays out, as
 * a fresh npm install leaves it out (TypeScript, a root devDependency that nostr-tools names for its types). What it
 * cannot ship (a workspace link, a local or git package, a package with no place left) stops it with the reason: the
 * publish fails rather than ship a tree nobody tested. It needs no dependency (npm's Arborist is not one of the
 * repository's).
 *
 * The publish workflow (.github/workflows/npm-publish.yml, build-cli) runs `node tools/scripts/cli-shrinkwrap.mjs`
 * after `npm ci` and before `npm pack`; the file is in the CLI's `files` and ignored by git.
 */

const ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
const WORKSPACE = "packages/cli";
/** What the lockfile says about how a package was reached in the root's tree: recomputed for the CLI's own tree. */
const TREE_FLAGS = ["dev", "devOptional", "optional", "peer", "extraneous"];

/** The folders Node looks in for `name`, from the package at `from` (a lockfile path, "" for the root), nearest first. */
function lookups(from, name) {
  const out = [];
  const parts = from ? from.split("/") : [];
  for (let n = parts.length; n >= 0; n--) {
    if (n > 0 && parts[n - 1] === "node_modules") continue;
    // A scope's own folder (node_modules/@scope): Node looks there too, but npm never puts a package in it.
    if (n > 1 && parts[n - 2] === "node_modules" && parts[n - 1].startsWith("@")) continue;
    const dir = parts.slice(0, n).join("/");
    out.push(dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`);
  }
  return out;
}

const resolveIn = (paths, from, name) => lookups(from, name).find((path) => paths.has(path)) ?? null;

/** The package name a lockfile path installs (`node_modules/a/node_modules/@s/b` -> `@s/b`). */
const nameAt = (path) => path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);

/** The package folders a path sits in, outermost first (`node_modules/a/node_modules/b` -> `node_modules/a`, itself). */
const owners = (path) => path.split("/node_modules/").map((_, n, parts) => parts.slice(0, n + 1).join("/node_modules/"));

/**
 * Each dependency of a lockfile entry, whether its absence is allowed (optional, or an optional peer), and whether it
 * is an optional peer: a package only an optional peer names is never installed by npm on its own (the root has it
 * as a devDependency, say), so it does not go under the CLI for that edge.
 */
function edges(entry) {
  const out = [];
  for (const name of Object.keys(entry.dependencies ?? {})) out.push({ name, optional: false, optionalPeer: false });
  for (const name of Object.keys(entry.optionalDependencies ?? {})) out.push({ name, optional: true, optionalPeer: false });
  for (const name of Object.keys(entry.peerDependencies ?? {})) {
    if (entry.dependencies?.[name] || entry.optionalDependencies?.[name]) continue;
    const optional = Boolean(entry.peerDependenciesMeta?.[name]?.optional);
    out.push({ name, optional, optionalPeer: optional });
  }
  return out;
}

/**
 * The folder for `name` (the lockfile's package `want`) needed by the package at `at` in `tree` (new path -> lockfile
 * path; `paths` are the lockfile's): the lockfile's own folder, or as high up as Node's lookup from `at` reaches, below
 * any other package of that name, and never where it would change what a package already placed resolves `name` to
 * (`same` tells two lockfile paths that install the same package apart from two that do not).
 */
function slotFor(tree, all, paths, at, name, want, same) {
  let best = null;
  for (const slot of lookups(at, name)) {
    if (tree.has(slot)) break;
    const shadows = [...tree].some(([q, lockPath]) => {
      if (!edges(all[lockPath]).some((edge) => edge.name === name)) return false;
      const now = resolveIn(tree, q, name);
      if (!now || !same(tree.get(now), resolveIn(paths, lockPath, name))) return false;
      const order = lookups(q, name);
      const index = order.indexOf(slot);
      return index >= 0 && index < order.indexOf(now);
    });
    if (shadows) break;
    best = slot;
    // Where the root's tree has it, when that works here too.
    if (slot === want) break;
  }
  if (!best) throw new Error(`no place under the CLI for ${want} (${name}, needed by ${tree.get(at) || "the CLI"})`);
  return best;
}

/**
 * The shrinkwrap for `workspace` (default packages/cli) from a parsed lockfile (version 2 or 3). Throws when the tree
 * cannot be moved as is.
 */
export function cliShrinkwrap(lock, workspace = WORKSPACE) {
  const all = lock.packages;
  if (!all || lock.lockfileVersion < 2) throw new Error("package-lock.json: lockfileVersion 2 or later expected");
  const self = all[workspace];
  if (!self) throw new Error(`package-lock.json has no ${workspace}`);
  const paths = new Set(Object.keys(all));

  // The packages reached without an optional step on the way (each must resolve), then every package reached. An
  // optional peer reaches nothing: what it names is in the tree only when another edge brings it.
  const walk = (withOptional) => {
    const seen = new Set();
    const queue = [workspace];
    while (queue.length) {
      const from = queue.shift();
      for (const edge of edges(all[from])) {
        if (edge.optionalPeer || (edge.optional && !withOptional)) continue;
        const to = resolveIn(paths, from, edge.name);
        if (!to) {
          if (edge.optional || withOptional) continue;
          throw new Error(`${from} needs ${edge.name}, which package-lock.json does not resolve`);
        }
        if (all[to].link) throw new Error(`${to} is a workspace link (${all[to].resolved}): the CLI bundles workspace packages, it cannot depend on one`);
        if (seen.has(to)) continue;
        seen.add(to);
        queue.push(to);
      }
    }
    return seen;
  };
  const required = walk(false);
  const reached = walk(true);

  for (const from of reached) {
    const entry = all[from];
    if (entry.inBundle) throw new Error(`${from}: bundled inside another package, which this script does not move`);
    if (!/^https:\/\//.test(entry.resolved ?? "")) throw new Error(`${from}: resolved from ${entry.resolved ?? "nowhere"}, not a registry tarball`);
    if (!entry.integrity) throw new Error(`${from}: no integrity hash in package-lock.json`);
  }

  // Two lockfile paths install the same package when they hold the same tarball and each of its dependencies resolves,
  // from both, to the same package again (a cycle counts as the same until shown otherwise).
  const known = new Map();
  const sameFrom = (a, b, assumed) => {
    if (a === b) return true;
    if (!a || !b) return false;
    const key = `${a}\n${b}`;
    if (known.has(key)) return known.get(key);
    if (assumed.has(key)) return true;
    const [x, y] = [all[a], all[b]];
    if (nameAt(a) !== nameAt(b) || x.version !== y.version || x.resolved !== y.resolved || x.integrity !== y.integrity) return false;
    assumed.add(key);
    const names = new Set([...edges(x), ...edges(y)].map((edge) => edge.name));
    return [...names].every((name) => sameFrom(resolveIn(paths, a, name), resolveIn(paths, b, name), assumed));
  };
  const same = (a, b) => {
    if (a === b) return true;
    const key = `${a}\n${b}`;
    if (!known.has(key)) known.set(key, sameFrom(a, b, new Set()));
    return known.get(key);
  };

  // Place what the packages at `queue` (and what that places in turn) need and `tree` does not resolve for them yet.
  const fill = (tree, queue) => {
    while (queue.length) {
      const at = queue.shift();
      const from = tree.get(at);
      for (const edge of edges(all[from])) {
        const want = resolveIn(paths, from, edge.name);
        if (!want) continue;
        if (edge.optionalPeer && !reached.has(want)) continue;
        const got = resolveIn(tree, at, edge.name);
        if (got && same(tree.get(got), want)) continue;
        const slot = slotFor(tree, all, paths, at, edge.name, want, same);
        tree.set(slot, want);
        queue.push(slot);
      }
    }
    return tree;
  };

  // The first dependency `tree` resolves to another package than the lockfile does, or null. An optional peer left
  // out may resolve to nothing, never to another copy.
  const misplaced = (tree) => {
    for (const [at, from] of tree) {
      for (const edge of edges(all[from])) {
        const want = resolveIn(paths, from, edge.name);
        if (!want) continue;
        const got = resolveIn(tree, at, edge.name);
        if (!got && edge.optionalPeer && !reached.has(want)) continue;
        if (!got || !same(tree.get(got), want)) return `${from} -> ${edge.name}: ${want} in package-lock.json, ${got ? tree.get(got) : "nothing"} under the CLI`;
      }
    }
    return null;
  };

  // Lay them out under the CLI, then place what is still missing the way npm hoists: each as high up as it can go,
  // shallow ones first. A package the root hoists at another version than the CLI's own copy of it ends up nested
  // under the packages that use it.
  let tree = new Map([["", workspace]]);
  // First where the root's tree has them: the CLI's own copies, then the root's hoisted ones that nothing shadows.
  for (const from of reached) if (from.startsWith(`${workspace}/node_modules/`) && !from.includes("/node_modules/", workspace.length + 14)) tree.set(from.slice(workspace.length + 1), from);
  for (const from of reached) if (!from.includes("/node_modules/") && !tree.has(from)) tree.set(from, from);
  fill(tree, [...tree.keys()]);

  // A package with copies of its own nested under it, used only from inside one other package, goes under that one
  // when the copies it needs are there already: the root hoists a package only one other uses (noise-handshake 3, for
  // @hyperswarm/dht-relay) to the top, where it cannot see its user's nested dependencies (sodium-universal 4 and its
  // 14 MB sodium-native), so it carries a second copy of each. Kept only when the tree gets smaller.
  for (let moved = true; moved; ) {
    moved = false;
    for (const at of [...tree.keys()].sort()) {
      if (!at || ![...tree.keys()].some((q) => q.startsWith(`${at}/node_modules/`))) continue;
      const name = nameAt(at);
      const users = [...tree].filter(([q, from]) => edges(all[from]).some((edge) => edge.name === name) && resolveIn(tree, q, name) === at).map(([q]) => q);
      if (!users.length || users.includes("")) continue;
      const shared = users.map(owners).reduce((common, chain) => common.filter((owner, n) => chain[n] === owner));
      const user = shared.at(-1);
      if (!user || user === at || user.startsWith(`${at}/`)) continue;
      const slot = `${user}/node_modules/${name}`;
      if (tree.has(slot)) continue;
      const moving = new Map([...tree].filter(([q]) => q !== at && !q.startsWith(`${at}/node_modules/`)));
      moving.set(slot, tree.get(at));
      try {
        fill(moving, [slot]);
      } catch {
        continue;
      }
      if (moving.size < tree.size && !misplaced(moving)) {
        tree = moving;
        moved = true;
        break;
      }
    }
  }

  // The moved tree must resolve every edge to the package the lockfile resolved it to.
  const wrong = misplaced(tree);
  if (wrong) throw new Error(wrong);

  const packages = {};
  for (const [at, from] of tree) {
    if (!at) continue;
    packages[at] = Object.fromEntries(Object.entries(all[from]).filter(([key]) => !TREE_FLAGS.includes(key)));
    if (!required.has(from)) packages[at].optional = true;
  }

  const root = Object.fromEntries(
    ["name", "version", "license", "dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "bin", "engines"]
      .filter((key) => self[key] !== undefined)
      .map((key) => [key, self[key]]),
  );
  const ordered = Object.keys(packages).sort((a, b) => a.localeCompare(b, "en"));
  return {
    name: self.name,
    version: self.version,
    lockfileVersion: 3,
    requires: true,
    packages: { "": root, ...Object.fromEntries(ordered.map((key) => [key, packages[key]])) },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const lock = JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(ROOT, WORKSPACE, "package.json"), "utf8"));
  const shrinkwrap = cliShrinkwrap(lock);
  if (shrinkwrap.version !== manifest.version) throw new Error(`package-lock.json has ${WORKSPACE} at ${shrinkwrap.version}, its package.json says ${manifest.version}`);
  const out = join(ROOT, WORKSPACE, "npm-shrinkwrap.json");
  writeFileSync(out, `${JSON.stringify(shrinkwrap, null, 2)}\n`);
  console.log(`${out}: ${Object.keys(shrinkwrap.packages).length - 1} packages`);
}
