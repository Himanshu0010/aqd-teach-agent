// The VM deploy's scripts run for real (deploy/vm, docs/platform/DEPLOY.md): install.sh and remote-ops.sh against a temp
// root that stands in for the VM's filesystem, with their absolute paths moved under it and stubs for systemd,
// PostgreSQL, curl, runuser, Node and npm; ops.sh's hidden prompt on a pseudo-terminal. Nothing here touches anything
// outside the temp root: a script that gained a new absolute path fails the rewrite check before it runs.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const repo = path.resolve(import.meta.dirname, "..");
const deployDir = path.join(repo, "deploy/vm");
const UNITS = ["aqd-teach-agent", "aqd-platform-worker", "aqd-teach-whatsapp", "aqd-teach-tunnel"];
const has = (command: string, args: string[] = ["-c", "true"]) => spawnSync(command, args).status === 0;
// The VM runs install.sh with Debian's sh, which is dash; the operator's Mac has bash as sh.
const SHELLS = has("dash") ? ["dash", "sh"] : ["sh"];
const which = (command: string) => execFileSync("sh", ["-c", `command -v ${command}`], { encoding: "utf8" }).trim();
const REAL_MV = which("mv");
const REAL_INSTALL = which("install");
const ENV_UNITS = ["aqd-teach-agent", "aqd-platform-worker", "aqd-teach-whatsapp"];
const AGENT_DROPIN = "etc/systemd/system/aqd-teach-agent.service.d/whatsapp.conf";
const WHATSAPP_DROPIN = "etc/systemd/system/aqd-teach-whatsapp.service.d/postgres.conf";
const LEGACY_DROPINS = "var/lib/aqd-teach-deploy/legacy-dropins";
// The env file as the shipped units name it (the units are installed as shipped, not moved under the temp root).
const UNIT_ENV_FILE = "/etc/aqd-teach-agent.env";

/** Paths a rewritten script may still name outside the temp root: none of them is reached with the stubs below. */
const UNREACHED_PATHS: Record<string, string[]> = {
  // ensure_swap writes /etc/fstab only after turning on a new swapfile, and the swapon stub says swap is on; the
  // others are in messages.
  "install.sh": ["/etc/fstab", "/opt/aqd-teach-agent.pre-", "free on /opt"],
  "remote-ops.sh": ["/opt/aqd-teach-agent.pre-", "df -h /opt"], // cleanup, never run here
};

