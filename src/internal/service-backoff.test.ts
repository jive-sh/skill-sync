import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option } from "effect";
import type { Config } from "./config";
import { FolderReports, serviceWait } from "./folder-reports";
import { register } from "./folders";
import { describeNoSession, fetchServer, refusalReason, ServiceRefused, startMachineSession, WaitingForService } from "./server";
import { FIRST_WAIT_MS, LONGEST_WAIT_MS, retryAfterMs, ServiceBackoff } from "./service-backoff";
import { syncOnce } from "./sync";

const NOW = Date.parse("2026-12-25T16:24:00Z");

/** Cloudflare's answer to a request over the Workers Free plan's daily limit (Error 1027), as the daemon logged it: about 1,400 lines. */
const RATE_LIMITED_PAGE = [
  "",
  "\t<!doctype html>",
  "<html class=\"no-js\" lang=\"en-US\">",
  "    <head>",
  "        <title>",
  "            This website has been temporarily rate limited |",
  "            skill-sync.jive.sh | Cloudflare",
  "        </title>",
  ...Array.from({ length: 1_400 }, (_, line) => `            #cf-wrapper .line-${line} { margin: 0; }`),
  "</html>",
].join("\n");
/** D1's answer once the account has read its free 5 million rows for the day, as the service passed it on. */
const D1_LIMIT = JSON.stringify({ error: "Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue. See https://developers.cloudflare.com/d1/platform/limits/ for more details." });

/** A service answering each request with the next scripted answer, counting the requests it received. */
function scriptedService(answers: Array<{ readonly status: number; readonly body: string; readonly headers?: Record<string, string> }>) {
  const received: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      received.push(`${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`);
      const answer = answers.shift() ?? { status: 200, body: JSON.stringify({ files: [], cursor: 0 }) };
      return new Response(answer.body, { status: answer.status, ...(answer.headers === undefined ? {} : { headers: answer.headers }) });
    },
  });
  return { server, received, endpoint: `http://127.0.0.1:${server.port}` };
}

const running: Array<{ stop: () => void }> = [];
afterEach(() => {
  for (const server of running.splice(0)) server.stop();
});

const configFor = (input: { readonly endpoint: string; readonly serviceBackoff: ServiceBackoff }): Config =>
  ({ endpoint: input.endpoint, exclude: ["synced"], token: "session-token", machineKey: "machine-key", serviceBackoff: input.serviceBackoff });

test("each refusal in a row doubles the wait from 30 s up to 30 min, and the first other answer ends it", () => {
  let clock = NOW;
  const backoff = new ServiceBackoff(() => clock);
  const waits = Array.from({ length: 9 }, () => backoff.refused({ retryAfter: null }).waitMs);
  expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000, 1_800_000]);
  expect(backoff.waitMs()).toBe(LONGEST_WAIT_MS);
  clock += 60_000;
  expect(backoff.waitMs()).toBe(LONGEST_WAIT_MS - 60_000);
  backoff.answered();
  expect(backoff.waitMs()).toBe(0);
  expect(backoff.refused({ retryAfter: null }).waitMs).toBe(FIRST_WAIT_MS);
});

test("a wait ends at the time its refusal set, and none holds once that passes or the service answers", () => {
  let clock = NOW;
  const backoff = new ServiceBackoff(() => clock);
  expect(backoff.waitEndsAt()).toEqual(Option.none());
  const { until } = backoff.refused({ retryAfter: null });
  clock += FIRST_WAIT_MS - 1;
  expect(backoff.waitEndsAt()).toEqual(Option.some(until));
  clock += 1;
  expect(backoff.waitEndsAt()).toEqual(Option.none());
  backoff.refused({ retryAfter: null });
  backoff.answered();
  expect(backoff.waitEndsAt()).toEqual(Option.none());
});

test.each([
  { name: "seconds longer than the doubled wait", header: "3600", waitMs: 3_600_000 },
  { name: "seconds shorter than the doubled wait", header: "5", waitMs: FIRST_WAIT_MS },
  { name: "an HTTP date", header: "Fri, 25 Dec 2026 17:24:00 GMT", waitMs: 3_600_000 },
  { name: "a date already passed", header: "Fri, 25 Dec 2026 16:00:00 GMT", waitMs: FIRST_WAIT_MS },
  { name: "more than a day", header: String(2 * 24 * 60 * 60), waitMs: FIRST_WAIT_MS },
  { name: "words it cannot read", header: "soon", waitMs: FIRST_WAIT_MS },
])("a Retry-After of $name: the first refusal waits $waitMs ms", ({ header, waitMs }) => {
  expect(new ServiceBackoff(() => NOW).refused({ retryAfter: header }).waitMs).toBe(waitMs);
});

