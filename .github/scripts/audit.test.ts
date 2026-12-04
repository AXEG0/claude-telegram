// The audit rule (audit.ts), one test per outcome, against a stand-in registry
// on 127.0.0.1. Where a failure names a command, the test takes it on a copy
// and checks what it moves.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, judge, runAudit, type Plan } from "./audit.ts";
import { changedEntries, judgeAges } from "./age.ts";
import { startRegistry, type Pkgs, type Adv } from "./registry-standin.ts";

const GATE = 604800;
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const adv = (id: number, range: string): Adv => ({ id, url: `https://github.com/advisories/GHSA-test-${id}`, title: "t", severity: "high", vulnerable_versions: range });
const scratchDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

function reg(pkgs: Pkgs, advs: Record<string, Adv[]>, mode: "ok" | "s500" | "nometa" = "ok", opts: { noManifest?: string[]; anyVersion?: boolean } = {}) {
  const r = startRegistry(pkgs, advs, mode, opts);
  cleanups.push(() => r.stop());
  return r;
}

type Project = { dir: string; env: Record<string, string | undefined>; runnerTemp: string };
// A project whose lock holds `lock`'s entries: an id, its dependencies, and
// the registry it comes from when that is not `r`.
function project(r: ReturnType<typeof reg>, rootDeps: Record<string, string>, lock: Record<string, [string, Record<string, string>?, ReturnType<typeof reg>?]>, bunfigExtra = ""): Project {
  const dir = scratchDir("audit-proj-");
  const home = scratchDir("audit-home-");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "t", version: "0.0.0", dependencies: rootDeps }));
  writeFileSync(join(dir, "bunfig.toml"), `[install]\nminimumReleaseAge = ${GATE}\n${bunfigExtra}`);
  const packages: Record<string, unknown> = {};
  for (const [key, [id, deps, from]] of Object.entries(lock)) packages[key] = [id, "", deps ? { dependencies: deps } : {}, (from ?? r).integrity(id)];
  writeFileSync(join(dir, "bun.lock"), JSON.stringify({ lockfileVersion: 1, configVersion: 1, workspaces: { "": { name: "t", dependencies: rootDeps } }, packages }, null, 2));
  const env = { PATH: process.env.PATH, HOME: home, BUN_INSTALL_CACHE_DIR: join(home, "cache"), BUN_CONFIG_REGISTRY: r.url, TMPDIR: process.env.TMPDIR };
  return { dir, env, runnerTemp: scratchDir("audit-runnertemp-") };
}

async function audit(r: ReturnType<typeof reg>, p: Project) {
  const o = await judge(p.dir, p.env, r.url, GATE, p.runnerTemp);
  expect(readdirSync(p.runnerTemp)).toEqual([]); // the scratch copy is removed
  return o;
}

