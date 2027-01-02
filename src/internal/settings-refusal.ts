import { Option } from "effect";
import type { ControlRequest, Reply } from "./control";

/**
 * What a daemon whose settings file it cannot use still does: it keeps upgrading, because a newer version may be the one
 * that explains the problem or no longer has it, and it answers every request with the settings error, so the CLI says
 * what to fix. It does nothing else (no sync, sign-in or report) and checks the file every `recheckMs`; once the file
 * is usable it calls `restart`, so the service manager starts a daemon that reads it from the beginning.
 *
 * Resolves false, having started nothing, when another daemon holds the control socket, as `serve` does.
 */
export async function runWhileSettingsRefused(input: {
  readonly refusal: string;
  readonly serve: (handle: (message: ControlRequest, reply: Reply) => void) => Promise<unknown>;
  readonly upgrade: () => void;
  /** The settings error now, or undefined once the file is usable. */
  readonly recheck: () => string | undefined;
  readonly restart: () => void;
  readonly recheckMs: number;
  readonly every?: (run: () => void, ms: number) => void;
}): Promise<boolean> {
  console.error(input.refusal);
  let refusal = input.refusal;
  if (await input.serve((_message, reply) => reply.send({ type: "error", message: refusal })) === false) return false;
  input.upgrade();
  const schedule = Option.getOrElse(Option.fromUndefinedOr(input.every), () => (run: () => void, ms: number) => {
    setInterval(run, ms);
  });
  schedule(() => {
    Option.match(Option.fromUndefinedOr(input.recheck()), {
      onNone: () => { input.restart(); },
      onSome: (now) => { refusal = now; },
    });
  }, input.recheckMs);
  return true;
}
