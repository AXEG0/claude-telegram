// The age rule (age.ts), one test per outcome, against a stand-in registry on
// 127.0.0.1.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ageRule, changedEntries, judgeAges } from "./age.ts";
import { startRegistry } from "./registry-standin.ts";

const GATE = 604800;
const OTHER = "http://127.0.0.1:9/";
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function reg(mode: "ok" | "s500" = "ok") {
  const r = startRegistry({ a: { "1.0.0": { ageDays: 100 }, "1.0.1": { ageDays: 2 }, "1.0.2": { ageDays: 8 } }, b: { "1.0.0": { ageDays: 100 } } }, {}, mode);
  cleanups.push(() => r.stop());
  return r;
}
type Reg = ReturnType<typeof reg>;
// A lock from entries: an id alone (the npm shape: an empty tarball URL field
// and the registry's integrity), or an id with its URL field and integrity.
const lock = (r: Reg, pk: Record<string, string | [string, string, string]>) =>
  JSON.stringify({
    lockfileVersion: 1,
    packages: Object.fromEntries(Object.entries(pk).map(([k, v]) => [k, typeof v === "string" ? [v, "", {}, r.integrity(v)] : [v[0], v[1], {}, v[2]]])),
  });
const scratch = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};

test("a new lock entry younger than 7 days fails, naming its version and publish time", async () => {
  const r = reg();
  const published = ((await (await fetch(`${r.url}a`)).json()) as any).time["1.0.1"];
  const changed = changedEntries(lock(r, { a: "a@1.0.0" }), lock(r, { a: "a@1.0.1" }));
  expect(changed).toEqual([{ name: "a", version: "1.0.1", source: "", integrity: r.integrity("a@1.0.1") }]);
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([
    { kind: "fail", text: expect.stringMatching(new RegExp(`^a@1\\.0\\.1: published ${published}, 2\\.00 days ago, under the 604800 s minimumReleaseAge$`)) },
  ]);
});

test("a new lock entry older than 7 days passes", async () => {
  const r = reg();
  const changed = changedEntries(lock(r, { a: "a@1.0.0" }), lock(r, { a: "a@1.0.2" }));
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([{ kind: "pass", text: expect.stringContaining("a@1.0.2: published ") }]);
});

test("a young entry the base already had passes", async () => {
  const r = reg();
  const changed = changedEntries(lock(r, { a: "a@1.0.1" }), lock(r, { a: "a@1.0.1", "x/a": "a@1.0.1" }));
  expect(changed).toEqual([]);
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([]);
});

test("an entry with the same version from another source fails", async () => {
  const r = reg();
  const changed = changedEntries(lock(r, { a: "a@1.0.0" }), lock(r, { a: ["a@1.0.0", `${OTHER}a/-/a-1.0.0.tgz`, "sha512-y"] }));
  expect(changed).toEqual([{ name: "a", version: "1.0.0", source: `${OTHER}a/-/a-1.0.0.tgz`, integrity: "sha512-y" }]);
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([
    { kind: "fail", text: `a@1.0.0: its tarball comes from ${OTHER}a/-/a-1.0.0.tgz, not the configured registry ${r.url}` },
  ]);
});

test("a new entry from another host fails, though the registry holds an old release of that name and version", async () => {
  const r = reg();
  const changed = changedEntries(lock(r, { a: "a@1.0.0" }), lock(r, { a: "a@1.0.0", b: ["b@1.0.0", `${OTHER}b/-/b-1.0.0.tgz`, "sha512-z"] }));
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([
    { kind: "fail", text: `b@1.0.0: its tarball comes from ${OTHER}b/-/b-1.0.0.tgz, not the configured registry ${r.url}` },
  ]);
});

test("an entry whose URL on the registry names another version's tarball fails", async () => {
  const r = reg();
  const url = `${r.url}a/-/a-1.0.1.tgz`;
  const changed = changedEntries(lock(r, { a: "a@1.0.0" }), lock(r, { a: ["a@1.0.0", url, r.integrity("a@1.0.1")] }));
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([
    {
      kind: "fail",
      text: `a@1.0.0: its tarball URL ${url} is not the registry's ${r.url}a/-/a-1.0.0.tgz; its integrity ${r.integrity("a@1.0.1")} is not the registry's ${r.integrity("a@1.0.0")}`,
    },
  ]);
});

test("an entry whose URL on the registry names another package's tarball fails", async () => {
  const r = reg();
  const url = `${r.url}b/-/b-1.0.0.tgz`;
  const changed = changedEntries(lock(r, { a: "a@1.0.0" }), lock(r, { a: ["a@1.0.0", url, r.integrity("b@1.0.0")] }));
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([
    {
      kind: "fail",
      text: `a@1.0.0: its tarball URL ${url} is not the registry's ${r.url}a/-/a-1.0.0.tgz; its integrity ${r.integrity("b@1.0.0")} is not the registry's ${r.integrity("a@1.0.0")}`,
    },
  ]);
});

test("an entry with no URL field but another release's integrity fails", async () => {
  const r = reg();
  const changed = changedEntries(lock(r, { a: "a@1.0.0" }), lock(r, { a: ["a@1.0.0", "", r.integrity("a@1.0.2")] }));
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([
    { kind: "fail", text: `a@1.0.0: its integrity ${r.integrity("a@1.0.2")} is not the registry's ${r.integrity("a@1.0.0")}` },
  ]);
});

test("a registry error in the age rule fails", async () => {
  const r = reg("s500");
  expect(await judgeAges([{ name: "a", version: "1.0.1", source: "", integrity: "sha512-x" }], r.url, GATE, Date.now())).toEqual([
    { kind: "fail", text: "a@1.0.1: the registry could not be read (HTTP 500)" },
  ]);
});

test("a missing bunfig.toml or bun.lock fails, named", async () => {
  const r = reg();
  for (const f of ["bunfig.toml", "bun.lock"]) {
    const dir = scratch("age-missing-");
    writeFileSync(join(dir, "bunfig.toml"), `[install]\nminimumReleaseAge = ${GATE}\n`);
    writeFileSync(join(dir, "bun.lock"), lock(r, { a: "a@1.0.0" }));
    rmSync(join(dir, f));
    expect(await ageRule(dir, "HEAD^1", r.url, Date.now())).toEqual([{ kind: "fail", text: `${f} is missing` }]);
  }
});

test("a base revision the checkout lacks fails, and one it has is the base", async () => {
  const r = reg();
  const dir = scratch("age-git-");
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, env }).exitCode).toBe(0);
  git("init", "-q");
  writeFileSync(join(dir, "bunfig.toml"), `[install]\nminimumReleaseAge = ${GATE}\n`);
  writeFileSync(join(dir, "bun.lock"), lock(r, { a: "a@1.0.0" }));
  git("add", "bunfig.toml", "bun.lock");
  git("commit", "-q", "-m", "one");
  expect(await ageRule(dir, "HEAD^1", r.url, Date.now())).toEqual([{ kind: "fail", text: "HEAD^1, the base, is not in the checkout" }]);
  writeFileSync(join(dir, "bun.lock"), lock(r, { a: "a@1.0.1" }));
  git("commit", "-q", "-a", "-m", "two");
  expect(await ageRule(dir, "HEAD^1", r.url, Date.now())).toEqual([{ kind: "fail", text: expect.stringContaining("a@1.0.1: published ") }]);
});
