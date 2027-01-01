# Lacking durable workflows

Things an agent or a person still does by hand that a durable workflow should do. skill-sync is expected to
grow into agentic-sync, so the list lives here. Add an entry whenever something is done by hand; remove it in
the commit that builds the workflow.

Each entry: what is done by hand, what should replace it, and where that belongs.

## Agent guards run only as prose rules
- **Ticket:** [jive-sh/skill-sync#28](https://github.com/jive-sh/skill-sync/issues/28) (open) covers this entry.
- **By hand:** rules such as "quote his question before answering", "stay within the reply length cap" and
  "back every claim with a tool result" live only as text in synced skills, so they hold only when an agent
  rereads and obeys them.
- **Should be:** checks that run on every reply (hooks), synced to every machine the way skills are.
- **Belongs in:** skill-sync (agentic-sync), syncing hooks alongside skills.

## Cross-OS tests for daemons and auto-upgrade
- **Ticket:** [jive-sh/jive-abstract-library#1](https://github.com/jive-sh/jive-abstract-library/issues/1) (open)
  covers installing a built package on macOS and Windows in CI.
- **By hand:** auto-upgrade (jive-abstract-library 0.1.8) was verified once by hand on macOS under launchd and
  in a Docker systemd container; Windows was never run. A package's CI runs on the one machine type its
  `jive.cicd.runsOn` names.
- **Should be:** CI that builds and tests a package on each OS it supports, only when that package changed.
- **Belongs in:** the Jive CI/CD contract and shared pipeline (jive-sh/jive), as a list of machine types to
  test on. Needs Alex's approval: it changes the pipeline every Jive package shares.

## Waiting for npm to serve a release's base package
- **Ticket:** [jive-sh/jive-abstract-library#22](https://github.com/jive-sh/jive-abstract-library/issues/22) (open) covers this entry.
- **By hand:** a release now waits for its platform packages to download before publishing the base package
  (jive-abstract-library 0.1.9), but not for the base package itself. Before installing jive-abstract-library
  0.1.9 into skill-sync, an agent polled its tarball URL until npm served it, about 6 minutes after the publish.
- **Should be:** the release finishes only once npm serves the base package too, so a dependent can install it
  as soon as the pipeline is green.
- **Belongs in:** jive-abstract-library's deploy code (the `jive:cicd:deploy` hook), after the base publish.

## First upgrade to a self-updating skill-sync
- **Ticket:** [jive-sh/skill-sync#17](https://github.com/jive-sh/skill-sync/issues/17) tracks the check of each machine’s running version.
- **By hand:** machines on skill-sync 0.4.4 or older must run `skill-sync upgrade` once; only 0.4.5 and later
  upgrade themselves.
- **Should be:** remove this entry once the service records show that every machine runs 0.4.5 or later.
- **Belongs in:** Skill Sync’s migration checks. A machine with no reported version still needs confirmation.

## Laptop upgrades for Jive and agenticloud-connect
- **Ticket:** [jive-sh/jive#37](https://github.com/jive-sh/jive/issues/37) (open) covers this entry.
- **By hand:** upgrading `@jive-sh/jive` and `@ozyman42/agenticloud-connect` on a laptop requires reaching
  the machine, running each package's installer, and checking both installed versions.
- **Should be:** the machine's daemon detects new releases and upgrades both packages locally, without
  prompting the person using the laptop. It preserves the existing Jive session and T3 pairing.
- **Belongs in:** the machine's `jive-daemon` in `@jive-sh/jive`, using the shared upgrade machinery in
  `jive-abstract-library` and the release and install path for each package.

## Proving a release builds before it publishes
- **Ticket:** [jive-sh/jive#38](https://github.com/jive-sh/jive/issues/38) (open) covers this entry.
- **By hand:** every push to a deploy branch publishes, so before pushing a package release to `main` an agent
  copied the package to a temporary directory and ran `CI=true bun run jive:cicd:build` there, to avoid
  burning a version on a broken build.
- **Should be:** releases land through a pull request whose pipeline run (build and audit, no deploy) gates
  the merge to the deploy branch.
- **Belongs in:** the release practice for Jive packages and branch protection on their repos; the pipeline
  already runs on pull requests (`runsOnPullRequests`).

## skill-sync-service is tested by hand, with hooks of its own
- **Ticket:** [jive-sh/skill-sync-service#11](https://github.com/jive-sh/skill-sync-service/issues/11) (open)
  covers moving the hooks into an abstract; the end-to-end test in the audit is not in it yet.
- **Ticket:** [jive-sh/skill-sync-service#15](https://github.com/jive-sh/skill-sync-service/issues/15) (open) covers this entry.
- **By hand:** jive-sh/skill-sync-service deploys on the Jive pipeline (schema, then `wrangler deploy`), but its
  audit hook only typechecks. An agent runs the end-to-end test (`test/e2e.ts`) against a local `wrangler dev`,
  since the test imports this package's source from a sibling checkout. The test checks the hub's data but not
  the page, so for 0.4.9's account usage an agent connected a test daemon to the local service and screenshotted
  the dashboard in headless Chrome by hand. No abstract covers Cloudflare Workers, so the service writes its six
  hooks itself, and its `get-config` prints its `jive` block without validating it. Its `CLOUDFLARE_API_TOKEN`
  was created in the Cloudflare dashboard and set with `~/.jive/set-secret`.
- **Should be:** a Cloudflare Worker abstract owning the hooks and the manifest schema, whose deploy provisions the
  D1 database and R2 bucket and gets its Cloudflare access from @jive-sh/server. The audit hook runs the
  end-to-end test against the published @jive-sh/skill-sync and drives the dashboard in a headless browser.
- **Belongs in:** a new `jive-abstract-worker-cloudflare`, extended by skill-sync-service.

## Cleaning up daemons registered from a build checkout
- **Ticket:** [jive-sh/jive-abstract-library#23](https://github.com/jive-sh/jive-abstract-library/issues/23) (open) covers this entry.
- **By hand:** running `dist/base/bin/<command>` to test a local build registers a second daemon from the checkout
  (a LaunchAgent and a `~/.jive/daemons` record) beside the real install; an agent then removes it by hand from
  its record. It has happened at least twice: one such daemon synced skills and then signed the machine out.
- **Should be:** a durable guard so a build checkout never registers start-at-login daemons, or a test entrypoint
  that never registers. This changes how the launcher decides to register, so it is a design for Alex to approve.
- **Belongs in:** jive-abstract-library's launcher (`internal/common/command-launcher.ts`).

## Running a compiled release away from its build machine
- **Ticket:** [jive-sh/jive-abstract-library#24](https://github.com/jive-sh/jive-abstract-library/issues/24) (open) covers this entry.
- **By hand:** a command-line package built and published, then every one of its commands crashed on install with
  `Cannot find module '/home/runner/work/<package>/<package>/node_modules/playwright-core/package.json'`: a
  dependency read its package.json from its build-time path at load. CI passed because that path exists on the
  runner. An agent found it by installing by hand, then proved the 0.5.1 fix by building in a temp copy,
  deleting its `node_modules`, and running the binary.
- **Should be:** the build runs each compiled command (`--version`) from a directory with no `node_modules`
  and the checkout path absent, and fails the build if it crashes, before anything publishes.
- **Belongs in:** jive-abstract-library's builder, so every package built from it gets the check.

## Checking the live dashboard needs a passkey
- **Ticket:** [jive-sh/skill-sync-service#12](https://github.com/jive-sh/skill-sync-service/issues/12) (open)
  covers this entry.
- **By hand:** after each service deploy, an agent can confirm sync from daemon logs and D1, but cannot see the
  live dashboard: it needs a passkey session, and a passkey prompt in an agent's browser times out with nobody
  there to approve it.
- **Should be:** a deploy check that reads the live hub's snapshot with a credential the pipeline holds (for
  example a read-only dashboard token), so a broken page fails the deploy instead of being found by Alex.
- **Belongs in:** skill-sync-service's deploy step, once the service is on the Jive pipeline.

## Minting the Convex team access token for a backend's pipeline
- **Ticket:** [jive-sh/jive-abstract-backend-convex#5](https://github.com/jive-sh/jive-abstract-backend-convex/issues/5) (open) covers this entry.
- **By hand:** for jive-abstract-backend-convex, an agent called the Convex Management API's
  `create_access_token` for team `jive` with this Mac's Convex CLI login, saved the token to
  `~/.jive/convex-team-token.json` and set it as the repository secret `CONVEX_TEAM_ACCESS_TOKEN` with
  `~/.jive/set-secret`. The token never expires and controls the whole team.
- **Should be:** the credential custodian holds the team credential, and a pipeline proves who it is (GitHub's
  OIDC token) to receive a deploy key for one deployment, so no repository holds a team-wide secret.
- **Belongs in:** the central Jive server (`@jive-sh/server`) as the credential custodian, and the
  `jive:cicd:deploy` hook in jive-abstract-backend-convex as its caller.

## Regenerating a Convex backend's generated code
- **Ticket:** [jive-sh/jive-abstract-backend-convex#6](https://github.com/jive-sh/jive-abstract-backend-convex/issues/6) (open) covers this entry.
- **By hand:** `convex codegen` refuses to run without a deployment ("No CONVEX_DEPLOYMENT set"), so to commit
  `convex/_generated` for jive-abstract-backend-convex's test fixture an agent minted a deploy key and pushed
  the fixture to a throwaway deployment.
- **Should be:** the abstract's dev server (`jive-backend-convex dev`) keeps `convex/_generated` current
  against the developer's own deployment, the way `convex dev` does, alongside `package.schema.json`.
- **Belongs in:** jive-abstract-backend-convex's `dev` command.

## Releasing a contract change through every dependent package
- **Ticket:** [jive-sh/organization#12](https://github.com/jive-sh/organization/issues/12) (open, Renovate opens
  the bumps) and [jive-sh/organization#13](https://github.com/jive-sh/organization/issues/13) (open, a workflow
  merges them).
- **By hand:** replacing the `jive:cicd:deploy:url` hook with `jive:cicd:deploy:plan` (2026-10-26) meant an
  agent pushed jive-sh/jive's shared pipeline, released jive-abstract-library 0.2.0, waited for npm to serve it,
  then bumped and released each package that depends on it, layer by layer: the other abstracts, then the
  connector abstracts built on them, then skill-sync and the other libraries. Every one of those pushes
  failed sequencing until its own release landed, because the pipeline runs its actions from jive-sh/jive's
  `main`.
- **Should be:** a release that knows which Jive packages depend on the one just published, and opens or
  pushes their dependency bump in dependency order once npm serves it.
- **Belongs in:** `@jive-sh/jive` (the "topological release gating across packages" planned as its
  direction), reading each package's dependencies on the others.

## Testing Cli's Tab completion in zsh, fish and PowerShell
- **Ticket:** [jive-sh/jive-abstract-library#25](https://github.com/jive-sh/jive-abstract-library/issues/25) (open) covers this entry.
- **By hand:** jive-abstract-library's CI runner has only bash, so its real-shell tests
  (`src/internal/modules/shell-completion/scripts.test.ts`) skip zsh, fish and PowerShell there. For the 0.7.0
  release (2026-10-31) an agent ran the suite in a local Debian container after installing zsh, fish, libicu and
  pwsh by hand. Windows (PowerShell profiles, npm's `.cmd` shims) has never run at all.
- **Should be:** the library's pipeline installs zsh, fish and pwsh before `jive:cicd:audit`, and a Windows job
  runs the same tests, so every push checks all four shells.
- **Belongs in:** jive-sh/jive's reusable pipeline (a per-package setup step) or jive-abstract-library's own
  audit hook; a pipeline change, so Alex's decision.

## Regenerating the Jive design page
- **Ticket:** [jive-sh/jive#39](https://github.com/jive-sh/jive/issues/39) (open) covers this entry.
- **By hand:** someone runs `bun run --cwd design generate` in jive-sh/jive, checked out in the chaine monorepo, to refresh
  `design/jive_design.html`, so the page shows stale versions and packages until then.
- **Should be:** a workflow that regenerates it whenever a package folder changes or a package publishes.
- **Belongs in:** the local Jive daemon, as an `effect/workflow` definition. Needs Alex's yes: it adds a new mechanism to the daemon.

## Creating an Expo app's EAS project before its first deploy
- **Ticket:** [jive-sh/jive-abstract-app-expo#6](https://github.com/jive-sh/jive-abstract-app-expo/issues/6) (open) covers this entry.
- **By hand:** jive-abstract-app-expo's hooks need `expo.owner` and `expo.extra.eas.projectId` in the app's
  `app.json`, so for @jive-sh/app (2026-11-01) an agent ran `eas init --non-interactive --force` with the `jive-ci`
  robot's token, which created the project `jive-sh/jive-sh` and wrote its id.
- **Should be:** the deploy provisions the project when it is missing, as every deploy provisions what it deploys
  to, and the build reads the id from where the deploy recorded it.
- **Belongs in:** jive-abstract-app-expo's deploy, provisioning through @jive-sh/server (`jive provision`).

## Creating the DNS records a custom domain needs
- **Ticket:** [jive-sh/jive-abstract-app-expo#7](https://github.com/jive-sh/jive-abstract-app-expo/issues/7) (open) covers this entry.
- **By hand:** jive-abstract-app-expo and jive-abstract-backend-convex print the records a custom domain needs
  (`jive.sh` on EAS Hosting, `api.jive.sh` on Convex) and a person or agent creates them in the domain's DNS zone.
  For jive.sh (2026-11-01) an agent created the three EAS records through Cloudflare's API. The old apex record
  could not be deleted that way: Cloudflare marked it read-only, owned (`meta.origin_worker_id`) by a Worker
  custom domain that no longer existed. Attaching jive.sh to that Worker as a custom domain again, which took the
  same id, then deleting the custom domain removed the record.
- **Should be:** the deploy sets them through the organization's DNS connection, idempotently, and replaces a
  record another product owns by releasing it through that product.
- **Belongs in:** the domain host connector (`jive-abstract-connector-domain-host`, implemented by
  `jive-connector-domain-host-cloudflare`),
  installed in @jive-sh/server and called by both abstracts' deploys.

## Testing skill-sync's Tab completion in a real shell
- **Ticket:** [jive-sh/skill-sync#33](https://github.com/jive-sh/skill-sync/issues/33) (open) covers this entry.
- **By hand:** for the move onto jive-abstract-library's `Cli` (2026-11-01) an agent drove an interactive zsh
  with `expect`, its `.zshrc` holding the line `skill-sync --setup-completion` writes and `skill-sync` on PATH
  pointing at the compiled binary, and pressed Tab after `skill-sync `, `show ` and `add ` against the live
  daemon, against no daemon, and against a socket that accepts and never answers. `src/internal/cli.test.ts`
  covers the same cases through `--compgen` with a fake daemon, not a shell.
- **Should be:** a step in the package's audit that runs the compiled binary's Tab in zsh, bash and fish
  against a fake daemon on a short socket path (macOS caps a Unix socket path at 104 bytes).
- **Belongs in:** skill-sync's `jive:cicd:audit`, once jive-abstract-library's pipeline installs those shells
  (the entry above).

## Firebase project and FCM key for an Expo app's Android push
- **Ticket:** [jive-sh/jive-abstract-app-expo#8](https://github.com/jive-sh/jive-abstract-app-expo/issues/8) (open) covers this entry.
- **By hand:** for `@jive-sh/app`'s phone approval (2026-11-01), an agent created GCP and Firebase project `jive-sh`
  with gcloud and Firebase's REST API, registered Android app `sh.jive.app`, downloaded `google-services.json` into
  the app, created a key for service account `expo-push@jive-sh.iam.gserviceaccount.com` (role
  `firebasecloudmessaging.admin`), and uploaded it to EAS as the app's FCM v1 key through Expo's GraphQL API
  (`createGoogleServiceAccountKey`, `createAndroidAppCredentials`). The Google sign-in for gcloud was Alex's.
- **Should be:** a deploy that provisions what it deploys to: jive-abstract-app-expo's deploy, with Android push
  turned on, makes sure the Firebase app and the EAS FCM key exist, through a Google Cloud connector on
  `@jive-sh/server` that holds the Google credential.
- **Belongs in:** jive-abstract-app-expo (the provisioning step) and a Google Cloud resource connector installed by
  `@jive-sh/server`.

## Checking an Expo app's release on the user's path
- **Ticket:** [jive-sh/jive-abstract-app-expo#9](https://github.com/jive-sh/jive-abstract-app-expo/issues/9) (open) covers this entry.
- **By hand:** after `@jive-sh/app` 0.5.1 (2026-11-01), an agent downloaded the EAS APK and matched its signing
  certificate against the fingerprint jive.sh's live `assetlinks.json` grants, loaded the live jive.sh in headless
  Chromium at desktop size and as a Pixel 7 to see the install QR code and the Install link, and loaded the EAS build
  page as a phone to confirm it installs with no login.
- **Should be:** a step after jive-abstract-app-expo's production deploy (or a scheduled check) that does the same and
  fails the release when the APK's certificate is missing from `assetlinks.json` or the page shows no install link.
- **Belongs in:** jive-abstract-app-expo's deploy hook, with the browser check in its audit's hook tests.

## Creating a new package's repository and its NPM_TOKEN
- **Ticket:** [jive-sh/jive#41](https://github.com/jive-sh/jive/issues/41) (open) covers this entry.
- **By hand:** for jive-abstract-app-github-pages (2026-11-04) an agent ran `gh repo create jive-sh/<name> --public`,
  then `~/.jive/set-secret ~/.jive/npm-token.json NPM_TOKEN jive-sh/<name>` so its pipeline could publish, then
  pushed the first commit.
- **Should be:** the package's first deploy provisions its code repository and npm package through @jive-sh/server,
  and publishes with the server's npm connection, so no repository holds `NPM_TOKEN`.
- **Belongs in:** the code repository and package registry connectors (`jive provision`), called by
  jive-abstract-library's deploy.

## Setting a repository's GitHub Pages source
- **Ticket:** [jive-sh/jive-connector-github#14](https://github.com/jive-sh/jive-connector-github/issues/14) (open) covers this entry.
- **By hand:** jive-abstract-app-github-pages publishes a site to `gh-pages` and requests its build, but a repository
  whose Pages site does not exist, or whose source is not `gh-pages` at `/`, fails the deploy until a repository
  administrator sets it at `https://github.com/<owner>/<repo>/settings/pages`. "Enforce HTTPS" is set the same way.
  A job's token cannot have the Administration permission those settings need. jive-sh/docs was set up by hand.
- **Should be:** the deploy creates or corrects the Pages site (`POST`/`PUT /repos/{owner}/{repo}/pages`:
  `build_type: legacy`, source `gh-pages` `/`, `https_enforced` once the certificate exists) through a credential
  that holds Administration and Pages write on the repository.
- **Belongs in:** a GitHub resource connector installed in @jive-sh/server, called by
  jive-abstract-app-github-pages's deploy.

## Building against an unpublished release of a dependency
- **Ticket:** [jive-sh/jive#40](https://github.com/jive-sh/jive/issues/40) (open) covers this entry.
- **By hand:** to build the service's Skill refinement tab against skill-sync's unreleased wire types, an agent
  copied skill-sync's `dist/base` and current `src` into the service's `node_modules/@jive-sh/skill-sync`, because the
  service's `^0.7.0` is not published and `bun install` fails on it; the service's other packages (React, elkjs,
  `@jive-sh/workflow-platform` 0.3.0) were copied in beside it the same way. Before 0.3.0 was published (2026-11-17),
  skill-sync held such a copy of the platform's open-empires checkout too; it now installs the release. `bun install`
  replaces the copies once skill-sync is published. For `jive create` (2026-11-18), jive-abstract-library and
  @jive-sh/jive depend on jive-abstract-abstraction 0.1.0 before it is published: jive-abstract-library was installed
  from its committed lockfile and built with that devDependency held out of package.json, and @jive-sh/jive's
  `node_modules/jive-abstract-abstraction` was symlinked to its `dist/base` and run with `NODE_PRESERVE_SYMLINKS=1`
  so one copy of `effect` loads. For the shared tsconfig (2026-11-26), an agent packed jive-abstract-library's
  unreleased `dist/base`, ran `bun add --no-save` of that tarball in each of its 14 dependents, ran each one's `tsc`
  against it, then ran `bun install --frozen-lockfile` in each and re-made the workspace symlinks the installs removed.
- **Should be:** the workspace links a package from another workspace's checkout as `jive init` links its own, or a
  release of the dependency is published to a staging tag the dependent can install.
- **Belongs in:** `jive load` and `jive init` in @jive-sh/jive.

## Loading a new, empty repository into a workspace
- **Ticket:** [jive-sh/jive#41](https://github.com/jive-sh/jive/issues/41) (open) covers this entry.
- **By hand:** `ozyman42/dns` was created empty with `gh repo create --private`. `jive load` reads a repo's package name
  from its `package.json` before placing it, so it can't load an empty repo. An agent cloned it to
  `packages/@ozyman42/dns` with git, set by hand the signing config `jive init` sets, pushed the first commit, and only
  then ran `jive load`, which adopted the checkout. It ran jive 0.9.1 from source (a `git archive` of `b4e0b12`),
  because the droplet's image installs 0.8.0, whose `load` doesn't place packages at `packages/<package name>`.
  The same happened on 2026-11-19 for `ozyman42/agenticloud-connect`, cloned empty to
  `packages/@ozyman42/agenticloud-connect` and filled there, its first commit pushed, then adopted by `jive load`
  run from a `git archive` of jive `b4e0b12`.
- **Should be:** `jive create` (or `jive provision` with a code-repository kind) makes the repo, its first commit and
  its submodule entry in one step, with signing configured from the start; the image installs the current jive.
- **Belongs in:** jive (`jive create`, `jive provision`), and decomp-project-image's `image/provision.sh` for the
  installed version.

## HTTPS for T3 Code on the agentic-workspace droplet
- **Ticket:** [open-empires/decomp-project-image#8](https://github.com/open-empires/decomp-project-image/issues/8) (open) covers this entry.
- **By hand:** on 2026-11-19 an agent installed Caddy 2.11.9 (with caddy-dns/acmedns) and acme-dns 2.0.2 on the
  droplet, wrote `/etc/caddy/Caddyfile`, `/etc/acme-dns/config.cfg` and both units, created the `acme-dns` user,
  registered the one acme-dns account, and removed T3's `--tailscale-serve` drop-in so Caddy owns tailnet port 443.
  The files are in `@ozyman42/dns`'s `local/droplet/` (not committed). A rebuild of the droplet wipes all of it except
  the state on the Volume.
- **Should be:** the droplet's image installs both binaries, both configs and units and the user, and runs T3 without
  `--tailscale-serve`; a fresh Volume's acme-dns registration and the CNAME it needs come from a workflow, not by hand.
- **Belongs in:** decomp-project-image (`image/provision.sh`, `image/t3.service`).

## Testing a package's daemon install and start
- **Ticket:** [jive-sh/jive-abstract-library#1](https://github.com/jive-sh/jive-abstract-library/issues/1) (open)
  covers this entry.
- **By hand:** on 2026-11-19, for `@ozyman42/agenticloud-connect`, an agent installed the built package globally with
  `HOME` set to a scratch folder and fake `systemctl` and `loginctl` first on `PATH`, read the record and unit the
  installer wrote, ran the unit's `ExecStart` with a bare `PATH` against fake `jive` and `jive-ssh`, then removed the
  package and watched the daemon deregister itself.
- **Should be:** a CI test in jive-abstract-library that builds a sample package with a daemon, installs it on each OS
  runner against fake service managers (`systemctl`, `launchctl`, `schtasks`), starts the daemon from its recorded
  registration, and checks it deregisters after an uninstall.
- **Belongs in:** jive-abstract-library's tests, run by its pipeline on Linux, macOS and Windows runners.

## Installing a package made from an unpublished workspace abstract
- **Ticket:** [jive-sh/jive#40](https://github.com/jive-sh/jive/issues/40) (open) covers this entry.
- **By hand:** on 2026-11-28 in the open-empires workspace, `jive create agentic workforce --name decomp-workforce`
  made `@open-empires/agentic-workforce-decomp` from the workspace's build of `jive-abstract-agentic-workforce` and pinned its
  dependency to `0.1.0`, which npm does not have. `bun install` in it stops at that 404 and writes no `node_modules`,
  so `jive load`'s install fails and `jive init`'s workspace link has no entry to replace (it skips a dependency not
  installed). `@open-empires/agentic-workflow-match-a-function` hits the same with `@jive-sh/workflow-platform` 1.0.0 and
  `jive-abstract-agentic-workflow` 0.1.0. Nothing in Jive makes such a package installable before its dependencies
  are published. The workspace linker can't help: `link()` in `src/modules/bun/impl.ts` (line 97 at 0.13.1)
  returns `NotInstalled` when `node_modules/<dependency>` doesn't exist, and bun never writes it,
  because the install aborts on the 404. Stopgap: the created packages (`@open-empires/agentic-workforce-decomp`,
  `open-empires-organization`, `@open-empires/agentic-workflow-match-a-function`) and the two abstracts reach the workspace packages
  through bun's `link:` protocol to their checkouts: `node_modules/<name>` is a symlink to the workspace folder.
  - First they were `file:` paths, which copy the whole folder, its `dist/` and `.scratch/` included. On 2026-11-28
    switching to `link:` took `node_modules` from 2.1 GB to 551 MB in `open-empires-organization`, from 1.3 GB to
    171 MB in `@open-empires/agentic-workforce-decomp`, from 1.3 GB to 387 MB in `jive-abstract-organization`, and from 390 MB
    to 2.3 MB in `jive-abstract-agentic-workforce`.
  - A linked package resolves its own imports from its real folder, so each package installs its own `link:`
    `devDependencies`. The organization abstract also maps `jive-abstract-agentic-workforce/*` in its tsconfig
    `paths`, because its linked sample workforce sits inside the workforce abstract, which doesn't install itself.
  - Every package that others install declares workspace-only packages as `peerDependencies` with a version range,
    and puts the `link:` paths in `devDependencies` for its own install. Only the root app (the organization) has
    `link:` paths in `dependencies`.
  - `jive create` pins the abstract to its version in every dependency field, so each created package's `link:`
    entry is restored by hand after `jive create`.
  - They import an abstract by its source file (`jive-abstract-agentic-workforce/src/index`), because an abstract's
    source manifest has no `exports` (its build writes them into `dist/base`).
- **Should be:** `jive load` and `jive init` install any dependency that a workspace package provides from that
  package, before or instead of asking the registry.
  - Before `bun install`, they make `node_modules/<name>` for every dependency whose name is a workspace package. It
    links to the same target `linkTarget()` picks today: the checkout if its source manifest names `main`, `module` or
    `exports`, otherwise `dist/base` at the checkout's version or `<version>-local`.
  - The install then skips the registry for those names, and the 404 never happens.
  - The same holds for a dependency of a dependency: one workspace package pinning another unpublished one.
  - `link()` keeps returning `NotInstalled` only for a name that no workspace package provides.
  - Once this lands, the `link:` stopgap above is removed and the created packages go back to the pins and bare
    imports that `jive create` wrote.
- **Belongs in:** `@jive-sh/jive` (`src/modules/bun/impl.ts`'s `link()` and the install step of `load` and `init`).

## Generated Convex code in an abstract's sample
- **Ticket:** [jive-sh/jive-abstract-connector#23](https://github.com/jive-sh/jive-abstract-connector/issues/23) (open) covers this entry.
- **By hand:** an abstract's sample Convex component or app (`src/template/`) needs its `_generated` code to
  typecheck, and Convex generates it only against a deployment. The abstract's repository holds no deployment, so the
  sample's generated code is refreshed by running a package made from the template and copying its output back.
  On 2026-11-28 an agent instead edited the samples' `_generated` types by hand for the platform's new functions and
  the workforce's new components. Once the packages were joined by `link:`, `convex dev` in `open-empires-organization`
  regenerated the linked packages' own files in place (the platform's, `@open-empires/agentic-workforce-decomp`'s). An agent
  copied the regenerated workforce types back into the workforce abstract's sample, which nothing regenerates.
- **Should be:** the template step, or a Convex abstract's build, generates the sample's Convex code itself (with a
  throwaway local deployment) before writing the template.
- **Belongs in:** jive-abstract-abstraction's template step, or a Convex-component abstract built on it.

## Loading a repository made for a package `jive create` already wrote
- **Ticket:** [jive-sh/jive#41](https://github.com/jive-sh/jive/issues/41) (open) covers this entry.
- **By hand:** on 2026-11-28 `jive create` wrote `@open-empires/agentic-workforce-decomp` and `open-empires-organization`, and
  `gh repo create --private --add-readme` made their repos in `open-empires`. `jive load` adopts only a folder that is
  already a checkout of the repo, and it can't clone a README-only repo, since that has no `package.json`. So an agent
  cloned each repo outside the workspace over `jive-ssh` and moved its `.git` into the created folder. `jive load` then
  adopted it, with the created files uncommitted, and staged only the `.gitmodules` entry and the gitlink.
- **Should be:** `jive load` adopts a folder `jive create` wrote: it takes the repo's history into that folder and keeps
  the created files as uncommitted work. Better still, `jive create` (or `jive provision` with a code-repository kind)
  makes the repo and its submodule entry in the same step.
- **Belongs in:** `@jive-sh/jive` (`placeAsSubmodule` in `src/modules/git/impl.ts`, and `create`).

## Reading which EAS update a deploy published
- **Ticket:** [jive-sh/jive-abstract-app-expo#10](https://github.com/jive-sh/jive-abstract-app-expo/issues/10) (open) covers this entry.
- **By hand:** on 2026-11-29, releasing @jive-sh/app 0.10.0, an agent needed the id of the EAS update the deploy
  published to channel `production`, to tell Alex which id his phone's version line should show. The deploy runs
  `eas update --json` (`publishUpdate` in jive-abstract-app-expo's `src/internal/modules/eas/impl.ts`) but discards
  its output and logs only "android: published an update to channel production". So the agent asked EAS Update's
  manifest endpoint, as a phone does (`GET https://u.expo.dev/<projectId>` with `expo-runtime-version`,
  `expo-platform`, `expo-channel-name` and `accept: multipart/mixed`), and read the newest update's `id` and
  `createdAt`.
- **Should be:** the deploy logs each update it publishes (its group id, the per-platform update ids, the runtime
  version and the message), so the pipeline's log names what installed apps will download.
- **Belongs in:** jive-abstract-app-expo's `publishUpdate`, which parses the `--json` output it already asks for.

## Retiring a package name on npm
- **Ticket:** [jive-sh/jive-connector-npm#8](https://github.com/jive-sh/jive-connector-npm/issues/8) (open) covers this entry.
- **By hand:** to deprecate (2026-12-01) and try to unpublish (2026-12-02) five retired Jive package names, an agent
  pushed a one-off maintenance branch to jive-sh/jive-abstract-connector
  whose build hook ran npm with the repository's NPM_TOKEN secret, then deleted the branch. npm refused every
  unpublish: "Granular access tokens that bypass two-factor authentication may not perform this action."
  The same route deprecated all 19 versions of jive-abstract-agentic-workforce on 2026-12-02
  (maintenance/deprecate-workforce-2026-12-02, run 46826201435).
- **Should be:** a workflow that retires a name. It checks that no current manifest or lockfile depends on the name,
  deprecates it, and unpublishes it once npm's policy allows (no dependents, under 300 downloads a week), through the
  npm connector's remove call, which answers a write npm guards with the account's security-key page.
- **Belongs in:** `jive-connector-npm` (`packages.remove`) and @jive-sh/server, run from a workflow
  on @jive-sh/workflow-platform.

## Checking a release as the package it ships, and that its tests catch what they claim
- **Ticket:** [jive-sh/jive#29](https://github.com/jive-sh/jive/issues/29) (open, the packed install) and
  [jive-sh/skill-sync#31](https://github.com/jive-sh/skill-sync/issues/31) (open, the planted breaks).
- **By hand:** before skill-sync 0.11.0 shipped, an agent installed the packed package into a scratch home and drove its
  daemon against fakes of Google's, GitHub's and T3's APIs with a scratch script, and ran a second scratch script that
  breaks each rule of the comment watch in a copy of the source and runs the tests nearest it, to see one fail.
- **Should be:** a release step that installs the packed package and runs the package's acceptance checks against those
  fakes, and a step that plants each listed break and fails the build when no test catches it.
- **Belongs in:** jive-abstract-library's build and audit hooks, so every package built from it gets both.

## Checking the Confluence comment source against a live page
- **Ticket:** [jive-sh/skill-sync#29](https://github.com/jive-sh/skill-sync/issues/29) (open) covers this entry.
- **By hand:** before the Confluence source shipped, on 2026-12-03, an agent ran the daemon from a checkout with `HOME` in a
  scratch folder, a local listener standing in for T3's webhook, and the test draft "Comment loop test (delete me)" watched.
  It posted one `@clanker` reply there through Chrome, watched 👀 appear, the delivery arrive and `skill-sync reply` post
  once, and checked `lsappinfo front` after each step. That run found a fault the fakes could not: the gateway types
  `reactionsSummary`'s `containerId` as `ID!`.
- **Should be:** a release check that runs the same loop against a page kept for it, on a Mac with Chrome signed in, and
  fails the release when any step does or when Chrome comes to the front.
- **Belongs in:** skill-sync's release steps, once Jive's pipeline can run a job on a Mac signed in to Confluence.

## Checking that an Expo app's installed build takes each update it is sent
- **Ticket:** [jive-sh/jive-abstract-app-expo#11](https://github.com/jive-sh/jive-abstract-app-expo/issues/11) (open) covers this entry.
- **By hand:** on 2026-12-06, after @jive-sh/app's phone footer said "0.37.0 · Up to date" while 0.38.0 to 0.41.0 had been
  published, an agent pushed a throwaway branch of jive-sh/app whose workflow downloaded the installed production APK
  from EAS, ran it three times on an Android emulator and read expo-updates' log and screenshots; it did the same after
  0.42.0. It also read `eas update:insights` for each update group, and ran jive-sh/server's Phone check-ins workflow
  to see which release phones report.
- **Should be:** a step of every app deploy that, after the update is published, installs the newest build of the
  environment's profile on an emulator, launches it until it runs the just-published update, and fails the release
  when it doesn't; then a later step that reads the server's per-version phone check-ins and reports which phones are
  not on it yet.
- **Belongs in:** jive-abstract-app-expo's deploy hook (the emulator step), and a workflow on the workflow platform for the
  phone check-in read.

## A release stopped by a platform package the registry is slow to list
- **Ticket:** [jive-sh/jive-abstract-library#22](https://github.com/jive-sh/jive-abstract-library/issues/22) (open) covers this entry.
- **By hand:** skill-sync 0.16.0's publish job (jive-sh/skill-sync run 48152422473, 2026-12-08) published all five
  platform packages; npm acknowledged each, but after 15 minutes the registry still did not list
  `@jive-sh/skill-sync@0.16.0-latest-linux-x64`, so the deploy step stopped before publishing the base package. An
  agent polled the registry until it listed and served that package, then re-ran the failed job by hand, which skipped
  the five already listed with this build's bytes and published the base package.
- **Should be:** a deploy that, when a platform package it published is still unlisted at the deadline, schedules its
  own retry of the base publish (the same idempotent step) instead of failing, and fails only when the registry
  refuses a package or lists one with other bytes.
- **Belongs in:** jive-abstract-library's deployer (`src/internal/modules/deployer/impl.ts`), with the retry run as a step
  of the release workflow on the workflow platform.

## Watching skill-sync-service's D1 reads against the free daily limit
- **Ticket:** [jive-sh/skill-sync#34](https://github.com/jive-sh/skill-sync/issues/34) (open) covers this entry.
- **By hand:** on 2026-12-08 the Jive Cloudflare account read 5.6 million D1 rows, over the free plan's 5 million a
  day, and D1 refused every query until the 00:00 UTC reset, which took skill syncing and the dashboard down. Nothing
  warned before the limit; an agent then pulled each query's rows read per day from Cloudflare's D1 analytics by hand
  to find the cause (jive-sh/skill-sync-service 48db48a).
- **Should be:** a scheduled step that reads the account's D1 rows read per query each hour, records them, and flags
  a day on course to pass a set share of the limit, naming the queries that grew.
- **Belongs in:** a workflow on @jive-sh/workflow-platform run by the skill-sync daemon, reading Cloudflare's analytics
  through the Cloudflare connector once it is released.

## Machines' refinement health read by hand
- **Ticket:** [jive-sh/jive-agentic-workflow-skill-refinement#12](https://github.com/jive-sh/jive-agentic-workflow-skill-refinement/issues/12)
  (open) names this entry as replaced by the rebuild.
- **By hand:** on 2026-12-09 an agent read each machine's last report from skill-sync-service's `machine_refinements`
  table with `wrangler d1 execute` to find why fox's Classify failed every run (Jev refused 255 or more sections) and
  why panda's Draft failed (Claude signed out, then its usage limit), and read one machine's run files to find that 1
  of 23 installs scored below the current text. Nothing flags a machine whose step fails on most of its runs.
- **Should be:** a scheduled step that reads every machine's report, flags a step failing on most of a machine's runs
  in the last day with its leading recorded reason, and records it for the dashboard.
- **Belongs in:** skill-sync-service, beside the reports it already stores, as a workflow on @jive-sh/workflow-platform.

## Items whose every candidate deletes a rule only he can remove
- **Ticket:** [jive-sh/jive-agentic-workflow-skill-refinement#12](https://github.com/jive-sh/jive-agentic-workflow-skill-refinement/issues/12)
  (open) names this entry as replaced by the rebuild.
- **By hand:** nothing yet. On 2026-12-09, 9 of one machine's 39 blocked items ended "no candidate applies: it deletes
  a rule no synced skill states after it, which needs his yes", and no step asks him for that yes, so they stay blocked.
- **Should be:** a step that turns each such item into one decision for him (the rule, the item's words, the
  candidate's replacement) in the blockers doc, and requeues the item with his answer as its new input.
- **Belongs in:** the Skill refinement workflow (`src/internal/skill-refinement/workflow/skill-refinement.ts`).

## Restarting jive-daemon on agentic-workspace after the T3 server restarts
- **Ticket:** [jive-sh/jive#42](https://github.com/jive-sh/jive/issues/42) (open) covers this entry.
- **By hand:** on 2026-12-10 at about 06:05 UTC, jive-ssh-sign failed on agentic-workspace with "jive's daemon is not
  running". Only root's jive-daemon was running. The daemon for /Users/alex, which serves its jive-daemon.sock and
  signing-agent.sock, had stopped around a T3 server restart, and nothing started it again. The documented fix,
  `jive upgrade`, can't run as that user, because jive is installed in root's /opt/bun-global. An agent started
  `/opt/bun-global/node_modules/@jive-sh/jive/bin/jive-daemon` by hand with `setsid` at 06:07.
- **Should be:** every user who signs with Jive on a machine has jive-daemon registered to start at login and restart on
  exit (a systemd user unit on Linux), whichever user installed the package.
- **Belongs in:** `@jive-sh/jive`'s daemon registration (the installer in jive-abstract-library), and the machine setup
  that installs jive for each user.

## Enrolling npm trust grants after the target list changes
- **Ticket:** [jive-sh/organization#27](https://github.com/jive-sh/organization/issues/27) (open) covers this entry.
- **By hand:** jive-sh-organization's `npmTrust:syncApprovedGrants` makes the exact publish grants the trusted-publishing
  batch needs from `src/convex/npmTrustTargets.json`, but no deploy step calls it. After 0.10.1 changed the list on
  2026-12-10, an agent ran it with a deploy key (`{"added":21,"packages":33}`), as another agent did on 2026-12-04.
- **Should be:** the organization's deploy calls it after each push that changes the list, and records its answer.
- **Belongs in:** jive-sh-organization's deploy (an after-deploy function), or jive-abstract-organization's deployer if
  the trust list moves into the abstract.

## Reading back an organization's server after its deploy
- **Ticket:** [jive-sh/jive-abstract-organization#47](https://github.com/jive-sh/jive-abstract-organization/issues/47) (open) covers this entry.
- **By hand:** after each jive-sh-organization deploy on 2026-12-10 (0.10.4 to 0.11.0), an agent read the live server
  with the deploy key and a scratch script: its connections, every connector mount's `connection:offers`, the npm trust
  batch, and each installed workflow's `workflows:get` with the package version it came from. The deploy job reports
  success once its push and registration calls return, so nothing else checks that each one answers.
- **Should be:** the deploy reads back what it installed, every connector mount and every workflow installed.ts names at
  the version package.json pins, and fails when one doesn't answer.
- **Belongs in:** jive-abstract-organization's `jive:cicd:deploy` hook, after it registers the workflows.

## An organization's deploy test runs only by hand
- **Ticket:** [jive-sh/jive-abstract-organization#48](https://github.com/jive-sh/jive-abstract-organization/issues/48) (open) covers this entry.
- **By hand:** jive-sh-organization's deploy test (`bun run test`) pushes the organization to a freshly started local
  Convex backend and checks what each kind of caller can reach. The organization's audit hook runs only `tsc`, so CI
  never runs it. On 2026-12-10 agents ran it by hand against backends a scratch script started on 127.0.0.1, because
  `convex dev` starts its local backend on every interface. That is how a push timing out on a cold backend was found.
- **Should be:** the audit starts a fresh local backend on 127.0.0.1, runs the deploy test against it and stops it, so
  such a push fails the build.
- **Belongs in:** jive-abstract-organization's `jive:cicd:audit` hook, for every organization.

## Removing nested copies of jive-abstract-connector from an organization's lockfile
- **Ticket:** [jive-sh/jive-abstract-organization#49](https://github.com/jive-sh/jive-abstract-organization/issues/49) (open) covers this entry.
- **By hand:** when the connectors moved to a new jive-abstract-connector, bun kept the old version nested under each
  provider abstract that depends on it by range (96 lines of jive-sh-organization's bun.lock on 2026-12-10), so the
  server bundled two copies of the abstract. An agent deleted those lines, reinstalled and checked that one copy was
  left.
- **Should be:** an organization never ships a second copy: its install or audit finds one and fails or removes it.
- **Belongs in:** jive-abstract-organization's audit hook and its dependency preparation, which jive-sh/jive's
  prepare-dependency-lock action runs.

## Turning on the Discord bot's Message Content intent
- **Ticket:** [jive-sh/skill-sync#30](https://github.com/jive-sh/skill-sync/issues/30) (open) covers this entry.
- **By hand:** on 2026-12-15 an agent turned on the comment watch bot's limited Message Content intent with one
  `PATCH /applications/@me` (flags 0 to 524288), so a person's message in the bot's thread is read without a mention.
  Until then `skill-sync watching` said the bot could not read those.
- **Should be:** the Discord source turns the intent on itself, through the same API and the bot's own token, the
  first time a read finds it off, and records that it did.
- **Belongs in:** skill-sync's Discord comment source (`src/internal/comment-watch/source/discord-channel/`).

## Mutation checks run on throwaway CI branches
- **Ticket:** [jive-sh/skill-sync#31](https://github.com/jive-sh/skill-sync/issues/31) (open) covers this entry.
- **By hand:** to show that a test catches the defect it guards, an agent commits a deliberate break to a branch of its
  own (`ci/<change>-mutation-<what>`), pushes it, and reads the failing tests off its run, one branch per break. On
  2026-12-17 the comment watch's explicit-tag rule was checked this way on every source, and the check-ins and Blocked
  posts of 0.31.19 with twelve breaks. Two of those ran twice: the build treats an unused import as an error, so the
  first run of a break that left one unused failed before any test ran.
- **Should be:** each guarded rule declares its breaks and the tests that must fail; CI applies each break to a copy of
  the source, requires those tests to fail, and keeps the copy out of what is built and published.
- **Belongs in:** skill-sync's `jive:cicd:audit` script first; the shared pipeline (jive-sh/jive) once a second package
  needs it, which changes what every Jive package runs and needs Alex's approval.
