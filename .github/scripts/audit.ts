// The audit rule of the "Telegram plugin tests" job. Run from
// external_plugins/telegram: bun ../../.github/scripts/audit.ts
//
// package.json, bun.lock and bunfig.toml must be there. `bun audit --json` on
// the lock, and Bun's fix plan, `bun audit fix --dry-run --json` on this lock,
// which writes nothing; it covers a fix by a lower release (a backport). When
// the audit reports advisories, Bun is also asked the other way whether a lock
// move within package.json's ranges can take a fix under bunfig.toml's
// install.minimumReleaseAge:
//   - Bun's resolver: `bun update --lockfile-only --ignore-scripts` on a copy
//     of package.json, bun.lock and bunfig.toml in a scratch folder under
//     RUNNER_TEMP, removed afterwards, then `bun audit --json` there; it covers
//     a higher fix the plan passes over, since the plan picks the lowest safe
//     release.
// Per advisory and per installed copy it matches (the plan's entries name the
// copy they move, as `from`):
//   - the plan has a fix for the copy at least that old, or the update clears
//     the advisory: fail, naming the advisory, the release to take and the
//     command that takes it with nothing younger: `bun audit fix --ignore <id>
//     ...` (every advisory with a copy whose planned fix is younger) for the
//     plan's fix, or
//     `bun update <package> [<dependency>]` for the update's fix (the
//     vulnerable package and any direct dependency the update moved that
//     holds it);
//   - neither: pass with a warning that gives the cause from the plan: a fix
//     younger than that (naming the release and when it can be taken), a
//     dependent whose range holds the vulnerable release, a fix only past our
//     own range (`bun update <dependency> --latest`), or no fixed release;
//   - the plan gives no cause for the copy: fail.
// A manifest the plan could not read, a registry the plan's audit could not
// read (`unaudited`), an advisory the plan matched to no installed version
// (`unmatched`), or `bun audit`, the plan or the update failing: fail.
import { mkdtempSync, copyFileSync, existsSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Advisory = { id: number; url: string; title: string; vulnerable_versions: string };
export type Report = Record<string, Advisory[]>;
export type Outcome = { kind: "fail" | "warn" | "pass"; text: string };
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

// An advisory as `bun audit --ignore` takes it: its GHSA id, else its number.
export function advisoryId(a: Advisory): string {
  return a.url.match(/\/(GHSA-[^/]+)$/)?.[1] ?? String(a.id);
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

const FILES = ["package.json", "bun.lock", "bunfig.toml"];

// The files the rule reads, each that is missing named, before anything reads them.
export function missingFiles(cwd: string): Outcome[] {
  return FILES.filter((f) => !existsSync(join(cwd, f))).map((f) => ({ kind: "fail", text: `${f} is missing` }));
}

export async function judge(cwd: string, env: Env, registry: string, gateS: number, scratchRoot = tmpdir(), fetcher: typeof fetch = fetch): Promise<Outcome[]> {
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
  return decide({ before, plan, after, baseLock, updatedLock, directs }, registry, gateS, fetcher);
}

// What Bun reported: the audit and the plan on the lock, the audit after the
// scratch update, the lock before and after it, and package.json's direct
// dependencies.
export type Findings = { before: Report; plan: Plan; after: Report; baseLock: Lock; updatedLock: Lock; directs: string[] };

// The outcome per advisory and per installed copy it matches.
export async function decide(g: Findings, registry: string, gateS: number, fetcher: typeof fetch = fetch): Promise<Outcome[]> {
  const { before, plan, after, baseLock, updatedLock } = g;
  // The installed copies an advisory matches; when Bun's range reading finds
  // none, the copy is unknown (null), and no plan entry gives its cause.
  const copies = (name: string, adv: Advisory): Array<string | null> => {
    const hit = versionsOf(baseLock, name).filter((v) => Bun.semver.satisfies(v, adv.vulnerable_versions));
    return hit.length ? hit : [null];
  };
  // The plan's fix command skips every advisory with a copy whose planned fix
  // is younger than the gate, so following it takes no young release.
  const young = new Set(plan.fixes.filter((f) => f.newerThanMinimumReleaseAge).map((f) => `${f.name}@${f.from}`));
  const ignore = [...new Set(Object.entries(before).flatMap(([name, list]) => list.filter((adv) => copies(name, adv).some((v) => young.has(`${name}@${v}`))).map(advisoryId)))];
  const auditFix = ["bun audit fix", ...ignore.map((id) => `--ignore ${id}`)].join(" ");
  const moved = g.directs.filter((d) => baseLock[d] && updatedLock[d] && versionOf(baseLock[d]) !== versionOf(updatedLock[d]));

  const out: Outcome[] = [];
  for (const [name, list] of Object.entries(before)) {
    for (const adv of list) {
      const cleared = !(after[name] ?? []).some((a) => a.id === adv.id);
      for (const from of copies(name, adv)) {
        const on = `${adv.url} on ${name}@${from ?? adv.vulnerable_versions}`;
        const fix = plan.fixes.find((f) => f.name === name && f.from === from);
        if (fix && !fix.newerThanMinimumReleaseAge) {
          out.push({ kind: "fail", text: `${on}: take ${fix.to}${fix.downgrade ? " (a downgrade)" : ""} with \`${auditFix}\`` });
          continue;
        }
        if (cleared) {
          const to = versionsOf(updatedLock, name);
          const holders = moved.filter((d) => d !== name && holds(baseLock, d, name));
          const take = to.length ? `take ${to.join(", ")}` : `${name} leaves the lock`;
          out.push({ kind: "fail", text: `${on}: Bun's resolver takes a fixed release within package.json's ranges under the gate: ${take} with \`${["bun update", name, ...holders].join(" ")}\`` });
          continue;
        }
        const blocked = plan.blocked.filter((b) => b.name === name && b.from === from);
        const unfixable = plan.unfixable.find((u) => u.name === name && u.from === from);
        if (fix) {
          const t = await publishTime(name, fix.to, registry, fetcher);
          if (t instanceof Error) out.push({ kind: "fail", text: `${on}: the registry could not be read (${t.message})` });
          else out.push({ kind: "warn", text: `${on}: its fix ${fix.to} is younger than ${gateS} s; it can be taken from ${new Date(t + gateS * 1000).toISOString()}` });
        } else if (blocked.length) {
          const own = blocked.find((b) => b.latestFixes && b.blockers.some((x) => x.dependent === "package.json"));
          if (own) out.push({ kind: "warn", text: `${on}: its fix ${own.to} is only past our own range (${own.blockers.map((x) => x.range).join(", ")}); \`bun update ${name} --latest\`` });
          else out.push({ kind: "warn", text: `${on}: held by ${blocked.flatMap((b) => b.blockers.map((x) => `${x.dependent} (${name}@${x.range})`)).join("; ")}` });
        } else if (unfixable) {
          out.push({ kind: "warn", text: `${on}: no fixed release exists` });
        } else {
          out.push({ kind: "fail", text: `${on}: the fix plan gives no cause` });
        }
      }
    }
  }
  return out;
}

if (import.meta.main) {
  const missing = missingFiles(process.cwd());
  for (const o of missing) console.log(`::error title=Advisory::${o.text}`);
  if (missing.length) process.exit(1);
  const cfg = Bun.TOML.parse(await Bun.file("bunfig.toml").text()) as { install?: { minimumReleaseAge?: unknown } };
  const gate = cfg?.install?.minimumReleaseAge;
  if (typeof gate !== "number" || gate <= 0) {
    console.log("::error title=bunfig.toml::install.minimumReleaseAge is not a number of seconds");
    process.exit(1);
  }
  const registry = process.env.BUN_CONFIG_REGISTRY || "https://registry.npmjs.org";
  const outcomes = await judge(process.cwd(), process.env, registry, gate, process.env.RUNNER_TEMP || tmpdir());
  for (const o of outcomes) {
    if (o.kind === "pass") console.log(o.text);
    else console.log(`::${o.kind === "fail" ? "error" : "warning"} title=Advisory::${o.text}`);
  }
  process.exit(outcomes.some((o) => o.kind === "fail") ? 1 : 0);
}
