import * as acp from '@agentclientprotocol/sdk';
import { afterAll, expect, test } from 'bun:test';
import { Array as EffectArray, Option } from 'effect';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { dependencies, name, version } from '../../../../package.json';
import { ACP_ADAPTERS } from '../../writer/acp-adapter';
import type { AcpLaunch } from '../../writer/interface';

const NULL = Option.getOrNull(Option.none());

/** What `launch`'s agent answers to ACP's `initialize`. The agent and whatever it started are stopped after. */
const initialized = async (input: { readonly launch: AcpLaunch; readonly cwd: string }) => {
  const { launch } = input;
  const child = spawn(launch.command, [...launch.args], { cwd: input.cwd, env: { ...launch.env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let said = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { said = (said + chunk).slice(-4096); });
  child.stdin.on('error', () => {});
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  try {
    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>);
    return await acp.client({ name: 'skill-sync test' }).connectWith(stream, (ctx) => ctx.request(acp.methods.agent.initialize, {
      protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'skill-sync test', version: '0' },
    }));
  } catch (e) {
    throw new Error(`the agent did not initialize: ${String(e)}; it said: ${said}`);
  } finally {
    // Its stdin ending stops each adapter, and the Codex it started; whatever is left of its process group goes after.
    child.stdin.end();
    await Promise.race([closed, Bun.sleep(5_000)]);
    Option.map(Option.fromUndefinedOr(child.pid), (pid) => {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* The group is gone already. */ }
    });
  }
};

