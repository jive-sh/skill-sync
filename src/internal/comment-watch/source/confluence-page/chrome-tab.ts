/**
 * THE PERSON'S OWN SIGNED-IN GOOGLE CHROME, AS A WAY TO REACH ONE SITE: code run in a background tab already open on the site's
 * origin, so a request made there carries their session and no token exists. Chrome is driven through Apple Events
 * (`osascript`): this never creates, selects or navigates a tab and never brings Chrome to the front.
 *
 * Ported from `@ozyman42/confluence-review-loop`'s `chrome-tab` module, which is never published to npm and so can't be
 * imported; the site is a setting here rather than a constant there.
 */
import { Effect, Option, Schema } from 'effect';
import { runCommand } from '../../../agents/command';
import { ServiceUnavailable } from '../interface';

/** How long one Apple Event to Chrome may take before the tab counts as not answering (a frozen background tab). */
const APPLE_EVENT_TIMEOUT_MS = 5_000;
/** How long a script may run in the tab before its result is given up on. */
const SCRIPT_TIMEOUT_MS = 60_000;
const RESULT_POLL_MS = 100;
/** What the execute script answers instead of running code in a tab the person is looking at. */
const TAB_IS_SELECTED = '__skill_sync_tab_is_selected__';
const STARTED = '__skill_sync_started__';

export interface BrowserTab {
  readonly windowId: number;
  readonly tabId: number;
  readonly url: string;
}

const ChromeTabs = Schema.fromJsonString(Schema.Struct({
  running: Schema.Boolean,
  tabs: Schema.Array(Schema.Struct({ windowId: Schema.Finite, tabId: Schema.Finite, url: Schema.String, selected: Schema.Boolean })),
}));

const ScriptOutcome = Schema.fromJsonString(Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), value: Schema.Unknown }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]));

/** Lists Chrome's tabs without launching it: `running()` is checked first. Reading tabs changes nothing selected or focused. */
const LIST_TABS = `function run() {
  const chrome = Application("Google Chrome");
  if (!chrome.running()) return JSON.stringify({ running: false, tabs: [] });
  const tabs = [];
  chrome.windows().forEach((w) => {
    const selectedId = Number(w.activeTab().id());
    w.tabs().forEach((t) => tabs.push({ windowId: Number(w.id()), tabId: Number(t.id()), url: String(t.url()), selected: Number(t.id()) === selectedId }));
  });
  return JSON.stringify({ running: true, tabs });
}`;

/**
 * Runs argv[2] as JavaScript in tab argv[1] of window argv[0]. `execute` leaves the tab unselected and Chrome in the back
 * (`make new tab` and setting a tab's URL both bring Chrome to the front, so neither is used). With argv[3] set, a tab the
 * person is looking at (its window's selected tab) is refused.
 */
const EXECUTE = `function run(argv) {
  const w = Application("Google Chrome").windows.byId(Number(argv[0]));
  if (argv[3] && Number(w.activeTab().id()) === Number(argv[1])) return "${TAB_IS_SELECTED}";
  const result = w.tabs.byId(Number(argv[1])).execute({ javascript: argv[2] });
  return result === undefined || result === null ? "" : String(result);
}`;

const utf8Base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

export class ChromeTab {
  private maybeTab = Option.none<BrowserTab>();
  private readonly service: string;

  constructor(private readonly input: {
    /** The site's origin, such as `https://transcore.jira.com`: only its tabs are used. */
    readonly origin: string;
    /** Names the service in failures. */
    readonly service: string;
    readonly home: string;
    /** The platform it runs on: Apple Events exist only on macOS. */
    readonly platform?: NodeJS.Platform;
  }) {
    this.service = input.service;
  }

