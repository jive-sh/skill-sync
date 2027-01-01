import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSigningDaemon } from "./fakes/jive-daemon.test";
import { RUN_JIVE_UPGRADE } from "./jive-daemon";

describe.skipIf(process.platform === "win32")("skill-sync list through the daemon's control socket", () => {
  const cwd = join(import.meta.dir, "../..");
  let home: string;
  let stop: () => Promise<void>;
  let refuseService = false;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "ss-list-"));
    const jive = await startSigningDaemon(home);
    let registered = false;
    const service = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/cli/session-challenges") return Response.json({ challenge: "challenge" });
        if (path === "/cli/sessions") return Response.json({ id: "alpha", sessionToken: "fixture-session" });
        if (path === "/folders") {
          registered = true;
          return Response.json({ folders: [] });
        }
        if (path === "/skills-repository") return refuseService
          ? Response.json({ error: "Repository not found" }, { status: 403 })
          : Response.json({ repository: "example/skills", organization: "example", head: null });
        return new Response(null, { status: 404 });
      },
    });
    const dir = join(home, ".jive");
    writeFileSync(join(dir, "skill-sync.jsonc"), JSON.stringify({ endpoint: service.url.origin }));
    writeFileSync(join(dir, "skill-sync-token.json"), JSON.stringify({ token: "fixture-token" }));
    // An existing clone forces a fetch. Only the stand-in for Git reads the failure for this invocation.
    mkdirSync(join(dir, "skill-sync-repositories", "example", "skills", ".git"), { recursive: true });
    writeFileSync(join(home, "git"), [
      "#!/bin/sh",
      'case " $* " in',
      '  *" fetch "*) cat "$HOME/failure" >&2; exit 128 ;;',
      '  *" config "*) exit 0 ;;',
      '  *" rev-parse "*) exit 1 ;;',
      '  *) exit 2 ;;',
      "esac",
    ].join("\n"), { mode: 0o700 });
    const daemon = Bun.spawn([process.execPath, "src/daemons/skill-sync-daemon.ts"], {
      cwd, env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, SHELL: "/bin/false", CI: "true" }, stdout: "ignore", stderr: "pipe",
    });
    const errors = daemon.stderr.text();
    stop = async () => {
      daemon.kill();
      await daemon.exited;
      await service.stop(true);
      await jive.close();
      rmSync(home, { recursive: true, force: true });
    };
    for (let i = 0; !registered && daemon.exitCode === null && i < 200; i++) await Bun.sleep(50);
    if (!registered) {
      daemon.kill();
      expect(registered, await errors).toBeTrue();
    }
  }, 15_000);
  afterAll(async () => { await stop(); });

  const list = async () => {
    const child = Bun.spawn([process.execPath, "src/entrypoints/skill-sync.ts", "list"], {
      cwd, env: { HOME: home, PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    return { exitCode, stdout, stderr };
  };

  test.each([
    {
      line: "jive org example ssh: Jive's server could not check this machine's session: [Request ID: 123] Server Error",
      why: "Jive's server is failing, so this computer cannot reach the skills repository on GitHub",
      resume: "They sync by themselves once Jive's server is back.",
    },
    {
      line: "jive org example ssh: your computer can't reach Jive's server",
      why: "this computer cannot reach Jive's server, so it cannot reach the skills repository on GitHub",
      resume: "They sync by themselves once it can reach Jive's server again.",
    },
    {
      line: "jive org example ssh: not signed in to Jive",
      why: "this computer is signed out of Jive",
      resume: "To resume, run `jive user login` on it.",
    },
    {
      line: "jive org example ssh: jive's daemon did not answer",
      why: "jive-daemon is not answering on this computer, so it cannot reach the skills repository on GitHub",
      resume: `To resume, ${RUN_JIVE_UPGRADE}.`,
    },
    {
      line: "git@github.com: Permission denied (publickey).",
      why: "GitHub refused the organization's Jive key for the skills repository",
      resume: "To resume, the organization's Jive key must be on a GitHub account that can write to the skills repository.",
    },
    {
      line: "ERROR: Repository not found.",
      why: "GitHub says the skills repository does not exist, or the organization's Jive key cannot open it",
      resume: "To resume, give the organization's Jive key access to the skills repository the Skill Sync service names.",
    },
    {
      line: "ssh: Could not resolve hostname github.com",
      why: "this computer cannot reach GitHub",
      resume: "They sync by themselves once it can reach GitHub again.",
    },
  ])("explains why $why and how syncing resumes", async ({ line, why, resume }) => {
    writeFileSync(join(home, "failure"), `${line}\nprivate second line\n`);
    expect(await list()).toEqual({
      exitCode: 1, stdout: "",
      stderr: `Skills are not syncing between your computers: ${why}. Nothing is lost: edits stay on this computer. ${resume} Cause: git fetch failed: ${line}\n`,
    });
  });

  test("keeps an unknown failure's own words without the request ID", async () => {
    writeFileSync(join(home, "failure"), "[Request ID: 123] unexpected disconnect\n");
    expect(await list()).toEqual({ exitCode: 1, stdout: "", stderr: "git fetch failed: unexpected disconnect\n" });
  });

  test("does not mistake a Skill Sync service refusal for a GitHub outage", async () => {
    refuseService = true;
    try {
      expect(await list()).toEqual({
        exitCode: 1, stdout: "", stderr: "could not reach the server: GET /skills-repository: HTTP 403 (Repository not found)\n",
      });
    } finally {
      refuseService = false;
    }
  });
});
