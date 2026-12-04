// The audit rule of the "Telegram plugin tests" job. Run from
// external_plugins/telegram, before `bun install`:
//   bun ../../.github/scripts/audit.ts <base revision>
//
// package.json, bun.lock and bunfig.toml must be there; no folder above the
// plugin's, up to the checkout's root, may hold a package.json or a Bun
// lockfile; and git may track no node_modules path in the plugin's folder or
// a folder above it. `bun audit --json` on the lock, and Bun's fix plan, `bun audit fix
// --dry-run --json` on this lock, on every run; the plan writes nothing and
// covers a fix by a lower release (a backport). When the audit reports
// advisories, Bun is also asked the other way whether a lock move within
// package.json's ranges can take a fix under bunfig.toml's
// install.minimumReleaseAge:
//   - Bun's resolver: `bun update --lockfile-only --ignore-scripts` on a copy
//     of package.json, bun.lock and bunfig.toml in a scratch folder under
//     RUNNER_TEMP, removed afterwards, then `bun audit --json` there; it covers
//     a higher fix the plan passes over, since the plan picks the lowest safe
//     release.
// Per advisory record and per installed copy it matches (the plan's entries
// name the copy they move, as `from`):
//   - the plan has a fix for the copy at least that old, or the update takes
//     the copy's release out of the lock and what its dependents resolve to
//     there is outside the record's range: fail,
//     naming the advisory, the release to take and the command that takes it
//     with nothing younger: `bun audit fix --ignore <record> ...` (every record
//     whose own copy's planned fix is younger) for the plan's fix, or
//     `bun update <package> [<dependency>]` for the update's fix (the
//     vulnerable package and any direct dependency the update moved that
//     holds it);
//   - neither: a warning that gives the cause from the plan: a fix younger
//     than that (naming the release and when it can be taken), a dependent
//     whose range holds the vulnerable release, a fix only past our own range
//     (`bun update <dependency> --latest`), or no fixed release. It passes only
//     when the base revision's files, run the same way in a scratch folder
//     (with the head's bunfig.toml where the base has none), warn on the same
//     record, package, version and cause; otherwise it fails, naming why;
//   - the plan gives no cause for the copy: fail.
// A manifest the plan could not read, a registry the plan's audit could not
// read (`unaudited`), an advisory the plan matched to no installed version
// (`unmatched`), or `bun audit`, the plan or the update failing: fail.
import { mkdtempSync, copyFileSync, existsSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutFailures, baseFile } from "./checkout.ts";

export type Advisory = { id: number; url: string; title: string; vulnerable_versions: string };
export type Report = Record<string, Advisory[]>;
// An outcome on one advisory record and one installed copy carries its key:
// the record, the package, the copy's version and the cause the plan gives.
export type Key = { id: number; name: string; version: string; cause: string };
export type Outcome = { kind: "fail" | "warn" | "pass"; text: string; key?: Key };
type Env = Record<string, string | undefined>;
type Fix = { name: string; from: string; to: string; downgrade: boolean; newerThanMinimumReleaseAge: boolean };
type Blocked = { name: string; from: string; to: string; latestFixes: boolean; blockers: { dependent: string; range: string }[] };
type Unfixable = { name: string; from: string };
type Unaudited = { registry: string; packages: string[]; reason: string };
type Unmatched = { name: string; range: string };
export type Plan = { fixes: Fix[]; blocked: Blocked[]; unfixable: Unfixable[]; manifestUnavailable: unknown[]; unaudited: Unaudited[]; unmatched: Unmatched[] };
type LockEntry = [string, string?, { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string> }?, string?];
export type Lock = Record<string, LockEntry>;

async function run(cmd: string[], cwd: string, env: Env) {
  const p = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, exitCode };
}

