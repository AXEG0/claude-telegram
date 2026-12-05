// The audit rule (audit.ts), one test per outcome, against a stand-in registry
// on 127.0.0.1. Where a failure names a command, the test takes it on a copy
// and checks what it moves.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, judge, runAudit, type BaseFiles, type Outcome, type Plan } from "./audit.ts";
import { changedEntries, judgeAges } from "./age.ts";
import { startRegistry, type Pkgs, type Adv } from "./registry-standin.ts";

const GATE = 604800;
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

// An advisory record; npm gives each range of one GHSA its own record number.
const adv = (id: number, range: string, ghsa = `GHSA-test-${id}`): Adv => ({ id, url: `https://github.com/advisories/${ghsa}`, title: "t", severity: "high", vulnerable_versions: range });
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

// A folder's package.json, bun.lock and bunfig.toml, as a base revision holds them.
const filesOf = (dir: string): BaseFiles =>
  Object.fromEntries(["package.json", "bun.lock", "bunfig.toml"].map((f) => [f, (() => { try { return readFileSync(join(dir, f), "utf8"); } catch { return null; } })()]));
const plain = (o: Outcome[]) => o.map(({ kind, text }) => ({ kind, text }));

// The rule on a project against a base, by default the project's own files
// (a pull request that leaves the dependencies as main has them).
async function audit(r: ReturnType<typeof reg>, p: Project, base: BaseFiles = filesOf(p.dir)) {
  const o = await judge(p.dir, p.env, r.url, GATE, p.runnerTemp, base);
  expect(readdirSync(p.runnerTemp)).toEqual([]); // the scratch copies are removed
  return plain(o);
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
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-14 on a@1.0.0: take 1.0.1 with `bun audit fix --ignore 15`" },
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
  // One GHSA, split by the registry into a record per range: q@1.0.0 is direct,
  // with a fix 30 days old; q@2.0.0 is under p, with a fix 2 days old.
  const r = reg(
    { p: { "1.0.0": { ageDays: 300, deps: { q: "^2.0.0" } } }, q: { "1.0.0": { ageDays: 300 }, "1.0.5": { ageDays: 30 }, "2.0.0": { ageDays: 300 }, "2.0.1": { ageDays: 2 } } },
    { q: [adv(81, "<1.0.5", "GHSA-test-two"), adv(82, ">=2.0.0 <2.0.1", "GHSA-test-two")] },
  );
  const p = project(r, { q: "^1.0.0", p: "^1.0.0" }, { q: ["q@1.0.0"], p: ["p@1.0.0", { q: "^2.0.0" }], "p/q": ["q@2.0.0"] });
  const o = await audit(r, p);
  expect(o).toEqual([
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-two on q@1.0.0: take 1.0.5 with `bun audit fix --ignore 82`" },
    { kind: "warn", text: expect.stringContaining("GHSA-test-two on q@2.0.0: its fix 2.0.1 is younger than 604800 s; it can be taken from ") },
  ]);
  const copy = await take(p, o[0].text);
  expect(lockVersions(copy)).toMatchObject({ q: "q@1.0.5", "p/q": "q@2.0.0" });
  expect(await runAudit(copy, p.env)).toEqual({ q: [adv(82, ">=2.0.0 <2.0.1", "GHSA-test-two")] });
  expect(await audit(r, { ...p, dir: copy })).toEqual([{ kind: "warn", text: expect.stringContaining("GHSA-test-two on q@2.0.0: its fix 2.0.1 is younger than 604800 s") }]);
});

