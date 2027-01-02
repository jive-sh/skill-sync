import { expect, test } from "bun:test";
import { Option } from "effect";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { name } from "../../../package.json";
import { formatStartFailure, startCommandFor } from "./impl";

/**
 * `startDaemon` against a fake service manager: a `systemctl` or `launchctl` script, alone on PATH, that keeps the
 * unit's state in a file and writes `stop` or `start` to `events` whenever the real one would stop or start the daemon
 * for the command it is given. A separate process, because the daemon registry is found from the home directory.
 */

const FAKE_MANAGERS = {
  // `start` on an active unit completes having done nothing (systemd(1), CONCEPTS) and on an activating one is "Already
  // on it!" (systemd's service_start); `restart` stops any unit that is not inactive or failed first.
  systemd: {
    command: "systemctl",
    script: [
      `#!/bin/sh`,
      `read -r state < "$HOME/state"`,
      `case "$1 $2 $state" in`,
      `  "--user show "*) echo "ActiveState=$state"; echo "MainPID=0" ;;`,
      `  "--user start inactive"|"--user start failed"|"--user restart inactive"|"--user restart failed") echo start >> "$HOME/events"; echo active > "$HOME/state" ;;`,
      `  "--user start "*) ;;`,
      `  "--user restart "*) echo stop >> "$HOME/events"; echo start >> "$HOME/events" ;;`,
      `  *) echo "unexpected: systemctl $*" >> "$HOME/events"; exit 1 ;;`,
      `esac`,
      ``,
    ].join("\n"),
  },
  // `kickstart -k` kills a running instance before starting it again; without -k a running one is kept (launchctl(1)).
  launchd: {
    command: "launchctl",
    script: [
      `#!/bin/sh`,
      `read -r state < "$HOME/state"`,
      `case "$1 $2 $state" in`,
      `  "list "*) if [ "$state" = running ]; then echo '{ "PID" = 4242; };'; else echo '{ "LastExitStatus" = 0; };'; fi ;;`,
      `  "kickstart -k running") echo stop >> "$HOME/events"; echo start >> "$HOME/events" ;;`,
      `  "kickstart "*" running") ;;`,
      `  "kickstart "*) echo start >> "$HOME/events"; echo running > "$HOME/state" ;;`,
      `  *) echo "unexpected: launchctl $*" >> "$HOME/events"; exit 1 ;;`,
      `esac`,
      ``,
    ].join("\n"),
  },
};

/** Runs `startDaemon` in a process whose home is `home` and whose PATH holds only `bin`. */
function startDaemonIn(home: string, bin: string): number {
  const run = Bun.spawnSync({
    cmd: [process.execPath, "-e", [
      `import { Effect, pipe } from "effect";`,
      `import { DaemonControl } from ${JSON.stringify(join(import.meta.dir, "interface.ts"))};`,
      `import { DaemonControlLive } from ${JSON.stringify(join(import.meta.dir, "impl.ts"))};`,
      `await Effect.runPromise(pipe(Effect.gen(function* () { yield* (yield* DaemonControl).startDaemon(); }), Effect.provide(DaemonControlLive)));`,
    ].join("\n")],
    cwd: import.meta.dir,
    env: { HOME: home, PATH: bin },
  });
  return run.exitCode;
}

test.skipIf(process.platform === "win32").each([
  { kind: "systemd" as const, state: "inactive", outcome: "started", events: ["start"] },
  // A Type=simple unit is active from the moment its process exists, so this is also a daemon not listening yet.
  { kind: "systemd" as const, state: "active", outcome: "left alone", events: [] },
  { kind: "systemd" as const, state: "activating", outcome: "left alone", events: [] },
  { kind: "launchd" as const, state: "stopped", outcome: "started", events: ["start"] },
  // launchd counts a job running from the moment it spawns it, so this is also a daemon not listening yet.
  { kind: "launchd" as const, state: "running", outcome: "left alone", events: [] },
])("$kind with the unit $state: the daemon is $outcome", ({ kind, state, events }) => {
  const home = mkdtempSync(join(tmpdir(), "skill-sync-start-daemon-"));
  try {
    const bin = join(home, "bin");
    mkdirSync(bin);
    const manager = FAKE_MANAGERS[kind];
    writeFileSync(join(bin, manager.command), manager.script, { mode: 0o755 });
    writeFileSync(join(home, "state"), `${state}\n`);
    writeFileSync(join(home, "events"), "");
    const executable = join(home, "skill-sync-daemon");
    writeFileSync(executable, "");
    const id = "jive-daemon.jive-sh.skill-sync.skill-sync-daemon.0123456789ab";
    mkdirSync(join(home, ".jive", "daemons"), { recursive: true });
    writeFileSync(join(home, ".jive", "daemons", `${id}.json`), JSON.stringify({
      id, name: "skill-sync-daemon", packageName: name, packageDir: home, workingDirectory: home, kind,
      unit: kind === "systemd" ? `${id}.service` : id, logPath: join(home, `${id}.log`), executable,
      registeredAt: "2026-12-31T00:00:00.000Z", searchPath: bin, files: [], unregister: [],
    }));

    const exitCode = startDaemonIn(home, bin);
    const happened = readFileSync(join(home, "events"), "utf-8").split("\n").filter((line) => line !== "");
    expect({ exitCode, events: happened }).toEqual({ exitCode: 0, events: [...events] });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("startCommandFor builds launchd, systemd, and Task Scheduler commands with Option uid fallback", () => {
  expect(startCommandFor({ kind: "launchd", unit: "com.jive.daemon" }, Option.some(501))).toEqual({
    file: "launchctl",
    args: ["kickstart", "gui/501/com.jive.daemon"],
  });
  expect(startCommandFor({ kind: "launchd", unit: "com.jive.daemon" }, Option.none())).toEqual({
    file: "launchctl",
    args: ["kickstart", "gui/0/com.jive.daemon"],
  });
  expect(startCommandFor({ kind: "systemd", unit: "jive.service" }, Option.some(1000))).toEqual({
    file: "systemctl",
    args: ["--user", "start", "jive.service"],
  });
  expect(startCommandFor({ kind: "schtasks", unit: "JiveDaemon" }, Option.none())).toEqual({
    file: "schtasks",
    args: ["/Run", "/TN", "JiveDaemon"],
  });
});

test("formatStartFailure prefers trimmed stderr and falls back to exit status", () => {
  expect(formatStartFailure("jive.service", { status: 1, stderr: "  failed to start  \n" })).toBe("Could not start jive.service: failed to start");
  expect(formatStartFailure("jive.service", { status: 2, stderr: "   \n" })).toBe("Could not start jive.service: exit 2");
  expect(formatStartFailure("jive.service", { status: 3, stderr: Option.getOrNull(Option.none()) })).toBe("Could not start jive.service: exit 3");
  expect(formatStartFailure("jive.service", { status: Option.getOrNull(Option.none()), stderr: Option.getOrUndefined(Option.none()) })).toBe("Could not start jive.service: exit null");
});
