import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { Option, Predicate } from "effect";

/**
 * The Ed25519 key skill-sync 0.32 and 0.33 made for themselves in `~/.jive/skill-sync-machine-key.pem`. A machine is
 * now named by its Jive machine key (`./jive-daemon`), and nothing makes this file any more. While it is still on a
 * computer, the daemon signs its first session with it too, so the service moves the machine from this key to the Jive
 * machine key; the daemon then deletes it.
 */
export interface RetiredMachineKey {
  /** The public key's raw 32 bytes in unpadded base64url (`isRetiredMachineKey`). */
  readonly key: string;
  /** The private key's Ed25519 signature of `message`, in unpadded base64url. */
  readonly sign: (message: string) => string;
}

/** The retired key in `file`, if it is there and holds one. */
export function readRetiredMachineKeyOption(file: string): Option.Option<RetiredMachineKey> {
  if (!existsSync(file)) return Option.none();
  const privateKey = createPrivateKey(readFileSync(file, "utf-8"));
  if (privateKey.asymmetricKeyType !== "ed25519") return Option.none();
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  const maybeKey = Option.filter(Option.fromUndefinedOr(jwk.x), Predicate.isString);
  return Option.map(maybeKey, (key) => ({
    key,
    sign: (message) => sign(Option.getOrNull(Option.none()), Buffer.from(message, "utf-8"), privateKey).toString("base64url"),
  }));
}

/** The retired key in `file`, if it is there and holds one. */
export function readRetiredMachineKey(file: string): RetiredMachineKey | undefined {
  return Option.getOrUndefined(readRetiredMachineKeyOption(file));
}

export function deleteRetiredMachineKey(file: string): void {
  rmSync(file, { force: true });
}
