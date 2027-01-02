import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { Array as EffectArray, Option, Schema } from "effect";
import { mapGet, parseJson, recordGet } from "./agent-tool";

const envGet = (name: string): Option.Option<string> => Option.fromUndefinedOr(process.env[name]);

/**
 * Finding and running an agent tool's own CLI.
 *
 * The daemon is started by the service manager (launchd, systemd, the Windows task scheduler), whose
 * PATH is the system's (`/usr/bin:/bin:/usr/sbin:/sbin` under launchd), not the user's shell's. So a CLI
 * is looked for on PATH, then in the folders its installers put it in, then on the PATH the user's own
 * login shell sets up, which covers any installer this list does not name. A CLI an app starts from its
 * own private folder is on none of those; it is found while it runs, and its path is remembered.
 */

/** Where package managers and installers put a user's commands, after PATH. */
function installFolders(home: string): string[] {
  return [
    join(home, ".local", "bin"), // Claude Code's native installer
    join(home, ".bun", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".volta", "bin"),
    join(home, "Library", "pnpm"),
    join(home, ".local", "share", "pnpm"),
    ...nvmFolders(home),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/home/linuxbrew/.linuxbrew/bin",
  ];
}

/** Every Node version nvm installed, newest name last; a global npm install lands in one of them. */
function nvmFolders(home: string): string[] {
  const versions = join(home, ".nvm", "versions", "node");
  try {
    return readdirSync(versions).sort().reverse().map((version) => join(versions, version, "bin"));
  } catch {
    return [];
  }
}

export const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * The first `name` on PATH, then in the install folders, then at the paths in `also` (an app bundle that
 * ships the CLI, an installer's own folder), then on the login shell's PATH. Undefined when none exists.
 */
export function findCommand(input: { readonly name: string; readonly home: string; readonly also?: ReadonlyArray<string> }): string | undefined {
  const file = process.platform === "win32" ? `${input.name}.exe` : input.name;
  const onPath = Option.getOrElse(envGet("PATH"), () => "").split(delimiter).filter((folder) => folder !== "");
  const also = Option.getOrElse(Option.fromUndefinedOr(input.also), (): ReadonlyArray<string> => []);
  const candidates = [...[...onPath, ...installFolders(input.home)].map((folder) => join(folder, file)), ...also];
  const maybeFound = Option.orElse(
    Option.orElse(
      EffectArray.findFirst(candidates, isFile),
      () => EffectArray.findFirst(loginShellFolders().map((folder) => join(folder, file)), isFile),
    ),
    () => runningOrRemembered(input.name, input.home),
  );
  return Option.getOrUndefined(maybeFound);
}

/** The `bin` of a package's manifest: one command named after the package, or each command by name. */
const decodeManifest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({
  bin: Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.String)]),
})));

/**
 * Where skill-sync's dependencies are looked for, in order. First its executable: a compiled skill-sync's code is inside
 * it, in its package's `bin`. Then this source file, which is where the code runs from in a checkout.
 */
const lookingFrom = (): ReadonlyArray<string> => {
  try {
    return [realpathSync(process.execPath), import.meta.path];
  } catch {
    return [import.meta.path];
  }
};

/**
 * `packageName`'s folder as Node finds it from `start`: in the `node_modules` of the folder `start` is in, or of the first
 * folder above it that has it. Looked for here rather than by Bun's resolver, which fetches a package it cannot find from
 * the registry when no `node_modules` is above where it looks from, and resolves from a compiled executable's code as
 * from the working folder.
 */
const packageFolderFrom = (input: { readonly start: string; readonly packageName: string }): Option.Option<string> => {
  for (let folder = dirname(input.start); ; folder = dirname(folder)) {
    const candidate = join(folder, "node_modules", input.packageName);
    if (isFile(join(candidate, "package.json"))) return Option.some(candidate);
    if (dirname(folder) === folder) return Option.none();
  }
};

/** The script `command` runs, as the manifest of the package in `folder` names it, by its real path. */
const scriptIn = (input: { readonly folder: string; readonly packageName: string; readonly command: string }): Option.Option<string> => {
  let text: string;
  try {
    text = readFileSync(join(input.folder, "package.json"), "utf-8");
  } catch {
    return Option.none();
  }
  return Option.flatMap(decodeManifest(text), ({ bin }) => {
    const maybeScript = typeof bin === "string"
      ? (input.command === basename(input.packageName) ? Option.some(bin) : Option.none<string>())
      : recordGet(bin, input.command);
    return Option.flatMap(maybeScript, (script) => {
      try {
        return Option.some(realpathSync(join(input.folder, script)));
      } catch {
        return Option.none();
      }
    });
  });
};

/**
 * The script that `command` runs, as the `bin` of `packageName`, a dependency of skill-sync, names it: from skill-sync's
 * own install, where the package manager put its dependencies, never from the PATH. None when the install lacks it.
 */