// Takes the command a failure names on a copy of the project, as written.
async function take(p: Project, text: string) {
  const cmd = text.match(/`(bun [^`]+)`/)![1].split(" ");
  const copy = scratchDir("audit-take-");
  for (const f of ["package.json", "bun.lock", "bunfig.toml"]) copyFileSync(join(p.dir, f), join(copy, f));
  const proc = Bun.spawn([process.execPath, ...cmd.slice(1)], { cwd: copy, env: p.env, stdout: "pipe", stderr: "pipe" });
  expect(await proc.exited).toBe(0);
  return copy;
}
const lockVersions = (dir: string) =>
  Object.fromEntries(Object.entries((Bun.JSONC.parse(readFileSync(join(dir, "bun.lock"), "utf8")) as any).packages).map(([k, e]: [string, any]) => [k, e[0]]));

test("a fix by a higher release fails, naming bun audit fix", async () => {
  const r = reg({ a: { "1.0.0": { ageDays: 100 }, "1.0.1": { ageDays: 30 } } }, { a: [adv(1, "<1.0.1")] });
  expect(await audit(r, project(r, { a: "^1.0.0" }, { a: ["a@1.0.0"] }))).toEqual([
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-1 on a@1.0.0: take 1.0.1 with `bun audit fix`" },
  ]);
});

test("a fix by a lower release fails, naming the downgrade", async () => {
  const r = reg({ q: { "2.0.0": { ageDays: 300 }, "2.0.1": { ageDays: 100 } } }, { q: [adv(5, ">=2.0.1")] });
  expect(await audit(r, project(r, { q: "^2.0.0" }, { q: ["q@2.0.1"] }))).toEqual([
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-5 on q@2.0.1: take 2.0.0 (a downgrade) with `bun audit fix`" },
  ]);
});

test("a fix by moving the direct dependency that holds it fails, naming both", async () => {
  // q@2.0.0 is held by p@1.0.0's ~2.0.0; p@1.1.0, in our range, takes q@3.0.0.
  const r = reg(
    { p: { "1.0.0": { ageDays: 300, deps: { q: "~2.0.0" } }, "1.1.0": { ageDays: 100, deps: { q: "^3.0.0" } } }, q: { "2.0.0": { ageDays: 300 }, "3.0.0": { ageDays: 100 } } },
    { q: [adv(10, "<3.0.0")] },
  );
  const p = project(r, { p: "^1.0.0" }, { p: ["p@1.0.0", { q: "~2.0.0" }], q: ["q@2.0.0"] });
  const o = await audit(r, p);
  expect(o).toEqual([{ kind: "fail", text: expect.stringContaining("on q@2.0.0: Bun's resolver takes a fixed release within package.json's ranges under the gate: take 3.0.0 with `bun update q p`") }]);
  const copy = await take(p, o[0].text);
  expect(await runAudit(copy, p.env)).toEqual({});
});

test("a fix by moving only the vulnerable package fails, naming it alone, while another direct dependency also moves", async () => {
  // p's ^2.0.0 holds q; the plan's fix 2.0.1 is 2 days old, the update takes the
  // older 2.1.0. z, which does not hold q, moves too and is not named.
  const r = reg(
    {
      p: { "1.0.0": { ageDays: 300, deps: { q: "^2.0.0" } } },
      q: { "2.0.0": { ageDays: 300 }, "2.1.0": { ageDays: 100 }, "2.0.1": { ageDays: 2 } },
      z: { "1.0.0": { ageDays: 300 }, "1.1.0": { ageDays: 100 } },
    },
    { q: [adv(18, ">=2.0.0 <2.0.1")] },
  );
  const p = project(r, { p: "^1.0.0", z: "^1.0.0" }, { p: ["p@1.0.0", { q: "^2.0.0" }], q: ["q@2.0.0"], z: ["z@1.0.0"] });
  const o = await audit(r, p);
  expect(o).toEqual([{ kind: "fail", text: expect.stringContaining(": take 2.1.0 with `bun update q`") }]);
  const copy = await take(p, o[0].text);
  expect(await runAudit(copy, p.env)).toEqual({});
  expect(lockVersions(copy)).toMatchObject({ q: "q@2.1.0", z: "z@1.0.0" });
});

test("an old fix next to an advisory whose fix is young fails, and its command takes only the old one", async () => {
  const r = reg(
    { a: { "1.0.0": { ageDays: 100 }, "1.0.1": { ageDays: 30 } }, b: { "1.0.0": { ageDays: 100 }, "1.0.1": { ageDays: 2 } } },
    { a: [adv(14, "<1.0.1")], b: [adv(15, "<1.0.1")] },
  );
  const p = project(r, { a: "^1.0.0", b: "^1.0.0" }, { a: ["a@1.0.0"], b: ["b@1.0.0"] });
  const o = await audit(r, p);
  expect(o).toEqual([
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-14 on a@1.0.0: take 1.0.1 with `bun audit fix --ignore GHSA-test-15`" },
    { kind: "warn", text: expect.stringContaining("GHSA-test-15 on b@1.0.0: its fix 1.0.1 is younger than 604800 s") },
  ]);
  const copy = await take(p, o[0].text);
  expect(lockVersions(copy)).toMatchObject({ a: "a@1.0.1", b: "b@1.0.0" });
  const ages = await judgeAges(changedEntries(readFileSync(join(p.dir, "bun.lock"), "utf8"), readFileSync(join(copy, "bun.lock"), "utf8")), r.url, GATE, Date.now());
  // Bun also rewrites b's tarball URL field, so b's entry is judged too; both are old enough.
  expect(ages.filter((x) => x.kind === "fail")).toEqual([]);
  expect(ages.map((x) => x.text.split(":")[0])).toContain("a@1.0.1");
});

test("a fix younger than 7 days, with an older one only past our range, warns, naming when it can be taken", async () => {
  const r = reg({ s: { "1.0.0": { ageDays: 400 }, "1.0.5": { ageDays: 2 }, "2.0.0": { ageDays: 200 } } }, { s: [adv(8, "<1.0.5")] });
  const published = Date.parse(((await (await fetch(`${r.url}s`)).json()) as any).time["1.0.5"]);
  expect(await audit(r, project(r, { s: "^1.0.0" }, { s: ["s@1.0.0"] }))).toEqual([
    { kind: "warn", text: `https://github.com/advisories/GHSA-test-8 on s@1.0.0: its fix 1.0.5 is younger than 604800 s; it can be taken from ${new Date(published + GATE * 1000).toISOString()}` },
  ]);
});

