// What the age and audit rules read from the checkout around the plugin's
// folder: a file as the base revision holds it, and any package.json or Bun
// lockfile in a folder above the plugin's, up to the checkout's root, where
// Bun would audit and install from that folder's lock instead.
import { existsSync, realpathSync } from "node:fs";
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

// Each package.json, bun.lock or bun.lockb in a folder above `cwd`, up to and
// including the checkout's root, as a path from that root; an Error when the
// root cannot be read or `cwd` is not inside it.
export function filesAbove(cwd: string): string[] | Error {
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (top.exitCode !== 0) return new Error(`the checkout's root could not be read: ${top.stderr.toString().trim().slice(0, 400)}`);
  const root = realpathSync(top.stdout.toString().trim());
  let dir = realpathSync(cwd);
  if (dir !== root && !dir.startsWith(root + "/")) return new Error(`${dir} is not inside the checkout ${root}`);
  const found: string[] = [];
  while (dir !== root) {
    dir = dirname(dir);
    for (const f of ["package.json", "bun.lock", "bun.lockb"]) if (existsSync(join(dir, f))) found.push(join(relative(root, dir), f));
  }
  return found;
}

// The failures `filesAbove` gives, as each rule reports them.
export function aboveFailures(cwd: string): string[] {
  const found = filesAbove(cwd);
  if (found instanceof Error) return [found.message];
  return found.map((f) => `${f} is in a folder above the plugin's, so Bun would audit and install from that folder's lock`);
}
