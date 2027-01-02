import { expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option, Record } from "effect";
import { deleteRetiredMachineKey, readRetiredMachineKey, readRetiredMachineKeyOption } from "./machine";
import { formatWorkflowId, isMachineId, isMachineKey, isRetiredMachineKey, parseWorkflowId } from "./wire";

const temporary = (): string => mkdtempSync(join(tmpdir(), "skill-sync-machine-"));

test("a Jive machine key is the raw P-256 point in base64url; the retired Ed25519 key is not one", () => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-65).toString("base64url");
  expect(raw).toHaveLength(87);
  expect(isMachineKey(raw)).toBe(true);
  const retired = generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x as string;
  expect(isMachineKey(retired)).toBe(false);
  expect(isRetiredMachineKey(retired)).toBe(true);
  expect(isRetiredMachineKey(raw)).toBe(false);
});

test("the retired key is read from its file, signs with the key it names, and is deleted", () => {
  const home = temporary();
  try {
    const file = join(home, ".jive", "skill-sync-machine-key.pem");
    expect(Option.isNone(Option.fromUndefinedOr(readRetiredMachineKey(file)))).toBe(true);
    mkdirSync(join(home, ".jive"));
    const { privateKey } = generateKeyPairSync("ed25519");
    writeFileSync(file, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600 });
    const retired = Option.getOrThrow(Option.fromUndefinedOr(readRetiredMachineKey(file)));
    expect(isRetiredMachineKey(retired.key)).toBe(true);
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: retired.key }, format: "jwk" });
    const signature = Buffer.from(retired.sign("skill-sync session\nchallenge"), "base64url");
    expect(verify(Option.getOrNull(Option.none()), Buffer.from("skill-sync session\nchallenge"), publicKey, signature)).toBe(true);
    expect(verify(Option.getOrNull(Option.none()), Buffer.from("skill-sync session\nother"), publicKey, signature)).toBe(false);
    deleteRetiredMachineKey(file);
    expect(existsSync(file)).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a key file that is not Ed25519 is no retired key", () => {
  const home = temporary();
  try {
    const file = join(home, "key.pem");
    expect(Option.isNone(readRetiredMachineKeyOption(file))).toBe(true);
    writeFileSync(file, generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "pem", type: "pkcs8" }));
    expect(Option.isNone(Option.fromUndefinedOr(readRetiredMachineKey(file)))).toBe(true);
    expect(Option.isNone(readRetiredMachineKeyOption(file))).toBe(true);

    const edFile = join(home, "ed.pem");
    writeFileSync(edFile, generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }));
    const maybeKey = readRetiredMachineKeyOption(edFile);
    expect(Option.isSome(maybeKey)).toBe(true);
    if (Option.isSome(maybeKey)) expect(isRetiredMachineKey(maybeKey.value.key)).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test.each([
  { id: "panda", valid: true },
  { id: "my-mac-2", valid: true },
  { id: "a".repeat(63), valid: true },
  { id: "a".repeat(64), valid: false },
  { id: "Panda", valid: false },
  { id: "my_mac", valid: false },
  { id: "-mac", valid: false },
  { id: "mac-", valid: false },
  { id: "my--mac", valid: false },
  { id: "my.mac", valid: false },
  { id: "", valid: false },
])("machine ID $id is valid: $valid", ({ id, valid }) => {
  expect(isMachineId(id)).toBe(valid);
});

test("a workflow ID is <machine ID>.<workflow slug>, read back one way only", () => {
  expect(formatWorkflowId({ machineId: "panda", workflow: "pr-watch" })).toBe("panda.pr-watch");
  expect(parseWorkflowId("panda.pr-watch")).toEqual({ machineId: "panda", workflow: "pr-watch" });
  // With a hyphen as the separator these two were the same string, "alex-pr-watch".
  expect(parseWorkflowId("alex-pr.watch")).toEqual({ machineId: "alex-pr", workflow: "watch" });
  expect(parseWorkflowId("alex.pr-watch")).toEqual({ machineId: "alex", workflow: "pr-watch" });
  for (const invalid of ["alex-pr-watch", "panda.", ".pr-watch", "panda.pr.watch", "Panda.pr-watch", "panda.PR"]) {
    expect(Option.isNone(Option.fromUndefinedOr(parseWorkflowId(invalid)))).toBe(true);
  }
});

/** Loads the settings in a separate process whose home is `home`: `CONFIG_PATH` is fixed when the module loads. */
function loadSettingsIn(home: string): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "-e", `const c = await import(${JSON.stringify(join(import.meta.dir, "config.ts"))});
      try { console.log(JSON.stringify(c.loadSettings())); } catch (e) { console.error((e instanceof c.RetiredMachineSetting ? "refused: " : "") + e.message); process.exit(3); }`],
    env: { ...Record.getSomes(Record.map(process.env, Option.fromUndefinedOr)), HOME: home, USERPROFILE: home },
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

test("settings that still name the machine are refused with what to change; a new template has no machine", () => {
  const home = temporary();
  try {
    const fresh = loadSettingsIn(home);
    expect(fresh.exitCode).toBe(0);
    expect(JSON.parse(fresh.stdout)).toEqual({ endpoint: "https://skill-sync.jive.sh", exclude: ["synced"] });
    const file = join(home, ".jive", "skill-sync.jsonc");
    expect(readFileSync(file, "utf-8")).not.toContain("machine");

    mkdirSync(join(home, ".jive"), { recursive: true });
    writeFileSync(file, `{\n  "endpoint": "https://skill-sync.jive.sh",\n  "machine": "alex",\n  "exclude": ["synced"]\n}\n`);
    const old = loadSettingsIn(home);
    expect(old.exitCode).toBe(3);
    expect(old.stderr).toContain(`refused: ${file} still has "machine": "alex"`);
    expect(old.stderr).toContain(`delete the "machine" line from ${file}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
