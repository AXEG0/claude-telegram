// What the age and audit rules read from the checkout around the plugin's
// folder: a file as the base revision holds it; any package.json or Bun
// lockfile in a folder above the plugin's, up to the checkout's root, where
// Bun would audit and install from that folder's lock instead; any
// node_modules path git tracks in the plugin's folder or a folder above it,
// whose code an install keeps though neither rule reads it; and any
// patchedDependencies entry in package.json or bun.lock, which an install
// applies to a release though neither rule reads the patch.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });

// The file `name` in `cwd` as it stands at `rev`: null when it has none there,
// an Error when the checkout lacks `rev`.
export function baseFile(cwd: string, rev: string, name: string): string | null | Error {
  if (git(cwd, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`).exitCode !== 0) return new Error(`${rev}, the base, is not in the checkout`);
  if (git(cwd, "cat-file", "-e", `${rev}:./${name}`).exitCode !== 0) return null;
  const show = git(cwd, "show", `${rev}:./${name}`);
  if (show.exitCode !== 0) return new Error(`git show ${rev}:./${name} failed: ${show.stderr.toString().trim().slice(0, 400)}`);
  return show.stdout.toString();
}

// The checkout's root and `cwd` as a path from it, or why they cannot be read.
function placeOf(cwd: string): { root: string; here: string } | Error {
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (top.exitCode !== 0) return new Error(`the checkout's root could not be read: ${top.stderr.toString().trim().slice(0, 400)}`);
  const root = realpathSync(top.stdout.toString().trim());
  const dir = realpathSync(cwd);
  if (dir !== root && !dir.startsWith(root + "/")) return new Error(`${dir} is not inside the checkout ${root}`);
  return { root, here: relative(root, dir) };
}

// Each package.json, bun.lock or bun.lockb in a folder above `cwd`, up to and
// including the checkout's root, as a path from that root.
export function filesAbove(cwd: string): string[] | Error {
  const place = placeOf(cwd);
  if (place instanceof Error) return place;
  const found: string[] = [];
  for (let dir = place.here; dir !== ""; ) {
    dir = dirname(dir) === "." ? "" : dirname(dir);
    for (const f of ["package.json", "bun.lock", "bun.lockb"]) if (existsSync(join(place.root, dir, f))) found.push(join(dir, f));
  }
  return found;
}

// Each path git tracks with a node_modules part whose folder is `cwd`, a
// folder inside it, or a folder above it up to the checkout's root, as a path
// from that root: one `git ls-files` read. Parts and folders compare in any
// case, as a case-insensitive disk (macOS's and Windows' default) reads them.
export function trackedModules(cwd: string): string[] | Error {
  const place = placeOf(cwd);
  if (place instanceof Error) return place;
  const files = git(place.root, "ls-files", "-z");
  if (files.exitCode !== 0) return new Error(`git ls-files failed: ${files.stderr.toString().trim().slice(0, 400)}`);
  const here = place.here === "" ? [] : place.here.toLowerCase().split("/");
  return files.stdout
    .toString()
    .split("\0")
    .filter((path) => {
      const parts = path.toLowerCase().split("/");
      const at = parts.indexOf("node_modules");
      if (at < 0) return false;
      const folder = parts.slice(0, at);
      const n = Math.min(folder.length, here.length);
      return folder.slice(0, n).join("/") === here.slice(0, n).join("/");
    });
}

// Each patchedDependencies entry in `cwd`'s package.json and bun.lock, as
// "<file>: <entry> (<patch>)", or why a file cannot be read.
export function patchedEntries(cwd: string): string[] | Error {
  const out: string[] = [];
  for (const [f, parse] of [["package.json", JSON.parse], ["bun.lock", Bun.JSONC.parse]] as const) {
    if (!existsSync(join(cwd, f))) continue;
    let doc: any;
    try {
      doc = parse(readFileSync(join(cwd, f), "utf8"));
    } catch (e) {
      return new Error(`${f} could not be read (${e instanceof Error ? e.message : String(e)})`);
    }
    const patched = doc?.patchedDependencies;
    if (patched === undefined) continue;
    if (!patched || typeof patched !== "object") out.push(`${f}: patchedDependencies (${JSON.stringify(patched)})`);
    else for (const [entry, patch] of Object.entries(patched)) out.push(`${f}: ${entry} (${typeof patch === "string" ? patch : JSON.stringify(patch)})`);
  }
  return out;
}

// The failures these checks give, as each rule reports them.
export function checkoutFailures(cwd: string): string[] {
  const above = filesAbove(cwd);
  if (above instanceof Error) return [above.message];
  const modules = trackedModules(cwd);
  if (modules instanceof Error) return [modules.message];
  const patched = patchedEntries(cwd);
  if (patched instanceof Error) return [patched.message];
  return [
    ...above.map((f) => `${f} is in a folder above the plugin's, so Bun would audit and install from that folder's lock`),
    ...modules.map((f) => `${f} is tracked by git in a node_modules folder, so an install keeps code neither rule reads`),
    ...patched.map((p) => `${p} is a patchedDependencies entry, so an install applies a patch neither rule reads`),
  ];
}
