"""Python SDK smoke test. Run: python3 -I tests/e2e/python_smoke.py (fixtures server started automatically via node)."""
import os, shutil, subprocess, sys, time
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
sys.path.insert(0, os.path.join(ROOT, "packages/sdk-python"))
from nohead import NoHead, discover  # noqa: E402

srv = subprocess.Popen(["node", os.path.join(ROOT, "tests/fixtures/server.mjs"), "8797"], stdout=subprocess.DEVNULL)
time.sleep(1)
try:
    # only unlabeled instances: labeled ones (e.g. chrome:main = the user's own profile) are never used by tests
    browsers = sorted({b["browser"] for b in discover() if not b.get("label")})
    assert browsers, "no browsers connected"
    for b in browsers:
        with NoHead(browser=b, session=f"py-smoke-{b}") as nh:
            nh.open("http://127.0.0.1:8797/media.html")
            assert "Media fixture" in nh.snapshot()["snapshot"]
            m = nh.media(kind=["image"], min_width=1000, source=["dom"])
            assert any(i["url"].endswith("r-1600.png") for i in m["items"]), m
            d = nh.download(urls=["http://127.0.0.1:8797/files/report.pdf"], dir=f"py-smoke-{b}")
            assert d["ok"] == 1 and os.path.exists(d["results"][0]["path"]), d
            shutil.rmtree(d["dir"])
            nh.close_tab()
        print(f"  ✓ python sdk ({b})")
finally:
    srv.terminate()