/** The script with each absolute-path constant (NAME=/...) moved under root, and the given constants replaced. */
function rewrite(script: string, root: string, overrides: Record<string, string> = {}): string {
  const lines = readFileSync(path.join(deployDir, script), "utf8").split("\n");
  const moved: string[] = [];
  const out = lines.map((line) => {
    const match = /^([A-Z_]+)=(.*)$/.exec(line);
    if (!match) return line;
    const [, name, value] = match as unknown as [string, string, string];
    if (name in overrides) return `${name}=${overrides[name]}`;
    if (!value.startsWith("/")) return line;
    moved.push(name);
    return `${name}=${root}${value}`;
  });
  assert.ok(moved.length >= 8, `${script}: only ${moved.length} constants moved (the rewrite is broken)`);
  // Any other absolute path into the system in a command line would reach the machine running the test.
  const system = /(^|[\s"'=:(<>])\/(opt|etc|var\/lib|var\/log|usr\/local|run\/lock|swapfile)(\/|\s|$|")/;
  for (const line of out) {
    const code = line.trim();
    if (code.startsWith("#") || !system.test(code.replaceAll(root, "ROOT"))) continue;
    assert.ok(
      (UNREACHED_PATHS[script] ?? []).some((allowed) => code.includes(allowed)),
      `${script}: an absolute path the test does not move under its root: ${code}`,
    );
  }
  return out.join("\n");
}

function writeExecutable(file: string, body: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

type Run = { status: number | null; stdout: string; stderr: string; output: string };

const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "deploy-test", GIT_AUTHOR_EMAIL: "deploy-test", GIT_COMMITTER_NAME: "deploy-test", GIT_COMMITTER_EMAIL: "deploy-test" };

/** A stand-in VM: the temp root, the stubs, and a git repository whose commits are the releases. */
class Vm {
  readonly root: string;
  readonly shell: string;
  private readonly src: string;
  private releases = 0;

  constructor(shell = SHELLS[0]!) {
    this.shell = shell;
    this.root = realpathSync(mkdtempSync(path.join(tmpdir(), "aqd-vm-")));
    for (const dir of ["opt", "etc/systemd/system", "var/lib", "var/log", "run/lock", "usr/local/sbin", "tmp", "flags"]) {
      mkdirSync(this.p(dir), { recursive: true });
    }
    const root = this.root;
    // Node 22 and cloudflared where the VM has them. npm records what it is asked to do, where and as what; a build
    // runs flags/build-hook first when there is one (code the app user controls, like npm's install scripts).
    const npm = `printf '%s %s\\n' "$(pwd)" "$*" >> "${root}/npm.log"
case "$1 $2" in
  "run build") [ ! -f "${root}/flags/build-hook" ] || . "${root}/flags/build-hook" ;;
  "ci "*) mkdir -p node_modules ;;
esac
exit 0`;
    writeExecutable(this.p("opt/aqd-node/bin/npm"), npm);
    writeExecutable(this.p("stub-bin/npm"), npm);
    writeExecutable(
      this.p("opt/aqd-node/bin/node"),
      `case $1 in -e) exit 0 ;; --version) echo v22.20.0; exit 0 ;; esac
printf 'node %s\\n' "$*" >> "${root}/node.log"
[ ! -f "${root}/flags/fail-migrate" ] || exit 1`,
    );
    writeExecutable(this.p("usr/local/bin/cloudflared"), "exit 0");
    writeFileSync(this.p("etc/aqd-teach-tunnel.env"), "TUNNEL_TOKEN=test-tunnel-token-value\n");
    // systemd: records every call; daemon-reload fails when asked to, and otherwise notes the drop-ins it would read
    // now, each with its number of EnvironmentFile= lines.
    this.stub("systemctl", `printf '%s\\n' "$*" >> "${root}/systemctl.log"
case $1 in
  is-active) echo active ;;
  show) echo 0 ;;
  daemon-reload)
    [ ! -f "${root}/flags/fail-daemon-reload" ] || exit 1
    (cd "${root}/etc/systemd/system" && for f in *.service.d/*.conf; do [ ! -f "$f" ] || printf '%s:%s ' "$f" "$(grep -c '^EnvironmentFile' "$f")"; done; echo) >> "${root}/daemon-reloads" ;;
esac
exit 0`);
    // /api/health answers for the release in /opt/aqd-teach-agent unless flags/unhealthy names it.
    this.stub("curl", `quiet=""
for a; do [ "$a" != -o ] || quiet=1; done
[ -d "${root}/opt/aqd-teach-agent" ] || exit 7
id=legacy
[ ! -f "${root}/opt/aqd-teach-agent/.deployed-source" ] || id=$(head -n 1 "${root}/opt/aqd-teach-agent/.deployed-source")
if [ -f "${root}/flags/unhealthy" ] && grep -qx "$id" "${root}/flags/unhealthy"; then exit 22; fi
[ -n "$quiet" ] || printf '{"ok":true}\\n'`);
    this.stub("runuser", `printf '%s\\n' "$*" >> "${root}/runuser.log"
while [ $# -gt 0 ] && [ "$1" != -- ]; do shift; done
shift
exec "$@"`);
    this.stub("psql", `case "$*" in *pg_roles*) echo 1 ;; *pg_database*) echo aqd-teach ;; *) echo 1 ;; esac`);
    this.stub("chown", `printf '%s\\n' "$*" >> "${root}/chown.log"`);
    // install(1) without -o/-g, which only root may pass.
    this.stub("install", `skip=""
for a; do
  shift
  if [ -n "$skip" ]; then skip=""; continue; fi
  case $a in -o | -g) skip=1; continue ;; esac
  set -- "$@" "$a"
done
exec ${REAL_INSTALL} "$@"`);
    // mv: notes the mode of every env temp file it renames, and fails for the source named in flags/mv-fail.
    this.stub("mv", `src=""
for a; do case $a in -*) ;; *) src=$a; break ;; esac; done
if [ -f "${root}/flags/mv-fail" ] && [ "$src" = "$(cat "${root}/flags/mv-fail")" ]; then echo "mv: refused by the test" >&2; exit 1; fi
case $src in "${root}/etc/aqd-teach-agent.env."*) printf '%s %s\\n' "$(ls -ld "$src" | cut -c 1-10)" "$src" >> "${root}/env-temp-modes" ;; esac
exec ${REAL_MV} "$@"`);
    this.stub("journalctl", "echo '(journal)'");
    this.stub("swapon", "echo '/swapfile file 2G 0B -2'");
    this.stub("df", `printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfake 100000000 1000 99999000 1%% /\\n'`);
    for (const name of ["sleep", "id", "useradd", "createdb", "flock", "setsid"]) this.stub(name, "exit 0");
    writeFileSync(this.p("tmp/aqd-teach-install.sh"), rewrite("install.sh", root, { HEALTH_SECONDS: "9" }));
    writeFileSync(this.p("remote-ops.sh"), rewrite("remote-ops.sh", root));
    // The releases: the files install.sh checks for, and the shipped units, marked with the release's number.
    this.src = this.p("src");
    mkdirSync(path.join(this.src, "scripts"), { recursive: true });
    mkdirSync(path.join(this.src, "deploy/vm"), { recursive: true });
    for (const file of ["package.json", "package-lock.json", "scripts/platform-worker.ts", "scripts/whatsapp.ts"]) {
      writeFileSync(path.join(this.src, file), "{}\n");
    }
    this.git("init", "-q");
  }

  p(relative: string): string {
    return path.join(this.root, relative);
  }

  private stub(name: string, body: string) {
    writeExecutable(this.p(`stub-bin/${name}`), body);
  }

  private git(...args: string[]): string {
    return execFileSync("git", ["-C", this.src, ...args], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).trim();
  }

  /** A new release (a commit) and its tarball where deploy.sh leaves it. */
  release(): string {
    this.releases += 1;
    for (const unit of UNITS) {
      const shipped = readFileSync(path.join(deployDir, `${unit}.service`), "utf8");
      writeFileSync(path.join(this.src, `deploy/vm/${unit}.service`), `${shipped}# release ${this.releases}\n`);
    }
    this.git("add", "-A");
    this.git("commit", "-q", "-m", `release ${this.releases}`);
    const commit = this.git("rev-parse", "HEAD");
    this.ship(commit);
    return commit;
  }

  ship(commit: string) {
    this.git("archive", "--format=tar.gz", "-o", this.p(`tmp/aqd-teach-agent-${commit}.tgz`), commit);
  }

  /** A small environment of its own (as sudo gives the VM's scripts), with the stubs first on PATH. */
  private env(): NodeJS.ProcessEnv {
    const env: Record<string, string> = { PATH: `${this.p("stub-bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: this.root, LANG: "C", AQD_INSTALL_DETACHED: "1", ...GIT_ENV };
    return env as NodeJS.ProcessEnv;
  }

  private run(script: string, args: string[]): Run {
    const result = spawnSync(this.shell, [script, ...args], { env: this.env(), encoding: "utf8", cwd: this.root });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
  }

  deploy(commit: string): Run {
    return this.run(this.p("tmp/aqd-teach-install.sh"), [commit]);
  }

  rollback(): Run {
    return this.run(this.p("usr/local/sbin/aqd-teach-install"), ["--rollback"]);
  }

  /** remote-ops.sh as ops.sh sends it: the file, then one line of shell (`main restart all`). */
  remoteOps(line: string): Run {
    const result = spawnSync(this.shell, ["-s"], { input: `${readFileSync(this.p("remote-ops.sh"), "utf8")}\n${line}\n`, env: this.env(), encoding: "utf8", cwd: this.root });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
  }

  flag(name: string, content = "") {
    writeFileSync(this.p(`flags/${name}`), content);
  }

  unflag(name: string) {
    rmSync(this.p(`flags/${name}`), { force: true });
  }

  /** The release a tree holds, as the test sees it. */
  releaseIn(relative: string): string {
    const dir = this.p(relative);
    if (!existsSync(dir)) return "none";
    const file = path.join(dir, ".deployed-source");
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "legacy";
  }

  /** Which of the staging and swap trees exist beside /opt/aqd-teach-agent. */
  leftovers(): string[] {
    return ["next", "swap", "replaced"].filter((suffix) => existsSync(this.p(`opt/aqd-teach-agent.${suffix}`)));
  }

  recordedReleases(): string[] {
    return readdirSync(this.p("var/lib/aqd-teach-deploy/units")).sort();
  }

  /** The installed units are exactly the ones recorded for the release (none missing, none extra, same text). */
  assertUnitsOf(release: string) {
    for (const unit of UNITS) {
      const recorded = this.p(`var/lib/aqd-teach-deploy/units/${release}/${unit}.service`);
      const installed = this.p(`etc/systemd/system/${unit}.service`);
      assert.equal(existsSync(installed), existsSync(recorded), `${unit}.service installed iff release ${release} has it`);
      if (existsSync(recorded)) assert.equal(readFileSync(installed, "utf8"), readFileSync(recorded, "utf8"), `${unit}.service is release ${release}'s`);
    }
  }

  history(): string[] {
    return readFileSync(this.p("var/lib/aqd-teach-deploy/history"), "utf8")
      .trim()
      .split("\n")
      .map((line) => line.split(" ").slice(1).join(" "));
  }

  /** The env file as name to value, each name once. */
  envFile(): Map<string, string> {
    const values = new Map<string, string>();
    for (const line of readFileSync(this.p("etc/aqd-teach-agent.env"), "utf8").split("\n")) {
      if (line === "" || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      const name = line.slice(0, eq);
      assert.ok(!values.has(name), `${name} is in the env file twice`);
      values.set(name, line.slice(eq + 1));
    }
    return values;
  }

  /** The EnvironmentFile= list systemd builds for a unit: its unit file, then its drop-ins in lexical order. */
  environmentFiles(unit: string): string[] {
    const dir = this.p(`etc/systemd/system/${unit}.service.d`);
    const dropIns = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".conf")).sort() : [];
    let files: string[] = [];
    for (const file of [this.p(`etc/systemd/system/${unit}.service`), ...dropIns.map((name) => path.join(dir, name))]) {
      if (!existsSync(file)) continue;
      let section = "";
      for (const raw of readFileSync(file, "utf8").split("\n")) {
        const line = raw.trim();
        if (/^\[.*\]$/.test(line)) section = line;
        const setting = /^EnvironmentFile\s*=\s*(.*)$/.exec(line);
        if (section !== "[Service]" || !setting) continue;
        files = setting[1] === "" ? [] : [...files, setting[1]!.replace(/^-/, "")];
      }
    }
    return files;
  }

  /** Every drop-in installed, set aside, or kept for reference once the hand-deployed release is gone, as path to text and mode. */
  dropIns(): Record<string, { text: string; mode: number }> {
    const found: Record<string, { text: string; mode: number }> = {};
    const unitDir = "etc/systemd/system";
    const dirs = [
      ...readdirSync(this.p(unitDir)).filter((name) => name.endsWith(".service.d")).map((name) => `${unitDir}/${name}`),
      ...(existsSync(this.p(LEGACY_DROPINS)) ? [LEGACY_DROPINS] : []),
      ...this.retiredDropInDirs(),
    ];
    for (const dir of dirs) {
      for (const name of readdirSync(this.p(dir))) {
        const file = this.p(`${dir}/${name}`);
        found[`${dir}/${name}`] = { text: readFileSync(file, "utf8"), mode: statSync(file).mode & 0o777 };
      }
    }
    return found;
  }

  /** The dated directories the set-aside drop-ins move to once the hand-deployed release cannot be rolled back to (F1). */
  retiredDropInDirs(): string[] {
    const state = "var/lib/aqd-teach-deploy";
    if (!existsSync(this.p(state))) return [];
    return readdirSync(this.p(state))
      .filter((name) => /^legacy-dropins\.retired-\d{8}T\d{6}Z$/.test(name))
      .map((name) => `${state}/${name}`);
  }

  /** The one directory of retired drop-ins. */
  retiredDropIns(): string {
    const dirs = this.retiredDropInDirs();
    assert.equal(dirs.length, 1, `one dated directory of retired drop-ins: ${dirs.join(" ")}`);
    return dirs[0]!;
  }

  /** What the last daemon-reload saw: each drop-in with its number of EnvironmentFile= lines. */
  lastDaemonReload(): string {
    return readFileSync(this.p("daemon-reloads"), "utf8").trim().split("\n").at(-1)!.trim();
  }

  /**
   * The hand-deployed platform the first deploy finds: the app's tree with its .env, the bot's env files, units that
   * set variables every way systemd allows, the drop-ins the live VM had, and the quick tunnel. Returns those
   * drop-ins as path to text and mode.
   */
  handDeployed(): Record<string, { text: string; mode: number }> {
    const root = this.root;
    mkdirSync(this.p("opt/aqd-teach-agent"), { recursive: true });
    writeFileSync(this.p("opt/aqd-teach-agent/package.json"), "{}\n");
    writeFileSync(
      this.p("opt/aqd-teach-agent/.env"),
      [
        "# the hand deploy's .env",
        "export DUP=dup-first-value",
        "DUP=dup-second-value",
        'QUOTED="a quoted value"',
        "AQD_PUBLIC_URL=https://quick-tunnel-words.trycloudflare.com",
        "NODE_ENV=development",
        "SHARED=from-app",
        "CRLF=yes\r",
        "  INDENTED=ok",
        "not an assignment",
        "1BAD=x",
        "",
      ].join("\n"),
    );
    writeFileSync(
      this.p("etc/aqd-teach-whatsapp.env"),
      "SHARED=from-whatsapp\nAQD_WHATSAPP_RPC_TOKEN=test-rpc-token-value\nAQD_PUBLIC_URL=https://dead-quick-tunnel.trycloudflare.com\n",
    );
    writeFileSync(this.p("etc/aqd-teach-whatsapp-db.env"), "AQD_WHATSAPP_DATABASE_URL=postgresql://whatsapp-db-test-value\n");
    writeFileSync(this.p("etc/extra-a.env"), "LATER_FILE=from-a\nONLY_A=a\n");
    writeFileSync(this.p("etc/extra-b.env"), "LATER_FILE=from-b\n");
    const unitDir = this.p("etc/systemd/system");
    writeFileSync(
      path.join(unitDir, "aqd-teach-agent.service"),
      [
        "[Service]",
        "WorkingDirectory=/opt/aqd-teach-agent",
        'Environment="SPACED=one two" AFTER=three',
        "Environment=NODE_ENV=production PORT=4310",
        "Environment=OVERRIDDEN=main-value",
        "Environment=ESCAPED=a\\x20b",
        "Environment=SPECIFIER=%h/data",
        'Environment="HASHED=x#y"',
        "Environment='SINGLE=it is' MIXED=a\"b c\"d",
        "ExecStart=/usr/bin/npm start",
        "",
      ].join("\n"),
    );
    mkdirSync(path.join(unitDir, "aqd-teach-agent.service.d"));
    writeFileSync(path.join(unitDir, "aqd-teach-agent.service.d/override.conf"), "[Service]\nEnvironment=OVERRIDDEN=drop-in-value\n");
    writeFileSync(
      path.join(unitDir, "aqd-teach-whatsapp.service"),
      [
        "[Service]",
        `EnvironmentFile=${root}/etc/aqd-teach-whatsapp.env`,
        `EnvironmentFile=-${root}/etc/extra-a.env`,
        `EnvironmentFile=-${root}/etc/extra-b.env`,
        "ExecStart=/usr/bin/npm run whatsapp",
        "",
      ].join("\n"),
    );
    writeFileSync(path.join(unitDir, "aqd-teach-tunnel.service"), "[Service]\nExecStart=/usr/local/bin/cloudflared tunnel --url http://127.0.0.1:4310\n");
    // The live VM's drop-ins: one that only points the app at the bot's env file, one that also orders the bot after
    // PostgreSQL (and is 0640, to show the mode comes back too).
    const dropIns: Record<string, { text: string; mode: number }> = {
      [AGENT_DROPIN]: { text: `[Service]\nEnvironmentFile=${root}/etc/aqd-teach-whatsapp.env\n`, mode: 0o644 },
      [WHATSAPP_DROPIN]: {
        text: `[Unit]\nAfter=postgresql.service\nRequires=postgresql.service\n\n[Service]\nEnvironmentFile=${root}/etc/aqd-teach-whatsapp-db.env\n`,
        mode: 0o640,
      },
    };
    for (const [relative, { text, mode }] of Object.entries(dropIns)) {
      mkdirSync(path.dirname(this.p(relative)), { recursive: true });
      writeFileSync(this.p(relative), text);
      chmodSync(this.p(relative), mode);
    }
    return dropIns;
  }

  cleanup() {
    rmSync(this.root, { recursive: true, force: true });
  }
}

