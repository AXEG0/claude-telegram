// The age rule (age.ts), one test per outcome, against a stand-in registry on
// 127.0.0.1.
import { afterEach, expect, test } from "bun:test";
import { changedEntries, judgeAges } from "./age.ts";
import { startRegistry } from "./registry-standin.ts";

const GATE = 604800;
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
const lock = (pk: Record<string, string>) =>
  JSON.stringify({ lockfileVersion: 1, packages: Object.fromEntries(Object.entries(pk).map(([k, id]) => [k, [id, "", {}, "sha512-x"]])) });

function reg(mode: "ok" | "s500" = "ok") {
  const r = startRegistry({ a: { "1.0.0": { ageDays: 100 }, "1.0.1": { ageDays: 2 }, "1.0.2": { ageDays: 8 } } }, {}, mode);
  cleanups.push(() => r.stop());
  return r;
}

test("a new lock entry younger than 7 days fails, naming its version and publish time", async () => {
  const r = reg();
  const published = ((await (await fetch(`${r.url}a`)).json()) as any).time["1.0.1"];
  const changed = changedEntries(lock({ a: "a@1.0.0" }), lock({ a: "a@1.0.1" }));
  expect(changed).toEqual([["a", "1.0.1"]]);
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

test("a registry error in the age rule fails", async () => {
  const r = reg("s500");
  expect(await judgeAges([["a", "1.0.1"]], r.url, GATE, Date.now())).toEqual([{ kind: "fail", text: "a@1.0.1: the registry could not be read (HTTP 500)" }]);
});
