// The VM deploy (deploy/vm, docs/platform/DEPLOY.md): what the unit files, scripts and env example must keep true. These
// read the files as text and run the scripts only against fakes; nothing here reaches the VM.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultStopDeadlineMs } from "../lib/platform/worker";

const root = path.resolve(import.meta.dirname, "..");
const deployDir = path.join(root, "deploy/vm");
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8");

const UNIT_FILES = ["aqd-teach-agent.service", "aqd-platform-worker.service", "aqd-teach-whatsapp.service", "aqd-teach-tunnel.service"];
const APP_UNITS = UNIT_FILES.filter((name) => name !== "aqd-teach-tunnel.service");
const SCRIPTS = ["deploy.sh", "install.sh", "ops.sh", "remote-ops.sh"];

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
      for (const guarded of protectedPaths) {
        assert.ok(!line.includes(guarded), `${script}: a destructive command touches ${guarded}: ${line}`);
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
  const scp = lines.filter((line) => line.includes("gcloud compute scp"));
  assert.equal(scp.length, 1);
  assert.match(scp[0]!, /^gcloud compute scp "\$tmp\/\$RELEASE" "\$tmp\/aqd-teach-install\.sh" "\$VM:\/tmp\/"/);
  // The archive is the commit itself, without a pathspec that could pull in anything else.
  assert.ok(lines.includes('git archive --format=tar.gz -o "$tmp/$RELEASE" "$COMMIT"'));
  assert.match(read("deploy/vm/deploy.sh"), /--command="sudo sh \/tmp\/aqd-teach-install\.sh \$COMMIT"/);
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

/** Runs ops.sh with a fake gcloud that records its arguments and the script it is sent, and returns both. */
function runOps(args: string[], stdin = ""): { argv: string; sent: string; status: number | null; stderr: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "aqd-ops-"));
  try {
    const fake = path.join(dir, "gcloud");
    writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir}/argv"\ncat > "${dir}/sent"\n`);
    chmodSync(fake, 0o755);
    const result = spawnSync("sh", [path.join(deployDir, "ops.sh"), ...args], {
      input: stdin,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    });
    const fileOr = (name: string) => {
      try {
        return readFileSync(path.join(dir, name), "utf8");
      } catch {
        return "";
      }
    };
    return { argv: fileOr("argv"), sent: fileOr("sent"), status: result.status, stderr: result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
  assert.equal(mainCall(logs.sent), "[logs]\n[worker]\n[2h]\n[tr-1]\n[1]\n[cat]\n");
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
  }
  const skill = read(".claude/skills/aqd-platform-ops/SKILL.md");
  assert.match(skill, /^---\nname: aqd-platform-ops\ndescription: .+\n---\n/);
});