function withVm(body: (vm: Vm) => void, shell?: string) {
  const vm = new Vm(shell);
  try {
    body(vm);
  } finally {
    vm.cleanup();
  }
}

function assertOk(run: Run, what: string) {
  assert.equal(run.status, 0, `${what} failed:\n${run.output}`);
}

/** A hand-deployed VM, deployed twice: c1 is the previous release, c2 the running one. */
function deployedTwice(vm: Vm): { c1: string; c2: string } {
  vm.handDeployed();
  const c1 = vm.release();
  assertOk(vm.deploy(c1), "deploy c1");
  const c2 = vm.release();
  assertOk(vm.deploy(c2), "deploy c2");
  return { c1, c2 };
}

for (const shell of SHELLS) {
  test(`install.sh (${shell}): the first deploy moves the hand-deployed release aside and carries its configuration over`, () => {
    withVm((vm) => {
      const dropIns = vm.handDeployed();
      const c1 = vm.release();
      const run = vm.deploy(c1);
      assertOk(run, "deploy");

      assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c1);
      assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), "legacy");
      assert.ok(existsSync(vm.p("opt/aqd-teach-agent.prev/.env")), "the hand deploy's tree is kept whole for a rollback");
      assert.deepEqual(vm.leftovers(), []);
      assert.deepEqual(vm.recordedReleases(), [c1, "legacy"].sort());
      vm.assertUnitsOf(c1);
      assert.deepEqual(readdirSync(vm.p("var/lib/aqd-teach-deploy/units/legacy")).sort(), ["aqd-teach-agent.service", "aqd-teach-tunnel.service", "aqd-teach-whatsapp.service"]);
      assert.ok(existsSync(vm.p("etc/systemd/system/aqd-teach-agent.service.d/override.conf")), "a drop-in is left in place");
      assert.deepEqual(vm.history(), [`deployed ${c1}`]);
      assert.ok(existsSync(vm.p("usr/local/sbin/aqd-teach-install")), "the installer keeps a copy of itself");
      assert.ok(!existsSync(vm.p(`tmp/aqd-teach-agent-${c1}.tgz`)), "the tarball is removed");
      const npm = readFileSync(vm.p("npm.log"), "utf8");
      assert.match(npm, new RegExp(`^${vm.p("opt/aqd-teach-agent.next")} ci `, "m"));
      assert.match(npm, new RegExp(`^${vm.p("opt/aqd-teach-agent.next")} run build$`, "m"));
      assert.match(readFileSync(vm.p("node.log"), "utf8"), /run platform:migrate/);

      const env = vm.envFile();
      // Within one file the last value counts (F5), as dotenv, node --env-file and systemd read it.
      assert.equal(env.get("DUP"), "dup-second-value");
      assert.equal(env.get("QUOTED"), '"a quoted value"');
      assert.equal(env.get("CRLF"), "yes");
      assert.equal(env.get("INDENTED"), "ok");
      assert.equal(env.get("AQD_PUBLIC_URL"), "https://app.suomoto.law/");
      // Across sources the earlier one wins: the app's .env before the bot's env file.
      assert.equal(env.get("SHARED"), "from-app");
      assert.equal(env.get("AQD_WHATSAPP_RPC_TOKEN"), "test-rpc-token-value");
      // Environment= is split and unquoted as systemd does (F4); a drop-in overrides the unit; reserved names stay out.
      assert.equal(env.get("SPACED"), "one two");
      assert.equal(env.get("AFTER"), "three");
      assert.equal(env.get("PORT"), "4310");
      assert.equal(env.get("OVERRIDDEN"), "drop-in-value");
      assert.equal(env.get("SINGLE"), "it is");
      assert.equal(env.get("MIXED"), "ab cd");
      // EnvironmentFile=: a later file wins over an earlier one.
      assert.equal(env.get("LATER_FILE"), "from-b");
      assert.equal(env.get("ONLY_A"), "a");
      assert.equal(env.get("AQD_RUNS_DIR"), vm.p("var/lib/aqd-teach-agent/runs"));
      assert.equal(env.get("AQD_PLATFORM_DATABASE_URL"), "postgresql://aqd-teach@/aqd_platform?host=/var/run/postgresql");
      for (const name of ["NODE_ENV", "ESCAPED", "SPECIFIER", "HASHED", "1BAD"]) assert.ok(!env.has(name), `${name} is not carried over`);
      // What it cannot carry over exactly it names, so the operator sets it by hand.
      assert.match(run.output, /WARNING: not carried over from Environment= of aqd-teach-agent\.service[^\n]*: ESCAPED SPECIFIER HASHED \(set each/);
      assert.match(run.output, /NOTE: [^\n]*\.env sets DUP more than once; the last value/);
      assert.match(run.output, /NOTE: [^\n]*aqd-teach-whatsapp\.env has other values for SHARED AQD_PUBLIC_URL;/);
      assert.match(run.output, /NOTE: [^\n]*extra-a\.env has other values for LATER_FILE;/);
      assert.doesNotMatch(run.output, /has other values for DUP/, "a name repeated within one file is no conflict between sources");
      // The hand deploy's drop-ins (O1): their values are carried over (the bot's database through postgres.conf), and
      // then none of them points a unit at an old env file, so nothing overrides the env file. Before the fix
      // whatsapp.conf stayed, and the app read the dead quick tunnel's AQD_PUBLIC_URL from the bot's env file.
      assert.equal(env.get("AQD_WHATSAPP_DATABASE_URL"), "postgresql://whatsapp-db-test-value");
      for (const unit of ENV_UNITS) assert.deepEqual(vm.environmentFiles(unit), [UNIT_ENV_FILE], `${unit} reads the env file only`);
      assert.ok(!existsSync(vm.p(AGENT_DROPIN)), "the drop-in that only named an old env file is set aside");
      const saved = vm.dropIns();
      assert.deepEqual(saved[`${LEGACY_DROPINS}/aqd-teach-agent.whatsapp.conf`], dropIns[AGENT_DROPIN]);
      assert.deepEqual(saved[`${LEGACY_DROPINS}/aqd-teach-whatsapp.postgres.conf`], dropIns[WHATSAPP_DROPIN], "the original of the rewritten drop-in, mode and all");
      // The one that also orders the bot after PostgreSQL keeps that, and only that.
      const postgres = readFileSync(vm.p(WHATSAPP_DROPIN), "utf8");
      assert.match(postgres, /^\[Unit\]\nAfter=postgresql\.service\nRequires=postgresql\.service\n/);
      assert.doesNotMatch(postgres, /^\s*EnvironmentFile/m);
      assert.match(postgres, /^# EnvironmentFile=\S+aqd-teach-whatsapp-db\.env \(set aside by install\.sh: its values are in \S+aqd-teach-agent\.env; the original drop-in is \S+aqd-teach-whatsapp\.postgres\.conf\)$/m);
      assert.deepEqual(readdirSync(path.dirname(vm.p(WHATSAPP_DROPIN))), ["postgres.conf"], "no temp file is left beside it");
      // systemd was reloaded with them aside, before the units started.
      assert.equal(vm.lastDaemonReload(), "aqd-teach-agent.service.d/override.conf:0 aqd-teach-whatsapp.service.d/postgres.conf:0");
      assert.match(run.output, /moved \S+aqd-teach-agent\.service\.d\/whatsapp\.conf to \S+legacy-dropins\/aqd-teach-agent\.whatsapp\.conf/);
      assert.match(run.output, /rewrote \S+aqd-teach-whatsapp\.service\.d\/postgres\.conf without its EnvironmentFile= lines/);
      assert.match(run.output, /NOTE: \S+override\.conf overrides parts of aqd-teach-agent\.service and is left in place/);
      // Names only, never a value.
      for (const value of ["dup-second-value", "from-app", "from-whatsapp", "test-rpc-token-value", "test-tunnel-token-value", "one two", "drop-in-value", "from-b", "a quoted value", "whatsapp-db-test-value", "dead-quick-tunnel"]) {
        assert.ok(!run.output.includes(value), `the install printed a value: ${value}`);
      }

      // The env file and every temp file on the way to it were never readable by anyone but root (F3).
      assert.equal(statSync(vm.p("etc/aqd-teach-agent.env")).mode & 0o777, 0o640);
      const modes = readFileSync(vm.p("env-temp-modes"), "utf8").trim().split("\n");
      assert.ok(modes.length >= 2, "the merge and the AQD_PUBLIC_URL rewrite both rename a temp file");
      for (const line of modes) assert.match(line, /^(-rw-------|-rw-r-----) /, `an env temp file was readable by others: ${line}`);
      assert.ok(modes.some((line) => line.startsWith("-rw------- ")), "the AQD_PUBLIC_URL rewrite's temp file is 0600 until renamed");
      assert.deepEqual(readdirSync(vm.p("etc")).filter((name) => name.startsWith("aqd-teach-agent.env.")), [], "no temp file is left in /etc");
      assert.ok(existsSync(vm.p("var/lib/aqd-teach-deploy/env-migrated")));
    }, shell);
  });
}