/** Give only one subscription to the installed daemon. No account, live watch or adapter on PATH can supply the result. */
const customLine = async (input: { readonly bin: string; readonly provider: string; readonly home: string }) => {
  const { bin, provider, home } = input;
  const settings = path.join(home, '.jive');
  const commands = path.join(home, 'bin');
  fs.mkdirSync(settings, { recursive: true });
  fs.mkdirSync(commands, { recursive: true });
  fs.symlinkSync(Option.getOrThrow(Option.fromNullOr(Bun.which('node'))), path.join(commands, 'node'));
  fs.writeFileSync(path.join(commands, provider), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  fs.writeFileSync(path.join(settings, 'skill-sync.json'), JSON.stringify({
    endpoint: 'https://example.invalid',
    inferenceSubscriptions: [{ provider, account: '.' + provider, model: 'test' }],
    harnesses: { t3: { kind: 't3', project: 'project-1' } }, commentWatch: { tag: 'agent', harness: 't3', sources: [{
      kind: 'google-doc', document: 'doc-1', tabs: ['t.1'], tokenCommand: ['/bin/false'],
    }] },
  }));
  fs.writeFileSync(path.join(settings, 'comment-watch-t3.json'), JSON.stringify({ commentRouters: { 'project-1': 'https://example.invalid/t3' } }));
  const env = { HOME: home, PATH: commands, SHELL: '/bin/false', CI: 'true' };
  const daemon = Bun.spawn([path.join(bin, 'skill-sync-daemon')], { cwd: home, env, stdout: 'ignore', stderr: 'inherit' });
  try {
    for (let attempt = 0; attempt < 100 && !fs.existsSync(path.join(settings, 'skill-sync.sock')) && Option.isNone(Option.fromNullOr(daemon.exitCode)); attempt++) {
      await Bun.sleep(100);
    }
    const cli = Bun.spawn([path.join(bin, 'skill-sync'), 'flag', 'show'], { cwd: home, env, stdout: 'pipe', stderr: 'pipe' });
    const [code, out, err] = await Promise.all([cli.exited, cli.stdout.text(), cli.stderr.text()]);
    expect({ code, out, err, daemon: daemon.exitCode }).toMatchObject({ code: 0, daemon: NULL });
    expect(out).toMatch(/^skill-sync-dispatch-v1  on since /);
    expect(out).toMatch(/^  t3 +100%$/m);
    expect(out).toMatch(/^  native +0%/m);
    return EffectArray.findFirst(out.split('\n'), (line) => line.trimStart().startsWith('custom '));
  } finally {
    daemon.kill();
    await daemon.exited;
  }
};

interface StagedHostPlatform {
  readonly stagingRoot: string;
  readonly packageName: string;
  readonly packageDir: string;
}

let stagedHostPlatform: Option.Option<StagedHostPlatform> = Option.none();

afterAll(() => {
  Option.map(stagedHostPlatform, (staged) => {
    fs.rmSync(staged.stagingRoot, { recursive: true, force: true });
    stagedHostPlatform = Option.none();
  });
});

/**
 * Builds the host platform package once through `jive-library cicd build` inside an isolated temp workspace so
 * the `base` CI leg never writes into the checkout's `dist/` (which only uploads `dist/base`).
 */
const ensureHostPlatformPackage = (base: string): StagedHostPlatform => {
  if (Option.isSome(stagedHostPlatform)) return stagedHostPlatform.value;

  const repoRoot = path.resolve(import.meta.dir, '../../../..');
  const repoDist = path.join(repoRoot, 'dist');
  const distEntriesBefore = fs.readdirSync(repoDist).sort();
  if (process.env['JIVE_BUILD_TARGET'] === 'base') {
    expect(distEntriesBefore).toEqual(['base']);
  }

  const hostTarget = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
  const hostPackageName = `${name}-${hostTarget}`;
  const baseManifest = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8')) as {
    readonly optionalDependencies?: Readonly<Record<string, string>>;
  };
  const maybeOptionalSpec = Option.flatMap(Option.fromUndefinedOr(baseManifest.optionalDependencies), (deps) => Option.fromUndefinedOr(deps[hostPackageName]));
  expect(Option.getOrUndefined(maybeOptionalSpec)).toBeString();
  if (Option.isNone(maybeOptionalSpec) || maybeOptionalSpec.value.length === 0) {
    throw new Error(`${base}/package.json optionalDependencies is missing ${hostPackageName}`);
  }
  const expectedOptionalSpec = maybeOptionalSpec.value;

  const stagingRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ss-platform-')));
  try {
    const workspace = path.join(stagingRoot, 'workspace');
    fs.mkdirSync(workspace);
    for (const entry of fs.readdirSync(repoRoot)) {
      if (entry === 'dist' || entry === '.git') continue;
      fs.symlinkSync(path.join(repoRoot, entry), path.join(workspace, entry));
    }

    const build = spawnSync(process.execPath, ['run', 'jive:cicd:build'], {
      cwd: workspace,
      env: { ...process.env, JIVE_BUILD_TARGET: hostTarget, JIVE_CI_TELEMETRY_DISABLED: '1' },
      encoding: 'utf8',
      timeout: 240_000,
    });
    expect({
      command: 'jive-library cicd build',
      target: hostTarget,
      status: build.status,
      error: build.error,
      stdout: build.stdout,
      stderr: build.stderr,
    }).toMatchObject({ status: 0 });
    expect(fs.readdirSync(repoDist).sort()).toEqual(distEntriesBefore);

    const packageDir = path.join(workspace, 'dist', hostTarget);
    const platformManifestPath = path.join(packageDir, 'package.json');
    const platformManifest = JSON.parse(fs.readFileSync(platformManifestPath, 'utf8')) as Record<string, unknown>;
    platformManifest['name'] = hostPackageName;
    if (!expectedOptionalSpec.startsWith('file:')) {
      platformManifest['version'] = expectedOptionalSpec;
    }
    fs.writeFileSync(platformManifestPath, `${JSON.stringify(platformManifest, NULL, 2)}\n`);

    const staged: StagedHostPlatform = { stagingRoot, packageName: hostPackageName, packageDir };
    stagedHostPlatform = Option.some(staged);
    return staged;
  } catch (error) {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
    throw error;
  }
};

