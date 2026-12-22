import type { Config } from "./config";
import type { MachineKey } from "./machine";
import {
  MACHINE_KEY_HEADER, MACHINE_MISMATCH_STATUS, machineKeyMessage, signInClaimMessage, UPGRADE_REQUIRED_STATUS, type MachineKeyRegistered,
  type MachineKeyRegistration, type MachineMismatch, type SignInClaim, type SignInClaimRequest, type SignInRequest, type SignInRequestCreated,
} from "./wire";

/**
 * Requests to the skill-sync service, signed with this machine's token.
 *
 * Every request goes through `fetchServer`, so a token the server no longer accepts, or one issued to another
 * machine, is noticed the same way whichever request hits it first.
 */

/** The server answered 401: the token was revoked or is unknown, so no retry with it can succeed. */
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
 * Names this machine's key to the server with its token, signed with the key, and returns the machine's ID. A token from
 * before machine keys is bound to the key here, with everything recorded under the machine's old name; one already
 * bound to it is simply confirmed. Sent at the start of every session, before anything else.
 */
export async function registerMachineKey(config: Config, machineKey: MachineKey): Promise<MachineKeyRegistered> {
  const body: MachineKeyRegistration = { key: machineKey.key, signature: machineKey.sign(machineKeyMessage(config.token)) };
  const response = await fetchServer(config, "/cli/machine-key", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`POST /cli/machine-key: ${response.status} ${await response.text()}`);
  return await response.json() as MachineKeyRegistered;
}

/**
 * Opens a request to sign this machine in, by its key, asking for `id` if the server does not know the key yet. Sent
 * without a token: the machine has none yet. See `SignInRequestCreated` for what comes back and why the claim secret
 * never leaves this process.
 */
export async function openSignInRequest(input: { readonly endpoint: string } & SignInRequest): Promise<SignInRequestCreated> {
  const body: SignInRequest = { key: input.key, id: input.id };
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

/** Asks whether the request was approved, signing its secret with the machine key; the answer carries the token once it was. */
export async function claimSignInRequest(input: { readonly endpoint: string; readonly claimSecret: string; readonly machineKey: MachineKey }): Promise<SignInClaim> {
  const body: SignInClaimRequest = { claimSecret: input.claimSecret, signature: input.machineKey.sign(signInClaimMessage(input.claimSecret)) };
  const response = await fetch(`${input.endpoint}/cli/sign-in-requests/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`POST /cli/sign-in-requests/claim: ${response.status} ${await response.text()}`);
  return await response.json() as SignInClaim;
}
