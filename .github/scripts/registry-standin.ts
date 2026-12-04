// A stand-in npm registry on 127.0.0.1 for the audit and age rule tests:
// packuments with publish times, tarballs, and the bulk advisory endpoint.
// Mode "s500" answers every request with HTTP 500; "nometa" serves advisories
// and tarballs but no package manifest. Options: `noManifest` names packages
// whose manifest alone is missing; `anyVersion` answers every advisory of an
// asked package, whatever versions were asked about.
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

export type Release = { ageDays: number; deps?: Record<string, string> };
export type Pkgs = Record<string, Record<string, Release>>;
export type Adv = { id: number; url: string; title: string; severity: string; vulnerable_versions: string };

export function startRegistry(pkgs: Pkgs, advisories: Record<string, Adv[]>, mode: "ok" | "s500" | "nometa" = "ok", opts: { noManifest?: string[]; anyVersion?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "standin-reg-"));
  const now = Date.now();
  const tgz = new Map<string, Uint8Array>();
  const integrity = new Map<string, string>();
  let bulkRequests = 0;
  for (const [name, rels] of Object.entries(pkgs)) {
    for (const [ver, r] of Object.entries(rels)) {
      const pd = join(dir, `${name}-${ver}`, "package");
      mkdirSync(pd, { recursive: true });
      writeFileSync(join(pd, "package.json"), JSON.stringify({ name, version: ver, dependencies: r.deps ?? {} }));
      const out = join(dir, `${name}-${ver}.tgz`);
      const p = Bun.spawnSync(["tar", "-czf", out, "-C", join(dir, `${name}-${ver}`), "package"]);
      if (p.exitCode !== 0) throw new Error("tar failed");
      const bytes = new Uint8Array(readFileSync(out));
      tgz.set(`${name}@${ver}`, bytes);
      integrity.set(`${name}@${ver}`, "sha512-" + createHash("sha512").update(bytes).digest("base64"));
    }
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (mode === "s500") return new Response("down", { status: 500 });
      const u = new URL(req.url);
      const base = `http://127.0.0.1:${server.port}`;
      if (req.method === "POST" && u.pathname.endsWith("/-/npm/v1/security/advisories/bulk")) {
        bulkRequests++;
        let buf = new Uint8Array(await req.arrayBuffer());
        if ((req.headers.get("content-encoding") ?? "").includes("gzip")) buf = Bun.gunzipSync(buf);
        const asked: Record<string, string[]> = JSON.parse(new TextDecoder().decode(buf));
        const res: Record<string, Adv[]> = {};
        for (const [n, vs] of Object.entries(asked)) {
          const hit = (advisories[n] ?? []).filter((a) => opts.anyVersion || vs.some((v) => Bun.semver.satisfies(v, a.vulnerable_versions)));
          if (hit.length) res[n] = hit;
        }
        return Response.json(res);
      }
      const m = u.pathname.match(/^\/(.+)\/-\/(.+)-(\d+\.\d+\.\d+)\.tgz$/);
      if (m) {
        const name = decodeURIComponent(m[1]);
        const b = tgz.get(`${name}@${m[3]}`);
        return b ? new Response(b, { headers: { "content-type": "application/octet-stream" } }) : new Response("no", { status: 404 });
      }
      if (mode === "nometa") return new Response("{}", { status: 404 });
      const name = decodeURIComponent(u.pathname.slice(1));
      const rels = pkgs[name];
      if (!rels || opts.noManifest?.includes(name)) return new Response("{}", { status: 404 });
      const versions: Record<string, any> = {};
      const time: Record<string, string> = {};
      let latest = "0.0.0";
      for (const [ver, r] of Object.entries(rels)) {
        versions[ver] = { name, version: ver, dependencies: r.deps ?? {}, dist: { tarball: `${base}/${name}/-/${name}-${ver}.tgz`, integrity: integrity.get(`${name}@${ver}`) } };
        time[ver] = new Date(now - r.ageDays * 86400_000).toISOString();
        if (Bun.semver.order(ver, latest) > 0) latest = ver;
      }
      return Response.json({ name, "dist-tags": { latest }, versions, time });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/`,
    integrity: (id: string) => integrity.get(id)!,
    // How many advisory requests it has answered.
    bulkRequests: () => bulkRequests,
    stop() {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