// Build the host platform package in a temp workspace via `jive-library cicd build` so dist/base stays unedited
// and the checkout's dist/ keeps only dist/base. Install outside the checkout so dev deps cannot satisfy the daemon.
test.skipIf(!process.env['CI']).each(['npm', 'bun'])(
  '%s installs the packed CLI and daemon, detects Claude and Codex independently, and both adapters initialize over ACP',
  async (manager) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-acp-'));
    const homes = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-homes-'));
    const env = { HOME: root, PATH: process.env['PATH'], CI: 'true' };
    const run = (command: string, ...args: string[]) => {
      const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8', timeout: 150_000 });
      expect({ command, status: result.status, error: result.error, stderr: result.stderr }).toMatchObject({ status: 0 });
      return result.stdout.trim();
    };
    try {
      const base = path.resolve(import.meta.dir, '../../../../dist/base');
      const hostPlatform = ensureHostPlatformPackage(base);
      const tarball = path.join(root, run('npm', 'pack', base, '--silent', '--ignore-scripts'));
      const npm = manager === 'npm';
      const modules = path.join(root, npm ? 'lib' : '', 'node_modules');
      const installed = path.join(modules, name);
      if (npm) {
        const platformTarball = path.join(root, run('npm', 'pack', hostPlatform.packageDir, '--silent', '--ignore-scripts'));
        run('npm', 'install', '--global', '--prefix', root, '--no-audit', '--no-fund', '--install-links', platformTarball, tarball);
      } else {
        // As in Jive’s local install, Bun needs the host platform folder as a direct dependency. Only the
        // packed skill-sync manifest supplies the adapters, just as it does in a registry install.
        fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
          private: true, dependencies: { [name]: 'file:' + tarball, [hostPlatform.packageName]: 'file:' + hostPlatform.packageDir },
        }));
        run(process.execPath, 'install', '--linker', 'hoisted', '--ignore-scripts');
        run('node', path.join(installed, 'postinstall.cjs'), '--repair-only');
      }
      const manifest = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
      expect(manifest.version).toStartWith(version + '-');
      expect(manifest.dependencies).toEqual(dependencies);
      const bin = path.join(installed, 'bin');
      for (const [provider, adapter] of Object.entries(ACP_ADAPTERS)) {
        const folder = path.join(npm ? path.join(installed, 'node_modules') : modules, adapter.packageName);
        const pkg = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
        expect(pkg.version).toBe(dependencies[adapter.packageName]);
        const script = path.join(folder, pkg.bin[adapter.command]);
        const home = path.join(homes, provider);
        fs.mkdirSync(home);
        const nodeBin = Option.getOrThrow(Option.fromNullOr(Bun.which('node')));
        const answer = await initialized({
          cwd: home, launch: { command: nodeBin, args: [script], env: { HOME: home, CODEX_HOME: home, PATH: path.dirname(nodeBin) } },
        });
        expect(answer.protocolVersion).toBe(acp.PROTOCOL_VERSION);
        const ready = Option.getOrThrow(await customLine({ bin, provider, home }));
        expect(ready).toMatch(/^  custom +0%$/);
        // Leave the other adapter installed. Neither it nor a checkout copy may hide this one's absence.
        fs.renameSync(script, script + '.missing');
        try {
          const missing = Option.getOrThrow(await customLine({ bin, provider, home: home + '-missing' }));
          expect(missing).toContain('cannot run here, so its share goes to t3: no inference subscription here can start');
          process.stdout.write(`${manager} installed ${name}@${manifest.version} with ${adapter.packageName}@${pkg.version}. ACP initialize returned protocol ${answer.protocolVersion}. Daemon with ${provider} alone reported "${ready.trim()}". Without its adapter it reported "${missing.trim()}".\n`);
        } finally {
          fs.renameSync(script + '.missing', script);
        }
      }
    } finally {
      fs.rmSync(homes, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
  360_000,
);
