"""CI fixture for the installed skill-sync daemon. Every grant and deployment is synthetic."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import time


async def verify(home, binary):
    jive = home / ".jive"
    jive.mkdir(mode=0o700)
    (jive / "skill-sync.json").write_text(json.dumps({"endpoint": "http://127.0.0.1:1", "machine": "fixture"}))
    skill = home / ".claude/skills/autonomous-skill-refinement"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("Fixture skill")
    commands = home / "bin"
    commands.mkdir()
    for command in ("claude", "codex", "grok"):
        (commands / command).symlink_to("/usr/bin/false")
    requests = []
    ordinary_connections = []

    def ordinary(reader, writer):
        ordinary_connections.append(True)
        writer.close()

    async def grant(reader, writer):
        envelope = json.loads(await reader.readline())
        requests.append(envelope)
        # A changed target on renewal must be rejected before any deployment request.
        target = "first" if len(requests) == 1 else "changed"
        writer.write((json.dumps({"requestId": envelope["requestId"], "response": {
            "_tag": "WorkerToken", "purpose": "work", "organization": "jive-sh",
            "deployment": f"https://{target}.convex.cloud", "token": "fixture.work.grant",
            "expiresAt": int(time.time() * 1000) + 60000,
        }}) + "\n").encode())
        await writer.drain()
        writer.close()

    async with await asyncio.start_unix_server(ordinary, path=str(jive / "jive-daemon.sock")):
        daemon = await asyncio.create_subprocess_exec(str(binary), env={
            "HOME": str(home), "PATH": str(commands) + ":" + os.environ["PATH"],
        }, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
        async def reported(fragment):
            while line := await daemon.stderr.readline():
                if fragment in line:
                    return
            raise AssertionError("packaged daemon exited before " + fragment.decode())
        try:
            await asyncio.wait_for(reported(b"could not reach jive-daemon"), 30)
            assert not ordinary_connections
            print("Older Jive daemon: grant unavailable, zero ordinary connections.", flush=True)
            async with await asyncio.start_unix_server(grant, path=str(jive / "jive-priv.sock")):
                await asyncio.wait_for(reported(b"Managed organization target changed"), 30)
                assert [r["request"] for r in requests] == [
                    {"_tag": "GetWorkerToken", "purpose": "work", "organization": "jive-sh"}
                ] * 2
                assert len({r["requestId"] for r in requests}) == 2
                assert not ordinary_connections
                print("Packaged daemon accepted initial grant, requested renewal and rejected target change.")
        finally:
            if daemon.returncode is None:
                daemon.kill()
            await daemon.wait()


with tempfile.TemporaryDirectory(dir="/tmp") as directory:
    asyncio.run(verify(Path(directory), Path(sys.argv[1]).resolve()))
