import { Array as EffectArray, Option, Predicate } from "effect";
import type { Config } from "./config";
import { describeWait, isServiceOverloaded, type Wait } from "./service-backoff";
import type { JiveMachine } from "./jive-daemon";
import type { RetiredMachineKey } from "./machine";
import {
  MACHINE_KEY_HEADER, MACHINE_MISMATCH_STATUS, machineSessionMessage, SESSION_ENDED_ERROR, signInClaimMessage, UPGRADE_REQUIRED_STATUS,
  type MachineSession, type MachineSessionRequest, type SessionChallenge, type SignInClaim, type SignInClaimRequest,
  type SignInRequest, type SignInRequestCreated,
} from "./wire";

/**
 * Requests to the skill-sync service, signed with this machine's token.
 *
 * Every request goes through `fetchServer`, so a token the server no longer accepts, or one issued to another
 * machine, is noticed the same way whichever request hits it first.
 */

/**
 * The server answered 401 to a session token it no longer holds because a newer session of the same sign-in started
 * (`SESSION_ENDED_ERROR`): the device token still works, so the daemon starts another session.
 */
export class SessionEnded extends Error {
  constructor(message: string, readonly token: string) {
    super(message);
  }
}

/** The server answered 401 otherwise: the sign-in was revoked or is unknown, so no retry with its tokens can succeed. */
export class TokenRejected extends Error {
  constructor(message: string, readonly token: string) {
    super(message);
  }
}

/**
 * The server answered that the token belongs to the machine `tokenMachine` (its ID), not to this machine's key: most
 * often a token file copied from another computer. No request with it can succeed, and the token is still that other
 * machine's, so it must not be revoked from here.
 */
export class TokenOfAnotherMachine extends Error {
  constructor(readonly tokenMachine: string, readonly token: string) {
    super(`this machine's token belongs to "${tokenMachine}"`);
  }
}

/** The server refused this daemon as one from before machine keys: only an upgrade helps. */
export class UpgradeRequired extends Error {}

/**
 * The server refused a request. The message is one line: the route, the status and the reason the answer gives
 * (`refusalReason`), never the whole answer, which for a request over Cloudflare's limit is a page of about 1,400 lines.
 * With a `wait`, the refusal was for the service's load or its fault (`isServiceOverloaded`), and every request waits for it.
 */
export class ServiceRefused extends Error {
  constructor(readonly refusal: { readonly route: string; readonly status: number; readonly reason: string; readonly wait: Option.Option<Wait> }) {
    super(`${refusal.route}: HTTP ${refusal.status} (${refusal.reason})${Option.match(refusal.wait, {
      onNone: () => "",
      onSome: (wait) => `; refusal ${wait.refusalsInARow} in a row, so the next request to the service waits ${describeWait(wait.waitMs)}, until ${new Date(wait.until).toISOString()}`,
    })}`);
  }
}

/** A request not sent because the service refused an earlier one for its load or its fault, and that wait has not ended. */
export class WaitingForService extends Error {
  constructor(readonly route: string, readonly waitMs: number) {
    super(`${route}: not sent, since the service refused an earlier request; the next request waits ${describeWait(waitMs)}`);
  }
}

/** True when `cause` started the wait after a refusal, or was held by it: nothing more should be sent until it ends. */
export const isServiceWait = (cause: unknown): boolean =>
  cause instanceof WaitingForService || (cause instanceof ServiceRefused && Option.isSome(cause.refusal.wait));

/** The most of an answer's own words a refusal's message carries. */
const REASON_CHARS = 300;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value);

/** The `error` a JSON answer names. */
const errorOf = (text: string): Option.Option<string> => {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return Option.none();
    return Option.filter(Option.fromUndefinedOr(parsed["error"]), Predicate.isString);
  } catch {
    return Option.none();
  }
};

const titleOf = (text: string): Option.Option<string> =>
  Option.flatMap(
    Option.fromNullOr(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)),
    (match) => Option.filter(EffectArray.get(match, 1), Predicate.isString),
  );

/**
 * What a refused answer says, as one line of at most `REASON_CHARS` characters: its JSON `error`, else its HTML page's
 * title (Cloudflare's "This website has been temporarily rate limited"), else its text. Pure.
 */
export const refusalReason = (text: string): string => {
  const raw = Option.getOrElse(Option.orElse(errorOf(text), () => titleOf(text)), () => text);
  const words = raw.replace(/\s+/g, " ").trim();
  return words.length > REASON_CHARS ? `${words.slice(0, REASON_CHARS)}…` : words;
};

