// The age rule of the "Telegram plugin tests" job. Run from
// external_plugins/telegram, before `bun install`:
//   bun ../../.github/scripts/age.ts <base revision>
//
// Fails on any bun.lock entry the change adds or changes against the lock at
// the base revision (none there: a change that adds the lock), compared whole:
// its id, its tarball URL field and its integrity. A changed entry fails when
// its tarball comes from a source other than the configured registry, when its
// tarball URL field (if set) or its integrity is not the registry's for its
// name and version, or when its release is younger than bunfig.toml's
// install.minimumReleaseAge, naming the package, its version and its publish
// time (the npm registry's `time`). A registry read that fails fails the rule,
// as do a missing bunfig.toml or bun.lock, a base revision the checkout lacks,
// a package.json or Bun lockfile in a folder above the plugin's, and a
// node_modules path git tracks in the plugin's folder or one above it.
// bunfig.toml keeps `bun update` and `bun add` to old enough releases, but not
// a lock moved another way: `bun audit fix` takes a younger release with only
// a note, and a frozen install accepts whatever the lock holds.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkoutFailures, baseFile } from "./checkout.ts";

export type Outcome = { kind: "fail" | "pass"; text: string };
// A lock entry's release: its tarball URL field is "" for the npm registry's
// own tarball, and `source` is null when the entry names no tarball URL at all
// (a git, file or workspace dependency).
export type Release = { name: string; version: string; source: string | null; integrity: string | null };
type Entry = [string, ...unknown[]];

function releaseOf(e: Entry): Release {
  const at = e[0].lastIndexOf("@");
  return { name: e[0].slice(0, at), version: e[0].slice(at + 1), source: typeof e[1] === "string" ? e[1] : null, integrity: typeof e[3] === "string" ? e[3] : null };
}

// The releases in `headText`'s lock whose whole entry `baseText`'s lacks.
export function changedEntries(baseText: string | null, headText: string): Release[] {
  const parse = (t: string) => ((Bun.JSONC.parse(t) as { packages?: Record<string, Entry> }).packages ?? {});
  const had = new Set(Object.values(baseText ? parse(baseText) : {}).map((e) => JSON.stringify(e)));
  const seen = new Set<string>();
  const out: Release[] = [];
  for (const e of Object.values(parse(headText))) {
    const whole = JSON.stringify(e);
    if (had.has(whole) || seen.has(whole)) continue;
    seen.add(whole);
    out.push(releaseOf(e));
  }
  return out;
}

// The registry's integrity strings for a release: dist.integrity, and
// dist.shasum as a sha1 integrity where an old release has it.
function registryIntegrity(dist: any): string[] {
  const out: string[] = [];
  if (typeof dist?.integrity === "string") out.push(dist.integrity);
  if (typeof dist?.shasum === "string" && /^[0-9a-f]{40}$/i.test(dist.shasum)) out.push(`sha1-${Buffer.from(dist.shasum, "hex").toString("base64")}`);
  return out;
}

export async function judgeAges(changed: Release[], registry: string, gateS: number, nowMs: number, fetcher: typeof fetch = fetch): Promise<Outcome[]> {
  const out: Outcome[] = [];
  const base = registry.replace(/\/?$/, "/");
  const docs = new Map<string, any>();
  for (const { name, version: ver, source, integrity } of changed) {
    if (source === null) {
      out.push({ kind: "fail", text: `${name}@${ver}: its lock entry names no tarball from a registry` });
      continue;
    }
    if (source !== "" && !source.startsWith(base)) {
      out.push({ kind: "fail", text: `${name}@${ver}: its tarball comes from ${source}, not the configured registry ${base}` });
      continue;
    }
    let doc = docs.get(name);
    if (doc === undefined) {
      try {
        const r = await fetcher(`${base}${name.replace("/", "%2f")}`, { headers: { accept: "application/json" } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        doc = await r.json();
        if (!doc || typeof doc.time !== "object" || typeof doc.versions !== "object") throw new Error("no time or versions field");
      } catch (e) {
        doc = e instanceof Error ? e : new Error(String(e));
      }
      docs.set(name, doc);
    }
    if (doc instanceof Error) {
      out.push({ kind: "fail", text: `${name}@${ver}: the registry could not be read (${doc.message})` });
      continue;
    }
    const dist = doc.versions[ver]?.dist;
    if (!dist) {
      out.push({ kind: "fail", text: `${name}@${ver}: the registry has no such release` });
      continue;
    }
    // The bytes a frozen install takes are the entry's tarball and integrity:
    // both must be the registry's for this name and version.
    const wrong: string[] = [];
    if (source !== "" && source !== dist.tarball) wrong.push(`its tarball URL ${source} is not the registry's ${dist.tarball}`);
    const known = registryIntegrity(dist);
    if (!known.length) wrong.push("the registry gives no integrity for it");
    else if (!integrity || !known.includes(integrity)) wrong.push(`its integrity ${integrity ?? "(none)"} is not the registry's ${known.join(" or ")}`);
    if (wrong.length) {
      out.push({ kind: "fail", text: `${name}@${ver}: ${wrong.join("; ")}` });
      continue;
    }
    const t = Date.parse(doc.time[ver]);
    if (!Number.isFinite(t)) {
      out.push({ kind: "fail", text: `${name}@${ver}: the registry gives no publish time` });
      continue;
    }
    const ageS = (nowMs - t) / 1000;
    if (ageS < gateS) out.push({ kind: "fail", text: `${name}@${ver}: published ${doc.time[ver]}, ${(ageS / 86400).toFixed(2)} days ago, under the ${gateS} s minimumReleaseAge` });
    else out.push({ kind: "pass", text: `${name}@${ver}: published ${doc.time[ver]}` });
  }
  return out;
}

// The whole rule, run from the plugin's folder `cwd` against the base revision.
export async function ageRule(cwd: string, rev: string, registry: string, nowMs: number): Promise<Outcome[]> {
  const missing = ["bunfig.toml", "bun.lock"].filter((f) => !existsSync(join(cwd, f)));
  if (missing.length) return missing.map((f) => ({ kind: "fail", text: `${f} is missing` }));
  const above = checkoutFailures(cwd);
  if (above.length) return above.map((text) => ({ kind: "fail", text }));
  const baseText = baseFile(cwd, rev, "bun.lock");
  if (baseText instanceof Error) return [{ kind: "fail", text: baseText.message }];
  const cfg = Bun.TOML.parse(await Bun.file(join(cwd, "bunfig.toml")).text()) as { install?: { minimumReleaseAge?: unknown } };
  const gate = cfg?.install?.minimumReleaseAge;
  if (typeof gate !== "number" || gate <= 0) return [{ kind: "fail", text: "bunfig.toml: install.minimumReleaseAge is not a number of seconds" }];
  const changed = changedEntries(baseText, await Bun.file(join(cwd, "bun.lock")).text());
  if (changed.length === 0) return [{ kind: "pass", text: "No lock entry changed against the base." }];
  return judgeAges(changed, registry, gate, nowMs);
}

if (import.meta.main) {
  const rev = process.argv[2];
  if (!rev) {
    console.log("::error title=Release age::usage: age.ts <base revision>");
    process.exit(1);
  }
  const outcomes = await ageRule(process.cwd(), rev, process.env.BUN_CONFIG_REGISTRY || "https://registry.npmjs.org", Date.now());
  for (const o of outcomes) console.log(o.kind === "fail" ? `::error title=Release age::${o.text}` : o.text);
  process.exit(outcomes.some((o) => o.kind === "fail") ? 1 : 0);
}