  /**
   * Runs `asyncFunctionBody` (the body of an async JavaScript function) in a background tab on the origin and returns what it
   * resolves to, which must be JSON-serializable. The tab is reused across calls; another is picked when it stops answering.
   */
  *run(asyncFunctionBody: string): Effect.fn.Return<unknown, ServiceUnavailable> {
    const platform = Option.getOrElse(Option.fromUndefinedOr(this.input.platform), () => process.platform);
    if (platform !== 'darwin') {
      return yield* this.unavailable(`${this.service} is reached through Google Chrome on macOS, and this machine runs ${platform}`);
    }
    const key = `k${Date.now()}${Math.floor(Math.random() * 1e9)}`;
    const tab = yield* this.startIn(this.startScript({ key, asyncFunctionBody }));
    const deadline = Date.now() + SCRIPT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const raw = yield* this.execute({ tab, javascript: collectScript(key), refuseSelected: false });
      if (raw !== '') {
        const outcome = yield* Effect.mapError(Schema.decodeUnknownEffect(ScriptOutcome)(raw), (e) => this.failure(`unreadable result from the tab: ${e.message.slice(0, 200)}`));
        if (!outcome.ok) return yield* this.unavailable(`the request failed in the Chrome tab: ${outcome.error.slice(0, 300)}`);
        return outcome.value;
      }
      yield* Effect.sleep(RESULT_POLL_MS);
    }
    return yield* this.unavailable(`no result from the Chrome tab after ${SCRIPT_TIMEOUT_MS / 1000}s`);
  }

  /** Page code that starts the function and keeps its outcome under `key`; it answers STARTED only on the origin. */
  private startScript(input: { readonly key: string; readonly asyncFunctionBody: string }): string {
    return `(() => {
  if (location.origin !== ${JSON.stringify(this.input.origin)}) return "wrong origin: " + location.origin;
  window.__skillSync = window.__skillSync || {};
  const source = new TextDecoder().decode(Uint8Array.from(atob("${utf8Base64(input.asyncFunctionBody)}"), (c) => c.charCodeAt(0)));
  (async () => {
    try {
      const value = await new Function("return (async () => {" + source + "\\n})()")();
      window.__skillSync["${input.key}"] = { ok: true, value };
    } catch (e) {
      window.__skillSync["${input.key}"] = { ok: false, error: String((e && e.stack) || e) };
    }
  })();
  return "${STARTED}";
})()`;
  }

  /** Starts the script in the remembered tab, else in the first background tab on the origin that answers. */
  private *startIn(start: string): Effect.fn.Return<BrowserTab, ServiceUnavailable> {
    if (Option.isSome(this.maybeTab)) {
      const remembered = this.maybeTab.value;
      const answer = yield* Effect.result(Effect.gen(() => this.execute({ tab: remembered, javascript: start, refuseSelected: true })));
      if (answer._tag === 'Success' && answer.success === STARTED) return remembered;
    }
    const tab = yield* this.answeringTab();
    const answer = yield* this.execute({ tab, javascript: start, refuseSelected: true });
    if (answer !== STARTED) {
      this.maybeTab = Option.none();
      return yield* this.unavailable(`the Chrome tab did not start the request (it answered ${JSON.stringify(answer).slice(0, 100)})`);
    }
    return tab;
  }

  private *answeringTab(): Effect.fn.Return<BrowserTab, ServiceUnavailable> {
    const raw = yield* this.osascript({ script: LIST_TABS, args: [] });
    const listing = yield* Effect.mapError(Schema.decodeUnknownEffect(ChromeTabs)(raw), (e) => this.failure(`could not read Chrome's tabs: ${e.message.slice(0, 200)}`));
    if (!listing.running) return yield* this.unavailable('Google Chrome is not running');
    const candidates = listing.tabs.filter((t) => t.url.startsWith(`${this.input.origin}/`) && !t.selected);
    if (candidates.length === 0) {
      return yield* this.unavailable(`no background Chrome tab is open on ${this.input.origin} (a tab you are looking at is never used): open any page of it in a tab and switch away from it`);
    }
    for (const candidate of candidates) {
      const tab = { windowId: candidate.windowId, tabId: candidate.tabId, url: candidate.url };
      const answer = yield* Effect.result(Effect.gen(() => this.execute({ tab, javascript: "'alive'", refuseSelected: true })));
      if (answer._tag === 'Success' && answer.success === 'alive') {
        this.maybeTab = Option.some(tab);
        return tab;
      }
    }
    this.maybeTab = Option.none();
    return yield* this.unavailable(`none of the ${candidates.length} background Chrome tabs on ${this.input.origin} answered (Chrome may have frozen them to save memory); switching to one for a moment wakes it`);
  }

  private *execute(input: { readonly tab: BrowserTab; readonly javascript: string; readonly refuseSelected: boolean }): Effect.fn.Return<string, ServiceUnavailable> {
    return yield* this.osascript({ script: EXECUTE, args: [String(input.tab.windowId), String(input.tab.tabId), input.javascript, ...(input.refuseSelected ? ['refuse-selected'] : [])] });
  }

  private *osascript(input: { readonly script: string; readonly args: ReadonlyArray<string> }): Effect.fn.Return<string, ServiceUnavailable> {
    const ran = yield* Effect.promise(() => runCommand({
      command: '/usr/bin/osascript', args: ['-l', 'JavaScript', '-e', input.script, ...input.args], env: process.env, cwd: this.input.home, timeoutMs: APPLE_EVENT_TIMEOUT_MS,
    }));
    const maybeFailure = Option.fromUndefinedOr(ran.failure);
    if (Option.isSome(maybeFailure) || ran.status !== 0) {
      const detail = Option.getOrElse(maybeFailure, () => `osascript exited ${String(ran.status)}`);
      return yield* this.unavailable(`Chrome did not answer (${detail}): ${ran.stderr.trim().slice(0, 200)}`);
    }
    return ran.stdout.replace(/\n$/, '');
  }

  private failure(reason: string): ServiceUnavailable {
    return new ServiceUnavailable({ service: this.service, reason, plain: reason });
  }

  private unavailable(reason: string): Effect.Effect<never, ServiceUnavailable> {
    return Effect.fail(this.failure(reason));
  }
}

const collectScript = (key: string) =>
  `(() => { const r = window.__skillSync && window.__skillSync["${key}"]; if (!r) return ""; delete window.__skillSync["${key}"]; return JSON.stringify(r); })()`;