test("install.sh: a second deploy keeps one previous release and prunes the units of older ones", () => {
  withVm((vm) => {
    const { c1, c2 } = deployedTwice(vm);
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c2);
    assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), c1);
    assert.deepEqual(vm.leftovers(), []);
    assert.deepEqual(vm.recordedReleases(), [c1, c2].sort());
    vm.assertUnitsOf(c2);
    assert.deepEqual(vm.history(), [`deployed ${c1}`, `deployed ${c2}`]);
    // The carry-over ran once: the old .env is gone with the hand deploy's tree, and the env file kept its values.
    assert.equal(vm.envFile().get("SPACED"), "one two");
  });
});

test("install.sh: a release that fails its health check is swapped back, with its units", () => {
  withVm((vm) => {
    const { c2 } = deployedTwice(vm);
    const c3 = vm.release();
    vm.flag("unhealthy", `${c3}\n`);
    const run = vm.deploy(c3);
    assert.equal(run.status, 1, run.output);
    assert.match(run.stderr, new RegExp(`FAILED: ${c3} was not healthy; release ${c2} is running again and ${c3} is kept in `));
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c2);
    assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), c3);
    assert.deepEqual(vm.leftovers(), []);
    vm.assertUnitsOf(c2);
    assert.deepEqual(vm.history().slice(-2), [`failed ${c3}`, `rolled-back-to ${c2}`]);
  });
});

test("install.sh: when the release swapped back does not answer either, the deploy says so instead of claiming it runs", () => {
  withVm((vm) => {
    const { c2 } = deployedTwice(vm);
    const c3 = vm.release();
    vm.flag("unhealthy", `${c3}\n${c2}\n`);
    const run = vm.deploy(c3);
    assert.equal(run.status, 1, run.output);
    assert.doesNotMatch(run.stderr, /is running again/);
    assert.match(run.stderr, new RegExp(`FAILED: ${c3} was not healthy, and release ${c2}, swapped back in, does not answer`));
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c2);
    vm.assertUnitsOf(c2);
    assert.deepEqual(vm.history().slice(-2), [`failed ${c3}`, `rolled-back-unhealthy ${c2}`]);
  });
});

test("install.sh: a rename that fails in the swap back stops the install with the tree as it was (F6)", () => {
  withVm((vm) => {
    deployedTwice(vm);
    const c3 = vm.release();
    vm.flag("unhealthy", `${c3}\n`);
    vm.flag("mv-fail", vm.p("opt/aqd-teach-agent.prev"));
    const run = vm.deploy(c3);
    assert.equal(run.status, 1, run.output);
    assert.match(run.stderr, /FAILED: could not move \S+aqd-teach-agent\.prev to \S+aqd-teach-agent; \S+ is as it was/);
    assert.doesNotMatch(run.output, /is running again|is back and healthy/);
    // Before the fix the next rename still ran and /opt/aqd-teach-agent was gone.
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c3);
    assert.deepEqual(vm.leftovers(), []);
  });
});

test("install.sh: a failed daemon-reload during a rollback stops it instead of being ignored (F6)", () => {
  withVm((vm) => {
    const { c1, c2 } = deployedTwice(vm);
    vm.flag("fail-daemon-reload");
    const run = vm.rollback();
    assert.equal(run.status, 1, run.output);
    assert.match(run.stderr, new RegExp(`FAILED: systemctl daemon-reload failed after installing the units of release ${c1}`));
    assert.doesNotMatch(run.output, /rolled back from|is back and healthy/);
    assert.ok(!vm.history().some((line) => line.startsWith("rolled-back ")), "no rollback is recorded");
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c1);
    assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), c2);
  });
});

test("install.sh --rollback swaps the trees and the units, and swaps back when run again", () => {
  withVm((vm) => {
    const { c1, c2 } = deployedTwice(vm);
    const first = vm.rollback();
    assertOk(first, "rollback");
    assert.match(first.stdout, new RegExp(`rolled back from ${c2}`));
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c1);
    assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), c2);
    vm.assertUnitsOf(c1);
    assertOk(vm.rollback(), "rollback again");
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c2);
    assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), c1);
    vm.assertUnitsOf(c2);
    assert.deepEqual(vm.leftovers(), []);
    assert.deepEqual(vm.history().slice(-2), [`rolled-back ${c2}->${c1}`, `rolled-back ${c1}->${c2}`]);
  });
});

test("install.sh: a rollback to the hand-deployed release puts its own units back and removes the worker's", () => {
  withVm((vm) => {
    vm.handDeployed();
    const legacyAgent = readFileSync(vm.p("etc/systemd/system/aqd-teach-agent.service"), "utf8");
    const c1 = vm.release();
    assertOk(vm.deploy(c1), "deploy");
    assertOk(vm.rollback(), "rollback");
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), "legacy");
    vm.assertUnitsOf("legacy");
    assert.equal(readFileSync(vm.p("etc/systemd/system/aqd-teach-agent.service"), "utf8"), legacyAgent);
    assert.ok(!existsSync(vm.p("etc/systemd/system/aqd-platform-worker.service")));
    assert.match(readFileSync(vm.p("systemctl.log"), "utf8"), /^disable --now aqd-platform-worker\.service$/m);
  });
});

test("install.sh: a rollback to the hand-deployed release puts its drop-ins back exactly; the next release sets them aside again (O1)", () => {
  withVm((vm) => {
    const originals = vm.handDeployed();
    const before = vm.dropIns();
    const c1 = vm.release();
    assertOk(vm.deploy(c1), "deploy");
    const aside = vm.dropIns();
    // ops.sh status names each drop-in still in place, and says where the hand deploy's went.
    const status = vm.remoteOps("main status");
    assert.match(status.output, /NOTE: \S+aqd-teach-whatsapp\.service\.d\/postgres\.conf overrides parts of aqd-teach-whatsapp\n/);
    assert.doesNotMatch(status.output, /whatsapp\.conf overrides/);
    assert.match(status.output, /NOTE: the hand-deployed release's drop-ins are set aside in \S+legacy-dropins \(a rollback to it puts them back\)/);

    const back = vm.rollback();
    assertOk(back, "rollback to the hand-deployed release");
    assert.doesNotMatch(vm.remoteOps("main status").output, /set aside in/);
    assert.deepEqual(vm.dropIns(), before, "every drop-in as it was, text and mode, and nothing left aside");
    assert.deepEqual(readdirSync(vm.p(LEGACY_DROPINS)), []);
    assert.deepEqual(vm.environmentFiles("aqd-teach-agent"), [vm.p("etc/aqd-teach-whatsapp.env")]);
    assert.deepEqual(vm.environmentFiles("aqd-teach-whatsapp"), [
      vm.p("etc/aqd-teach-whatsapp.env"),
      vm.p("etc/extra-a.env"),
      vm.p("etc/extra-b.env"),
      vm.p("etc/aqd-teach-whatsapp-db.env"),
    ]);
    assert.equal(vm.lastDaemonReload(), "aqd-teach-agent.service.d/override.conf:0 aqd-teach-agent.service.d/whatsapp.conf:1 aqd-teach-whatsapp.service.d/postgres.conf:1");
    assert.match(back.output, /put back \S+aqd-teach-agent\.service\.d\/whatsapp\.conf, a drop-in of the hand-deployed release/);
    assert.match(back.output, /put back \S+aqd-teach-whatsapp\.service\.d\/postgres\.conf/);
    assert.ok(Object.keys(originals).every((relative) => existsSync(vm.p(relative))));

    // Rolling forward again (ops.sh rollback a second time) sets them aside as the deploy did.
    assertOk(vm.rollback(), "rollback to c1");
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c1);
    assert.deepEqual(vm.dropIns(), aside);
    for (const unit of ENV_UNITS) assert.deepEqual(vm.environmentFiles(unit), [UNIT_ENV_FILE], unit);

    // Once they are aside, a deploy has nothing to do with them, except that this one removes the hand-deployed
    // release for good, so the originals kept for a rollback to it move to a dated directory, for reference (F1).
    const c2 = vm.release();
    const run = vm.deploy(c2);
    assertOk(run, "deploy c2");
    const kept = vm.retiredDropIns();
    assert.deepEqual(vm.dropIns(), Object.fromEntries(Object.entries(aside).map(([relative, file]) => [relative.replace(`${LEGACY_DROPINS}/`, `${kept}/`), file])));
    assert.doesNotMatch(run.output, /moved \S+\.conf|rewrote \S+\.conf|WARNING: \S+\.conf/);
  });
});

