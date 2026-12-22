import { expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMachineKey } from "./machine";
import { formatWorkflowId, isMachineId, isMachineKey, parseWorkflowId } from "./wire";

const temporary = (): string => mkdtempSync(join(tmpdir(), "skill-sync-machine-"));

test("the machine key is created once, readable only by its user, and signs with the public key it names", () => {
  const home = temporary();
  try {
    const file = join(home, ".jive", "skill-sync-machine-key.pem");
    const created = loadMachineKey(file);
    expect(isMachineKey(created.key)).toBe(true);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const reloaded = loadMachineKey(file);
    expect(reloaded.key).toBe(created.key);
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: created.key }, format: "jwk" });
    const signature = Buffer.from(reloaded.sign("skill-sync sign-in claim\nsecret"), "base64url");
    expect(verify(null, Buffer.from("skill-sync sign-in claim\nsecret"), publicKey, signature)).toBe(true);
    expect(verify(null, Buffer.from("skill-sync sign-in claim\nother"), publicKey, signature)).toBe(false);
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
    expect(parseWorkflowId(invalid)).toBeUndefined();
  }
});

/** Loads the settings in a separate process whose home is `home`: `CONFIG_PATH` is fixed when the module loads. */
function loadSettingsIn(home: string): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
  const result = Bun.spawnSync({
    cmd: [process.execPath, "-e", `const c = await import(${JSON.stringify(join(import.meta.dir, "config.ts"))});
      try { console.log(JSON.stringify(c.loadSettings())); } catch (e) { console.error((e instanceof c.RetiredMachineSetting ? "refused: " : "") + e.message); process.exit(3); }`],
    env: { ...process.env, HOME: home, USERPROFILE: home },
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