export async function runAudit(cwd: string, env: Env): Promise<Report | Error> {
  const p = await run([process.execPath, "audit", "--json"], cwd, env);
  try {
    const j = JSON.parse(p.stdout.trim());
    if (!j || typeof j !== "object" || Array.isArray(j)) throw new Error("not an object");
    for (const v of Object.values(j)) if (!Array.isArray(v)) throw new Error("not an advisory report");
    return j as Report;
  } catch {
    return new Error(`bun audit gave no report (exit ${p.exitCode}): ${(p.stderr + p.stdout).trim().slice(0, 400)}`);
  }
}

export async function runPlan(cwd: string, env: Env): Promise<Plan | Error> {
  const p = await run([process.execPath, "audit", "fix", "--dry-run", "--json"], cwd, env);
  try {
    const j = JSON.parse(p.stdout.trim());
    if (!j || j.dryRun !== true) throw new Error("not a plan");
    for (const k of ["fixes", "blocked", "unfixable", "manifestUnavailable", "unaudited", "unmatched"]) if (!Array.isArray(j[k])) throw new Error(`no ${k} list`);
    return { fixes: j.fixes, blocked: j.blocked, unfixable: j.unfixable, manifestUnavailable: j.manifestUnavailable, unaudited: j.unaudited, unmatched: j.unmatched };
  } catch {
    return new Error(`bun audit fix --dry-run gave no plan (exit ${p.exitCode}): ${(p.stderr + p.stdout).trim().slice(0, 400)}`);
  }
}

async function publishTime(name: string, ver: string, registry: string, fetcher: typeof fetch): Promise<number | Error> {
  try {
    const r = await fetcher(`${registry.replace(/\/$/, "")}/${name.replace("/", "%2f")}`, { headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j: any = await r.json();
    const t = Date.parse(j?.time?.[ver]);
    if (!Number.isFinite(t)) throw new Error(`no publish time for ${ver}`);
    return t;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

const versionOf = (e: LockEntry) => e[0].slice(e[0].lastIndexOf("@") + 1);
const nameOf = (e: LockEntry) => e[0].slice(0, e[0].lastIndexOf("@"));

function readLock(dir: string): Lock {
  return (Bun.JSONC.parse(readFileSync(join(dir, "bun.lock"), "utf8")) as { packages?: Lock }).packages ?? {};
}

function directNames(dir: string): string[] {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  return Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}), ...(pkg.devDependencies ?? {}) });
}

// A lock key is the path of package names an entry is installed under
// ("express/content-type"); a scoped name keeps its own slash.
function keyPath(key: string): string[] {
  const parts = key.split("/");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) out.push(parts[i].startsWith("@") ? `${parts[i]}/${parts[++i]}` : parts[i]);
  return out;
}

// The entry a dependency of the entry at `from` resolves to: the nearest one
// up its path, as node_modules resolution finds it.
function resolveKey(lock: Lock, from: string, dep: string): string | undefined {
  const path = keyPath(from);
  for (let n = path.length; n >= 0; n--) {
    const key = [...path.slice(0, n), dep].join("/");
    if (lock[key]) return key;
  }
  return undefined;
}

// Whether the direct dependency `direct` holds `target` in `lock`.
function holds(lock: Lock, direct: string, target: string): boolean {
  const seen = new Set<string>();
  const todo = lock[direct] ? [direct] : [];
  while (todo.length) {
    const key = todo.pop()!;
    if (seen.has(key)) continue;
    seen.add(key);
    if (nameOf(lock[key]) === target) return true;
    const info = lock[key][2] ?? {};
    for (const dep of Object.keys({ ...info.dependencies, ...info.optionalDependencies, ...info.peerDependencies })) {
      const k = resolveKey(lock, key, dep);
      if (k) todo.push(k);
    }
  }
  return false;
}

const versionsOf = (lock: Lock, name: string) => [...new Set(Object.values(lock).filter((e) => nameOf(e) === name).map(versionOf))];
const depsOf = (e: LockEntry) => Object.keys({ ...e[2]?.dependencies, ...e[2]?.optionalDependencies, ...e[2]?.peerDependencies });