test("a copy the update fixes fails, though another copy under the same record only warns", async () => {
  // q@1.0.0 is held by p@1.0.0's ~1.0.0, and p@1.1.0, in our range, takes
  // q@^1.5.0; e's copy q@1.2.0 is held by e's ~1.2.0, and e has no other release.
  const r1 = reg(
    {
      p: { "1.0.0": { ageDays: 300, deps: { q: "~1.0.0" } }, "1.1.0": { ageDays: 100, deps: { q: "^1.5.0" } } },
      e: { "1.0.0": { ageDays: 300, deps: { q: "~1.2.0" } } },
      q: { "1.0.0": { ageDays: 300 }, "1.2.0": { ageDays: 300 }, "1.5.0": { ageDays: 100 } },
    },
    { q: [adv(91, "<1.5.0")] },
  );
  const p1 = project(r1, { p: "^1.0.0", e: "^1.0.0" }, { p: ["p@1.0.0", { q: "~1.0.0" }], e: ["e@1.0.0", { q: "~1.2.0" }], q: ["q@1.0.0"], "e/q": ["q@1.2.0"] });
  const o1 = await audit(r1, p1);
  expect(o1).toEqual([
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-91 on q@1.0.0: Bun's resolver takes a fixed release within package.json's ranges under the gate: take 1.5.0 with `bun update q p`" },
    { kind: "warn", text: "https://github.com/advisories/GHSA-test-91 on q@1.2.0: held by e@1.0.0 (q@~1.2.0)" },
  ]);
  const copy = await take(p1, o1[0].text);
  expect(await audit(r1, { ...p1, dir: copy })).toEqual([{ kind: "warn", text: "https://github.com/advisories/GHSA-test-91 on q@1.2.0: held by e@1.0.0 (q@~1.2.0)" }]);
  // Direct q@1.0.0's planned fix 1.0.1 is 2 days old, but the update takes the
  // older 1.1.0; e's copy q@0.9.0 is held by e's ~0.9.0.
  const r2 = reg(
    { e: { "1.0.0": { ageDays: 300, deps: { q: "~0.9.0" } } }, q: { "0.9.0": { ageDays: 300 }, "1.0.0": { ageDays: 300 }, "1.0.1": { ageDays: 2 }, "1.1.0": { ageDays: 100 } } },
    { q: [adv(95, "<1.0.1")] },
  );
  const p2 = project(r2, { q: "^1.0.0", e: "^1.0.0" }, { q: ["q@1.0.0"], e: ["e@1.0.0", { q: "~0.9.0" }], "e/q": ["q@0.9.0"] });
  expect(await audit(r2, p2)).toEqual([
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-95 on q@1.0.0: Bun's resolver takes a fixed release within package.json's ranges under the gate: take 1.1.0 with `bun update q`" },
    { kind: "warn", text: expect.stringContaining("https://github.com/advisories/GHSA-test-95 on q@0.9.0: ") },
  ]);
});

test("a copy the update fixes fails, though its dependent's name also sits at another key whose copy only warns", async () => {
  // The root's p@1.0.0 holds q@1.0.0 with ~1.0.0, and p@1.1.0, in our range,
  // takes q@^1.5.0; x's own x/p is p@0.9.0, which holds x/p/q = q@0.8.0 with
  // ~0.8.0, and x has no other release.
  const r = reg(
    {
      p: { "0.9.0": { ageDays: 300, deps: { q: "~0.8.0" } }, "1.0.0": { ageDays: 300, deps: { q: "~1.0.0" } }, "1.1.0": { ageDays: 100, deps: { q: "^1.5.0" } } },
      x: { "1.0.0": { ageDays: 300, deps: { p: "~0.9.0" } } },
      q: { "0.8.0": { ageDays: 300 }, "1.0.0": { ageDays: 300 }, "1.5.0": { ageDays: 100 } },
    },
    { q: [adv(93, "<1.5.0")] },
  );
  const p = project(
    r,
    { p: "^1.0.0", x: "^1.0.0" },
    { p: ["p@1.0.0", { q: "~1.0.0" }], x: ["x@1.0.0", { p: "~0.9.0" }], q: ["q@1.0.0"], "x/p": ["p@0.9.0", { q: "~0.8.0" }], "x/p/q": ["q@0.8.0"] },
  );
  const held = "https://github.com/advisories/GHSA-test-93 on q@0.8.0: held by p@0.9.0 (q@~0.8.0)";
  const o = await audit(r, p);
  expect(o).toEqual([
    { kind: "fail", text: "https://github.com/advisories/GHSA-test-93 on q@1.0.0: Bun's resolver takes a fixed release within package.json's ranges under the gate: take 1.5.0 with `bun update q p`" },
    { kind: "warn", text: held },
  ]);
  const copy = await take(p, o[0].text);
  expect(await audit(r, { ...p, dir: copy })).toEqual([{ kind: "warn", text: held }]);
});

test("a copy the update moves behind a new dependent warns, as its release stays in the lock", async () => {
  // The root's p@1.0.0 holds q@1.0.0 with ~1.0.0; p@1.1.0, in our range, drops
  // q and takes r@^1.0.0, and r@1.0.0 holds q with ~1.0.0, so q@1.0.0 stays.
  const r = reg(
    {
      p: { "1.0.0": { ageDays: 300, deps: { q: "~1.0.0" } }, "1.1.0": { ageDays: 100, deps: { r: "^1.0.0" } } },
      r: { "1.0.0": { ageDays: 300, deps: { q: "~1.0.0" } } },
      q: { "1.0.0": { ageDays: 300 }, "1.5.0": { ageDays: 100 } },
    },
    { q: [adv(96, "<1.5.0")] },
  );
  const p = project(r, { p: "^1.0.0" }, { p: ["p@1.0.0", { q: "~1.0.0" }], q: ["q@1.0.0"] });
  expect(await audit(r, p)).toEqual([{ kind: "warn", text: "https://github.com/advisories/GHSA-test-96 on q@1.0.0: held by p@1.0.0 (q@~1.0.0)" }]);
});