export function findDependencyScript(input: { readonly packageName: string; readonly command: string }): Option.Option<string> {
  for (const start of lookingFrom()) {
    const script = Option.flatMap(packageFolderFrom({ start, packageName: input.packageName }), (folder) => scriptIn({ folder, ...input }));
    if (Option.isSome(script)) return script;
  }
  return Option.none();
}

/** Where each CLI was last seen running: `~/.jive/skill-sync-commands.json`, `{ "codex": "/path/to/codex" }`. */
const rememberedPath = (home: string) => join(home, ".jive", "skill-sync-commands.json");

const decodeJsonRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

function readRemembered(home: string): Record<string, string> {
  try {
    const maybeParsed = Option.flatMap(parseJson(readFileSync(rememberedPath(home), "utf-8")), decodeJsonRecord);
    return Option.match(maybeParsed, {
      onNone: () => ({}),
      onSome: (parsed) => Object.fromEntries(
        Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      ),
    });
  } catch {
    return {};
  }
}

/**
 * A running process's executable named `name`, which is then remembered for when none runs; otherwise the
 * remembered one, if it still exists.
 */
function runningOrRemembered(name: string, home: string): Option.Option<string> {
  const remembered = readRemembered(home);
  const maybeRunning = EffectArray.findFirst(runningExecutables(name), isFile);
  if (Option.isSome(maybeRunning)) {
    const running = maybeRunning.value;
    if (!Option.contains(recordGet(remembered, name), running)) {
      try {
        writeFileSync(
          rememberedPath(home),
          `${JSON.stringify({ ...remembered, [name]: running }, Option.getOrNull(Option.none<never>()), 2)}\n`,
        );
      } catch {
        // Not remembered: found again the next time it runs.
      }
    }
    return maybeRunning;
  }
  return Option.filter(recordGet(remembered, name), isFile);
}