test("a fix only past our range warns, naming bun update --latest", async () => {
  const r = reg({ s: { "1.0.0": { ageDays: 300 }, "2.0.0": { ageDays: 100 } } }, { s: [adv(6, "<2.0.0")] });
  expect(await audit(r, project(r, { s: "^1.0.0" }, { s: ["s@1.0.0"] }))).toEqual([
    { kind: "warn", text: "https://github.com/advisories/GHSA-test-6 on s@1.0.0: its fix 2.0.0 is only past our own range (^1.0.0); `bun update s --latest`" },
  ]);
});

test("a vulnerable release a dependent's range holds warns, naming the dependent", async () => {
  const r = reg({ p: { "1.0.0": { ageDays: 100, deps: { q: "~2.0.0" } } }, q: { "2.0.0": { ageDays: 100 }, "3.0.0": { ageDays: 30 } } }, { q: [adv(2, "<3.0.0")] });
  expect(await audit(r, project(r, { p: "^1.0.0" }, { p: ["p@1.0.0", { q: "~2.0.0" }], q: ["q@2.0.0"] }))).toEqual([
    { kind: "warn", text: "https://github.com/advisories/GHSA-test-2 on q@2.0.0: held by p@1.0.0 (q@~2.0.0)" },
  ]);
});

test("no fixed release warns", async () => {
  const r = reg({ n: { "1.0.0": { ageDays: 100 } } }, { n: [adv(3, ">=0.0.0")] });
  expect(await audit(r, project(r, { n: "^1.0.0" }, { n: ["n@1.0.0"] }))).toEqual([
    { kind: "warn", text: "https://github.com/advisories/GHSA-test-3 on n@1.0.0: no fixed release exists" },
  ]);
});

test("a manifest the fix plan cannot read fails", async () => {
  // The registry serves advisories and tarballs but no package manifest.
  const pkgs = { a: { "1.0.0": { ageDays: 100 }, "1.0.1": { ageDays: 30 } } };
  const good = reg(pkgs, { a: [adv(12, "<1.0.1")] });
  const r = reg(pkgs, { a: [adv(12, "<1.0.1")] }, "nometa");
  const p = project(good, { a: "^1.0.0" }, { a: ["a@1.0.0"] });
  p.env.BUN_CONFIG_REGISTRY = r.url;
  expect(await audit(r, p)).toEqual([{ kind: "fail", text: expect.stringContaining("the fix plan could not read a package's manifest from the registry: ") }]);
});

test("a registry error in the audit rule fails", async () => {
  const good = reg({ a: { "1.0.0": { ageDays: 100 } } }, {});
  const r = reg({ a: { "1.0.0": { ageDays: 100 } } }, {}, "s500");
  const p = project(good, { a: "^1.0.0" }, { a: ["a@1.0.0"] });
  p.env.BUN_CONFIG_REGISTRY = r.url;
  expect(await audit(r, p)).toEqual([{ kind: "fail", text: expect.stringContaining("bun audit gave no report") }]);
});

