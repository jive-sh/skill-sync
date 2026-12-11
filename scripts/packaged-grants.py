"""CI fixture for the installed skill-sync daemon. Every grant and deployment is synthetic."""
import asyncio
import json
import os
from pathlib import Path
import sys
import ssl
import socket
import subprocess
import tempfile
import time


async def verify(home, binary, certificate, key):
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
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, key)
    received = asyncio.Queue()

    async def deployment(reader, writer):
        headers = await reader.readuntil(b"\r\n\r\n")
        received.put_nowait(headers.lower().splitlines())
        writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n"
                     b'{"status":"success","value":[],"logLines":[]}')
        await writer.drain()
        writer.close()

    requests = []
    ordinary_connections = []

    def ordinary(reader, writer):
        ordinary_connections.append(True)
        writer.close()

    async def grant(reader, writer):
        envelope = json.loads(await reader.readline())
        requests.append(envelope)
        target = "grant-fixture"
        writer.write((json.dumps({"requestId": envelope["requestId"], "response": {
            "_tag": "WorkerToken", "purpose": "work", "organization": "jive-sh",
            "deployment": f"https://{target}.convex.cloud", "token": f"fixture.work.{len(requests)}",
            "expiresAt": int(time.time() * 1000) + 60000,
        }}) + "\n").encode())
        await writer.drain()
        writer.close()

    # Delegate only the privileged bind to system Python, then receive its socket over SCM_RIGHTS.
    incoming, outgoing = socket.socketpair()
    with incoming, outgoing:
        binder = ("import array,socket; s=socket.socket(); s.bind(('127.0.0.1',443)); s.listen(); "
                  "socket.socket(fileno=0).sendmsg([b's'],[(socket.SOL_SOCKET,socket.SCM_RIGHTS,array.array('i',[s.fileno()]))])")
        subprocess.run(["sudo", "-n", sys.executable, "-c", binder], stdin=outgoing, check=True)
        _, descriptors, _, _ = socket.recv_fds(incoming, 1, 1)
    listener = socket.socket(fileno=descriptors[0])
    async with await asyncio.start_unix_server(ordinary, path=str(jive / "jive-daemon.sock")), \
            await asyncio.start_server(deployment, sock=listener, ssl=context):
        daemon = await asyncio.create_subprocess_exec(str(binary), env={
            "HOME": str(home), "NODE_EXTRA_CA_CERTS": str(certificate), "PATH": str(commands) + ":" + os.environ["PATH"],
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
            # Delegate only the privileged bind to system Python, then receive its socket over SCM_RIGHTS.
    incoming, outgoing = socket.socketpair()
    with incoming, outgoing:
        binder = ("import array,socket; s=socket.socket(); s.bind(('127.0.0.1',443)); s.listen(); "
                  "socket.socket(fileno=0).sendmsg([b's'],[(socket.SOL_SOCKET,socket.SCM_RIGHTS,array.array('i',[s.fileno()]))])")
        subprocess.run(["sudo", "-n", sys.executable, "-c", binder], stdin=outgoing, check=True)
        _, descriptors, _, _ = socket.recv_fds(incoming, 1, 1)
    listener = socket.socket(fileno=descriptors[0])
    async with await asyncio.start_unix_server(grant, path=str(jive / "jive-priv.sock")):
                headers = await asyncio.wait_for(received.get(), 30)
                assert b"authorization: bearer fixture.work.2" in headers
                assert [r["request"] for r in requests[:2]] == [
                    {"_tag": "GetWorkerToken", "purpose": "work", "organization": "jive-sh"}
                ] * 2
                assert len({r["requestId"] for r in requests[:2]}) == 2
                assert not ordinary_connections
                print("Packaged daemon accepted initial grant, used the renewed token at the synthetic deployment.")
        finally:
            if daemon.returncode is None:
                daemon.kill()
            await daemon.wait()


with tempfile.TemporaryDirectory(dir="/tmp") as directory:
    asyncio.run(verify(Path(directory), Path(sys.argv[1]).resolve(), *sys.argv[2:]))
