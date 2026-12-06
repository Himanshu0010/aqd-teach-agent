// The VM deploy (deploy/vm, docs/platform/DEPLOY.md): what the unit files, scripts and env example must keep true. These
// read the files as text and run the scripts only against fakes; nothing here reaches the VM.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renderLogLine } from "../lib/log-view";
import { defaultStopDeadlineMs } from "../lib/platform/worker";

const root = path.resolve(import.meta.dirname, "..");
const deployDir = path.join(root, "deploy/vm");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");

const UNIT_FILES = ["aqd-teach-agent.service", "aqd-platform-worker.service", "aqd-teach-whatsapp.service", "aqd-teach-tunnel.service"];
const APP_UNITS = UNIT_FILES.filter((name) => name !== "aqd-teach-tunnel.service");
const SCRIPTS = ["deploy.sh", "install.sh", "ops.sh", "remote-ops.sh", "vm-ssh.sh"];

type Unit = Map<string, Map<string, string[]>>;

/** Sections to keys to every value (a key may repeat, like Environment=). Comments and blank lines are skipped. */
function parseUnit(text: string): Unit {
  const unit: Unit = new Map();
  let section: Map<string, string[]> | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      section = new Map();
      unit.set(header[1]!, section);
      continue;
    }
    const eq = line.indexOf("=");
    assert.ok(section && eq > 0, `unexpected unit line: ${line}`);
    const key = line.slice(0, eq);
    section.set(key, [...(section.get(key) ?? []), line.slice(eq + 1)]);
  }
  return unit;
}

function one(unit: Unit, section: string, key: string): string | undefined {
  const values = unit.get(section)?.get(key);
  if (values === undefined) return undefined;
  assert.equal(values.length, 1, `${section}.${key} is set more than once`);
  return values[0];
}

const units = new Map(UNIT_FILES.map((name) => [name, parseUnit(read(`deploy/vm/${name}`))]));

/** Script lines without comments (whole-line comments only: the scripts keep trailing comments out of commands). */
function commandLines(relative: string): string[] {
  return read(relative)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}

test("deploy/vm holds exactly the four units the scripts name", () => {
  const shipped = readdirSync(deployDir).filter((name) => name.endsWith(".service")).sort();
  assert.deepEqual(shipped, [...UNIT_FILES].sort());
  for (const script of ["install.sh", "remote-ops.sh"]) {
    const list = /^UNITS="([^"]+)"$/m.exec(read(`deploy/vm/${script}`));
    assert.ok(list, `${script} has no UNITS list`);
    assert.deepEqual(list[1]!.split(" ").map((name) => `${name}.service`).sort(), [...UNIT_FILES].sort(), script);
  }
});

test("every unit runs an absolute executable with its env file, a restart policy and its own log identifier", () => {
  const identifiers = new Set<string>();
  for (const [name, unit] of units) {
    const execStart = one(unit, "Service", "ExecStart");
    assert.ok(execStart, `${name}: ExecStart`);
    const executable = execStart.split(/\s+/)[0]!;
    assert.ok(path.isAbsolute(executable), `${name}: ExecStart must start with an absolute path, not ${executable}`);
    assert.ok(one(unit, "Service", "EnvironmentFile")?.startsWith("/etc/"), `${name}: EnvironmentFile under /etc`);
    assert.match(one(unit, "Service", "Restart") ?? "", /^(always|on-failure)$/, `${name}: Restart`);
    const identifier = one(unit, "Service", "SyslogIdentifier");
    assert.equal(identifier, name.replace(/\.service$/, ""), `${name}: SyslogIdentifier`);
    identifiers.add(identifier!);
    assert.equal(one(unit, "Service", "NoNewPrivileges"), "true", `${name}: NoNewPrivileges`);
    assert.equal(one(unit, "Service", "PrivateTmp"), "true", `${name}: PrivateTmp`);
    assert.equal(one(unit, "Service", "UMask"), "0077", `${name}: UMask`);
    assert.equal(one(unit, "Install", "WantedBy"), "multi-user.target", `${name}: WantedBy`);
    assert.ok(one(unit, "Service", "TimeoutStopSec"), `${name}: TimeoutStopSec`);
  }
  assert.equal(identifiers.size, UNIT_FILES.length);
});

test("the app, worker and bot run as aqd-teach from the deployed tree with the shared env file", () => {
  for (const name of APP_UNITS) {
    const unit = units.get(name)!;
    assert.equal(one(unit, "Service", "User"), "aqd-teach", name);
    assert.equal(one(unit, "Service", "Group"), "aqd-teach", name);
    assert.equal(one(unit, "Service", "WorkingDirectory"), "/opt/aqd-teach-agent", name);
    assert.equal(one(unit, "Service", "EnvironmentFile"), "/etc/aqd-teach-agent.env", name);
    const environment = unit.get("Service")!.get("Environment") ?? [];
    assert.ok(environment.includes("PATH=/opt/aqd-node/bin:/usr/bin:/bin"), `${name}: PATH`);
    assert.ok(environment.includes("NODE_ENV=production"), `${name}: NODE_ENV`);
    assert.ok(environment.includes("AQD_RUNS_DIR=/var/lib/aqd-teach-agent/runs"), `${name}: AQD_RUNS_DIR fallback`);
    const execStart = one(unit, "Service", "ExecStart")!;
    assert.ok(execStart.startsWith("/opt/aqd-node/bin/node "), `${name}: node from /opt/aqd-node`);
    assert.doesNotMatch(execStart, /\bnpm\b/, `${name}: no npm in the process tree`);
    // Hardening must leave the runs dir, the tree's .next cache and /tmp writable: strict would need ReadWritePaths.
    const protect = one(unit, "Service", "ProtectSystem");
    if (protect === "strict") {
      const writable = (unit.get("Service")!.get("ReadWritePaths") ?? []).join(" ");
      assert.match(writable, /\/var\/lib\/aqd-teach-agent/, `${name}: ReadWritePaths`);
      assert.match(writable, /\/opt\/aqd-teach-agent/, `${name}: ReadWritePaths`);
    }
    assert.notEqual(one(unit, "Service", "ReadOnlyPaths"), "/var/lib/aqd-teach-agent", name);
  }
  assert.match(one(units.get("aqd-teach-agent.service")!, "Service", "ExecStart")!, /next start --hostname 127\.0\.0\.1 --port 4310$/);
  assert.match(one(units.get("aqd-teach-whatsapp.service")!, "Service", "ExecStart")!, /--import tsx \/opt\/aqd-teach-agent\/scripts\/whatsapp\.ts$/);
});

