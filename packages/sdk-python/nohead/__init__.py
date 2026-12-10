"""Python client for the NoHeadless native host (JSON-RPC over a Unix socket)."""
from __future__ import annotations

import glob
import itertools
import json
import os
import socket
import time
from typing import Any, Optional

__all__ = ["NoHead", "NoHeadError", "discover"]
__version__ = "0.1.0"

HOME = os.environ.get("NOHEAD_HOME") or os.path.join(os.path.expanduser("~"), ".nohead")
SOCK_DIR = os.path.join(HOME, "sock")


class NoHeadError(Exception):
    def __init__(self, code: str, message: str, data: Any = None):
        super().__init__(f"{code}: {message}")
        self.code, self.message, self.data = code, message, data


class _Conn:
    def __init__(self, path: str, timeout: float = 120.0):
        self.path = path
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(timeout)
        self.sock.connect(path)
        self.buf = b""
        self.ids = itertools.count(1)

    def call(self, method: str, params: Optional[dict] = None) -> Any:
        rid = next(self.ids)
        self.sock.sendall((json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}}) + "\n").encode())
        while True:
            while b"\n" not in self.buf:
                chunk = self.sock.recv(1 << 20)
                if not chunk:
                    raise NoHeadError("no_browser", "connection to native host closed")
                self.buf += chunk
            line, self.buf = self.buf.split(b"\n", 1)
            if not line.strip():
                continue
            msg = json.loads(line)
            if msg.get("id") != rid:
                continue
            if "error" in msg:
                err = msg["error"]
                raise NoHeadError((err.get("data") or {}).get("code", "internal"), err.get("message", ""), err.get("data"))
            return msg.get("result")

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


def discover() -> list[dict]:
    """List connected browsers (one native host per browser)."""
    out = []
    for path in glob.glob(os.path.join(SOCK_DIR, "*.sock")):
        try:
            c = _Conn(path, timeout=3)
            h = c.call("host.hello")
            c.close()
            out.append({"browser": h["browser"], "pid": h["pid"], "path": path, "version": h["version"]})
        except (ConnectionRefusedError, FileNotFoundError):
            try:
                os.unlink(path)
            except OSError:
                pass
        except Exception:
            pass
    return sorted(out, key=lambda b: -b["pid"])


class NoHead:
    """High-level client. Methods mirror the JSON-RPC API (see docs/API.md)."""

    def __init__(self, browser: Optional[str] = None, session: Optional[str] = None, persistent: bool = True, wait: float = 10.0):
        self.browser = browser or os.environ.get("NOHEAD_BROWSER")
        self.session = session or os.environ.get("NOHEAD_SESSION") or "python"
        self.persistent = persistent
        self.wait = wait
        self._conn: Optional[_Conn] = None

    # -- connection
    def connect(self) -> _Conn:
        if self._conn:
            return self._conn
        deadline = time.time() + self.wait
        while True:
            hosts = discover()
            pick = next((h for h in hosts if not self.browser or h["browser"] == self.browser), None)
            if pick:
                self._conn = _Conn(pick["path"])
                self._conn.call("session.set", {"name": self.session, "persistent": self.persistent})
                return self._conn
            if time.time() > deadline:
                raise NoHeadError("no_browser", f"no connected browser (available: {[h['browser'] for h in hosts]})")
            time.sleep(0.5)

    def call(self, method: str, **params) -> Any:
        params = {k: v for k, v in params.items() if v is not None}
        for attempt in range(2):
            try:
                return self.connect().call(method, params)
            except (NoHeadError, OSError) as e:
                if attempt == 0 and (isinstance(e, OSError) or e.code == "no_browser"):
                    self.close()
                    continue
                raise

    def close(self):
        if self._conn:
            self._conn.close()
            self._conn = None

    def __enter__(self):
        self.connect()
        return self

    def __exit__(self, *a):
        self.close()

    # -- tabs & navigation
    def tabs(self, all: bool = False): return self.call("tabs.list", all=all)
    def open(self, url: str, **kw): return self.call("tabs.open", url=url, **kw)
    def close_tab(self, tab: Optional[int] = None): return self.call("tabs.close", tab=tab)
    def navigate(self, url: str, **kw): return self.call("page.navigate", url=url, **kw)
    def back(self, **kw): return self.call("page.back", **kw)
    def forward(self, **kw): return self.call("page.forward", **kw)
    def reload(self, **kw): return self.call("page.reload", **kw)
    def wait_for(self, **kw): return self.call("page.waitFor", **kw)

    # -- reading
    def snapshot(self, **kw): return self.call("page.snapshot", **kw)
    def content(self, format: str = "markdown", **kw): return self.call("page.content", format=format, **kw)
    def html(self, mode: str = "rendered", **kw): return self.call("page.html", mode=mode, **kw)
    def screenshot(self, path: Optional[str] = None, **kw):
        import base64
        r = self.call("page.screenshot", **kw)
        if path:
            with open(path, "wb") as f:
                f.write(base64.b64decode(r["data"]))
            return path
        return r

    # -- actions
    def click(self, ref: Optional[str] = None, **kw): return self.call("page.click", ref=ref, **kw)
    def type(self, ref: Optional[str], text: str, **kw): return self.call("page.type", ref=ref, text=text, **kw)
    def press(self, key: str, **kw): return self.call("page.press", key=key, **kw)
    def select(self, ref: Optional[str], values: list, **kw): return self.call("page.select", ref=ref, values=values, **kw)
    def evaluate(self, expression: str, **kw): return self.call("page.evaluate", expression=expression, **kw)

    # -- media
    def media(self, **filters): return self.call("media.list", **filters)
    def download(self, urls: Optional[list] = None, items: Optional[list] = None, **kw):
        return self.call("media.download", urls=urls or [], items=items or [], **kw)