/** The executables of running processes named `name`: from `ps` on macOS, `/proc/<pid>/exe` on Linux. */
export function runningExecutables(name: string): string[] {
  if (process.platform === "darwin") {
    const run = spawnSync("/bin/ps", ["-axo", "comm="], { encoding: "utf-8", timeout: 5_000 });
    return Option.getOrElse(Option.fromNullishOr(run.stdout), () => "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("/") && basename(line) === name);
  }
  if (process.platform === "linux") {
    let pids: string[];
    try {
      pids = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
    } catch {
      return [];
    }
    return pids.flatMap((pid) => {
      try {
        const exe = readlinkSync(join("/proc", pid, "exe"));
        return basename(exe) === name ? [exe] : [];
      } catch {
        return [];
      }
    });
  }
  return [];
}

/**
 * The PATH to start `program` with: its own folder first, so a program it starts by name is the one installed beside it
 * (nvm, Volta and Homebrew put `node`, `npm` and `npx` together), then the daemon's PATH, then the folders the user's
 * login shell adds, which the service manager's PATH lacks.
 */
export function pathVariableFor(program: string): string {
  const folders = [dirname(program), ...Option.getOrElse(envGet("PATH"), () => "").split(delimiter), ...loginShellFolders()].filter((folder) => folder !== "");
  return [...new Set(folders)].join(delimiter);
}

/** The login shell's PATH is read once per daemon process: starting the shell takes up to a second. */
let loginShellPathCache: Option.Option<ReadonlyArray<string>> = Option.none();

/**
 * The folders on the PATH the user's login shell sets up (its profile and rc files), as their terminal
 * sees it. Empty on Windows, whose service PATH is already the user's, and when the shell fails.
 */
export function loginShellFolders(): ReadonlyArray<string> {
  if (Option.isSome(loginShellPathCache)) return loginShellPathCache.value;
  const folders: ReadonlyArray<string> = process.platform === "win32" ? [] : readLoginShellPath();
  loginShellPathCache = Option.some(folders);
  return folders;
}

function readLoginShellPath(): string[] {
  const shell = Option.getOrElse(
    Option.orElse(envGet("SHELL"), () => Option.fromNullishOr(userInfo().shell)),
    () => "/bin/sh",
  );
  // `env` prints PATH joined by ":" in every shell (fish keeps it as a list internally).
  const run = spawnSync(shell, ["-l", "-i", "-c", "env"], { encoding: "utf-8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
  const maybeLine = EffectArray.findFirst(
    Option.getOrElse(Option.fromNullishOr(run.stdout), () => "").split("\n"),
    (entry) => entry.startsWith("PATH="),
  );
  return Option.match(maybeLine, {
    onNone: () => [],
    onSome: (line) => line.slice("PATH=".length).split(":").filter((folder) => folder !== ""),
  });
}

export interface CommandResult {
  /** Null when the command was killed or could not start. */
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Why it did not finish: it could not start, or ran past its timeout. */
  readonly failure: string | undefined;
}

/** Runs a command to completion without blocking the daemon, killing it after `timeoutMs`. */
export function runCommand(input: {
  readonly signal?: AbortSignal;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly timeoutMs: number;
}): Promise<CommandResult> {
  return new Promise((resolve) => {
    const maybeSignal = Option.fromUndefinedOr(input.signal);
    const child = spawn(input.command, [...input.args], {
      env: input.env,
      cwd: input.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      ...(Option.isSome(maybeSignal) ? { signal: maybeSignal.value } : {}),
    });
    let stdout = "";
    let stderr = "";
    let maybeFailure: Option.Option<string> = Option.none();
    child.stdout.setEncoding("utf-8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf-8").on("data", (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => {
      maybeFailure = Option.some(`did not finish within ${input.timeoutMs / 1000} s`);
      child.kill("SIGKILL");
    }, input.timeoutMs);
    // A command that cannot start emits `error`, and may or may not emit `close` after it.
    const finish = (maybeStatus: Option.Option<number>) => {
      clearTimeout(timer);
      resolve({ status: Option.getOrNull(maybeStatus), stdout, stderr, failure: Option.getOrUndefined(maybeFailure) });
    };
    child.on("error", (error) => {
      maybeFailure = Option.some(error.message);
      finish(Option.none());
    });
    child.on("close", (status) => finish(Option.fromNullOr(status)));
  });
}

/** One JSON-RPC response: `result` on success, `error` otherwise. */
export const RpcResponse = Schema.Struct({
  id: Schema.Finite,
  result: Schema.optionalKey(Schema.Unknown),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
});
export type RpcResponse = Schema.Schema.Type<typeof RpcResponse>;

/** A message to send: a request when it has an `id`, a notification otherwise. */
export interface RpcMessage {
  readonly id?: number;
  readonly method: string;
  readonly params?: unknown;
}

/**
 * Starts a CLI that speaks JSON-RPC over stdio (`codex app-server`, `grok agent stdio`), sends `messages`, and
 * stops it once every request has an answer. The first request is the handshake: an error answering it ends the
 * conversation, since the server answers nothing after a refused handshake. `name` says which CLI in a failure.
 */
export function askJsonRpc(input: {
  readonly signal?: AbortSignal;
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly messages: ReadonlyArray<RpcMessage>;
}): Promise<
  | { readonly kind: "answered"; readonly answers: ReadonlyMap<number, RpcResponse> }
  | { readonly kind: "failed"; readonly reason: string }
> {
  const { name } = input;
  const requestIds = input.messages.flatMap((message) => Option.toArray(Option.fromUndefinedOr(message.id)));
  const maybeHandshakeId = EffectArray.head(requestIds);
  return new Promise((resolve) => {
    const maybeSignal = Option.fromUndefinedOr(input.signal);
    const child = spawn(input.command, [...input.args], {
      env: input.env,
      cwd: input.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      ...(Option.isSome(maybeSignal) ? { signal: maybeSignal.value } : {}),
    });
    const answers = new Map<number, RpcResponse>();
    let stderr = "";
    let pending = "";
    let settled = false;
    const settle = (outcome: Parameters<typeof resolve>[0]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      resolve(outcome);
    };
    const timer = setTimeout(() => settle({ kind: "failed", reason: `\`${name}\` did not answer within ${input.timeoutMs / 1000} s` }), input.timeoutMs);
    child.on("error", (error) => settle({ kind: "failed", reason: `\`${name}\` could not start: ${error.message}` }));
    child.on("close", (status) => settle({ kind: "failed", reason: `\`${name}\` exited (${status}) before answering: ${stderr.trim().slice(0, 160)}` }));
    child.stderr.setEncoding("utf-8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
    child.stdout.setEncoding("utf-8").on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = Option.getOrElse(Option.fromUndefinedOr(lines.pop()), () => "");
      for (const line of lines) {
        // Notifications arrive between responses; only responses have an id.
        const maybeResponse = Option.flatMap(parseJson(line), Schema.decodeUnknownOption(RpcResponse));
        if (Option.isSome(maybeResponse)) answers.set(maybeResponse.value.id, maybeResponse.value);
      }
      const maybeHandshakeError = Option.flatMap(
        Option.flatMap(maybeHandshakeId, (id) => mapGet(answers, id)),
        (handshake) => Option.fromUndefinedOr(handshake.error),
      );
      if (Option.isSome(maybeHandshakeError)) {
        settle({ kind: "failed", reason: `\`${name}\` refused to initialize: ${maybeHandshakeError.value.message.slice(0, 160)}` });
        return;
      }
      if (requestIds.every((id) => answers.has(id))) settle({ kind: "answered", answers });
    });
    // A dead stdin raises EPIPE here; the `close` above reports why the server went.
    child.stdin.on("error", () => {});
    child.stdin.write(input.messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
  });
}
