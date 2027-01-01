import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Option, Result, Schema, SchemaIssue, pipe } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { join, resolve } from "node:path";
import type { ControlEvent } from "./control";

// The library's own shell fixtures are private. Use the same standalone fish asset as
// jive-sh/jive-abstract-library#41. https://api.github.com/repos/fish-shell/fish-shell/releases/assets/926582725
const FISH_URL = "https://github.com/fish-shell/fish-shell/releases/download/4.10.0/fish-4.10.0-linux-x86_64.tar.xz";
const FISH_SHA256 = "94536e26ee0edfc849ca6fa51dd43250365d3f26f17340a1d54af1749c8ffae6";

const downloadFish = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.get(FISH_URL);
  if (response.status !== 200) return yield* Effect.fail(`fish download returned HTTP ${response.status}`);
  return new Uint8Array(yield* response.arrayBuffer);
});

const linuxX64Fish = Effect.gen(function* () {
  const archive = yield* pipe(downloadFish, Effect.timeout("60 seconds"));
  const digest = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (digest !== FISH_SHA256) return yield* Effect.fail(`fish archive SHA-256 mismatch: expected ${FISH_SHA256}, got ${digest}`);
  yield* Effect.log(`Verified ${FISH_URL} (SHA-256 ${digest})`);

  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "skill-sync-fish-" });
  const file = join(cwd, "fish.tar.xz");
  yield* fs.writeFile(file, archive);
  const extracted = yield* Effect.try({
    try: () => Bun.spawnSync(["/usr/bin/tar", "-xf", file, "--no-same-owner", "--no-same-permissions", "fish"], {
      cwd, env: { PATH: "/usr/bin:/bin" }, timeout: 30_000,
    }),
    catch: (cause) => `could not start tar for fish: ${String(cause)}`,
  });
  if (!extracted.success) return yield* Effect.fail(`fish extraction failed: ${extracted.stderr.toString()}`);
  return join(cwd, "fish");
});

const Target = Schema.Literals(["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "windows-x64"]);
const ListRequest = Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("list") }));
const readRequest = Schema.decodeUnknownResult(ListRequest, { onExcessProperty: "error" });
const formatIssue = SchemaIssue.makeFormatterDefault();
const list = {
  type: "list",
  skills: [{ name: "remote-skill", files: 1, editedAt: 1, editedBy: "rose" }],
} satisfies ControlEvent;

interface TabCase {
  readonly typed: string;
  readonly expected: string;
  readonly daemon: "ready" | "stopped" | "silent";
  readonly shouldList: boolean;
}

const cases: ReadonlyArray<TabCase> = [
  { typed: "sho", expected: "show", daemon: "ready", shouldList: false },
  { typed: "show ", expected: "show remote-skill", daemon: "ready", shouldList: true },
  { typed: "show rem", expected: "show remote-skill", daemon: "ready", shouldList: true },
  { typed: "add ", expected: "add local-skill", daemon: "ready", shouldList: true },
  { typed: "show ", expected: "show", daemon: "stopped", shouldList: false },
  { typed: "show ", expected: "show", daemon: "silent", shouldList: true },
];

interface Shell {
  readonly name: "bash" | "zsh" | "fish";
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
}

const prompt = "TAB_READY>";

interface Session {
  readonly shell: Shell;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly typed: string;
}