test("the app, worker and bot silence Node's ExperimentalWarning and no other warning (L2b)", () => {
  const FLAG = "--disable-warning=ExperimentalWarning";
  for (const name of APP_UNITS) {
    const settings = (units.get(name)!.get("Service")!.get("Environment") ?? []).filter((value) => value.startsWith("NODE_OPTIONS="));
    assert.equal(settings.length, 1, `${name}: one NODE_OPTIONS (a second Environment=NODE_OPTIONS= would replace the first, not add to it)`);
    const options = settings[0]!.slice("NODE_OPTIONS=".length).split(/\s+/);
    assert.ok(options.includes(FLAG), `${name}: NODE_OPTIONS has ${FLAG}`);
    for (const option of options) {
      assert.doesNotMatch(option, /^--(no-warnings|no-deprecation|redirect-warnings)\b/, `${name}: ${option} hides more than the one class`);
      if (option.startsWith("--disable-warning")) assert.equal(option, FLAG, `${name}: only ExperimentalWarning is disabled`);
    }
  }
  assert.equal(units.get("aqd-teach-tunnel.service")!.get("Service")!.get("Environment"), undefined, "cloudflared is not Node");
  // The env file cannot quietly replace it: install.sh warns about a NODE_OPTIONS there.
  assert.ok(/^RESERVED_KEYS="[^"]*\bNODE_OPTIONS\b[^"]*"$/m.test(read("deploy/vm/install.sh")), "NODE_OPTIONS is reserved for the units");
  // What the flag does in NODE_OPTIONS on this Node (22 or newer, as on the VM): node:sqlite's warning, and any other
  // ExperimentalWarning, goes; a deprecation or a plain warning still prints.
  const script = 'require("node:sqlite"); process.emitWarning("hidden", "ExperimentalWarning"); process.emitWarning("still shown", "DeprecationWarning"); process.emitWarning("plain")';
  const run = spawnSync(process.execPath, ["-e", script], { env: { ...process.env, NODE_OPTIONS: FLAG }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /ExperimentalWarning|SQLite|hidden/);
  assert.match(run.stderr, /DeprecationWarning: still shown/);
  assert.match(run.stderr, /Warning: plain/);
});

test("the worker restarts always and gets longer than its graceful drain to stop", () => {
  const worker = units.get("aqd-platform-worker.service")!;
  assert.equal(one(worker, "Service", "Restart"), "always");
  assert.match(one(worker, "Service", "ExecStart")!, /--import tsx \/opt\/aqd-teach-agent\/scripts\/platform-worker\.ts$/);
  const stopSeconds = Number(one(worker, "Service", "TimeoutStopSec"));
  // The drain, then stopping Flue and closing the pool: at least 15 s more before systemd's kill.
  assert.ok(stopSeconds * 1000 >= defaultStopDeadlineMs() + 15_000, `TimeoutStopSec=${stopSeconds} is too short for a ${defaultStopDeadlineMs()} ms drain`);
  assert.equal(one(worker, "Service", "KillMode"), "mixed");
});

test("the tunnel runs the named tunnel from its root-only token file, never a quick tunnel", () => {
  const tunnel = units.get("aqd-teach-tunnel.service")!;
  assert.equal(one(tunnel, "Service", "DynamicUser"), "true");
  assert.equal(one(tunnel, "Service", "User"), undefined);
  assert.equal(one(tunnel, "Service", "EnvironmentFile"), "/etc/aqd-teach-tunnel.env");
  assert.equal(one(tunnel, "Service", "ExecStart"), "/usr/local/bin/cloudflared tunnel --no-autoupdate run");
  assert.equal(one(tunnel, "Service", "Restart"), "always");
});

test("install.sh never removes, moves or chowns the data dir, the runs dir or the WhatsApp pairing", () => {
  const protectedPaths = ["/var/lib/aqd-teach-agent", "$DATA_DIR", "${DATA_DIR", "$RUNS_DIR", "${RUNS_DIR", ".whatsapp", "auth.sqlite", ".auth", "$LEGACY_"];
  const destructive = /(^|[\s;&|(])(rm|rmdir|mv|shred|truncate|unlink)\s|chown\s+-R|chmod\s+-R|-delete\b|>\s*"\$(DATA_DIR|RUNS_DIR)/;
  for (const script of ["install.sh", "remote-ops.sh"]) {
    for (const line of commandLines(`deploy/vm/${script}`)) {
      if (!destructive.test(line)) continue;
      // $LEGACY_DROPINS is install.sh's own directory under $STATE_DIR (the drop-ins it set aside, which it moves to a
      // dated one once the hand-deployed release is gone), not one of the hand deploy's env files that $LEGACY_ guards.
      const checked = line.replaceAll(/\$LEGACY_DROPINS\b/g, "$STATE_DIR/legacy-dropins");
      for (const guarded of protectedPaths) {
        assert.ok(!checked.includes(guarded), `${script}: a destructive command touches ${guarded}: ${line}`);
      }
    }
  }
});

test("install.sh removes only its own staging trees, recorded units and temp files", () => {
  const allowed: Record<string, string[]> = {
    "install.sh": [
      '"$NEXT_DIR"',
      '"$PREV_DIR"',
      '"$REPLACED_DIR"',
      '"$STATE_DIR/units/$VERSION.new"',
      '"$STATE_DIR/units/$VERSION"',
      '"$STATE_DIR/units/$id.new"',
      '"$unit_dir"',
      '"$SWAPFILE.new"',
      '"$UNIT_DIR/$unit.service"',
      '"$TARBALL"',
      // The env temp files (mktemp beside the env file) an install that stops early leaves behind.
      '"$env_temp"',
    ],
    "remote-ops.sh": ['"$pre_dir"'],
  };
  for (const [script, targets] of Object.entries(allowed)) {
    const seen = new Set<string>();
    for (const line of commandLines(`deploy/vm/${script}`)) {
      for (const match of line.matchAll(/(?:^|[\s;&|(])rm\s+((?:-[A-Za-z]+\s+)*)(?:--\s+)?(.+?)(?:$|\s*[;&|)])/g)) {
        for (const target of match[2]!.split(/\s+/)) {
          assert.ok(targets.includes(target), `${script}: rm of ${target} is not on the list: ${line}`);
          seen.add(target);
        }
      }
    }
    assert.ok(seen.size > 0, `${script}: no rm found (the scan is broken)`);
  }
  // The one recursive chown is the fresh release tree, before npm runs in it.
  const chowns = commandLines("deploy/vm/install.sh").filter((line) => /chown\s+-R/.test(line));
  assert.deepEqual(chowns, ['chown -R "$APP_USER:$APP_USER" "$NEXT_DIR"']);
  // Data directories are created only when missing, never re-owned or re-moded.
  for (const line of commandLines("deploy/vm/install.sh").filter((line) => /install -d/.test(line) && /\$dir\b/.test(line))) {
    assert.match(line, /^\[ -d "\$dir" \] \|\|/, line);
  }
  // The cleanup touches only the hand deploys' trees.
  assert.match(read("deploy/vm/remote-ops.sh"), /case \$pre_dir in \/opt\/aqd-teach-agent\.pre-\*\) ;; \*\) continue ;; esac/);
});