test("a Retry-After is read as seconds or an HTTP date, and none is undefined", () => {
  expect(retryAfterMs({ header: null, now: NOW })).toBeUndefined();
  expect(retryAfterMs({ header: " 120 ", now: NOW })).toBe(120_000);
  expect(retryAfterMs({ header: "Fri, 25 Dec 2026 16:25:00 GMT", now: NOW })).toBe(60_000);
});

test.each([
  { name: "Cloudflare's rate-limit page", text: RATE_LIMITED_PAGE, reason: "This website has been temporarily rate limited | skill-sync.jive.sh | Cloudflare" },
  { name: "a JSON error", text: D1_LIMIT, reason: JSON.parse(D1_LIMIT).error },
  { name: "plain text over several lines", text: "upstream\n  timed out\n", reason: "upstream timed out" },
  { name: "a long answer", text: "x".repeat(5_000), reason: `${"x".repeat(300)}…` },
])("a refusal's reason is one line of at most 300 characters: $name", ({ text, reason }) => {
  expect(refusalReason(text)).toBe(reason);
});

test.each([{ status: 429 }, { status: 503 }])("a registration refusal ($status) pauses idle folders without hiding manual warnings", async ({ status }) => {
  const service = scriptedService([{ status, body: "retry later" }]);
  running.push(service.server);
  let clock = NOW;
  const backoff = new ServiceBackoff(() => clock);
  const config = configFor({ endpoint: service.endpoint, serviceBackoff: backoff });
  const reports = new FolderReports();
  const folders = ["/idle", "/manual", "/new"];
  const manual = { folder: "/manual", state: "attention", recovery: "manual", detail: "A folder occupies demo/SKILL.md" } as const;
  reports.changed(manual);
  reports.current("/idle");
  const sent: ReturnType<FolderReports["current"]>[] = [];
  const wait = () => reports.serviceWaitMs({ backoff, folders, send: (status) => sent.push(status) });
  expect(wait()).toBe(0);
  expect(sent).toEqual([]);
  await expect(register(config, { folders: folders.map((path) => ({ path, skills: [] })) })).rejects.toBeInstanceOf(ServiceRefused);
  expect(wait()).toBe(FIRST_WAIT_MS);
  expect(wait()).toBe(FIRST_WAIT_MS);
  expect(sent).toEqual(["/idle", "/new"].map((folder) => ({ type: "status" as const, folder, ...serviceWait })));
  expect(reports.current("/manual")).toEqual({ type: "status", ...manual });
  expect(reports.current("/idle")).toEqual({ type: "status", folder: "/idle", ...serviceWait });
  expect(service.received).toEqual(["POST /folders"]);
  clock += FIRST_WAIT_MS;
  expect(wait()).toBe(0);
  expect(sent).toHaveLength(2);
  expect(reports.changed({ folder: "/idle", state: "idle" })).toEqual(Option.some({ type: "status", folder: "/idle", state: "idle" }));
});