test("a copy the update moves behind a new dependent at another release in the range warns, as the named command would not clear it", async () => {
  // As above, but r@1.0.0 holds q with ~1.1.0, and q@1.1.0, 300 days old, is
  // in the record's range: `bun update q p` would leave q@1.1.0.
  const r = reg(
    {
      p: { "1.0.0": { ageDays: 300, deps: { q: "~1.0.0" } }, "1.1.0": { ageDays: 100, deps: { r: "^1.0.0" } } },
      r: { "1.0.0": { ageDays: 300, deps: { q: "~1.1.0" } } },
      q: { "1.0.0": { ageDays: 300 }, "1.1.0": { ageDays: 300 }, "1.5.0": { ageDays: 100 } },
    },
    { q: [adv(97, "<1.5.0")] },
  );
  const p = project(r, { p: "^1.0.0" }, { p: ["p@1.0.0", { q: "~1.0.0" }], q: ["q@1.0.0"] });
  expect(await audit(r, p)).toEqual([{ kind: "warn", text: "https://github.com/advisories/GHSA-test-97 on q@1.0.0: held by p@1.0.0 (q@~1.0.0)" }]);
});

test("as above, with a direct dependency's own copy at the release the new dependent lands on, both copies warn", async () => {
  // x@1.0.0 holds its own x/q@1.1.0 with ~1.1.0; `bun update q p` would leave
  // q@1.1.0 held by both x and r.
  const r = reg(
    {
      p: { "1.0.0": { ageDays: 300, deps: { q: "~1.0.0" } }, "1.1.0": { ageDays: 100, deps: { r: "^1.0.0" } } },
      r: { "1.0.0": { ageDays: 300, deps: { q: "~1.1.0" } } },
      x: { "1.0.0": { ageDays: 300, deps: { q: "~1.1.0" } } },
      q: { "1.0.0": { ageDays: 300 }, "1.1.0": { ageDays: 300 }, "1.5.0": { ageDays: 100 } },
    },
    { q: [adv(98, "<1.5.0")] },
  );
  const p = project(r, { p: "^1.0.0", x: "^1.0.0" }, { p: ["p@1.0.0", { q: "~1.0.0" }], x: ["x@1.0.0", { q: "~1.1.0" }], q: ["q@1.0.0"], "x/q": ["q@1.1.0"] });
  expect(await audit(r, p)).toEqual([
    { kind: "warn", text: "https://github.com/advisories/GHSA-test-98 on q@1.0.0: held by p@1.0.0 (q@~1.0.0)" },
    { kind: "warn", text: "https://github.com/advisories/GHSA-test-98 on q@1.1.0: held by x@1.0.0 (q@~1.1.0)" },
  ]);
});

