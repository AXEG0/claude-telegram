// The age rule of the "Telegram plugin tests" job. Run from
// external_plugins/telegram: bun ../../.github/scripts/age.ts [<base bun.lock>]
//
// Fails on any bun.lock entry the change adds or changes against its base
// (a missing base file: a change that adds the lock) whose release is younger
// than bunfig.toml's install.minimumReleaseAge, naming the package, its version
// and its publish time (the npm registry's `time`). A registry read that fails
// fails the rule. bunfig.toml keeps `bun update` and `bun add` to such releases,
// but not a lock moved another way: `bun audit fix` takes a younger release with
// only a note, and a frozen install accepts whatever the lock holds.
export type Outcome = { kind: "fail" | "pass"; text: string };
type Entry = [string, ...unknown[]];

function idOf(id: string): [string, string] {
  const at = id.lastIndexOf("@");
  return [id.slice(0, at), id.slice(at + 1)];
}

// The releases (name, version) in `headText`'s lock that `baseText`'s lacks.
export function changedEntries(baseText: string | null, headText: string): Array<[string, string]> {
  const parse = (t: string) => ((Bun.JSONC.parse(t) as { packages?: Record<string, Entry> }).packages ?? {});
  const had = new Set(Object.values(baseText ? parse(baseText) : {}).map((e) => e[0]));
  const seen = new Set<string>();
  const out: Array<[string, string]> = [];
  for (const e of Object.values(parse(headText))) {
    if (had.has(e[0]) || seen.has(e[0])) continue;
    seen.add(e[0]);
    out.push(idOf(e[0]));
  }
  return out;
}

export async function judgeAges(changed: Array<[string, string]>, registry: string, gateS: number, nowMs: number, fetcher: typeof fetch = fetch): Promise<Outcome[]> {
  const out: Outcome[] = [];
  const docs = new Map<string, any>();
  for (const [name, ver] of changed) {
    let doc = docs.get(name);
    if (doc === undefined) {
      try {
        const r = await fetcher(`${registry.replace(/\/$/, "")}/${name.replace("/", "%2f")}`, { headers: { accept: "application/json" } });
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
  const baseFile = process.argv[2];
  const baseText = baseFile && (await Bun.file(baseFile).exists()) ? await Bun.file(baseFile).text() : null;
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