test("a 429 is one line naming status, route and reason, and nothing is sent until its wait ends", async () => {
  const service = scriptedService([
    { status: 429, body: RATE_LIMITED_PAGE },
    { status: 503, body: "Service Unavailable" },
    { status: 200, body: JSON.stringify({ files: [], cursor: 7 }) },
    { status: 500, body: D1_LIMIT },
  ]);
  running.push(service.server);
  let clock = NOW;
  const config = configFor({ endpoint: service.endpoint, serviceBackoff: new ServiceBackoff(() => clock) });

  const first = await fetchServer(config, "/files?since=5427").catch((cause: unknown) => cause);
  expect(first).toBeInstanceOf(ServiceRefused);
  const message = (first as ServiceRefused).message;
  expect(message).toBe("GET /files?since=5427: HTTP 429 (This website has been temporarily rate limited | skill-sync.jive.sh | Cloudflare); "
    + "refusal 1 in a row, so the next request to the service waits 30 s, until 2026-12-25T16:24:30.000Z");
  expect(message).not.toContain("\n");

  // Inside the wait every request is held: the service receives nothing more.
  clock += FIRST_WAIT_MS - 1;
  expect(await fetchServer(config, "/folders", { method: "POST" }).catch((cause: unknown) => cause)).toBeInstanceOf(WaitingForService);
  expect(service.received).toEqual(["GET /files?since=5427"]);

  // At its end one request goes; a second refusal in a row waits twice as long.
  clock += 1;
  const second = await fetchServer(config, "/files?since=5427").catch((cause: unknown) => cause);
  expect((second as ServiceRefused).message).toContain("HTTP 503 (Service Unavailable); refusal 2 in a row, so the next request to the service waits 60 s");
  clock += 60_000;

  // The first answer that is not a refusal ends the wait, and the next refusal waits 30 s again.
  expect((await fetchServer(config, "/files?since=5427")).status).toBe(200);
  const third = await fetchServer(config, "/files?since=7").catch((cause: unknown) => cause);
  expect((third as ServiceRefused).message).toBe(`GET /files?since=7: HTTP 500 (${JSON.parse(D1_LIMIT).error}); `
    + "refusal 1 in a row, so the next request to the service waits 30 s, until 2026-12-25T16:26:00.000Z");
  expect(service.received).toHaveLength(4);
});