test("install.sh: drop-ins an earlier install left in place on a migrated VM are set aside by the next deploy, without a second carry-over (O1)", () => {
  withVm((vm) => {
    const originals = vm.handDeployed();
    const c1 = vm.release();
    assertOk(vm.deploy(c1), "deploy c1");
    // The live VM after the install before this fix: the env file written and marked migrated, the drop-ins still in
    // place, and the operator having set a value the bot's old env file also has.
    for (const [relative, { text, mode }] of Object.entries(originals)) {
      writeFileSync(vm.p(relative), text);
      chmodSync(vm.p(relative), mode);
    }
    rmSync(vm.p(LEGACY_DROPINS), { recursive: true });
    assertOk(vm.remoteOps("main set-env AQD_PUBLIC_URL <<'END'\nhttps://app.example.test/\nEND"), "set-env");
    const envBefore = readFileSync(vm.p("etc/aqd-teach-agent.env"), "utf8");
    assert.deepEqual(vm.environmentFiles("aqd-teach-agent"), [UNIT_ENV_FILE, vm.p("etc/aqd-teach-whatsapp.env")], "the stale file wins (the defect)");

    const c2 = vm.release();
    const run = vm.deploy(c2);
    assertOk(run, "deploy c2");
    assert.doesNotMatch(run.output, /carrying over/, "the carry-over ran once, on the first deploy");
    assert.equal(readFileSync(vm.p("etc/aqd-teach-agent.env"), "utf8"), envBefore);
    assert.equal(vm.envFile().get("AQD_PUBLIC_URL"), "https://app.example.test/");
    for (const unit of ENV_UNITS) assert.deepEqual(vm.environmentFiles(unit), [UNIT_ENV_FILE], unit);
    // c2 also replaced the hand-deployed tree, so the originals are kept for reference rather than for a rollback (F1).
    const saved = vm.dropIns();
    const kept = vm.retiredDropIns();
    assert.deepEqual(saved[`${kept}/aqd-teach-agent.whatsapp.conf`], originals[AGENT_DROPIN]);
    assert.deepEqual(saved[`${kept}/aqd-teach-whatsapp.postgres.conf`], originals[WHATSAPP_DROPIN]);
  });
});

test("install.sh: a drop-in it cannot safely rewrite, or whose kept copy differs, stays in place with a warning (O1)", () => {
  withVm((vm) => {
    const originals = vm.handDeployed();
    const root = vm.root;
    const write = (relative: string, text: string) => {
      mkdirSync(path.dirname(vm.p(relative)), { recursive: true });
      writeFileSync(vm.p(relative), text);
    };
    const kept: Record<string, string> = {
      // A reset before the old file: taking only that line out would leave the unit without the env file.
      "etc/systemd/system/aqd-teach-whatsapp.service.d/reset.conf": `[Service]\nEnvironmentFile=\nEnvironmentFile=${root}/etc/aqd-teach-whatsapp.env\n`,
      // A continued line, which a line-by-line rewrite could join to another.
      "etc/systemd/system/aqd-teach-whatsapp.service.d/continued.conf": `[Service]\nExecStartPre=/bin/true \\\n  --flag\nEnvironmentFile=${root}/etc/aqd-teach-whatsapp-db.env\n`,
      // An operator's own env file, which is none of the hand deploy's.
      "etc/systemd/system/aqd-teach-agent.service.d/operator.conf": `[Service]\nEnvironmentFile=${root}/etc/extra-b.env\n`,
      // A copy kept from before where whatsapp.conf would go, with other text.
      [`${LEGACY_DROPINS}/aqd-teach-agent.whatsapp.conf`]: "[Service]\n# kept by hand\n",
    };
    for (const [relative, text] of Object.entries(kept)) write(relative, text);

    const run = vm.deploy(vm.release());
    assertOk(run, "deploy");
    for (const [relative, text] of Object.entries(kept)) assert.equal(readFileSync(vm.p(relative), "utf8"), text, `${relative} is untouched`);
    assert.equal(readFileSync(vm.p(AGENT_DROPIN), "utf8"), originals[AGENT_DROPIN]!.text, "whatsapp.conf is left in place");
    assert.match(run.output, /WARNING: \S+reset\.conf names an env file of the hand deploy[^\n]*line continuation or an empty EnvironmentFile=[^\n]*left in place/);
    // The hand-deployed release is the previous one here, so a rollback to it can still put a drop-in back.
    assert.match(run.output, /WARNING: \S+reset\.conf [^\n]*Move it to \S+aqd-teach-whatsapp\.reset\.conf by hand \(a rollback to the hand-deployed release puts it back from there\)/);
    assert.match(run.output, /WARNING: \S+continued\.conf names an env file of the hand deploy[^\n]*left in place/);
    assert.match(run.output, /WARNING: \S+aqd-teach-agent\.service\.d\/whatsapp\.conf [^\n]*left in place because \S+aqd-teach-agent\.whatsapp\.conf, kept from before, differs/);
    assert.match(run.output, /NOTE: \S+operator\.conf overrides parts of aqd-teach-agent\.service/);
    assert.doesNotMatch(run.output, /operator\.conf names an env file/);
    // The drop-ins it can handle still are.
    assert.doesNotMatch(readFileSync(vm.p(WHATSAPP_DROPIN), "utf8"), /^EnvironmentFile/m);
  });
});

test("install.sh: a hand deploy's drop-in with Windows line endings or a byte order mark is set aside like any other, and comes back exactly (F2)", () => {
  withVm((vm) => {
    const root = vm.root;
    vm.handDeployed();
    // systemd ends a line at \r\n and skips a leading byte order mark, so both still point their unit at an old env file.
    const saved = {
      [AGENT_DROPIN]: `﻿[Service]\r\nEnvironmentFile=${root}/etc/aqd-teach-whatsapp.env\r\n`,
      [WHATSAPP_DROPIN]: `[Unit]\r\nAfter=postgresql.service\r\nRequires=postgresql.service\r\n\r\n[Service]\r\nEnvironmentFile=${root}/etc/aqd-teach-whatsapp-db.env\r\n`,
    };
    for (const [relative, text] of Object.entries(saved)) writeFileSync(vm.p(relative), text);
    const before = vm.dropIns();
    assert.deepEqual(vm.environmentFiles("aqd-teach-agent"), [vm.p("etc/aqd-teach-whatsapp.env")]);

    const run = vm.deploy(vm.release());
    assertOk(run, "deploy");
    // Before the fix both were read as an operator's own ("keep"), left in place with only a NOTE, and kept overriding
    // the env file.
    for (const unit of ENV_UNITS) assert.deepEqual(vm.environmentFiles(unit), [UNIT_ENV_FILE], unit);
    assert.ok(!existsSync(vm.p(AGENT_DROPIN)), "the drop-in that only named an old env file is set aside");
    assert.equal(readFileSync(vm.p(`${LEGACY_DROPINS}/aqd-teach-agent.whatsapp.conf`), "utf8"), saved[AGENT_DROPIN]);
    assert.equal(readFileSync(vm.p(`${LEGACY_DROPINS}/aqd-teach-whatsapp.postgres.conf`), "utf8"), saved[WHATSAPP_DROPIN]);
    assert.match(
      readFileSync(vm.p(WHATSAPP_DROPIN), "utf8"),
      /^\[Unit\]\nAfter=postgresql\.service\nRequires=postgresql\.service\n\n\[Service\]\n# EnvironmentFile=\S+aqd-teach-whatsapp-db\.env \(set aside by install\.sh[^\n]*\)\n$/,
    );
    assert.match(run.output, /moved \S+aqd-teach-agent\.service\.d\/whatsapp\.conf to /);
    assert.match(run.output, /rewrote \S+aqd-teach-whatsapp\.service\.d\/postgres\.conf without/);
    assert.doesNotMatch(run.output, /whatsapp\.conf overrides parts/);

    // A rollback to the hand-deployed release puts them back byte for byte, line endings and mark included.
    assertOk(vm.rollback(), "rollback");
    assert.deepEqual(vm.dropIns(), before);
  });
});

