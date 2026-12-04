// The age rule (age.ts), one test per outcome, against a stand-in registry on
// 127.0.0.1.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseLock, changedEntries, judgeAges } from "./age.ts";
import { startRegistry } from "./registry-standin.ts";

const GATE = 604800;
const OTHER = "http://127.0.0.1:9/";
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
// A lock from entries: an id alone (from the configured registry), or an id
// with its tarball URL field and integrity.
const lock = (pk: Record<string, string | [string, string, string]>) =>
  JSON.stringify({
    lockfileVersion: 1,
    packages: Object.fromEntries(Object.entries(pk).map(([k, v]) => [k, typeof v === "string" ? [v, "", {}, "sha512-x"] : [v[0], v[1], {}, v[2]]])),
  });

function reg(mode: "ok" | "s500" = "ok") {
  const r = startRegistry({ a: { "1.0.0": { ageDays: 100 }, "1.0.1": { ageDays: 2 }, "1.0.2": { ageDays: 8 } }, b: { "1.0.0": { ageDays: 100 } } }, {}, mode);
  cleanups.push(() => r.stop());
  return r;
}

test("a new lock entry younger than 7 days fails, naming its version and publish time", async () => {
  const r = reg();
  const published = ((await (await fetch(`${r.url}a`)).json()) as any).time["1.0.1"];
  const changed = changedEntries(lock({ a: "a@1.0.0" }), lock({ a: "a@1.0.1" }));
  expect(changed).toEqual([{ name: "a", version: "1.0.1", source: "" }]);
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([
    { kind: "fail", text: expect.stringMatching(new RegExp(`^a@1\\.0\\.1: published ${published}, 2\\.00 days ago, under the 604800 s minimumReleaseAge$`)) },
  ]);
});

test("a new lock entry older than 7 days passes", async () => {
  const r = reg();
  const changed = changedEntries(lock({ a: "a@1.0.0" }), lock({ a: "a@1.0.2" }));
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([{ kind: "pass", text: expect.stringContaining("a@1.0.2: published ") }]);
});

test("a young entry the base already had passes", async () => {
  const r = reg();
  const changed = changedEntries(lock({ a: "a@1.0.1" }), lock({ a: "a@1.0.1", "x/a": "a@1.0.1" }));
  expect(changed).toEqual([]);
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([]);
});

test("an entry that keeps its id but takes its tarball from another host fails", async () => {
  const r = reg();
  const changed = changedEntries(lock({ a: "a@1.0.0" }), lock({ a: ["a@1.0.0", `${OTHER}a/-/a-1.0.0.tgz`, "sha512-y"] }));
  expect(changed).toEqual([{ name: "a", version: "1.0.0", source: `${OTHER}a/-/a-1.0.0.tgz` }]);
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([
    { kind: "fail", text: `a@1.0.0: its tarball comes from ${OTHER}a/-/a-1.0.0.tgz, not the configured registry ${r.url}` },
  ]);
});

test("a new entry from another host fails, though the registry holds an old release of that name and version", async () => {
  const r = reg();
  const changed = changedEntries(lock({ a: "a@1.0.0" }), lock({ a: "a@1.0.0", b: ["b@1.0.0", `${OTHER}b/-/b-1.0.0.tgz`, "sha512-z"] }));
  expect(await judgeAges(changed, r.url, GATE, Date.now())).toEqual([
    { kind: "fail", text: `b@1.0.0: its tarball comes from ${OTHER}b/-/b-1.0.0.tgz, not the configured registry ${r.url}` },
  ]);
});

test("a registry error in the age rule fails", async () => {
  const r = reg("s500");
  expect(await judgeAges([{ name: "a", version: "1.0.1", source: "" }], r.url, GATE, Date.now())).toEqual([{ kind: "fail", text: "a@1.0.1: the registry could not be read (HTTP 500)" }]);
});

test("a base revision the checkout lacks fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "age-git-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, env }).exitCode).toBe(0);
  git("init", "-q");
  writeFileSync(join(dir, "bun.lock"), lock({ a: "a@1.0.0" }));
  git("add", "bun.lock");
  git("commit", "-q", "-m", "one");
  const none = baseLock(dir, "HEAD^1");
  expect(none).toBeInstanceOf(Error);
  expect((none as Error).message).toBe("HEAD^1, the base, is not in the checkout");
  writeFileSync(join(dir, "bun.lock"), lock({ a: "a@1.0.2" }));
  git("commit", "-q", "-a", "-m", "two");
  expect(baseLock(dir, "HEAD^1")).toBe(lock({ a: "a@1.0.0" }));
});
