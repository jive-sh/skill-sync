import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { isMachineId, slugOf } from "./wire";

/**
 * This machine's key: an Ed25519 key pair the daemon creates on its first run. The private half stays in
 * `~/.jive/skill-sync-machine-key.pem`, readable only by this user; the public half (`key`) is the machine's
 * permanent identity on the service, which stores everything about the machine under it. The machine's ID, its name,
 * lives only on the service and can be renamed there, so nothing here holds it.
 */
export interface MachineKey {
  /** The public key's raw 32 bytes in unpadded base64url (`isMachineKey`). */
  readonly key: string;
  /** The private key's Ed25519 signature of `message`, in unpadded base64url. */
  readonly sign: (message: string) => string;
}

/** The key in `file`, created with mode 0600 the first time. */
export function loadMachineKey(file: string): MachineKey {
  const privateKey = existsSync(file) ? createPrivateKey(readFileSync(file, "utf-8")) : createMachineKey(file);
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error(`${file} does not hold an Ed25519 private key`);
  return {
    key: publicKeyOf(privateKey),
    sign: (message) => sign(null, Buffer.from(message, "utf-8"), privateKey).toString("base64url"),
  };
}

function createMachineKey(file: string): KeyObject {
  const { privateKey } = generateKeyPairSync("ed25519");
  mkdirSync(dirname(file), { recursive: true });
  // `wx`: two daemons starting at once must not each write a key and leave the machine with two identities.
  writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  // The mode given to writeFileSync is reduced by the umask; set it outright.
  chmodSync(file, 0o600);
  return privateKey;
}

function publicKeyOf(privateKey: KeyObject): string {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" });
  if (typeof jwk.x !== "string") throw new Error("the machine key has no public half");
  return jwk.x;
}

/** The ID a machine asks for when it first signs in: its hostname, as an ID. `HOSTNAME` is not set on macOS, so the OS is asked. */
export function defaultMachineId(): string {
  const id = slugOf(hostname().replace(/\.local$/i, "")).slice(0, 63).replace(/-+$/, "");
  return isMachineId(id) ? id : "computer";
}