test("deploy.sh ships only the git archive of one commit and the installer, never an env file", () => {
  const lines = commandLines("deploy/vm/deploy.sh");
  const shipping = lines.filter((line) => /\b(scp|rsync)\b|git archive|\btar\s+-?c|\bcp\s/.test(line));
  assert.ok(shipping.some((line) => line.startsWith("git archive --format=tar.gz")), "git archive (tracked files only)");
  for (const line of shipping) assert.doesNotMatch(line, /\.env/, `ships an env file: ${line}`);
  // One copy to the VM (gcloud compute scp or, with AQD_VM_SSH_HOST, scp: vm-ssh.sh), of the archive and the installer.
  assert.deepEqual(lines.filter((line) => line.includes("vm_copy_to_tmp")), ['vm_copy_to_tmp "$tmp/$RELEASE" "$tmp/aqd-teach-install.sh"']);
  // The archive is the commit itself, without a pathspec that could pull in anything else.
  assert.ok(lines.includes('git archive --format=tar.gz -o "$tmp/$RELEASE" "$COMMIT"'));
  assert.ok(lines.includes('if ! vm_run "sudo sh /tmp/aqd-teach-install.sh $COMMIT"; then'));
  // install.sh refuses a release with an env file in it too.
  assert.match(read("deploy/vm/install.sh"), /the release contains an env file; refusing to install it/);
});

test("the scripts parse as POSIX sh", () => {
  const shells = ["sh", ...(spawnSync("dash", ["-c", "true"]).status === 0 ? ["dash"] : [])];
  for (const script of SCRIPTS) {
    const file = path.join(deployDir, script);
    assert.ok(read(`deploy/vm/${script}`).startsWith("#!/bin/sh\n"), `${script}: #!/bin/sh`);
    assert.match(read(`deploy/vm/${script}`), /^set -eu$/m, `${script}: set -eu`);
    for (const shell of shells) execFileSync(shell, ["-n", file]);
  }
  for (const script of ["deploy.sh", "install.sh", "ops.sh"]) {
    assert.ok(statSync(path.join(deployDir, script)).mode & 0o100, `${script} is executable`);
  }
});

/**
 * A scratch directory with fakes first on PATH, and none of the operator's AQD_VM_* variables: gcloud records its
 * arguments as one line (then runs `gcloudBody`), ssh and scp one argument per line with each call ended by "<end>",
 * gcloud and ssh append what they are sent on stdin (unless it is a terminal) to `sent`, the copies (scp, gcloud compute scp) put the files they
 * are given in vm-tmp, and curl answers. HOME holds the key gcloud generates.
 */
class Fakes {
  readonly dir = mkdtempSync(path.join(tmpdir(), "aqd-ops-"));
  readonly home = path.join(this.dir, "home");
  readonly key = path.join(this.home, ".ssh/google_compute_engine");

  constructor(gcloudBody = "") {
    const d = this.dir;
    mkdirSync(path.join(this.home, ".ssh"), { recursive: true });
    writeFileSync(this.key, "a stand-in for the key gcloud generated\n", { mode: 0o600 });
    mkdirSync(path.join(d, "vm-tmp"));
    // The files a copy is given, not the key after -i.
    const copy = `skip=""; for a; do if [ -n "$skip" ]; then skip=""; continue; fi; case $a in -i | -o) skip=1; continue ;; esac; [ ! -f "$a" ] || cp "$a" "${d}/vm-tmp/"; done`;
    const record = (name: string) => `for a; do printf '%s\\n' "$a"; done >> "${d}/${name}"; echo '<end>' >> "${d}/${name}"`;
    this.fake("gcloud", `printf '%s\\n' "$*" >> "${d}/argv"\n[ "$2" != scp ] || { ${copy}; }\n[ -t 0 ] || cat >> "${d}/sent"\n${gcloudBody}`);
    this.fake("ssh", `${record("ssh-argv")}\n[ -t 0 ] || cat >> "${d}/sent"`);
    this.fake("scp", `${record("scp-argv")}\n${copy}`);
    this.fake("curl", `echo '{"ok":true}'`);
  }

