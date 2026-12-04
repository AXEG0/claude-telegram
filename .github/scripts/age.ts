// The age rule of the "Telegram plugin tests" job. Run from
// external_plugins/telegram: bun ../../.github/scripts/age.ts <base revision>
//
// Fails on any bun.lock entry the change adds or changes against the lock at
// the base revision (none there: a change that adds the lock), compared whole:
// its id, its tarball URL field and its integrity. A changed entry whose
// tarball comes from a source other than the configured registry fails; one
// from the registry fails when its release is younger than bunfig.toml's
// install.minimumReleaseAge, naming the package, its version and its publish
// time (the npm registry's `time`). A registry read that fails fails the rule,
// as does a base revision the checkout lacks. bunfig.toml keeps `bun update`
// and `bun add` to such releases, but not a lock moved another way: `bun audit
// fix` takes a younger release with only a note, and a frozen install accepts
// whatever the lock holds.
export type Outcome = { kind: "fail" | "pass"; text: string };
// A lock entry's release: its tarball URL field is "" for the configured
// registry, and `source` is null when the entry names no tarball URL at all
// (a git, file or workspace dependency).
export type Release = { name: string; version: string; source: string | null };
type Entry = [string, ...unknown[]];

function releaseOf(e: Entry): Release {
  const at = e[0].lastIndexOf("@");
  return { name: e[0].slice(0, at), version: e[0].slice(at + 1), source: typeof e[1] === "string" ? e[1] : null };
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

// bun.lock in the current folder as it stands at `rev`: null when it has none
// there, an Error when the checkout lacks `rev`.
export function baseLock(cwd: string, rev: string): string | null | Error {
  const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (git("rev-parse", "--verify", "--quiet", `${rev}^{commit}`).exitCode !== 0) return new Error(`${rev}, the base, is not in the checkout`);
  if (git("cat-file", "-e", `${rev}:./bun.lock`).exitCode !== 0) return null;
  const show = git("show", `${rev}:./bun.lock`);
  if (show.exitCode !== 0) return new Error(`git show ${rev}:./bun.lock failed: ${show.stderr.toString().trim().slice(0, 400)}`);
  return show.stdout.toString();
}

export async function judgeAges(changed: Release[], registry: string, gateS: number, nowMs: number, fetcher: typeof fetch = fetch): Promise<Outcome[]> {
  const out: Outcome[] = [];
  const base = registry.replace(/\/?$/, "/");
  const docs = new Map<string, any>();
  for (const { name, version: ver, source } of changed) {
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
        if (!doc || typeof doc.time !== "object") throw new Error("no time field");
      } catch (e) {
        doc = e instanceof Error ? e : new Error(String(e));
      }
      docs.set(name, doc);
    }
    if (doc instanceof Error) {
      out.push({ kind: "fail", text: `${name}@${ver}: the registry could not be read (${doc.message})` });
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

if (import.meta.main) {
  const rev = process.argv[2];
  if (!rev) {
    console.log("::error title=Release age::usage: age.ts <base revision>");
    process.exit(1);
  }
  const baseText = baseLock(process.cwd(), rev);
  if (baseText instanceof Error) {
    console.log(`::error title=Release age::${baseText.message}`);
    process.exit(1);
  }
  const cfg = Bun.TOML.parse(await Bun.file("bunfig.toml").text()) as { install?: { minimumReleaseAge?: unknown } };
  const gate = cfg?.install?.minimumReleaseAge;
  if (typeof gate !== "number" || gate <= 0) {
    console.log("::error title=bunfig.toml::install.minimumReleaseAge is not a number of seconds");
    process.exit(1);
  }
  const registry = process.env.BUN_CONFIG_REGISTRY || "https://registry.npmjs.org";
  const changed = changedEntries(baseText, await Bun.file("bun.lock").text());
  const outcomes = await judgeAges(changed, registry, gate, Date.now());
  for (const o of outcomes) console.log(o.kind === "fail" ? `::error title=Release age::${o.text}` : o.text);
  if (changed.length === 0) console.log("No lock entry changed against the base.");
  process.exit(outcomes.some((o) => o.kind === "fail") ? 1 : 0);
}
