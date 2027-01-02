import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashBytes, type Config } from "./config";
import { localSkills } from "./folders";
import { ServiceBackoff } from "./service-backoff";

test("localSkills groups hashed files per skill and skips excluded and lock entries", () => {
  const folder = mkdtempSync(join(tmpdir(), "skill-sync-folders-test-"));
  try {
    mkdirSync(join(folder, "alpha"), { recursive: true });
    mkdirSync(join(folder, "beta"), { recursive: true });
    mkdirSync(join(folder, "synced", "ignored"), { recursive: true });
    mkdirSync(join(folder, "stale.lock"), { recursive: true });
    writeFileSync(join(folder, "alpha", "SKILL.md"), "alpha doc");
    writeFileSync(join(folder, "alpha", "notes.md"), "alpha notes");
    writeFileSync(join(folder, "beta", "SKILL.md"), "beta doc");
    writeFileSync(join(folder, "synced", "ignored", "SKILL.md"), "skip");
    writeFileSync(join(folder, "stale.lock", "SKILL.md"), "skip");

    const config: Config = {
      endpoint: "https://skill-sync.example.invalid",
      exclude: ["synced"],
      token: "t",
      machineKey: "B" + "a".repeat(86),
      serviceBackoff: new ServiceBackoff(),
    };
    const skills = localSkills(folder, config);
    expect(skills).toEqual([
      {
        name: "alpha",
        files: [
          { path: "alpha/SKILL.md", hash: hashBytes(Buffer.from("alpha doc")) },
          { path: "alpha/notes.md", hash: hashBytes(Buffer.from("alpha notes")) },
        ],
      },
      {
        name: "beta",
        files: [
          { path: "beta/SKILL.md", hash: hashBytes(Buffer.from("beta doc")) },
        ],
      },
    ]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