// Let the shell's own line editor process Tab. Ctrl-A then inserts an echo and redirection
// before the completed words, so even an unexpected candidate cannot run the add command.
const pressTab = Effect.fn(function* ({ shell, cwd, env, typed }: Session) {
  let output = "";
  let sent = false;
  const terminal = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new Bun.Terminal({
        cols: 240,
        data(term, bytes) {
          output += Buffer.from(bytes).toString();
          if (!sent && output.includes(prompt)) {
            sent = true;
            term.write(`skill-sync ${typed}\t\x01echo > completed \rexit\r`);
          }
        },
      }),
      catch: (cause) => `could not open a terminal: ${String(cause)}`,
    }),
    (term) => Effect.sync(() => term.close()),
  );
  // On Linux Bun attaches the PTY to stdio without making it the shell's controlling terminal.
  const launcher = process.platform === "linux" ? ["/usr/bin/setsid", "--ctty", "--wait"] : [];
  const code = yield* Effect.tryPromise({
    try: (signal) => Bun.spawn([...launcher, shell.executable, ...shell.args], {
      cwd, env, terminal, signal, timeout: 20_000, killSignal: "SIGKILL",
    }).exited,
    catch: (cause) => `could not run ${shell.name}: ${String(cause)}`,
  });
  const transcript = Bun.stripANSI(output);
  if (!sent || code !== 0) return yield* Effect.fail(`${shell.name} exited ${code} (sent Tab: ${sent}): ${transcript}`);
  return transcript;
});

const checkTab = Effect.fn(function* (input: { shell: Shell; home: string; example: TabCase; env: Record<string, string> }) {
  const { shell, home, env, example } = input;
  const { typed, expected, daemon, shouldList } = example;
  const fs = yield* FileSystem.FileSystem;
  // An empty working directory keeps file completion from supplying a passing answer.
  const cwd = yield* fs.makeTempDirectoryScoped({ directory: home, prefix: "line-" });
  const socketPath = join(home, ".jive", "skill-sync.sock");
  yield* fs.remove(socketPath, { force: true });
  const errors: string[] = [];
  let requests = 0;
  if (daemon !== "stopped") {
    yield* Effect.acquireRelease(
      Effect.try({
        try: () => Bun.listen<string>({
          unix: socketPath,
          socket: {
            open(socket) { socket.data = ""; },
            data(socket, bytes) {
              socket.data += bytes.toString();
              if (!socket.data.includes("\n")) return;
              const request = readRequest(socket.data);
              if (Result.isFailure(request)) {
                errors.push(formatIssue(request.failure.issue));
                socket.end();
                return;
              }
              requests++;
              if (daemon === "ready") socket.end(`${JSON.stringify(list)}\n`);
            },
            error(_socket, error) { errors.push(error.message); },
          },
        }),
        catch: (cause) => `cannot listen on ${socketPath}: ${String(cause)}`,
      }),
      (listener) => Effect.sync(() => listener.stop(true)),
    );
  }

  const transcript = yield* pressTab({ shell, cwd, env, typed });
  const line = yield* pipe(
    fs.readFileString(join(cwd, "completed")),
    Effect.mapError((error) => `could not read the edited line: ${error.message}\n${transcript}`),
  );
  if (errors.length > 0 || (requests > 0) !== shouldList) {
    return yield* Effect.fail(`expected ${shouldList ? "a list request" : "no requests"}, got ${requests}: ${errors.join(", ")}\n${transcript}`);
  }
  if (line !== `skill-sync ${expected}\n`) {
    return yield* Effect.fail(`expected "skill-sync ${expected}", got ${JSON.stringify(line)}\n${transcript}`);
  }
  if (daemon !== "ready") {
    const reason = daemon === "silent" ? "did not answer within 3 seconds" : "is not running";
    if (!transcript.includes(`could not list choices: the skill-sync daemon ${reason}`)) {
      return yield* Effect.fail(`missing daemon diagnostic (${reason}): ${transcript}`);
    }
  }
});