/** A refused answer as the `ServiceRefused` its caller throws, read once. */
export const refused = async (input: { readonly route: string; readonly response: Response }): Promise<ServiceRefused> =>
  new ServiceRefused({ route: input.route, status: input.response.status, reason: refusalReason(await input.response.text().catch(() => "")), wait: Option.none() });

export function authHeaders(config: Config, extra: Record<string, string>): Record<string, string> {
  return { authorization: `Bearer ${config.token}`, [MACHINE_KEY_HEADER]: config.machineKey, ...extra };
}

/**
 * Sends one request to the server with the token. While the wait after a refusal for the service's load or its fault runs
 * (`ServiceBackoff`), sends nothing and throws `WaitingForService`; a 429 or 5xx starts or lengthens that wait and throws
 * `ServiceRefused`, and any other answer ends it. Throws `TokenRejected` on 401, `TokenOfAnotherMachine` on the service's
 * machine mismatch and `UpgradeRequired` on its refusal of an old daemon; every other status is returned for the caller to
 * judge, since some (a 409 from `PUT /files`) are answers rather than failures.
 */
export async function fetchServer(config: Config, path: string, init: RequestInit = {}): Promise<Response> {
  const method = Option.getOrElse(Option.fromUndefinedOr(init.method), () => "GET");
  const route = `${method} ${path}`;
  const waitMs = config.serviceBackoff.waitMs();
  if (waitMs > 0) throw new WaitingForService(route, waitMs);
  const extraHeaders = Option.getOrElse(Option.fromUndefinedOr(init.headers), (): Record<string, string> => ({})) as Record<string, string>;
  const response = await fetch(`${config.endpoint}${path}`, {
    ...init,
    headers: authHeaders(config, extraHeaders),
  });
  if (isServiceOverloaded(response.status)) {
    const wait = config.serviceBackoff.refused({ retryAfter: response.headers.get("retry-after") });
    throw new ServiceRefused({ route, status: response.status, reason: refusalReason(await response.text().catch(() => "")), wait: Option.some(wait) });
  }
  config.serviceBackoff.answered();
  if (response.status === 401) {
    const maybeBody = await response.clone().json().then((body: unknown) => Option.some(body), () => Option.none<unknown>());
    const maybeError = Option.flatMap(maybeBody, (body) =>
      isRecord(body) ? Option.fromUndefinedOr(body["error"]) : Option.none());
    if (Option.isSome(maybeError) && maybeError.value === SESSION_ENDED_ERROR) {
      throw new SessionEnded(`${route}: ${SESSION_ENDED_ERROR}`, config.token);
    }
    throw new TokenRejected(`${route}: the server rejected this machine's token`, config.token);
  }
  if (response.status === MACHINE_MISMATCH_STATUS) {
    const maybeBody = await response.clone().json().then((body: unknown) => Option.some(body), () => Option.none<unknown>());
    const maybeTokenMachine = Option.flatMap(maybeBody, (body) =>
      isRecord(body) ? Option.filter(Option.fromUndefinedOr(body["tokenMachine"]), Predicate.isString) : Option.none());
    if (Option.isSome(maybeTokenMachine)) throw new TokenOfAnotherMachine(maybeTokenMachine.value, config.token);
  }
  if (response.status === UPGRADE_REQUIRED_STATUS) throw new UpgradeRequired(await response.text());
  return response;
}

/**
 * Starts a session with the device token (`MachineSessionRequest`): asks for a challenge, has jive-daemon sign it with
 * this machine's key, and returns the machine's ID and the session token every other request carries. With the
 * retired key still on this computer, signs with it too, so the service moves a machine stored under it to the Jive key.
 */
export async function startMachineSession(input: {
  readonly config: Config;
  readonly machine: JiveMachine;
  readonly retiredKey: RetiredMachineKey | undefined;
}): Promise<MachineSession> {
  const json = { "content-type": "application/json" };
  const asked = await fetchServer(input.config, "/cli/session-challenges", { method: "POST" });
  if (!asked.ok) throw new Error(`could not start a session: ${await refusalOf(asked)}`);
  const { challenge } = await asked.json() as SessionChallenge;
  const message = machineSessionMessage(challenge);
  const body: MachineSessionRequest = {
    challenge,
    signature: await input.machine.sign(message),
    ...Option.match(Option.fromUndefinedOr(input.retiredKey), {
      onNone: () => ({}),
      onSome: (retiredKey) => ({ retiredKey: { key: retiredKey.key, signature: retiredKey.sign(message) } }),
    }),
  };
  const started = await fetchServer(input.config, "/cli/sessions", { method: "POST", headers: json, body: JSON.stringify(body) });
  if (!started.ok) throw new SessionRefused(`could not start a session: ${await refusalOf(started)}`);
  return await started.json() as MachineSession;
}

