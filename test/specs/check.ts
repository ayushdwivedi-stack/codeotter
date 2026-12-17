// Checks the TLA+ model of the review queue with TLC, on local Java or in Docker.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const JAR_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const JAR_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";
const JAVA_IMAGE = "eclipse-temurin:21-jre-alpine@sha256:5d7689f47d670aca766b9503a70bccc2d73b4eb9221ae8f714ae958313c4ce70";
const JAVA_ARGS = ["-Xmx512m", "-XX:+UseParallelGC", "-cp"];
const TLC_OK = 0;
const TLC_INVARIANT_VIOLATED = 12;

const specs = import.meta.dirname;
const cache = join(homedir(), ".cache", "codeotter");
const jar = join(cache, "tla2tools-1.7.4.jar");
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

async function ensureJar(): Promise<void> {
  try {
    if (sha256(readFileSync(jar)) === JAR_SHA256) return;
  } catch {}
  const r = await fetch(JAR_URL);
  if (!r.ok) throw new Error(`tla2tools.jar: HTTP ${r.status}`);
  const body = Buffer.from(await r.arrayBuffer());
  if (sha256(body) !== JAR_SHA256) throw new Error("tla2tools.jar: checksum mismatch");
  mkdirSync(cache, { recursive: true });
  writeFileSync(jar, body);
}

const hasJava = spawnSync("java", ["-version"]).status === 0;

function tlc(config: string): { status: number | null; output: string } {
  const meta = mkdtempSync(join(tmpdir(), "codeotter-tlc-"));
  const args = (dir: string, states: string) => ["tlc2.TLC", "-workers", "2", "-metadir", states, "-config", `${dir}/${config}`, `${dir}/ReviewQueue.tla`];
  try {
    const r = hasJava
      ? spawnSync("java", [...JAVA_ARGS, jar, ...args(specs, meta)], { encoding: "utf8" })
      : spawnSync("docker", ["run", "--rm", "--network", "none", "-v", `${specs}:/specs:ro`, "-v", `${jar}:/tla2tools.jar:ro`, JAVA_IMAGE, "java", ...JAVA_ARGS, "/tla2tools.jar", ...args("/specs", "/tmp/states")], { encoding: "utf8" });
    if (r.error) throw r.error;
    return { status: r.status, output: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(meta, { recursive: true, force: true });
  }
}

function expectStatus(config: string, status: number, text: string, label: string): void {
  const r = tlc(config);
  if (r.status !== status || !r.output.includes(text)) {
    console.error(r.output);
    throw new Error(`${config}: expected TLC exit ${status} with "${text}", got ${r.status}`);
  }
  console.log(`✓ ${label} (${/(\d[\d,]*) distinct states found/.exec(r.output.split("\n").filter((l) => /distinct states found/.test(l)).at(-1) || "")?.[1] || "?"} states)`);
  if (process.argv.includes("--trace")) console.log(r.output);
}

await ensureJar();
expectStatus("ReviewQueue.cfg", TLC_OK, "No error has been found", "every commit the queue records was reviewed, and the newest commit is reviewed or out of tries");
expectStatus("ReviewQueueBefore248.cfg", TLC_INVARIANT_VIOLATED, "Invariant HeadNotSkipped is violated", "the queue as it was before #248 is caught");