  private fake(name: string, body: string) {
    mkdirSync(path.join(this.dir, "bin"), { recursive: true });
    writeFileSync(path.join(this.dir, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }

  run(script: string, args: string[], { stdin = "", env = {}, cwd }: { stdin?: string; env?: Record<string, string>; cwd?: string } = {}) {
    const childEnv: Record<string, string | undefined> = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AQD_VM_") && name !== "AQD_DEPLOY_PUBLIC_URL")),
      HOME: this.home,
      PATH: `${path.join(this.dir, "bin")}:${process.env.PATH ?? ""}`,
      ...env,
    };
    const result = spawnSync("sh", [script, ...args], {
      input: stdin,
      env: childEnv as NodeJS.ProcessEnv,
      encoding: "utf8",
      cwd,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  file(name: string): string {
    return existsSync(path.join(this.dir, name)) ? readFileSync(path.join(this.dir, name), "utf8") : "";
  }

  /** Each call of a fake that records one argument per line. */
  calls(name: "ssh-argv" | "scp-argv"): string[][] {
    return this.file(name)
      .split("<end>\n")
      .slice(0, -1)
      .map((call) => (call === "" ? [] : call.replace(/\n$/, "").split("\n")));
  }

  /** The options every direct ssh and scp call starts with. */
  directOptions(key = this.key): string[] {
    const known = path.join(this.home, ".ssh/google_compute_known_hosts");
    return ["-i", key, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "StrictHostKeyChecking=accept-new", "-o", `UserKnownHostsFile=${known}`];
  }

  cleanup() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** Runs ops.sh against the fakes, and returns what each was given. */
function runOps(args: string[], stdin = "", env: Record<string, string> = {}, gcloudBody = "") {
  const fakes = new Fakes(gcloudBody);
  try {
    const result = fakes.run(path.join(deployDir, "ops.sh"), args, { stdin, env });
    return { ...result, argv: fakes.file("argv"), sent: fakes.file("sent"), ssh: fakes.calls("ssh-argv"), scp: fakes.calls("scp-argv"), options: fakes.directOptions(), home: fakes.home };
  } finally {
    fakes.cleanup();
  }
}

/** What the VM's shell would hand `main`: the line(s) ops.sh appended after remote-ops.sh, run against a recording main. */
function mainCall(sent: string): string {
  const remote = read("deploy/vm/remote-ops.sh");
  assert.ok(sent.startsWith(remote), "ops.sh sends remote-ops.sh first");
  const appended = sent.slice(remote.length);
  const recorder = `main() { for a; do printf '[%s]\\n' "$a"; done; if [ "$1" = set-env ]; then IFS= read -r v; printf 'value=[%s]\\n' "$v"; fi; }\n`;
  // In a scratch directory: if the quoting ever broke, an argument like $(touch x) would run there and nowhere else.
  const cwd = mkdtempSync(path.join(tmpdir(), "aqd-ops-main-"));
  try {
    const output = execFileSync("sh", ["-c", recorder + appended], { encoding: "utf8", cwd });
    assert.deepEqual(readdirSync(cwd), [], "an argument ran as a command on the VM's shell");
    return output;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("ops.sh quotes every argument for the VM's shell exactly once", () => {
  const { argv, sent, status } = runOps(["ops", "trace", "it's $(touch x) `id` \"q\""]);
  assert.equal(status, 0);
  assert.match(argv, /^compute ssh aqd-teach-agent --zone=asia-south1-a --project=suomotu --quiet --command=sudo sh -s$/m);
  assert.equal(mainCall(sent), "[ops]\n[trace]\n[it's $(touch x) `id` \"q\"]\n");
  const logs = runOps(["logs", "worker", "--since", "2h", "--trace", "tr-1", "-f"]);
  assert.equal(mainCall(logs.sent), "[logs]\n[worker]\n[2h]\n[tr-1]\n[1]\n[cat]\n[]\n[]\n");
});

test("ops.sh logs hands --level and --json to the VM-side reader, and refuses them where that reader does not run", () => {
  // The live runbook's call ("Follow one message" in DEPLOY.md), with a level and JSON out.
  const traced = runOps(["logs", "all", "--since", "10m", "--trace", "00ebf618", "--level", "warn", "--json"]);
  assert.equal(traced.status, 0, traced.stderr);
  assert.equal(mainCall(traced.sent), "[logs]\n[all]\n[10m]\n[00ebf618]\n[]\n[cat]\n[warn]\n[1]\n");
  assert.equal(mainCall(runOps(["logs", "worker", "--level=error", "-f"]).sent), "[logs]\n[worker]\n[30m]\n[]\n[1]\n[cat]\n[error]\n[]\n");
  assert.equal(mainCall(runOps(["logs", "--json"]).sent), "[logs]\n[all]\n[30m]\n[]\n[]\n[cat]\n[]\n[1]\n");
  assert.equal(mainCall(runOps(["logs", "app", "--level", "warning"]).sent), "[logs]\n[app]\n[30m]\n[]\n[]\n[cat]\n[warning]\n[]\n");
  const refused: [string[], RegExp][] = [
    [["logs", "--level", "loud"], /--level is debug, info, warn or error/],
    [["logs", "--level", "warn;id"], /--level is debug, info, warn or error/],
    [["logs", "--json", "--short"], /leave out --short and --raw/],
    [["logs", "--raw", "--level", "info"], /leave out --short and --raw/],
    [["logs", "--level"], /ops\.sh logs/],
  ];
  for (const [args, message] of refused) {
    const run = runOps(args);
    assert.equal(run.status, 2, args.join(" "));
    assert.match(run.stderr, message, args.join(" "));
    assert.equal(run.argv, "", `${args.join(" ")}: nothing reaches the VM`);
    assert.equal(run.sent, "");
  }
});

test("ops.sh logs --level: refused for the tunnel, and for any other unit a note on stderr names the lines it leaves out", () => {
  // The reader keeps only JSON records once a level is set: cloudflared's lines, Node's own warnings and a crash's stack
  // trace go, and with --json alone they stay, as {"raw": ...}. This is why ops.sh refuses and notes below.
  const lines = [
    "2026-12-06T10:00:00Z ERR Unable to establish connection with Cloudflare edge",
    "(node:812) [DEP0040] DeprecationWarning: The punycode module is deprecated.",
    "TypeError: Cannot read properties of undefined (reading 'id')",
    JSON.stringify({ ts: "2026-12-06T10:05:08.150Z", severity: "WARNING", level: "warn", service: "worker", event: "job.failed" }),
  ];
  assert.deepEqual(lines.map((line) => renderLogLine(line, { level: "warn" }) !== null), [false, false, false, true]);
  assert.deepEqual(lines.map((line) => renderLogLine(line, {}, { json: true }) !== null), [true, true, true, true]);

  for (const unit of ["tunnel", "aqd-teach-tunnel"]) {
    for (const args of [["logs", unit, "--level", "warn"], ["logs", unit, "--level=error", "--json"]]) {
      const run = runOps(args);
      assert.equal(run.status, 2, args.join(" "));
      assert.match(run.stderr, /--level keeps only the structured log lines, and the tunnel \(cloudflared\) writes none; read its lines with: ops\.sh logs tunnel/, args.join(" "));
      assert.equal(run.argv, "", `${args.join(" ")}: nothing reaches the VM`);
      assert.equal(run.sent, "");
    }
  }
  // Without a level the tunnel reads as before, plain or as JSON, and nothing is noted.
  for (const [args, call] of [
    [["logs", "tunnel"], "[logs]\n[tunnel]\n[30m]\n[]\n[]\n[cat]\n[]\n[]\n"],
    [["logs", "tunnel", "--json"], "[logs]\n[tunnel]\n[30m]\n[]\n[]\n[cat]\n[]\n[1]\n"],
  ] as const) {
    const run = runOps([...args]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(mainCall(run.sent), call);
    assert.doesNotMatch(run.stderr, /NOTE/);
  }

  const all = runOps(["logs", "--level", "warn", "--since", "2h"]);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stderr, /^NOTE: --level shows only the structured log lines; the tunnel's lines, Node's own warnings and crash stack traces are left out \(ops\.sh logs all without --level, or with --raw, shows them\)$/m);
  assert.equal(mainCall(all.sent), "[logs]\n[all]\n[2h]\n[]\n[]\n[cat]\n[warn]\n[]\n");
  const worker = runOps(["logs", "worker", "--level", "error"]);
  assert.equal(worker.status, 0, worker.stderr);
  assert.match(worker.stderr, /^NOTE: --level shows only the structured log lines; Node's own warnings and crash stack traces are left out \(ops\.sh logs worker without --level, or with --raw, shows them\)$/m);
  assert.doesNotMatch(worker.stderr, /tunnel/);
  assert.equal(mainCall(worker.sent), "[logs]\n[worker]\n[30m]\n[]\n[]\n[cat]\n[error]\n[]\n");
  for (const args of [["logs"], ["logs", "--json"], ["logs", "all", "--trace", "00ebf618"]]) assert.doesNotMatch(runOps(args).stderr, /NOTE/, args.join(" "));
});

test("ops.sh set-env sends the value on stdin only, never in an argument", () => {
  const secret = "s3cret-Value_with+all/allowed=chars:@%,?&!*~.";
  const { argv, sent, status } = runOps(["set-env", "AQD_EMAIL_SEND_SECRET"], `${secret}\n`);
  assert.equal(status, 0);
  assert.ok(!argv.includes(secret), "the value is not in gcloud's arguments");
  assert.equal(mainCall(sent), `[set-env]\n[AQD_EMAIL_SEND_SECRET]\nvalue=[${secret}]\n`);
  for (const bad of ["has space", "quote'd", 'dq"x', "dollar$x", "hash#x", "back\\slash"]) {
    const refused = runOps(["set-env", "SOME_NAME"], `${bad}\n`);
    assert.equal(refused.status, 2, bad);
    assert.equal(refused.argv, "", `${bad}: nothing is sent`);
    assert.ok(!refused.stderr.includes(bad), `${bad}: the value is not echoed`);
  }
  assert.equal(runOps(["set-env", "lower; rm -rf /"], "x\n").status, 2);
});

// --- the direct-SSH transport and the reauthentication hint (O2) ----------------------------------------------------

/** A documentation address (TEST-NET-1): the fakes never connect anywhere. */
const SSH_HOST = "deploy@192.0.2.10";
const DIRECT = { AQD_VM_SSH_HOST: SSH_HOST };
const REAUTH_FAILURE = `echo 'ERROR: (gcloud.compute.ssh) There was a problem refreshing your current auth tokens: Reauthentication failed. cannot prompt during non-interactive execution.' >&2
exit 1`;

test("ops.sh with AQD_VM_SSH_HOST goes by plain ssh with gcloud's key and never calls gcloud; the VM gets the same (O2)", () => {
  // The script on stdin for `sudo sh -s`, exactly as gcloud carries it.
  const viaGcloud = runOps(["ops", "trace", "it's $(touch x) `id`"]);
  const direct = runOps(["ops", "trace", "it's $(touch x) `id`"], "", DIRECT);
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.argv, "", "gcloud is not called");
  assert.deepEqual(direct.ssh, [[...direct.options, "--", SSH_HOST, "sudo sh -s"]]);
  assert.ok(direct.options.includes(`UserKnownHostsFile=${direct.home}/.ssh/google_compute_known_hosts`));
  assert.equal(direct.sent, viaGcloud.sent);
  assert.equal(mainCall(direct.sent), "[ops]\n[trace]\n[it's $(touch x) `id`]\n");

  // set-env: the value travels in the script on stdin, and is in no argument of ssh.
  const secret = "s3cret-Value_with+all/allowed=chars:@%,?&!*~.";
  const setEnv = runOps(["set-env", "AQD_EMAIL_SEND_SECRET"], `${secret}\n`, DIRECT);
  assert.equal(setEnv.status, 0, setEnv.stderr);
  assert.deepEqual(setEnv.ssh, [[...setEnv.options, "--", SSH_HOST, "sudo sh -s"]]);
  assert.ok(!setEnv.ssh.flat().some((arg) => arg.includes(secret)), "the value is not in ssh's arguments");
  assert.equal(mainCall(setEnv.sent), `[set-env]\n[AQD_EMAIL_SEND_SECRET]\nvalue=[${secret}]\n`);

  // psql on a terminal: -t, and the same fixed command line gcloud is given.
  const psql = runOps(["psql"], "", DIRECT);
  const command = "cd / && sudo -u aqd-teach psql -X -h /var/run/postgresql -d aqd_platform";
  assert.deepEqual(psql.ssh, [[...psql.options, "-t", "--", SSH_HOST, command]]);
  assert.equal(runOps(["psql"]).argv, `compute ssh aqd-teach-agent --zone=asia-south1-a --project=suomotu --quiet --command=${command} -- -t\n`);

  // A shell, or a command after the host.
  const shell = runOps(["ssh"], "", DIRECT);
  assert.deepEqual(shell.ssh, [[...shell.options, "--", SSH_HOST]]);
  const uptime = runOps(["ssh", "uptime"], "", DIRECT);
  assert.deepEqual(uptime.ssh, [[...uptime.options, "--", SSH_HOST, "uptime"]]);
  for (const run of [direct, setEnv, psql, shell, uptime]) assert.equal(run.argv, "", "gcloud is never called");
});

test("ops.sh: AQD_VM_SSH_KEY names another key; a missing key or a host that is not user@host stops before any connection (O2)", () => {
  const fakes = new Fakes();
  try {
    const other = path.join(fakes.dir, "other-key");
    writeFileSync(other, "another key\n", { mode: 0o600 });
    const run = fakes.run(path.join(deployDir, "ops.sh"), ["status"], { env: { ...DIRECT, AQD_VM_SSH_KEY: other } });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(fakes.calls("ssh-argv"), [[...fakes.directOptions(other), "--", SSH_HOST, "sudo sh -s"]]);
  } finally {
    fakes.cleanup();
  }
  const missing = runOps(["status"], "", { ...DIRECT, AQD_VM_SSH_KEY: "/nonexistent/aqd-test-key" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /no readable SSH key at \/nonexistent\/aqd-test-key \(set AQD_VM_SSH_KEY/);
  const refused = ["-oProxyCommand=touch x", "deploy@host name", "deploy@host;id"].map((host) => {
    const run = runOps(["status"], "", { AQD_VM_SSH_HOST: host });
    assert.equal(run.status, 2, host);
    assert.match(run.stderr, /AQD_VM_SSH_HOST is user@host/, host);
    return run;
  });
  for (const run of [missing, ...refused]) {
    assert.deepEqual(run.ssh, [], "no ssh");
    assert.equal(run.argv, "", "no gcloud either");
    assert.equal(run.sent, "");
  }
});

test("ops.sh: a gcloud reauthentication failure ends with one hint naming AQD_VM_SSH_HOST; anything else passes through as it was (O2)", () => {
  const failed = runOps(["status"], "", {}, REAUTH_FAILURE);
  assert.equal(failed.status, 1, "gcloud's exit status");
  assert.match(failed.stderr, /^ERROR: \(gcloud\.compute\.ssh\) [^\n]*Reauthentication failed\. cannot prompt during non-interactive execution\.\n/, "gcloud's own error shows first");
  assert.equal(failed.stderr.match(/AQD_VM_SSH_HOST=/g)?.length, 1, `one hint: ${failed.stderr}`);
  assert.match(failed.stderr, /set AQD_VM_SSH_HOST=<user>@<the VM's external IP>/);
  assert.match(failed.stderr, /"Reaching the VM" in docs\/platform\/DEPLOY\.md/);
  assert.equal(failed.stdout, "");
  // The same on a set-env (the value still only on stdin), and for an interactive psql.
  const setEnv = runOps(["set-env", "SOME_NAME"], "value1\n", {}, REAUTH_FAILURE);
  assert.equal(setEnv.status, 1);
  assert.equal(setEnv.stderr.match(/AQD_VM_SSH_HOST=/g)?.length, 1);
  assert.equal(runOps(["psql"], "", {}, REAUTH_FAILURE).stderr.match(/AQD_VM_SSH_HOST=/g)?.length, 1);

  // Other failures keep gcloud's (or the VM's) exit status and output, with no hint.
  const timedOut = runOps(["status"], "", {}, "echo 'ssh: connect to host 192.0.2.10 port 22: Operation timed out' >&2\nexit 255");
  assert.equal(timedOut.status, 255);
  assert.equal(timedOut.stderr, "ssh: connect to host 192.0.2.10 port 22: Operation timed out\n");
  const remoteFailed = runOps(["restart", "worker"], "", {}, "echo 'aqd-platform-worker.service is not installed' >&2\nexit 2");
  assert.equal(remoteFailed.status, 2);
  assert.equal(remoteFailed.stderr, "aqd-platform-worker.service is not installed\n");
  // And a success is untouched: stdout to stdout, stderr to stderr.
  const ok = runOps(["status"], "", {}, "echo 'release 1a2b3c4'\necho 'NOTE: on stderr' >&2\nexit 0");
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, "release 1a2b3c4\n");
  assert.equal(ok.stderr, "NOTE: on stderr\n");
});

const TEST_GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "deploy-test", GIT_AUTHOR_EMAIL: "deploy-test", GIT_COMMITTER_NAME: "deploy-test", GIT_COMMITTER_EMAIL: "deploy-test" };

const hasPty = spawnSync("python3", ["-c", "import pty"]).status === 0;

test("ops.sh psql on a terminal leaves gcloud the terminal on stdin and stderr, so it can ask for the reauthentication itself (O2)", { skip: !hasPty && "python3 with pty not available" }, () => {
  // gcloud reports what it was given; the output of a run under a pseudo-terminal, then its exit code.
  const fakes = new Fakes(`[ -t 0 ] && echo stdin=tty || echo stdin=other\n[ -t 2 ] && echo stderr=tty || echo stderr=other`);
  try {
    const driver = String.raw`
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh"] + sys.argv[1:])
out = b""
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
_, status = os.waitpid(pid, 0)
sys.stdout.write(out.decode("utf8", "replace").replace("\r\n", "\n") + "code=%d\n" % os.waitstatus_to_exitcode(status))
`;
    writeFileSync(path.join(fakes.dir, "terminal.py"), driver);
    const result = spawnSync("python3", ["-I", path.join(fakes.dir, "terminal.py"), path.join(deployDir, "ops.sh"), "psql"], {
      env: { ...(Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("AQD_VM_"))) as NodeJS.ProcessEnv), HOME: fakes.home, PATH: `${path.join(fakes.dir, "bin")}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    });
    assert.match(result.stdout, /^stdin=tty\nstderr=tty\ncode=0\n$/, result.stdout + result.stderr);
    assert.match(fakes.file("argv"), /--command=cd \/ && sudo -u aqd-teach psql [^\n]* -- -t\n$/);
  } finally {
    fakes.cleanup();
  }
});

/** A checkout with an origin whose main holds deploy/vm, as deploy.sh expects; returns it and main's commit. */
function deployCheckout(dir: string): { checkout: string; commit: string } {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...TEST_GIT_ENV } }).trim();
  const origin = path.join(dir, "origin.git");
  const checkout = path.join(dir, "checkout");
  mkdirSync(path.join(checkout, "deploy/vm"), { recursive: true });
  git(dir, "init", "-q", "--bare", origin);
  git(checkout, "init", "-q");
  for (const file of ["deploy.sh", "vm-ssh.sh", "install.sh"]) copyFileSync(path.join(deployDir, file), path.join(checkout, "deploy/vm", file));
  writeFileSync(path.join(checkout, "package.json"), "{}\n");
  git(checkout, "add", "-A");
  git(checkout, "commit", "-q", "-m", "a release");
  git(checkout, "remote", "add", "origin", origin);
  git(checkout, "push", "-q", "origin", "HEAD:refs/heads/main");
  return { checkout, commit: git(checkout, "rev-parse", "HEAD") };
}

/** Runs a checkout's deploy.sh against the fakes. */
function runDeploy(fakes: Fakes, env: Record<string, string> = {}) {
  const { checkout, commit } = deployCheckout(fakes.dir);
  const run = fakes.run(path.join(checkout, "deploy/vm/deploy.sh"), [], { cwd: checkout, env: { ...TEST_GIT_ENV, AQD_DEPLOY_PUBLIC_URL: "https://public.example.test", ...env } });
  return { ...run, checkout, commit };
}

test("deploy.sh copies the release and runs the install through gcloud, or with AQD_VM_SSH_HOST through scp and ssh, the same way (O2)", () => {
  for (const env of [{}, DIRECT]) {
    const fakes = new Fakes();
    try {
      const run = runDeploy(fakes, env);
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.match(run.stdout, /^deployed [0-9a-f]+ \(a release\)$/m);
      // What reaches the VM's /tmp: the commit's archive and its own install.sh.
      const shipped = readdirSync(path.join(fakes.dir, "vm-tmp")).sort();
      assert.deepEqual(shipped, ["aqd-teach-agent-" + run.commit + ".tgz", "aqd-teach-install.sh"]);
      assert.equal(readFileSync(path.join(fakes.dir, "vm-tmp/aqd-teach-install.sh"), "utf8"), read("deploy/vm/install.sh"));
      const install = `sudo sh /tmp/aqd-teach-install.sh ${run.commit}`;
      if ("AQD_VM_SSH_HOST" in env) {
        assert.equal(fakes.file("argv"), "", "gcloud is not called");
        const [copy] = fakes.calls("scp-argv");
        assert.equal(fakes.calls("scp-argv").length, 1);
        assert.deepEqual(copy!.slice(0, -3), [...fakes.directOptions(), "--"]);
        assert.match(copy!.at(-3)!, new RegExp(`/aqd-teach-agent-${run.commit}\\.tgz$`));
        assert.match(copy!.at(-2)!, /\/aqd-teach-install\.sh$/);
        assert.equal(copy!.at(-1), `${SSH_HOST}:/tmp/`);
        assert.deepEqual(fakes.calls("ssh-argv"), [[...fakes.directOptions(), "--", SSH_HOST, install]]);
        assert.match(run.stdout, new RegExp(`to aqd-teach-agent \\(direct SSH to ${SSH_HOST}\\)`));
      } else {
        assert.deepEqual(fakes.calls("ssh-argv"), []);
        assert.deepEqual(fakes.calls("scp-argv"), []);
        const [copy, ssh, ...rest] = fakes.file("argv").trim().split("\n");
        assert.deepEqual(rest, []);
        assert.match(copy!, new RegExp(`^compute scp \\S+/aqd-teach-agent-${run.commit}\\.tgz \\S+/aqd-teach-install\\.sh aqd-teach-agent:/tmp/ --zone=asia-south1-a --project=suomotu --quiet$`));
        assert.equal(ssh, `compute ssh aqd-teach-agent --zone=asia-south1-a --project=suomotu --quiet --command=${install}`);
      }
    } finally {
      fakes.cleanup();
    }
  }
});

test("deploy.sh: a gcloud reauthentication failure stops it at the copy with one hint naming AQD_VM_SSH_HOST (O2)", () => {
  const fakes = new Fakes(REAUTH_FAILURE);
  try {
    const run = runDeploy(fakes);
    assert.equal(run.status, 1);
    assert.equal(run.stderr.match(/AQD_VM_SSH_HOST=/g)?.length, 1, run.stderr);
    assert.equal(fakes.file("argv").trim().split("\n").length, 1, "nothing after the failed copy");
    assert.match(fakes.file("argv"), /^compute scp /);
    assert.doesNotMatch(run.stdout, /^deployed /m);
  } finally {
    fakes.cleanup();
  }
});

// --- env.example ------------------------------------------------------------------------------------------------------

/** Names the code reads but the env file must not set, with the reason. */
const NOT_IN_ENV_FILE: Record<string, string> = {
  NODE_ENV: "set by the systemd units (Environment=NODE_ENV=production); the env file would override it",
};

/** Names in env.example that no scanned source reads yet, with the reason. */
const READ_ELSEWHERE: Record<string, string> = {
  AQD_OPS_TOKEN: "read by the operations branch (GET /api/ops/*, npm run platform:ops)",
  AQD_LOG_LEVEL: "read by the operations branch (structured logs)",
  AQD_LOG_FORMAT: "read by the operations branch (structured logs)",
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const relative = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "fixtures") out.push(...sourceFiles(relative));
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(relative);
    }
  }
  return out;
}

function namesReadByCode(): Map<string, string> {
  const patterns = [
    /process\.env\.([A-Z_][A-Z0-9_]*)\b/g,
    /process\.env\[\s*["'`]([A-Z_][A-Z0-9_]*)["'`]\s*\]/g,
    // Scripts that take `env = process.env` as a parameter.
    /\benv\.([A-Z_][A-Z0-9_]*)\b/g,
    /\benv\[\s*["'`]([A-Z_][A-Z0-9_]*)["'`]\s*\]/g,
  ];
  // lib/platform/config.ts reads through helpers that take the name: optional("X"), required("X"), and so on.
  const configHelpers = /\b(?:optional|required|hmacSecret|keyId|phoneList)\(\s*"([A-Z_][A-Z0-9_]*)"\s*\)/g;
  const found = new Map<string, string>();
  for (const file of ["lib", "app", "scripts", "agents"].flatMap(sourceFiles)) {
    const text = read(file);
    for (const pattern of [...patterns, ...(file === path.join("lib", "platform", "config.ts") ? [configHelpers] : [])]) {
      for (const match of text.matchAll(pattern)) if (!found.has(match[1]!)) found.set(match[1]!, file);
    }
  }
  return found;
}

function envExampleNames(): string[] {
  const names: string[] = [];
  for (const line of read("deploy/vm/env.example").split("\n")) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    const match = /^([A-Z_][A-Z0-9_]*)=$/.exec(line);
    assert.ok(match, `env.example lines are NAME= with no value: ${line}`);
    names.push(match[1]!);
  }
  return names;
}

test("env.example lists every variable the code reads through process.env, without values", () => {
  const listed = envExampleNames();
  assert.equal(new Set(listed).size, listed.length, "no name twice");
  const read = namesReadByCode();
  assert.ok(read.size > 30, `the scan found only ${read.size} names (the scan is broken)`);
  for (const [name, file] of read) {
    if (name in NOT_IN_ENV_FILE) continue;
    assert.ok(listed.includes(name), `${name} (read in ${file}) is missing from deploy/vm/env.example`);
  }
  for (const name of listed) {
    assert.ok(read.has(name) || name in READ_ELSEWHERE, `${name} is in env.example but nothing reads it`);
    assert.ok(!(name in NOT_IN_ENV_FILE), `${name} must not be in the env file: ${NOT_IN_ENV_FILE[name]}`);
  }
  for (const name of ["AQD_OPS_TOKEN", "AQD_LOG_LEVEL", "AQD_LOG_FORMAT", "TUNNEL_TOKEN"]) {
    assert.equal(listed.includes(name), name !== "TUNNEL_TOKEN", name);
  }
});

test("the names install.sh requires and reserves agree with env.example and the ops helper", () => {
  const listed = envExampleNames();
  const list = (script: string, name: string) => {
    const match = new RegExp(`^${name}="([^"]+)"$`, "m").exec(read(`deploy/vm/${script}`));
    assert.ok(match, `${script}: ${name}`);
    return match[1]!.split(" ");
  };
  const required = list("install.sh", "REQUIRED_KEYS");
  assert.deepEqual(list("remote-ops.sh", "REQUIRED_KEYS"), required);
  for (const name of [...required, ...list("install.sh", "WORKER_KEYS"), ...list("install.sh", "SEND_KEYS")]) {
    assert.ok(listed.includes(name), `${name} is required but not in env.example`);
  }
  for (const name of list("install.sh", "RESERVED_KEYS")) assert.ok(!listed.includes(name), `${name} is reserved for the units`);
  // The database default install.sh writes is the socket form the services use with peer authentication.
  assert.match(read("deploy/vm/install.sh"), /^DATABASE_URL="postgresql:\/\/\$APP_USER@\/\$DATABASE\?host=\/var\/run\/postgresql"$/m);
});

test("the ops skill and the deploy guide name no phone number, address or token", () => {
  for (const file of [".claude/skills/aqd-platform-ops/SKILL.md", "docs/platform/DEPLOY.md", "deploy/vm/env.example"]) {
    const text = read(file);
    assert.doesNotMatch(text, /\+\d{8,15}\b/, `${file}: a phone number`);
    // A domain ending in letters: database URLs such as postgres:aqd@127.0.0.1 are not addresses.
    assert.doesNotMatch(text, /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[A-Za-z]{2,}\b/, `${file}: an email address`);
    assert.doesNotMatch(text, /\b(sk-ant-|sk-|ste-|ck_)[A-Za-z0-9_-]{8,}/, `${file}: an API key`);
    assert.doesNotMatch(text, /TUNNEL_TOKEN=[A-Za-z0-9+/=_-]{20,}/, `${file}: a tunnel token`);
    // The VM's address goes in AQD_VM_SSH_HOST from the operator's memory; only loopback is written down.
    for (const [ip] of text.matchAll(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g)) assert.equal(ip, "127.0.0.1", `${file}: an IP address`);
  }
  const skill = read(".claude/skills/aqd-platform-ops/SKILL.md");
  assert.match(skill, /^---\nname: aqd-platform-ops\ndescription: .+\n---\n/);
  // "Follow one message": where the trace id comes from, then its log lines and its rows.
  for (const file of [".claude/skills/aqd-platform-ops/SKILL.md", "docs/platform/DEPLOY.md"]) {
    const section = /^### Follow one message\n([\s\S]*?)(?=^##)/m.exec(read(file))?.[1];
    assert.ok(section, `${file}: a "Follow one message" section`);
    for (const step of ["x-aqd-trace-id", "trace_id", "ops.sh ops agent", "ops.sh logs all --since 10m --trace", "ops.sh ops trace <id>", "AQD_VM_SSH_HOST=<user>@<the VM's external IP>"]) {
      assert.ok(section.includes(step), `${file}: "Follow one message" names ${step}`);
    }
  }
});

test("the ops skill and the deploy guide say --level reads only the structured lines, and where the others are", () => {
  for (const file of [".claude/skills/aqd-platform-ops/SKILL.md", "docs/platform/DEPLOY.md", "docs/platform/PILOT_RUNBOOK.md"]) {
    // It drops the tunnel's lines, Node's warnings and stack traces (ops.sh logs --level test), so it is not all that went wrong.
    assert.doesNotMatch(read(file), /warnings and errors only|only what went wrong/, `${file}: --level shows every warning and error`);
  }
  for (const file of [".claude/skills/aqd-platform-ops/SKILL.md", "docs/platform/DEPLOY.md"]) {
    const text = read(file);
    assert.match(text, /`--level`[^\n]*drops every other line[^\n]*the tunnel's[^\n]*Node's own warnings[^\n]*stack trace[^\n]*plain `ops\.sh logs <unit>`/, `${file}: what --level leaves out, and where it is`);
    assert.match(text, /`ops\.sh` refuses `--level` for the tunnel/, `${file}: the tunnel refusal`);
    assert.match(text, /`--json` alone keeps every line/, `${file}: --json drops nothing`);
  }
});
