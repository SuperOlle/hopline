"""The Tauri shell's local MCP listener (tauri/src/mcp.rs), over a real loopback socket, with
the page's MCP handler (src/mcp.js, run in Node) answering the requests it passes on."""
import json
import os
from pathlib import Path
from queue import Empty, Queue
import shutil
import socket
import subprocess
import sys
import unittest
from threading import Thread
from time import monotonic, sleep


class RustMcpHarness:
    """tauri/src/bin/mcp_harness.rs: the listener, with requests and answers as JSON lines."""
    binary = None

    def __init__(self, token):
        self.process = subprocess.Popen([str(self.binary)], env={**os.environ, "HOPLINE_MCP_TOKEN": token},
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.port = json.loads(self.process.stdout.readline())["port"]
        self.requests = Queue()
        Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.process.stdout:
            self.requests.put(json.loads(line))

    def next(self):
        try:
            return self.requests.get_nowait()
        except Empty:
            return None

    def complete(self, key, response):
        self.process.stdin.write(json.dumps({"id": key, "status": response[0], "body": response[1]}) + "\n")
        self.process.stdin.flush()

    def close(self):
        self.process.stdin.close()
        self.process.wait(timeout=10)
        self.process.stdout.close()


@unittest.skipUnless(shutil.which("cargo"), "cargo is not installed")
class McpEndpointTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        app = Path(__file__).resolve().parents[1]
        tauri = app / "tauri"
        subprocess.run([sys.executable, str(app / "scripts" / "build_page.py")], check=True, capture_output=True)
        subprocess.run(["cargo", "build", "--quiet", "--bin", "hopline-mcp-harness"], cwd=tauri, check=True, timeout=3600)
        RustMcpHarness.binary = tauri / "target/debug" / ("hopline-mcp-harness" + (".exe" if os.name == "nt" else ""))

    def setUp(self):
        self.token = "a" * 43
        self.inbox = RustMcpHarness(self.token)
        self.addCleanup(self.inbox.close)

    def request(self, *, token=None, host="127.0.0.1:8765", headers="", length=None):
        port = str(self.inbox.port)
        host, headers = host.replace("8765", port), headers.replace("8765", port)
        body = b'{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
        request = (
            f"POST /mcp HTTP/1.1\r\nHost: {host}\r\n"
            f"Authorization: Bearer {self.token if token is None else token}\r\n"
            f"Content-Type: application/json\r\nContent-Length: {len(body) if length is None else length}\r\n"
            f"Connection: close\r\n{headers}\r\n"
        ).encode() + body
        with socket.create_connection(("127.0.0.1", self.inbox.port), timeout=15) as connection:
            connection.sendall(request)
            response = b""
            while chunk := connection.recv(65536):
                response += chunk
        return int(response.split(b" ", 2)[1]), response.split(b"\r\n\r\n", 1)[1]

    def test_request_validation(self):
        for arguments, expected in [
            ({"token": "wrong"}, 401),
            ({"host": "localhost:8765"}, 403),
            ({"headers": "Origin: http://127.0.0.1:8765\r\n"}, 403),
            ({"headers": "Origin:\r\n"}, 403),
            ({"length": 200001}, 400),
        ]:
            with self.subTest(arguments=arguments):
                self.assertEqual(self.request(**arguments)[0], expected)

    def test_tools_list(self):
        responses = []
        client = Thread(target=lambda: responses.append(self.request()), daemon=True)
        client.start()
        request = None
        try:
            until = monotonic() + 5
            while request is None and monotonic() < until:
                request = self.inbox.next()
                if request is None:
                    sleep(0.01)
            self.assertIsNotNone(request)
            driver = """
                const load = require('./load');
                const receive = load(['mcp.js'], 'receiveMcp');
                receive(process.argv[1]).then(value => console.log(JSON.stringify(value)));
            """
            result = subprocess.check_output(
                ["node", "-e", driver, request["body"]], cwd=Path(__file__).parent, timeout=5
            )
            self.inbox.complete(request["id"], json.loads(result))
        finally:
            client.join(timeout=5)
        status, body = responses[0]
        self.assertEqual(status, 200)
        reply = json.loads(body)
        self.assertEqual(reply["id"], 1)
        self.assertIn("list_connections", [tool["name"] for tool in reply["result"]["tools"]])