test("one package at two versions: the old fix fails and its command takes it alone, the young fix warns", async () => {
  // q@1.0.0 is direct, with a fix 30 days old; q@2.0.0 is under p, with a fix 2 days old.
  const r = reg(
    { p: { "1.0.0": { ageDays: 300, deps: { q: "^2.0.0" } } }, q: { "1.0.0": { ageDays: 300 }, "1.0.5": { ageDays: 30 }, "2.0.0": { ageDays: 300 }, "2.0.1": { ageDays: 2 } } },
    { q: [adv(71, "<1.0.5"), adv(72, ">=2.0.0 <2.0.1")] },
  );
  const p = project(r, { q: "^1.0.0", p: "^1.0.0" }, { q: ["q@1.0.0"], p: ["p@1.0.0", { q: "^2.0.0" }], "p/q": ["q@2.0.0"] });
  const o = await audit(r, p);
  expect(o).toEqual([
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-71 on q@1.0.0: take 1.0.5 with `bun audit fix --ignore GHSA-test-72`" },
    { kind: "warn", text: expect.stringContaining("GHSA-test-72 on q@2.0.0: its fix 2.0.1 is younger than 604800 s; it can be taken from ") },
  ]);
  const copy = await take(p, o[0].text);
  expect(lockVersions(copy)).toMatchObject({ q: "q@1.0.5", "p/q": "q@2.0.0" });
  expect(await audit(r, { ...p, dir: copy })).toEqual([{ kind: "warn", text: expect.stringContaining("GHSA-test-72 on q@2.0.0: its fix 2.0.1 is younger than 604800 s") }]);
});

test("an advisory the fix plan gives no cause for fails", async () => {
  const a = adv(60, "<2.0.0");
  const lock = { n: ["n@1.0.0", "", {}, "sha512-x"] } as any;
  const plan: Plan = { fixes: [], blocked: [], unfixable: [], manifestUnavailable: [], unaudited: [], unmatched: [] };
  expect(await decide({ before: { n: [a] }, plan, after: { n: [a] }, baseLock: lock, updatedLock: lock, directs: ["n"] }, "http://127.0.0.1:9/", GATE)).toEqual([
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-60 on n@1.0.0: the fix plan gives no cause" },
  ]);
});

test("a missing package.json, bun.lock or bunfig.toml fails, named before anything reads them", async () => {
  const r = reg({ a: { "1.0.0": { ageDays: 100 } } }, {});
  for (const f of ["package.json", "bun.lock", "bunfig.toml"]) {
    const p = project(r, { a: "^1.0.0" }, { a: ["a@1.0.0"] });
    rmSync(join(p.dir, f));
    expect(await audit(r, p)).toEqual([{ kind: "fail", text: `${f} is missing` }]);
  }
});

test("a scratch update that fails fails", async () => {
  // z's manifest is missing: the plan reads only the vulnerable a's, the update reads both.
  const r = reg({ a: { "1.0.0": { ageDays: 100 }, "1.0.1": { ageDays: 2 } }, z: { "1.0.0": { ageDays: 100 } } }, { a: [adv(52, "<1.0.1")] }, "ok", { noManifest: ["z"] });
  expect(await audit(r, project(r, { a: "^1.0.0", z: "^1.0.0" }, { a: ["a@1.0.0"], z: ["z@1.0.0"] }))).toEqual([
    { kind: "fail", text: expect.stringMatching(/^bun update in a scratch copy failed \(exit 1\): .*z@\^1\.0\.0 failed to resolve/s) },
  ]);
});

test("a scope registry the audit could not read fails, naming its packages", async () => {
  const r = reg({ a: { "1.0.0": { ageDays: 100 } } }, {});
  const s = reg({ "@s/x": { "1.0.0": { ageDays: 100 } } }, {}, "s500");
  const p = project(r, { a: "^1.0.0", "@s/x": "^1.0.0" }, { a: ["a@1.0.0"], "@s/x": ["@s/x@1.0.0", undefined, s] }, `[install.scopes]\n"@s" = "${s.url}"\n`);
  expect(await audit(r, p)).toEqual([{ kind: "fail", text: `the registry ${s.url.replace(/\/$/, "")} did not answer the audit request (500), so these went unaudited: @s/x` }]);
});

test("an advisory the fix plan matches to no installed version fails, naming it", async () => {
  // The registry answers the advisory whatever version was asked about.
  const r = reg({ a: { "1.0.0": { ageDays: 100 } } }, { a: [adv(51, "<0.5.0")] }, "ok", { anyVersion: true });
  expect(await audit(r, project(r, { a: "^1.0.0" }, { a: ["a@1.0.0"] }))).toEqual([{ kind: "fail", text: "the fix plan matched an advisory on a@<0.5.0 to no installed version" }]);
});