test("a cycle over several folders sends one request when the service refuses, and later folders send none", async () => {
  const service = scriptedService([{ status: 429, body: RATE_LIMITED_PAGE }]);
  running.push(service.server);
  const config = configFor({ endpoint: service.endpoint, serviceBackoff: new ServiceBackoff(() => NOW) });
  const home = mkdtempSync(join(tmpdir(), "skill-sync-test-"));
  try {
    const failures: string[] = [];
    for (const folder of ["a", "b", "c", "d"]) {
      await syncOnce(config, join(home, folder), { cursor: 5427, known: {}, skills: ["jive"] }, new Set(["jive"]))
        .catch((cause: unknown) => failures.push(cause instanceof Error ? cause.constructor.name : String(cause)));
    }
    expect(failures).toEqual(["ServiceRefused", "WaitingForService", "WaitingForService", "WaitingForService"]);
    expect(service.received).toEqual(["GET /files?since=5427"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const D1_REASON: string = JSON.parse(D1_LIMIT).error;
const SIGNED_OUT = "this machine is signed out; run `skill-sync login` first";
const NOT_SIGNING = { publicKey: "machine-key", sign: () => Promise.reject(new Error("the service refused before any challenge was signed")) };

test("a saved sign-in whose session the service refuses with HTTP 500 is still signed in, and says why and when it tries again", async () => {
  const service = scriptedService([{ status: 500, body: D1_LIMIT }]);
  running.push(service.server);
  const config = configFor({ endpoint: service.endpoint, serviceBackoff: new ServiceBackoff(() => NOW) });
  const answer = (cause: unknown): string => describeNoSession({
    tokenOfAnotherMachine: undefined, sessionRefusal: undefined, holdsSignIn: true, sessionStartFailure: { cause, nextTryAt: NOW + FIRST_WAIT_MS }, now: NOW,
  });

  const refusal = await startMachineSession({ config, machine: NOT_SIGNING, retiredKey: undefined }).catch((cause: unknown) => cause);
  expect(refusal).toBeInstanceOf(ServiceRefused);
  expect(answer(refusal)).toBe(`this machine is still signed in, but the Skill Sync service refused to start a session: ${D1_REASON.slice(0, -1)}. `
    + "The daemon tries again by itself at 2026-12-25 16:24:30 UTC, in 30 s; nothing needs to be run.");

  // Inside the wait the next start sends nothing; on its own it can only say an earlier request was refused.
  const held = await startMachineSession({ config, machine: NOT_SIGNING, retiredKey: undefined }).catch((cause: unknown) => cause);
  expect(held).toBeInstanceOf(WaitingForService);
  expect(answer(held)).toBe("this machine is still signed in, but the Skill Sync service refused an earlier request from this machine. "
    + "The daemon tries again by itself at 2026-12-25 16:24:30 UTC, in 30 s; nothing needs to be run.");
  expect(service.received).toEqual(["POST /cli/session-challenges"]);
});

const D1_REFUSAL = new ServiceRefused({
  route: "POST /cli/session-challenges", status: 500, reason: D1_REASON, wait: Option.some({ refusalsInARow: 12, waitMs: 1_800_000, until: NOW + 1_800_000 }),
});
const ANOTHER_MACHINE = "The token in ~/.jive/skill-sync-token.json was issued to \"panda\", not to this computer's Jive machine key.";
const NO_ID = "could not start a session: this machine has no ID; give it one on the dashboard";

test.each([
  { name: "no sign-in", holdsSignIn: false, tokenOfAnotherMachine: undefined, sessionRefusal: undefined, sessionStartFailure: undefined, answer: SIGNED_OUT },
  {
    name: "no sign-in after a failed start", holdsSignIn: false, tokenOfAnotherMachine: undefined, sessionRefusal: undefined,
    sessionStartFailure: { cause: D1_REFUSAL, nextTryAt: NOW + 1_800_000 }, answer: SIGNED_OUT,
  },
  {
    name: "another machine's token", holdsSignIn: true, tokenOfAnotherMachine: ANOTHER_MACHINE, sessionRefusal: NO_ID,
    sessionStartFailure: { cause: D1_REFUSAL, nextTryAt: NOW + 1_800_000 }, answer: ANOTHER_MACHINE,
  },
  {
    name: "a refusal the service states", holdsSignIn: true, tokenOfAnotherMachine: undefined, sessionRefusal: NO_ID,
    sessionStartFailure: { cause: D1_REFUSAL, nextTryAt: NOW + 1_800_000 }, answer: NO_ID,
  },
  {
    name: "a first start still under way", holdsSignIn: true, tokenOfAnotherMachine: undefined, sessionRefusal: undefined, sessionStartFailure: undefined,
    answer: "this machine is signed in, and the daemon is starting a session with the Skill Sync service; try again in a few seconds",
  },
  {
    name: "the service's refusal 12 in a row", holdsSignIn: true, tokenOfAnotherMachine: undefined, sessionRefusal: undefined,
    sessionStartFailure: { cause: D1_REFUSAL, nextTryAt: NOW + 1_800_000 },
    answer: `this machine is still signed in, but the Skill Sync service refused to start a session: ${D1_REASON.slice(0, -1)}. `
      + "The daemon tries again by itself at 2026-12-25 16:54:00 UTC, in 30 min; nothing needs to be run.",
  },
  {
    name: "a next try already under way", holdsSignIn: true, tokenOfAnotherMachine: undefined, sessionRefusal: undefined,
    sessionStartFailure: { cause: D1_REFUSAL, nextTryAt: NOW - 1 },
    answer: `this machine is still signed in, but the Skill Sync service refused to start a session: ${D1_REASON.slice(0, -1)}. `
      + "The daemon is trying again now, by itself; nothing needs to be run.",
  },
  {
    name: "jive-daemon not running", holdsSignIn: true, tokenOfAnotherMachine: undefined, sessionRefusal: undefined,
    sessionStartFailure: { cause: new Error("jive-daemon is not running on this computer: run `jive upgrade`, which installs and starts the current jive-daemon"), nextTryAt: NOW + FIRST_WAIT_MS },
    answer: "this machine is still signed in, but no session is running: jive-daemon is not running on this computer: run `jive upgrade`, which installs "
      + "and starts the current jive-daemon. The daemon tries again by itself at 2026-12-25 16:24:30 UTC, in 30 s.",
  },
])("with no session, a command answers for $name", ({ holdsSignIn, tokenOfAnotherMachine, sessionRefusal, sessionStartFailure, answer }) => {
  expect(describeNoSession({ tokenOfAnotherMachine, sessionRefusal, holdsSignIn, sessionStartFailure, now: NOW })).toBe(answer);
});

test("a refusal with a Retry-After holds requests until then", async () => {
  const service = scriptedService([{ status: 429, body: "slow down", headers: { "retry-after": "600" } }]);
  running.push(service.server);
  let clock = NOW;
  const config = configFor({ endpoint: service.endpoint, serviceBackoff: new ServiceBackoff(() => clock) });
  expect(((await fetchServer(config, "/files?since=1").catch((cause: unknown) => cause)) as ServiceRefused).message).toContain("waits 10 min");
  clock += 599_999;
  expect(await fetchServer(config, "/files?since=1").catch((cause: unknown) => cause)).toBeInstanceOf(WaitingForService);
  clock += 1;
  expect((await fetchServer(config, "/files?since=1")).status).toBe(200);
  expect(service.received).toHaveLength(2);
});