test("install.sh: once a second deploy removes the hand-deployed release, the drop-ins set aside for it are kept for reference and nothing offers a rollback to it (F1)", () => {
  withVm((vm) => {
    const originals = vm.handDeployed();
    const c1 = vm.release();
    assertOk(vm.deploy(c1), "deploy c1");
    // The live VM: deployed once by the install from before drop-ins were set aside, which left them in place.
    for (const [relative, { text, mode }] of Object.entries(originals)) {
      writeFileSync(vm.p(relative), text);
      chmodSync(vm.p(relative), mode);
    }
    rmSync(vm.p(LEGACY_DROPINS), { recursive: true });

    const c2 = vm.release();
    const run = vm.deploy(c2);
    assertOk(run, "deploy c2");
    // This deploy removed the hand-deployed tree, and the prune its units: no rollback reaches that release any more.
    assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), c1);
    assert.deepEqual(vm.recordedReleases(), [c1, c2].sort());
    for (const unit of ENV_UNITS) assert.deepEqual(vm.environmentFiles(unit), [UNIT_ENV_FILE], unit);
    // So what it set aside on the way is kept for reference, out of where a rollback to that release would look.
    // Before the fix it stayed in legacy-dropins for good, and ops.sh status kept saying a rollback puts it back.
    assert.ok(!existsSync(vm.p(LEGACY_DROPINS)), "nothing is left waiting for a rollback that cannot happen");
    const kept = vm.retiredDropIns();
    assert.deepEqual(readdirSync(vm.p(kept)).sort(), ["aqd-teach-agent.whatsapp.conf", "aqd-teach-whatsapp.postgres.conf"]);
    const saved = vm.dropIns();
    assert.deepEqual(saved[`${kept}/aqd-teach-agent.whatsapp.conf`], originals[AGENT_DROPIN]);
    assert.deepEqual(saved[`${kept}/aqd-teach-whatsapp.postgres.conf`], originals[WHATSAPP_DROPIN]);
    assert.match(run.output, /the hand-deployed release can no longer be rolled back to, so its drop-ins set aside in \S+legacy-dropins are kept for reference only, in \S+legacy-dropins\.retired-/);

    // ops.sh status says nothing of a rollback to it, and two rollbacks only swap c1 and c2, leaving the kept copies be.
    for (const step of ["status", "rollback to c1", "rollback to c2"]) {
      if (step !== "status") assertOk(vm.rollback(), step);
      assert.doesNotMatch(vm.remoteOps("main status").output, /legacy-dropins|rollback to it/, `status after ${step}`);
    }
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c2);
    assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), c1);
    assert.ok(!existsSync(vm.p(LEGACY_DROPINS)));
    assert.equal(readdirSync(vm.p(kept)).length, 2);
  });
});

test("install.sh: after a deploy that removed the hand-deployed release fails, neither ops.sh status nor a warning offers a rollback to it (F1)", () => {
  withVm((vm) => {
    vm.handDeployed();
    const c1 = vm.release();
    assertOk(vm.deploy(c1), "deploy c1");
    const c2 = vm.release();
    vm.flag("unhealthy", `${c2}\n`);
    assert.equal(vm.deploy(c2).status, 1, "c2 is rolled back");
    // c1 runs again with c2 in .prev: the hand-deployed tree went before the swap, though its units are still recorded
    // (only a healthy deploy prunes) and its drop-ins still wait in legacy-dropins.
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c1);
    assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), c2);
    assert.ok(existsSync(vm.p("var/lib/aqd-teach-deploy/units/legacy")));
    const status = vm.remoteOps("main status").output;
    assert.match(status, /NOTE: the hand-deployed release's drop-ins in \S+legacy-dropins are kept for reference only: that release can no longer be rolled back to/);
    assert.doesNotMatch(status, /a rollback to it puts them back/);

    // A drop-in it will not rewrite gets its warning without that rollback.
    writeFileSync(vm.p("etc/systemd/system/aqd-teach-whatsapp.service.d/reset.conf"), `[Service]\nEnvironmentFile=\nEnvironmentFile=${vm.root}/etc/aqd-teach-whatsapp.env\n`);
    vm.unflag("unhealthy");
    const run = vm.deploy(vm.release());
    assertOk(run, "deploy c3");
    assert.match(run.output, /WARNING: \S+reset\.conf names an env file of the hand deploy[^\n]*Move it to \S+aqd-teach-whatsapp\.reset\.conf by hand, or take those lines out/);
    assert.doesNotMatch(run.output, /puts it back from there/);
    // That healthy deploy pruned the hand-deployed release's units and retired its drop-ins.
    assert.ok(!existsSync(vm.p("var/lib/aqd-teach-deploy/units/legacy")));
    assert.ok(!existsSync(vm.p(LEGACY_DROPINS)));
    assert.doesNotMatch(vm.remoteOps("main status").output, /legacy-dropins/);
  });
});

test("install.sh: the same commit again replaces the running tree and keeps the previous release", () => {
  withVm((vm) => {
    const { c1, c2 } = deployedTwice(vm);
    writeFileSync(vm.p("opt/aqd-teach-agent/stale-file"), "from the tree being replaced\n");
    vm.ship(c2);
    assertOk(vm.deploy(c2), "redeploy");
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c2);
    assert.ok(!existsSync(vm.p("opt/aqd-teach-agent/stale-file")), "a fresh tree");
    assert.equal(vm.releaseIn("opt/aqd-teach-agent.prev"), c1);
    assert.deepEqual(vm.leftovers(), []);
    assert.deepEqual(vm.recordedReleases(), [c1, c2].sort());
    vm.assertUnitsOf(c2);
  });
});

test("install.sh: a rerun after an interrupted swap puts a runnable release back in place", () => {
  const app = "opt/aqd-teach-agent";
  const rename = (vm: Vm, from: string, to: string) => execFileSync(REAL_MV, [vm.p(from), vm.p(to)]);
  /** One release in place with its own units, the other in .prev, and nothing else left over. */
  const consistent = (vm: Vm, releases: string[]) => {
    const running = vm.releaseIn(app);
    assert.deepEqual([running, vm.releaseIn(`${app}.prev`)].sort(), [...releases].sort());
    vm.assertUnitsOf(running);
    assert.deepEqual(vm.leftovers(), []);
  };

  // A rollback cut off after moving the running tree aside: /opt/aqd-teach-agent is missing.
  withVm((vm) => {
    const { c1, c2 } = deployedTwice(vm);
    rename(vm, app, `${app}.swap`);
    const run = vm.rollback();
    assertOk(run, "rollback rerun");
    assert.match(run.stdout, /recovered an interrupted swap/);
    consistent(vm, [c1, c2]);
  });
  // ... after moving the previous release in, before the old one became .prev.
  withVm((vm) => {
    const { c1, c2 } = deployedTwice(vm);
    rename(vm, app, `${app}.swap`);
    rename(vm, `${app}.prev`, app);
    const run = vm.rollback();
    assertOk(run, "rollback rerun");
    assert.match(run.stdout, /\.swap is \S+\.prev again/);
    consistent(vm, [c1, c2]);
  });
  // A redeploy of the same commit cut off after moving the running tree to .replaced.
  withVm((vm) => {
    const { c1, c2 } = deployedTwice(vm);
    rename(vm, app, `${app}.replaced`);
    vm.ship(c2);
    const run = vm.deploy(c2);
    assertOk(run, "redeploy rerun");
    assert.match(run.stdout, /\.replaced is back in/);
    assert.equal(vm.releaseIn(app), c2);
    assert.equal(vm.releaseIn(`${app}.prev`), c1);
    consistent(vm, [c1, c2]);
  });
  // A deploy cut off after moving the running tree to .prev: the next deploy starts from the previous release.
  withVm((vm) => {
    const { c2 } = deployedTwice(vm);
    rmSync(vm.p(`${app}.prev`), { recursive: true });
    rename(vm, app, `${app}.prev`);
    const c3 = vm.release();
    const run = vm.deploy(c3);
    assertOk(run, "deploy rerun");
    assert.equal(vm.releaseIn(app), c3);
    assert.equal(vm.releaseIn(`${app}.prev`), c2);
    consistent(vm, [c2, c3]);
  });
  // Every tree present: nothing it can decide alone, so it stops before touching any.
  withVm((vm) => {
    const { c1, c2 } = deployedTwice(vm);
    execFileSync("cp", ["-R", vm.p(app), vm.p(`${app}.swap`)]);
    const run = vm.rollback();
    assert.equal(run.status, 1, run.output);
    assert.match(run.stderr, /is left over from an interrupted swap and both/);
    assert.equal(vm.releaseIn(app), c2);
    assert.equal(vm.releaseIn(`${app}.prev`), c1);
  });
});