test("an advisory the fix plan gives no cause for fails", async () => {
  const a = adv(60, "<2.0.0");
  const lock = { n: ["n@1.0.0", "", {}, "sha512-x"] } as any;
  const plan: Plan = { fixes: [], blocked: [], unfixable: [], manifestUnavailable: [], unaudited: [], unmatched: [] };
  expect(plain(await decide({ before: { n: [a] }, plan, after: { n: [a] }, baseLock: lock, updatedLock: lock, directs: ["n"] }, "http://127.0.0.1:9/", GATE))).toEqual([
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

test("a package the plan could not audit fails, with no advisory reported, naming it", async () => {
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

test("a package the plan could not audit fails, beside an advisory reported", async () => {
  const r = reg({ a: { "1.0.0": { ageDays: 100 }, "1.0.1": { ageDays: 30 } } }, { a: [adv(53, "<1.0.1")] });
  const s = reg({ "@s/x": { "1.0.0": { ageDays: 100 } } }, {}, "s500");
  const p = project(r, { a: "^1.0.0", "@s/x": "^1.0.0" }, { a: ["a@1.0.0"], "@s/x": ["@s/x@1.0.0", undefined, s] }, `[install.scopes]\n"@s" = "${s.url}"\n`);
  expect(await audit(r, p)).toEqual([{ kind: "fail", text: `the registry ${s.url.replace(/\/$/, "")} did not answer the audit request (500), so these went unaudited: @s/x` }]);
});

test("a clean lock passes, after Bun's plan runs on it too", async () => {
  const r = reg({ a: { "1.0.0": { ageDays: 100 } } }, {});
  expect(await audit(r, project(r, { a: "^1.0.0" }, { a: ["a@1.0.0"] }))).toEqual([{ kind: "pass", text: "No advisory on the lock." }]);
  expect(r.bulkRequests()).toBe(2); // bun audit, then the plan's own audit
});

// A warning passes only when main carries it too.
const s1 = { "1.0.0": { ageDays: 300 }, "2.0.0": { ageDays: 100 } };

test("a warning only the pull request carries fails: a new dependency whose fix lies past its range", async () => {
  const r = reg({ a: { "1.0.0": { ageDays: 300 } }, s: s1 }, { s: [adv(61, "<2.0.0")] });
  const main = project(r, { a: "^1.0.0" }, { a: ["a@1.0.0"] });
  const p = project(r, { a: "^1.0.0", s: "^1.0.0" }, { a: ["a@1.0.0"], s: ["s@1.0.0"] });
  expect(await audit(r, p, filesOf(main.dir))).toEqual([
    {
      kind: "fail",
      text: "https://github.com/advisories/GHSA-test-61 on s@1.0.0: its fix 2.0.0 is only past our own range (^1.0.0); `bun update s --latest`; main does not carry this warning: main does not hold s@1.0.0 under this advisory, so this pull request brings it",
    },
  ]);
});

test("a warning only the pull request carries fails: a narrowed range turns main's failure into a warning", async () => {
  const r = reg({ s: { "1.0.0": { ageDays: 300 }, "1.1.0": { ageDays: 30 } } }, { s: [adv(62, "<1.1.0")] });
  const main = project(r, { s: "^1.0.0" }, { s: ["s@1.0.0"] });
  const p = project(r, { s: "~1.0.0" }, { s: ["s@1.0.0"] });
  expect(await audit(r, p, filesOf(main.dir))).toEqual([
    {
      kind: "fail",
      text: expect.stringContaining(
        "; main does not carry this warning: main fails on it (https://github.com/advisories/GHSA-test-62 on s@1.0.0: take 1.1.0 with `bun audit fix`), so this pull request turns that failure into a warning",
      ),
    },
  ]);
});

test("a range narrowed while main warns on that release's young fix fails, naming both causes", async () => {
  const r = reg({ s: { "1.0.0": { ageDays: 300 }, "1.1.0": { ageDays: 2 } } }, { s: [adv(63, "<1.1.0")] });
  const main = project(r, { s: "^1.0.0" }, { s: ["s@1.0.0"] });
  const p = project(r, { s: "~1.0.0" }, { s: ["s@1.0.0"] });
  expect(await audit(r, p, filesOf(main.dir))).toEqual([
    {
      kind: "fail",
      text: expect.stringMatching(/; main does not carry this warning: main warns on it for another cause \(fix 1\.1\.0 younger than the gate; here: held by package\.json \(~1\.0\.0\)\), so this pull request changes the range or the dependent that holds it$/),
    },
  ]);
});

test("a warning main carries too passes", async () => {
  // The pull request adds z, which leaves s's warning as main has it.
  const r = reg({ s: { "1.0.0": { ageDays: 300 }, "1.0.5": { ageDays: 2 } }, z: { "1.0.0": { ageDays: 300 } } }, { s: [adv(64, "<1.0.5")] });
  const main = project(r, { s: "^1.0.0" }, { s: ["s@1.0.0"] });
  const p = project(r, { s: "^1.0.0", z: "^1.0.0" }, { s: ["s@1.0.0"], z: ["z@1.0.0"] });
  expect(await audit(r, p, filesOf(main.dir))).toEqual([{ kind: "warn", text: expect.stringContaining("GHSA-test-64 on s@1.0.0: its fix 1.0.5 is younger than 604800 s") }]);
});

test("a base with no bunfig.toml is judged under the head's file", async () => {
  // Without the head's 7-day bunfig.toml, main's plan would take 1.0.5 now and
  // fail, so the warning would not be carried.
  const r = reg({ s: { "1.0.0": { ageDays: 300 }, "1.0.5": { ageDays: 2 } } }, { s: [adv(65, "<1.0.5")] });
  const p = project(r, { s: "^1.0.0" }, { s: ["s@1.0.0"] });
  const main = filesOf(p.dir) as Record<string, string | null>;
  expect(await audit(r, p, { ...main, "bunfig.toml": null })).toEqual([{ kind: "warn", text: expect.stringContaining("GHSA-test-65 on s@1.0.0: its fix 1.0.5 is younger than 604800 s") }]);
});
