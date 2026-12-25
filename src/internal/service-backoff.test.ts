import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "./config";
import { fetchServer, refusalReason, ServiceRefused, WaitingForService } from "./server";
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