test("install.sh: what npm or the build leave in the tree cannot make root write outside it (F1)", () => {
  withVm((vm) => {
    const { c2 } = deployedTwice(vm);
    const victim = vm.p("etc/victim");
    writeFileSync(victim, "root's file\n");
    chmodSync(victim, 0o600);
    // Code the app user controls swaps the release id for a symlink to a file of root's.
    vm.flag("build-hook", `rm -f .deployed-source\nln -s "${victim}" .deployed-source\n`);
    const c3 = vm.release();
    const run = vm.deploy(c3);
    assert.equal(run.status, 1, run.output);
    assert.match(run.stderr, /\.deployed-source no longer names [0-9a-f]+ after npm ci and next build; refusing to install this release/);
    assert.equal(readFileSync(victim, "utf8"), "root's file\n");
    assert.equal(statSync(victim).mode & 0o777, 0o600);
    // The running release was never touched.
    assert.equal(vm.releaseIn("opt/aqd-teach-agent"), c2);
    vm.assertUnitsOf(c2);
    // The id was written before the tree became the app user's: a regular file, renamed into place.
    vm.unflag("build-hook");
    const c4 = vm.release();
    assertOk(vm.deploy(c4), "deploy");
    assert.ok(lstatSync(vm.p("opt/aqd-teach-agent/.deployed-source")).isFile());
    // The running app planting a symlink in its own tree: root neither follows it nor takes it for a release.
    rmSync(vm.p("opt/aqd-teach-agent/.deployed-source"));
    symlinkSync(victim, vm.p("opt/aqd-teach-agent/.deployed-source"));
    const status = vm.remoteOps(`release_of "${vm.p("opt/aqd-teach-agent")}"`);
    assert.equal(status.stdout.trim(), "unknown (.deployed-source is a symlink)");
    assert.equal(readFileSync(victim, "utf8"), "root's file\n");
  });
});

test("remote-ops restart all restarts the units that are installed, and a named unit must be (F8)", () => {
  withVm((vm) => {
    vm.handDeployed();
    const c1 = vm.release();
    assertOk(vm.deploy(c1), "deploy");
    assertOk(vm.rollback(), "rollback to the hand-deployed release");
    assert.ok(!existsSync(vm.p("etc/systemd/system/aqd-platform-worker.service")));
    rmSync(vm.p("systemctl.log"));

    const all = vm.remoteOps("main restart all");
    assertOk(all, "restart all");
    assert.match(all.stdout, /NOTE: aqd-platform-worker\.service is not installed/);
    const restarted = readFileSync(vm.p("systemctl.log"), "utf8").split("\n").filter((line) => line.startsWith("restart "));
    assert.deepEqual(restarted, ["restart aqd-teach-agent.service", "restart aqd-teach-whatsapp.service", "restart aqd-teach-tunnel.service"]);
    assertOk(vm.remoteOps("main restart"), "restart (all by default)");

    const worker = vm.remoteOps("main restart worker");
    assert.equal(worker.status, 2);
    assert.match(worker.stderr, /aqd-platform-worker\.service is not installed/);
    assertOk(vm.remoteOps("main restart app"), "restart app");
  });
});

test("remote-ops logs: the trace filter runs first, then --level and --json go to platform:ops logs, and only where it runs", () => {
  withVm((vm) => {
    const TRACE = "00ebf61808f8a59cd7336b5c6653ab2e";
    const record = (severity: string, event: string, traceId: string) =>
      JSON.stringify({ ts: "2026-12-06T10:05:08.150Z", severity, level: severity.toLowerCase(), service: "worker", event, traceId });
    const journal = [record("INFO", "job.started", TRACE), record("WARNING", "job.failed", "ffffeeee000011112222333344445555"), "plain start-up line"];
    writeFileSync(vm.p("journal.txt"), `${journal.join("\n")}\n`);
    writeExecutable(vm.p("stub-bin/journalctl"), `printf '%s\\n' "$*" >> "${vm.root}/journalctl.log"\ncat "${vm.root}/journal.txt"`);
    // The reader: what it was asked (node.log) and the lines it was given (reader-input).
    writeExecutable(vm.p("opt/aqd-node/bin/node"), `printf 'node %s\\n' "$*" >> "${vm.root}/node.log"\ncat >> "${vm.root}/reader-input"`);
    mkdirSync(vm.p("opt/aqd-teach-agent"), { recursive: true });
    writeFileSync(vm.p("opt/aqd-teach-agent/package.json"), '{"scripts":{"platform:ops":"tsx scripts/platform-ops.ts"}}\n');
    const readerCalls = () => (existsSync(vm.p("node.log")) ? readFileSync(vm.p("node.log"), "utf8").trim().split("\n").map((line) => line.replace(/^.*\/npm /, "npm ")) : []);
    const reset = () => {
      for (const file of ["node.log", "reader-input", "journalctl.log"]) rmSync(vm.p(file), { force: true });
    };

    const traced = vm.remoteOps("main 'logs' 'worker' '30m' '00ebf618' '' 'cat' 'warn' '1'");
    assertOk(traced, "logs --trace --level --json");
    assert.equal(readFileSync(vm.p("journalctl.log"), "utf8"), "--no-pager -o cat --since -30m -u aqd-platform-worker.service\n");
    assert.deepEqual(readerCalls(), ["npm run -s platform:ops -- logs --level warn --json"]);
    assert.equal(readFileSync(vm.p("reader-input"), "utf8"), `${journal[0]}\n`, "the reader gets only the trace's lines");

    const cases: [string, string][] = [
      ["main 'logs' 'all' '1h' '' '' 'cat'", "npm run -s platform:ops -- logs"], // as the fallback of `ops` calls it
      ["main 'logs' 'all' '1h' '' '' 'cat' '' ''", "npm run -s platform:ops -- logs"],
      ["main 'logs' 'all' '1h' '' '' 'cat' '' '1'", "npm run -s platform:ops -- logs --json"],
      ["main 'logs' 'app' '1h' '' '1' 'cat' 'error' ''", "npm run -s platform:ops -- logs --level error"],
      ["main 'logs' 'tunnel' '1h' '' '' 'cat' '' '1'", "npm run -s platform:ops -- logs --json"], // --json alone keeps its lines, as {"raw": ...}
    ];
    for (const [line, call] of cases) {
      reset();
      assertOk(vm.remoteOps(line), line);
      assert.deepEqual(readerCalls(), [call], line);
      assert.equal(readFileSync(vm.p("reader-input"), "utf8"), `${journal.join("\n")}\n`, line);
    }
    // --short and --raw skip the reader, as before.
    reset();
    const short = vm.remoteOps("main 'logs' 'all' '1h' '' '' 'short' '' ''");
    assertOk(short, "logs --short");
    assert.equal(short.stdout, `${journal.join("\n")}\n`);
    assert.deepEqual(readerCalls(), []);

    const refused: [string, RegExp][] = [
      ["main 'logs' 'all' '1h' '' '' 'cat' 'loud' ''", /--level is debug, info, warn or error/],
      ["main 'logs' 'all' '1h' '' '' 'short' 'warn' ''", /leave out --short and --raw/],
      ["main 'logs' 'all' '1h' '' '' 'raw' '' '1'", /leave out --short and --raw/],
      // A level drops every line that is not a JSON record, and cloudflared writes none: the answer would always be empty.
      ["main 'logs' 'tunnel' '1h' '' '' 'cat' 'warn' ''", /--level keeps only the structured log lines, and the tunnel \(cloudflared\) writes none/],
      ["main 'logs' 'aqd-teach-tunnel' '1h' '' '' 'cat' 'error' '1'", /the tunnel \(cloudflared\) writes none/],
      ["main 'logs' 'teach-tunnel' '1h' '' '' 'cat' 'info' ''", /the tunnel \(cloudflared\) writes none/],
    ];
    for (const [line, message] of refused) {
      reset();
      const run = vm.remoteOps(line);
      assert.equal(run.status, 2, line);
      assert.match(run.stderr, message, line);
      assert.ok(!existsSync(vm.p("journalctl.log")), `${line}: journalctl did not run`);
    }

    // A release without platform:ops: plain lines still pass through; --level and --json say why they cannot.
    writeFileSync(vm.p("opt/aqd-teach-agent/package.json"), '{"scripts":{}}\n');
    reset();
    const plain = vm.remoteOps("main 'logs' 'all' '1h' '' '' 'cat' '' ''");
    assertOk(plain, "logs on a release without platform:ops");
    assert.equal(plain.stdout, `${journal.join("\n")}\n`);
    assert.deepEqual(readerCalls(), []);
    const old = vm.remoteOps("main 'logs' 'all' '1h' '' '' 'cat' 'warn' ''");
    assert.equal(old.status, 2);
    assert.match(old.stderr, /--level and --json need platform:ops logs, which the deployed release \(legacy \(no \.deployed-source\)\) does not have/);
  });
});

// --- the parsers, on their own -------------------------------------------------------------------------------------

/** One shell function of install.sh, run on its own with the given stdin. */
function runFunction(name: string, input: string, args: string[] = [], env: Record<string, string> = {}): string {
  const text = readFileSync(path.join(deployDir, "install.sh"), "utf8");
  const match = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(text);
  assert.ok(match, `install.sh has no ${name}()`);
  return execFileSync(SHELLS[0]!, ["-c", `set -eu\n${match[0]}\n${name} "$@"`, "sh", ...args], { input, encoding: "utf8", env: { ...process.env, ...env } });
}