// Where the copy `name@from` of `base` goes in `updated`. A dependent is the
// chain of dependency names from the root that reaches it (`p`, or `x > p`),
// resolved with resolveKey in each lock, so it survives Bun re-hoisting the
// entries: both locks are walked together, from the root, along the same
// names. It gives the versions the chains that reach the copy in `base`
// reach in `updated` (none where a chain no longer holds the package; the
// release itself may still be there, behind another dependent, which the
// caller reads from the lock).
function copyAfter(base: Lock, updated: Lock, directs: string[], name: string, from: string): string[] {
  const root = "";
  const deps = (lock: Lock, key: string | undefined) => (key === root ? directs : key === undefined ? [] : depsOf(lock[key]));
  const step = (lock: Lock, key: string | undefined, dep: string) =>
    key === undefined || !deps(lock, key).includes(dep) ? undefined : key === root ? (lock[dep] ? dep : undefined) : resolveKey(lock, key, dep);
  const seen = new Set<string>();
  const todo: Array<[string, string | undefined]> = [[root, root]];
  const to = new Set<string>();
  while (todo.length) {
    const [b, u] = todo.pop()!;
    const pair = `${b}\0${u ?? "\u0001"}`;
    if (seen.has(pair)) continue;
    seen.add(pair);
    for (const dep of deps(base, b)) {
      const nb = step(base, b, dep);
      if (nb === undefined) continue;
      const nu = step(updated, u, dep);
      if (dep === name && versionOf(base[nb]) === from && nu !== undefined) to.add(versionOf(updated[nu]));
      todo.push([nb, nu]);
    }
  }
  return [...to];
}

const FILES = ["package.json", "bun.lock", "bunfig.toml"];

// The files the rule reads, each that is missing named, before anything reads them.
export function missingFiles(cwd: string): Outcome[] {
  return FILES.filter((f) => !existsSync(join(cwd, f))).map((f) => ({ kind: "fail", text: `${f} is missing` }));
}

// The base revision's package.json, bun.lock and bunfig.toml (null where it
// has none), or why they could not be read.
export type BaseFiles = Record<string, string | null> | Error;

