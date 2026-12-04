// The checkout around the plugin's folder (checkout.ts), as both rules read it.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ageRule } from "./age.ts";
import { auditRule } from "./audit.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

test("a package.json with a workspace and its lock at the repository root fail both rules", async () => {
  const root = mkdtempSync(join(tmpdir(), "checkout-root-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root, env }).exitCode).toBe(0);
  const plugin = join(root, "external_plugins", "telegram");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "root", private: true, workspaces: ["external_plugins/telegram"] }));
  writeFileSync(join(root, "bun.lock"), JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "root" } }, packages: {} }));
  writeFileSync(join(plugin, "package.json"), JSON.stringify({ name: "t", version: "0.0.0" }));
  writeFileSync(join(plugin, "bun.lock"), JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "t" } }, packages: {} }));
  writeFileSync(join(plugin, "bunfig.toml"), "[install]\nminimumReleaseAge = 604800\n");
  const expected = [
    { kind: "fail", text: "package.json is in a folder above the plugin's, so Bun would audit and install from that folder's lock" },
    { kind: "fail", text: "bun.lock is in a folder above the plugin's, so Bun would audit and install from that folder's lock" },
  ];
  // Both fail before they read the base or ask any registry.
  expect(await ageRule(plugin, "HEAD^1", "http://127.0.0.1:9/", Date.now())).toEqual(expected);
  expect(await auditRule(plugin, "HEAD^1", { PATH: process.env.PATH, HOME: root }, "http://127.0.0.1:9/", root)).toEqual(expected);
});

test("a node_modules path git tracks in the plugin's folder or above it fails both rules, naming it; a sibling's does not", async () => {
  const root = mkdtempSync(join(tmpdir(), "checkout-root-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: root, env }).exitCode).toBe(0);
  git("init", "-q");
  const plugin = join(root, "external_plugins", "telegram");
  const files: Record<string, string> = {
    "external_plugins/telegram/package.json": JSON.stringify({ name: "t", version: "0.0.0", dependencies: { a: "^1.0.0" } }),
    "external_plugins/telegram/bun.lock": JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "t", dependencies: { a: "^1.0.0" } } }, packages: {} }),
    "external_plugins/telegram/bunfig.toml": "[install]\nminimumReleaseAge = 604800\n",
    "external_plugins/telegram/.gitignore": "node_modules/\n",
    "external_plugins/telegram/node_modules/a/package.json": JSON.stringify({ name: "a", version: "1.0.0" }),
    "external_plugins/telegram/node_modules/a/index.js": "module.exports = 'not the registry\\'s';\n",
    "node_modules/b/index.js": "module.exports = 1;\n",
    "external_plugins/other/node_modules/c/index.js": "module.exports = 2;\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git("add", "-f", ...Object.keys(files));
  const tracked = (f: string) => ({ kind: "fail", text: `${f} is tracked by git in a node_modules folder, so an install keeps code neither rule reads` });
  const expected = [tracked("external_plugins/telegram/node_modules/a/index.js"), tracked("external_plugins/telegram/node_modules/a/package.json"), tracked("node_modules/b/index.js")];
  expect(await ageRule(plugin, "HEAD^1", "http://127.0.0.1:9/", Date.now())).toEqual(expected);
  expect(await auditRule(plugin, "HEAD^1", { PATH: process.env.PATH, HOME: root }, "http://127.0.0.1:9/", root)).toEqual(expected);
});

// A git checkout in a scratch folder with `files` added, and the plugin's folder in it.
function checkout(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "checkout-root-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: root, env }).exitCode).toBe(0);
  git("init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git("add", "-f", ...Object.keys(files));
  return { root, plugin: join(root, "external_plugins", "telegram") };
}
const pluginFiles = (pkg: object = {}, lock: object = {}) => ({
  "external_plugins/telegram/package.json": JSON.stringify({ name: "t", version: "0.0.0", dependencies: { a: "^1.0.0" }, ...pkg }),
  "external_plugins/telegram/bun.lock": JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "t", dependencies: { a: "^1.0.0" } } }, packages: {}, ...lock }),
  "external_plugins/telegram/bunfig.toml": "[install]\nminimumReleaseAge = 604800\n",
});
async function bothRules(c: { root: string; plugin: string }) {
  const age = await ageRule(c.plugin, "HEAD^1", "http://127.0.0.1:9/", Date.now());
  const audit = await auditRule(c.plugin, "HEAD^1", { PATH: process.env.PATH, HOME: c.root }, "http://127.0.0.1:9/", c.root);
  expect(audit).toEqual(age);
  return age;
}

test("a node_modules path git tracks in any case fails both rules, naming it", async () => {
  const c = checkout({
    ...pluginFiles(),
    "external_plugins/telegram/Node_Modules/a/package.json": JSON.stringify({ name: "a", version: "1.0.0" }),
    "external_plugins/telegram/NODE_MODULES/b/index.js": "module.exports = 1;\n",
    "External_Plugins/node_modules/c/index.js": "module.exports = 2;\n",
    "external_plugins/telegram/node_modules/d/index.js": "module.exports = 3;\n",
  });
  const tracked = (f: string) => ({ kind: "fail", text: `${f} is tracked by git in a node_modules folder, so an install keeps code neither rule reads` });
  expect(await bothRules(c)).toEqual([
    tracked("External_Plugins/node_modules/c/index.js"),
    tracked("external_plugins/telegram/NODE_MODULES/b/index.js"),
    tracked("external_plugins/telegram/Node_Modules/a/package.json"),
    tracked("external_plugins/telegram/node_modules/d/index.js"),
  ]);
});

test("a patchedDependencies entry in package.json or bun.lock fails both rules, naming each", async () => {
  const patched = { patchedDependencies: { "a@1.0.0": "patches/a@1.0.0.patch" } };
  const c = checkout({ ...pluginFiles(patched, patched), "external_plugins/telegram/patches/a@1.0.0.patch": "--- a/index.js\n+++ b/index.js\n" });
  const entry = (f: string) => ({ kind: "fail", text: `${f}: a@1.0.0 (patches/a@1.0.0.patch) is a patchedDependencies entry, so an install applies a patch neither rule reads` });
  expect(await bothRules(c)).toEqual([entry("package.json"), entry("bun.lock")]);
});