test("install.sh splits Environment= as systemd does, and names what an env file cannot hold as written (F4)", () => {
  const cases: [string, string[]][] = [
    ['"H=one two" I=three', ["+H=one two", "+I=three"]],
    ["A=1 B=2\nA=3", ["+B=2", "+A=3"]],
    ["A='x y'z", ["+A=x yz"]],
    ['A=a"b c"d', ["+A=ab cd"]],
    ["  A=1\t B=2  ", ["+A=1", "+B=2"]],
    ["E=a\\x20b F=ok", ["!E", "!F"]],
    ["S=%h/x", ["!S"]],
    ['"OPEN=never closed', ["!OPEN"]],
    ['H="x#y"', ["!H"]],
    ['L=" lead" T="trail "', ["!L", "!T"]],
    ["A=1\n\nB=2", ["+B=2"]],
    ["A=1\nA=a\\b", ["!A"]],
    ["A=a\\b\nA=1", ["+A=1"]],
    ['NOPE "=x" 9X=1 A-B=1', []],
    ['"', ["!"]],
    ["EMPTY=", ["+EMPTY="]],
  ];
  for (const [input, expected] of cases) {
    const items = runFunction("environment_items", `${input}\n`).split("\n").filter(Boolean);
    assert.deepEqual(items, expected, JSON.stringify(input));
  }
});

test("install.sh reads an env file as dotenv, node --env-file and systemd do: the last value of a name counts (F5)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aqd-envfile-"));
  try {
    const file = path.join(dir, "env");
    writeFileSync(file, "export A=1\nB=x\r\n# A=comment\n  A=2\n\nC\n=x\n1X=2\nA=3\nexport\tD=4\n");
    const items = runFunction("env_file_items", "", [file]).split("\n").filter(Boolean);
    assert.deepEqual(items, ["+B=x", "+A=3", "+D=4", "~A"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install.sh sets a drop-in aside only when its EnvironmentFile= lines naming the hand deploy's env files come out cleanly (O1)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aqd-dropin-"));
  try {
    const legacy = "/etc/aqd-teach-whatsapp.env /etc/aqd-teach-whatsapp-db.env /opt/aqd-teach-agent/.env";
    const cases: [string, string, string?][] = [
      ["[Service]\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\n", "move"],
      ["# by hand\n[Service]\nEnvironmentFile=-/etc/aqd-teach-whatsapp.env\n\n; done\n", "move"],
      ["  [Service]\n  EnvironmentFile = /etc/aqd-teach-whatsapp-db.env  \nEnvironmentFile=/opt/aqd-teach-agent/.env\n", "move"],
      [
        "[Unit]\nAfter=postgresql.service\n[Service]\nEnvironmentFile=/etc/aqd-teach-whatsapp-db.env\n",
        "rewrite",
        "[Unit]\nAfter=postgresql.service\n[Service]\n# EnvironmentFile=/etc/aqd-teach-whatsapp-db.env NOTE\n",
      ],
      ["[Service]\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\nEnvironment=X=1\n", "rewrite", "[Service]\n# EnvironmentFile=/etc/aqd-teach-whatsapp.env NOTE\nEnvironment=X=1\n"],
      ["[Service]\nEnvironment=X=1\n", "keep"],
      ["[Service]\nEnvironmentFile=/etc/some-other.env\n", "keep"],
      ["[Service]\nEnvironmentFile=/etc/aqd-teach-whatsapp.env.bak\n", "keep"],
      ["[Unit]\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\n", "keep"],
      ["[Service]\nEnvironmentFile=\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\n", "unsafe"],
      ["[Service]\nExecStartPre=/bin/true \\\n  --flag\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\n", "unsafe"],
      // Lines as systemd reads them (F2): \r\n or a lone \r ends a line, and a byte order mark at the start is skipped.
      // Before the fix each of these was "keep" (the section header never matched), and stayed in place.
      ["[Service]\r\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\r\n", "move"],
      ["﻿[Service]\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\n", "move"],
      ["﻿# by hand\r\n[Service]\r\nEnvironmentFile=-/etc/aqd-teach-whatsapp.env\r\n", "move"],
      ["[Service]\rEnvironmentFile=/etc/aqd-teach-whatsapp.env\r", "move"],
      [
        "﻿[Unit]\r\nAfter=postgresql.service\r\n\r\n[Service]\r\nEnvironmentFile=/etc/aqd-teach-whatsapp-db.env\r\n",
        "rewrite",
        "[Unit]\nAfter=postgresql.service\n\n[Service]\n# EnvironmentFile=/etc/aqd-teach-whatsapp-db.env NOTE\n",
      ],
      ["[Service]\r\nEnvironmentFile=\r\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\r\n", "unsafe"],
      ["[Service]\r\nExecStartPre=/bin/true \\\r\n  --flag\r\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\r\n", "unsafe"],
      ["﻿[Unit]\r\nEnvironmentFile=/etc/aqd-teach-whatsapp.env\r\n", "keep"],
      ["[Service]\r\nEnvironmentFile=/etc/some-other.env\r\n", "keep"],
    ];
    for (const [input, plan, rewritten] of cases) {
      const file = path.join(dir, "drop-in.conf");
      const out = path.join(dir, "out");
      writeFileSync(file, input);
      rmSync(out, { force: true });
      assert.equal(runFunction("legacy_dropin_plan", "", [file], { LEGACY_ENV_FILES: legacy }).trim(), plan, JSON.stringify(input));
      // Asked to write the rewrite, it writes one only for a drop-in that gets one.
      assert.equal(runFunction("legacy_dropin_plan", "", [file, out, "NOTE"], { LEGACY_ENV_FILES: legacy }).trim(), plan);
      assert.equal(existsSync(out) ? readFileSync(out, "utf8") : undefined, rewritten, JSON.stringify(input));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- ops.sh set-env on a terminal ----------------------------------------------------------------------------------

/** Types into ops.sh set-env on a pseudo-terminal: the keys, then Ctrl-C or Enter; reports what showed and what was sent. */
const PTY_DRIVER = String.raw`
import os, pty, select, sys, time
shell, script, fakedir, typed, finish = sys.argv[1:6]
env = dict(os.environ, PATH=fakedir + ":" + os.environ.get("PATH", ""))
pid, fd = pty.fork()
if pid == 0:
    os.execvpe(shell, [shell, script, "set-env", "TEST_NAME"], env)
out = b""
def pump(until=None, timeout=5.0):
    global out
    end = time.time() + timeout
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.05)
        if r:
            try:
                chunk = os.read(fd, 4096)
            except OSError:
                return
            if not chunk:
                return
            out += chunk
            if until is not None and until in out:
                return
pump(b"(not shown): ")
os.write(fd, typed.encode())
pump(timeout=0.3)
os.write(fd, b"\x03" if finish == "ctrl-c" else b"\r")
status = None
end = time.time() + 5
while time.time() < end and status is None:
    pump(timeout=0.1)
    wpid, st = os.waitpid(pid, os.WNOHANG)
    if wpid:
        status = st
if status is None:
    # Still reading: what an operator would type next, then give up on it.
    os.write(fd, b"NEXTVALUE\r")
    pump(timeout=1.0)
    os.kill(pid, 9)
    _, status = os.waitpid(pid, 0)
    print("still-running")
print("code=%d" % os.waitstatus_to_exitcode(status))
sys.stdout.write(out.decode("utf8", "replace"))
`;

test("ops.sh set-env: Ctrl-C at the hidden prompt ends it and sends nothing; Enter sends the value unseen (F2)", { skip: !has("python3", ["-c", "import pty"]) && "python3 with pty is not available" }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "aqd-pty-"));
  try {
    writeFileSync(path.join(dir, "driver.py"), PTY_DRIVER);
    writeExecutable(path.join(dir, "gcloud"), `printf '%s\\n' "$*" >> "${dir}/argv"\ncat > "${dir}/sent"`);
    // Through the fake gcloud, whatever transport the operator's own environment picks (AQD_VM_SSH_HOST).
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AQD_VM_"))) as NodeJS.ProcessEnv;
    const shells = ["sh", ...(has("bash") ? ["bash"] : []), ...(has("dash") ? ["dash"] : [])];
    for (const shell of shells) {
      rmSync(path.join(dir, "sent"), { force: true });
      const interrupted = execFileSync("python3", [path.join(dir, "driver.py"), shell, path.join(deployDir, "ops.sh"), dir, "partialsecret", "ctrl-c"], { encoding: "utf8", env });
      assert.doesNotMatch(interrupted, /still-running/, `${shell}: set-env kept reading after Ctrl-C`);
      assert.match(interrupted, /^code=130$/m, `${shell}: ${interrupted}`);
      assert.ok(!existsSync(path.join(dir, "sent")), `${shell}: something was sent after Ctrl-C`);
      for (const value of ["partialsecret", "NEXTVALUE"]) assert.ok(!interrupted.includes(value), `${shell}: ${value} was echoed`);

      const entered = execFileSync("python3", [path.join(dir, "driver.py"), shell, path.join(deployDir, "ops.sh"), dir, "goodvalue1", "enter"], { encoding: "utf8", env });
      assert.match(entered, /^code=0$/m, `${shell}: ${entered}`);
      assert.ok(!entered.includes("goodvalue1"), `${shell}: the value was echoed`);
      assert.match(readFileSync(path.join(dir, "sent"), "utf8"), /\nmain set-env 'TEST_NAME' <<'AQD#END#OF#VALUE'\ngoodvalue1\nAQD#END#OF#VALUE\n$/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