// `base`: the base's files, against which a warning is compared; null for
// the base's own run, which compares nothing.
export async function judge(cwd: string, env: Env, registry: string, gateS: number, scratchRoot: string, base: BaseFiles | null, verify = true): Promise<Outcome[]> {
  const missing = missingFiles(cwd);
  if (missing.length) return missing;
  const before = await runAudit(cwd, env);
  if (before instanceof Error) return [{ kind: "fail", text: before.message }];
  const plan = await runPlan(cwd, env);
  if (plan instanceof Error) return [{ kind: "fail", text: plan.message }];
  const unread: Outcome[] = [
    ...plan.unaudited.map((u): Outcome => ({ kind: "fail", text: `the registry ${u.registry} did not answer the audit request (${u.reason || "no reason given"}), so these went unaudited: ${u.packages.join(", ")}` })),
    ...plan.unmatched.map((u): Outcome => ({ kind: "fail", text: `the fix plan matched an advisory on ${u.name}@${u.range} to no installed version` })),
  ];
  if (plan.manifestUnavailable.length) unread.unshift({ kind: "fail", text: `the fix plan could not read a package's manifest from the registry: ${JSON.stringify(plan.manifestUnavailable).slice(0, 400)}` });
  if (unread.length) return unread;
  if (Object.keys(before).length === 0) return [{ kind: "pass", text: "No advisory on the lock." }];

  const baseLock = readLock(cwd);
  const directs = directNames(cwd);
  const scratch = mkdtempSync(join(scratchRoot, "audit-scratch-"));
  let after: Report | Error;
  let updatedLock: Lock;
  try {
    for (const f of FILES) copyFileSync(join(cwd, f), join(scratch, f));
    const up = await run([process.execPath, "update", "--lockfile-only", "--ignore-scripts", "--no-progress"], scratch, env);
    if (up.exitCode !== 0) return [{ kind: "fail", text: `bun update in a scratch copy failed (exit ${up.exitCode}): ${(up.stderr + up.stdout).trim().slice(0, 400)}` }];
    after = await runAudit(scratch, env);
    updatedLock = readLock(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (after instanceof Error) return [{ kind: "fail", text: after.message }];
  // A failure's named command, taken on a fresh scratch copy, and the lock it
  // gives judged by this rule with these files as main, one level deep.
  const take = async (names: string[]): Promise<Outcome[] | Error> => {
    const dir = mkdtempSync(join(scratchRoot, "audit-take-"));
    try {
      const here = Object.fromEntries(FILES.map((f) => [f, readFileSync(join(cwd, f), "utf8")]));
      for (const f of FILES) copyFileSync(join(cwd, f), join(dir, f));
      const t = await run([process.execPath, "update", "--lockfile-only", "--ignore-scripts", "--no-progress", ...names], dir, env);
      if (t.exitCode !== 0) return new Error(`bun update ${names.join(" ")} in a scratch copy failed (exit ${t.exitCode}): ${(t.stderr + t.stdout).trim().slice(0, 400)}`);
      return await judge(dir, env, registry, gateS, scratchRoot, here, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const out = await decide({ before, plan, after, baseLock, updatedLock, directs, take: verify ? take : undefined }, registry, gateS);
  if (base === null || !out.some((o) => o.kind === "warn")) return out;
  const onBase = await baseRun(base, cwd, env, registry, gateS, scratchRoot, verify);
  return out.map((o) => (o.kind === "warn" ? carried(o, onBase) : o));
}

// The base's own run, in a scratch folder under `scratchRoot`, removed
// afterwards; a base with no bunfig.toml takes the head's. A string says why
// there is none.
async function baseRun(base: BaseFiles, cwd: string, env: Env, registry: string, gateS: number, scratchRoot: string, verify: boolean): Promise<Outcome[] | string> {
  if (base instanceof Error) return `main's files could not be read (${base.message})`;
  for (const f of ["package.json", "bun.lock"]) if (base[f] == null) return `main has no ${f}`;
  const dir = mkdtempSync(join(scratchRoot, "audit-base-"));
  try {
    writeFileSync(join(dir, "package.json"), base["package.json"]!);
    writeFileSync(join(dir, "bun.lock"), base["bun.lock"]!);
    writeFileSync(join(dir, "bunfig.toml"), base["bunfig.toml"] ?? readFileSync(join(cwd, "bunfig.toml"), "utf8"));
    return await judge(dir, env, registry, gateS, scratchRoot, null, verify);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A warning passes only when the base warns on the same record, package,
// version and cause; otherwise it fails, naming why.
function carried(o: Outcome, onBase: Outcome[] | string): Outcome {
  const k = o.key!;
  const not = (why: string): Outcome => ({ kind: "fail", text: `${o.text}; main does not carry this warning: ${why}`, key: k });
  if (typeof onBase === "string") return not(onBase);
  const broken = onBase.find((b) => b.kind === "fail" && !b.key);
  if (broken) return not(`main's audit failed (${broken.text})`);
  const same = onBase.filter((b) => b.key && b.key.id === k.id && b.key.name === k.name && b.key.version === k.version);
  if (same.some((b) => b.kind === "warn" && b.key!.cause === k.cause)) return o;
  const failed = same.find((b) => b.kind === "fail");
  if (failed) return not(`main fails on it (${failed.text}), so this pull request turns that failure into a warning`);
  const warned = same.find((b) => b.kind === "warn");
  if (warned) return not(`main warns on it for another cause (${warned.key!.cause}; here: ${k.cause}), so this pull request changes the range or the dependent that holds it`);
  return not(`main does not hold ${k.name}@${k.version} under this advisory, so this pull request brings it`);
}

// What Bun reported: the audit and the plan on the lock, the audit after the
// scratch update, the lock before and after it, and package.json's direct
// dependencies.
export type Findings = { before: Report; plan: Plan; after: Report; baseLock: Lock; updatedLock: Lock; directs: string[]; take?: (names: string[]) => Promise<Outcome[] | Error> };

// The outcome per advisory record and per installed copy it matches.
export async function decide(g: Findings, registry: string, gateS: number, fetcher: typeof fetch = fetch): Promise<Outcome[]> {
  const { before, plan, after, baseLock, updatedLock } = g;
  // The installed copies a record matches; when Bun's range reading finds
  // none, the copy is unknown (null), and no plan entry gives its cause.
  const copies = (name: string, adv: Advisory): Array<string | null> => {
    const hit = versionsOf(baseLock, name).filter((v) => Bun.semver.satisfies(v, adv.vulnerable_versions));
    return hit.length ? hit : [null];
  };
  // The plan's fix command skips, by record number, every record whose own
  // copy's planned fix is younger than the gate, so it takes no young release.
  const young = new Set(plan.fixes.filter((f) => f.newerThanMinimumReleaseAge).map((f) => `${f.name}@${f.from}`));
  const ignore = [...new Set(Object.entries(before).flatMap(([name, list]) => list.filter((adv) => copies(name, adv).some((v) => young.has(`${name}@${v}`))).map((adv) => adv.id)))];
  const auditFix = ["bun audit fix", ...ignore.map((id) => `--ignore ${id}`)].join(" ");
  const moved = g.directs.filter((d) => baseLock[d] && updatedLock[d] && versionOf(baseLock[d]) !== versionOf(updatedLock[d]));
  // Every entry the plan gives a copy: its fixes, each blocker by the
  // dependent's name and its range, or no fixed release.
  const dependentName = (d: string) => (d.lastIndexOf("@") > 0 ? d.slice(0, d.lastIndexOf("@")) : d);
  const causeOf = (name: string, from: string | null) =>
    [
      ...plan.fixes.filter((f) => f.name === name && f.from === from).map((f) => `fix ${f.to}${f.newerThanMinimumReleaseAge ? " younger than the gate" : ""}`),
      ...plan.blocked.filter((b) => b.name === name && b.from === from).flatMap((b) => b.blockers.map((x) => `held by ${dependentName(x.dependent)} (${x.range})`)),
      ...plan.unfixable.filter((u) => u.name === name && u.from === from).map(() => "no fixed release"),
    ]
      .sort()
      .join(", ");

  const out: Outcome[] = [];
  for (const [name, list] of Object.entries(before)) {
    for (const adv of list) {
      const goneAfter = !(after[name] ?? []).some((a) => a.id === adv.id);
      for (const from of copies(name, adv)) {
        const on = `${adv.url} on ${name}@${from ?? adv.vulnerable_versions}`;
        const key: Key = { id: adv.id, name, version: from ?? "", cause: causeOf(name, from) };
        const push = (kind: Outcome["kind"], text: string) => out.push({ kind, text: `${on}: ${text}`, key });
        const fix = plan.fixes.find((f) => f.name === name && f.from === from);
        if (fix && !fix.newerThanMinimumReleaseAge) {
          push("fail", `take ${fix.to}${fix.downgrade ? " (a downgrade)" : ""} with \`${auditFix}\``);
          continue;
        }
        // Cleared per copy, by its own release: the copy's version has left
        // the lock after the scratch update, and what its dependents, each a
        // chain of names from the root, resolve the package to there holds no
        // release in the record's range.
        const to = from === null ? [] : copyAfter(baseLock, updatedLock, g.directs, name, from);
        const left = from !== null && !versionsOf(updatedLock, name).includes(from);
        if (goneAfter || (left && !to.some((v) => Bun.semver.satisfies(v, adv.vulnerable_versions)))) {
          const holders = moved.filter((d) => d !== name && holds(baseLock, d, name));
          // The failure's own command must clear the record: the rule, run on
          // the lock that command gives with this lock as main, fails nothing
          // on it. Otherwise the copy takes its warning below.
          const inner = g.take ? await g.take([name, ...holders]) : [];
          if (inner instanceof Error) {
            push("fail", inner.message);
            continue;
          }
          const broken = inner.find((o) => o.kind === "fail" && !o.key);
          if (broken) {
            push("fail", `the lock \`${["bun update", name, ...holders].join(" ")}\` gives could not be judged (${broken.text})`);
            continue;
          }
          if (!inner.some((o) => o.kind === "fail" && o.key!.id === adv.id)) {
            const take = to.length ? `take ${to.join(", ")}` : `${name}@${from} leaves the lock`;
            push("fail", `Bun's resolver takes a fixed release within package.json's ranges under the gate: ${take} with \`${["bun update", name, ...holders].join(" ")}\``);
            continue;
          }
        }
        const blocked = plan.blocked.filter((b) => b.name === name && b.from === from);
        const unfixable = plan.unfixable.find((u) => u.name === name && u.from === from);
        if (fix) {
          const t = await publishTime(name, fix.to, registry, fetcher);
          if (t instanceof Error) push("fail", `the registry could not be read (${t.message})`);
          else push("warn", `its fix ${fix.to} is younger than ${gateS} s; it can be taken from ${new Date(t + gateS * 1000).toISOString()}`);
        } else if (blocked.length) {
          const own = blocked.find((b) => b.latestFixes && b.blockers.some((x) => x.dependent === "package.json"));
          if (own) push("warn", `its fix ${own.to} is only past our own range (${own.blockers.map((x) => x.range).join(", ")}); \`bun update ${name} --latest\``);
          else push("warn", `held by ${blocked.flatMap((b) => b.blockers.map((x) => `${x.dependent} (${name}@${x.range})`)).join("; ")}`);
        } else if (unfixable) {
          push("warn", "no fixed release exists");
        } else {
          push("fail", "the fix plan gives no cause");
        }
      }
    }
  }
  return out;
}

// The whole rule, run from the plugin's folder `cwd`, with the base revision.
export async function auditRule(cwd: string, rev: string, env: Env, registry: string, scratchRoot: string): Promise<Outcome[]> {
  const missing = missingFiles(cwd);
  if (missing.length) return missing;
  const above = checkoutFailures(cwd);
  if (above.length) return above.map((text) => ({ kind: "fail", text }));
  const cfg = Bun.TOML.parse(readFileSync(join(cwd, "bunfig.toml"), "utf8")) as { install?: { minimumReleaseAge?: unknown } };
  const gate = cfg?.install?.minimumReleaseAge;
  if (typeof gate !== "number" || gate <= 0) return [{ kind: "fail", text: "bunfig.toml: install.minimumReleaseAge is not a number of seconds" }];
  const files: Record<string, string | null> = {};
  let base: BaseFiles = files;
  for (const f of FILES) {
    const text = baseFile(cwd, rev, f);
    if (text instanceof Error) {
      base = text;
      break;
    }
    files[f] = text;
  }
  return judge(cwd, env, registry, gate, scratchRoot, base);
}

if (import.meta.main) {
  const rev = process.argv[2];
  if (!rev) {
    console.log("::error title=Advisory::usage: audit.ts <base revision>");
    process.exit(1);
  }
  const registry = process.env.BUN_CONFIG_REGISTRY || "https://registry.npmjs.org";
  const outcomes = await auditRule(process.cwd(), rev, process.env, registry, process.env.RUNNER_TEMP || tmpdir());
  for (const o of outcomes) {
    if (o.kind === "pass") console.log(o.text);
    else console.log(`::${o.kind === "fail" ? "error" : "warning"} title=Advisory::${o.text}`);
  }
  process.exit(outcomes.some((o) => o.kind === "fail") ? 1 : 0);
}