const audit = Effect.gen(function* () {
  const target = yield* pipe(
    Schema.decodeUnknownEffect(Target)(Option.getOrElse(Option.fromUndefinedOr(process.env["JIVE_BUILD_TARGET"]), () => "").trim()),
    Effect.mapError((error) => `expected a native JIVE_BUILD_TARGET: ${formatIssue(error.issue)}`),
  );
  if (target === "windows-x64") {
    yield* Effect.log("Windows runs the library binary checks. The Unix socket completion cases run on Linux and macOS.");
    return;
  }
  if (target !== `${process.platform}-${process.arch}`) return yield* Effect.fail(`${target} requires its native runner`);

  const fs = yield* FileSystem.FileSystem;
  // The runner's normal macOS temporary path can exceed the 104-byte Unix socket limit.
  const root = yield* fs.makeTempDirectoryScoped({ directory: "/var/tmp", prefix: "ss-" });
  const binary = join(root, "skill-sync");
  yield* fs.copyFile(resolve("dist", target, "multi-call-binary"), binary);
  yield* fs.chmod(binary, 0o755);

  const bashStartup = join(root, "bash", process.platform === "darwin" ? ".bash_profile" : ".bashrc");
  const shells: Shell[] = [{
    name: "bash", executable: "/bin/bash",
    args: ["--noprofile", "--rcfile", bashStartup, "-i"],
  }];
  if (process.platform === "darwin") shells.push({ name: "zsh", executable: "/bin/zsh", args: ["-i"] });
  if (target === "linux-x64") {
    shells.push({
      name: "fish", executable: yield* linuxX64Fish,
      args: ["--no-config", "--private", "--features=no-query-term", "-i", "-C",
        `bind ctrl-a beginning-of-line; source "$XDG_CONFIG_HOME/fish/completions/skill-sync.fish"; function fish_prompt; echo -n '${prompt}'; end`],
    });
  }

  for (const shell of shells) {
    const home = join(root, shell.name);
    const env = {
      HOME: home, ZDOTDIR: home, XDG_CONFIG_HOME: join(home, ".config"), SHELL: shell.executable,
      PATH: `${root}:/usr/bin:/bin`, TERM: "xterm-256color", CI: "1",
    };
    yield* Effect.log(`${target}: testing ${binary} with ${shell.executable}`);
    if (Option.isNone(Option.fromNullOr(Bun.which(shell.executable)))) {
      return yield* Effect.fail(`${target}: required shell ${shell.executable} is not executable`);
    }
    yield* fs.makeDirectory(join(home, ".jive"), { recursive: true });
    for (const name of ["remote-skill", "local-skill"]) {
      const directory = join(home, ".agents", "skills", name);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: Completion fixture\n---\n`);
    }
    if (shell.name === "zsh") {
      yield* fs.writeFileString(join(home, ".zshrc"), "autoload -Uz compinit && compinit -i -D\n");
    }
    const setup = yield* Effect.try({
      try: () => Bun.spawnSync([binary, "--setup-completion"], { cwd: home, env, timeout: 30_000 }),
      catch: (cause) => `could not start ${binary}: ${String(cause)}`,
    });
    if (!setup.success) return yield* Effect.fail(`${shell.name} completion setup exited ${setup.exitCode}: ${setup.stderr.toString()}`);
    // System startup files can replace an inherited PS1. Set it after the installed hook loads.
    if (shell.name !== "fish") {
      const startup = shell.name === "bash" ? bashStartup : join(home, ".zshrc");
      const installed = yield* fs.readFileString(startup);
      const editing = shell.name === "bash" ? "set -o emacs" : "bindkey -e";
      yield* fs.writeFileString(startup, `${installed}\n${editing}\nPS1='${prompt}'\n`);
    }

    for (const example of cases) {
      const label = `${target} ${shell.name}: skill-sync ${example.typed}<Tab> (daemon ${example.daemon})`;
      yield* pipe(
        checkTab({ shell, home, env, example }),
        Effect.scoped,
        Effect.mapError((error) => `${label}: ${String(error)}`),
      );
      yield* Effect.log(`Passed ${label}`);
    }
  }
  yield* Effect.log(`${target}: passed ${shells.length * cases.length} Tab completion cases in ${shells.map(shell => shell.name).join(", ")}`);
});

BunRuntime.runMain(pipe(audit, Effect.scoped, Effect.provide([BunServices.layer, FetchHttpClient.layer])));