/** The server refused to start a session, and said why: a machine with no ID, or a key it cannot move. */
export class SessionRefused extends Error {}

/** Why the daemon's last try to start a session with a saved sign-in failed, other than a `SessionRefused`, and when it tries again. */
export interface SessionStartFailure {
  readonly cause: unknown;
  /** When the daemon tries again, in milliseconds since the epoch. */
  readonly nextTryAt: number;
}

/** What a command that needs the service answers while the daemon holds no session: why, and what fixes it. Pure. */
export const describeNoSession = (input: {
  /** Why the saved token is another machine's, in the words the daemon tells a person. */
  readonly tokenOfAnotherMachine: string | undefined;
  readonly sessionRefusal: string | undefined;
  /** True while the daemon holds a sign-in's device token, saved or just claimed. */
  readonly holdsSignIn: boolean;
  readonly sessionStartFailure: SessionStartFailure | undefined;
  readonly now: number;
}): string => {
  const maybeAnother = Option.fromUndefinedOr(input.tokenOfAnotherMachine);
  if (Option.isSome(maybeAnother)) return maybeAnother.value;
  const maybeRefusal = Option.fromUndefinedOr(input.sessionRefusal);
  if (Option.isSome(maybeRefusal)) return maybeRefusal.value;
  if (!input.holdsSignIn) return "this machine is signed out; run `skill-sync login` first";
  const maybeFailure = Option.fromUndefinedOr(input.sessionStartFailure);
  if (Option.isNone(maybeFailure)) return "this machine is signed in, and the daemon is starting a session with the Skill Sync service; try again in a few seconds";
  const failure = maybeFailure.value;
  const { cause } = failure;
  // A refusal for the service's load or its fault ends by itself; any other cause names its own fix, such as `jive upgrade`.
  const byService = isServiceWait(cause);
  const why = cause instanceof ServiceRefused ? `the Skill Sync service refused to start a session: ${cause.refusal.reason}`
    : cause instanceof WaitingForService ? "the Skill Sync service refused an earlier request from this machine"
    : `no session is running: ${cause instanceof Error ? cause.message : String(cause)}`;
  const waitMs = failure.nextTryAt - input.now;
  const next = waitMs > 0
    ? `The daemon tries again by itself at ${new Date(failure.nextTryAt).toISOString().replace("T", " ").slice(0, 19)} UTC, in ${describeWait(waitMs)}`
    : "The daemon is trying again now, by itself";
  return `this machine is still signed in, but ${why.replace(/[.\s]+$/, "")}. ${next}${byService ? "; nothing needs to be run." : "."}`;
};

/**
 * Opens a request to sign this machine in, by its key, asking for `id` if the server does not know the key yet. Sent
 * without a token: the machine has none yet. See `SignInRequestCreated` for what comes back and why the claim secret
 * never leaves this process.
 */
export async function openSignInRequest(input: { readonly endpoint: string } & SignInRequest): Promise<SignInRequestCreated> {
  const body: SignInRequest = {
    key: input.key,
    ...Option.match(Option.fromUndefinedOr(input.id), {
      onNone: () => ({}),
      onSome: (id) => ({ id }),
    }),
  };
  const response = await fetch(`${input.endpoint}/cli/sign-in-requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await refusalOf(response));
  return await response.json() as SignInRequestCreated;
}

/** The `error` a refusal names, else its status and its reason (`refusalReason`). */
async function refusalOf(response: Response): Promise<string> {
  const text = await response.text();
  return Option.getOrElse(errorOf(text), () => `${response.status} ${refusalReason(text)}`);
}

/** The machine key's signature of a sign-in request's secret (`SignInClaimRequest`), made once per request. */
export const signInClaimSignature = (input: { readonly machine: JiveMachine; readonly claimSecret: string }): Promise<string> =>
  input.machine.sign(signInClaimMessage(input.claimSecret));

/** Asks whether the request was approved, with its secret and the key's signature of it; the answer carries the token once it was. */
export async function claimSignInRequest(input: { readonly endpoint: string; readonly claimSecret: string; readonly signature: string }): Promise<SignInClaim> {
  const body: SignInClaimRequest = { claimSecret: input.claimSecret, signature: input.signature };
  const response = await fetch(`${input.endpoint}/cli/sign-in-requests/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await refused({ route: "POST /cli/sign-in-requests/claim", response });
  return await response.json() as SignInClaim;
}
