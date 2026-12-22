import type { Config } from "./config";
import type { JiveMachine } from "./jive-daemon";
import type { RetiredMachineKey } from "./machine";
import {
  MACHINE_KEY_HEADER, MACHINE_MISMATCH_STATUS, machineSessionMessage, SESSION_ENDED_ERROR, signInClaimMessage, UPGRADE_REQUIRED_STATUS,
  type MachineMismatch, type MachineSession, type MachineSessionRequest, type SessionChallenge, type SignInClaim, type SignInClaimRequest,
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

export function authHeaders(config: Config, extra: Record<string, string>): Record<string, string> {
  return { authorization: `Bearer ${config.token}`, [MACHINE_KEY_HEADER]: config.machineKey, ...extra };
}

/**
 * Sends one request to the server with the token. Throws `TokenRejected` on 401, `TokenOfAnotherMachine` on the
 * service's machine mismatch and `UpgradeRequired` on its refusal of an old daemon; every other status is returned for the caller to judge, since some (a 409
 * from `PUT /files`) are answers rather than failures.
 */
export async function fetchServer(config: Config, path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`${config.endpoint}${path}`, {
    ...init,
    headers: authHeaders(config, (init.headers ?? {}) as Record<string, string>),
  });
  if (response.status === 401) {
    const body = await response.clone().json().catch(() => undefined) as { error?: unknown } | undefined;
    if (body?.error === SESSION_ENDED_ERROR) throw new SessionEnded(`${init.method ?? "GET"} ${path}: ${SESSION_ENDED_ERROR}`, config.token);
    throw new TokenRejected(`${init.method ?? "GET"} ${path}: the server rejected this machine's token`, config.token);
  }
  if (response.status === MACHINE_MISMATCH_STATUS) {
    const body = await response.clone().json().catch(() => undefined) as Partial<MachineMismatch> | undefined;
    if (typeof body?.tokenMachine === "string") throw new TokenOfAnotherMachine(body.tokenMachine, config.token);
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
    ...(input.retiredKey === undefined ? {} : { retiredKey: { key: input.retiredKey.key, signature: input.retiredKey.sign(message) } }),
  };
  const started = await fetchServer(input.config, "/cli/sessions", { method: "POST", headers: json, body: JSON.stringify(body) });
  if (!started.ok) throw new SessionRefused(`could not start a session: ${await refusalOf(started)}`);
  return await started.json() as MachineSession;
}

/** The server refused to start a session, and said why: a machine with no ID, or a key it cannot move. */
export class SessionRefused extends Error {}

/**
 * Opens a request to sign this machine in, by its key, asking for `id` if the server does not know the key yet. Sent
 * without a token: the machine has none yet. See `SignInRequestCreated` for what comes back and why the claim secret
 * never leaves this process.
 */
export async function openSignInRequest(input: { readonly endpoint: string } & SignInRequest): Promise<SignInRequestCreated> {
  const body: SignInRequest = { key: input.key, ...(input.id === undefined ? {} : { id: input.id }) };
  const response = await fetch(`${input.endpoint}/cli/sign-in-requests`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(await refusalOf(response));
  return await response.json() as SignInRequestCreated;
}

/** The `error` a refusal names, else its status and body. */
async function refusalOf(response: Response): Promise<string> {
  const text = await response.text();
  const error = (() => { try { return (JSON.parse(text) as { error?: unknown }).error; } catch { return undefined; } })();
  return typeof error === "string" ? error : `${response.status} ${text}`;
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
  if (!response.ok) throw new Error(`POST /cli/sign-in-requests/claim: ${response.status} ${await response.text()}`);
  return await response.json() as SignInClaim;
}
