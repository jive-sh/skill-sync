import { expect, test } from "bun:test";
import { Option } from "effect";
import type { ControlEvent, ControlRequest, Reply } from "./control";
import { runWhileSettingsRefused } from "./settings-refusal";

/** A daemon whose settings are refused, with every outside effect recorded in the order it happened. */
function refusedDaemon(input: { readonly refusal: string; readonly socketTaken?: boolean; readonly rechecks: ReadonlyArray<Option.Option<string>> }) {
  const steps: string[] = [];
  let handle: Option.Option<(message: ControlRequest, reply: Reply) => void> = Option.none();
  let tick: Option.Option<() => void> = Option.none();
  const rechecks = [...input.rechecks];
  const started = runWhileSettingsRefused({
    refusal: input.refusal,
    serve: async (handler) => {
      steps.push("serve");
      if (input.socketTaken) return false;
      handle = Option.some(handler);
      return {};
    },
    upgrade: () => steps.push("upgrade"),
    recheck: () => Option.getOrUndefined(Option.flatten(Option.fromUndefinedOr(rechecks.shift()))),
    restart: () => steps.push("restart"),
    recheckMs: 10_000,
    every: (run, ms) => {
      steps.push(`every ${ms}`);
      tick = Option.some(run);
    },
  });
  const ask = (message: ControlRequest): ControlEvent[] => {
    const sent: ControlEvent[] = [];
    Option.getOrThrow(handle)(message, { send: (event) => sent.push(event) });
    return sent;
  };
  return { started, steps, ask, tick: () => Option.getOrThrow(tick)() };
}

const RETIRED = '/root/.jive/skill-sync.json still has "machine": "decomp-project-image-build".';

test("a settings file the daemon cannot use still lets it upgrade, and every request gets the settings error", async () => {
  const daemon = refusedDaemon({ refusal: RETIRED, rechecks: [] });
  expect(await daemon.started).toBe(true);
  expect(daemon.steps).toEqual(["serve", "upgrade", "every 10000"]);
  expect(daemon.ask({ type: "list" })).toEqual([{ type: "error", message: RETIRED }]);
  expect(daemon.ask({ type: "login", id: "agenticloud" })).toEqual([{ type: "error", message: RETIRED }]);
});

test("the daemon restarts once the file is fixed, and until then answers with the file's latest problem", async () => {
  const daemon = refusedDaemon({ refusal: RETIRED, rechecks: [Option.some("/root/.jive/skill-sync.json needs an endpoint"), Option.none()] });
  await daemon.started;
  daemon.tick();
  expect(daemon.steps).not.toContain("restart");
  expect(daemon.ask({ type: "list" })).toEqual([{ type: "error", message: "/root/.jive/skill-sync.json needs an endpoint" }]);
  daemon.tick();
  expect(daemon.steps.at(-1)).toBe("restart");
});

test("a second daemon whose settings are refused stands down without upgrading", async () => {
  const daemon = refusedDaemon({ refusal: RETIRED, socketTaken: true, rechecks: [] });
  expect(await daemon.started).toBe(false);
  expect(daemon.steps).toEqual(["serve"]);
});
