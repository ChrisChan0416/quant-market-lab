"""Offline tests for v2.9: background jobs, health registry, static-file / host guard, gold fallbacks, market endpoint.

Run: python3 tests/test_jobs.py   (no network needed)
"""
import http.client
import json
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import cn_sources  # noqa: E402
import jobs  # noqa: E402
import server  # noqa: E402


class Clock:
    def __init__(self, t=1_000_000.0):
        self.t = t

    def __call__(self):
        return self.t


def wait_idle(job, limit=5.0):
    end = time.time() + limit
    while job.running and time.time() < end:
        time.sleep(0.01)
    assert not job.running, "job did not finish"


# ------------------------------------------------------------------ BackgroundJob
clock = Clock()
calls = []
gate = threading.Event()


def compute(publish):
    calls.append(1)
    publish({"v": "interim", "n": len(calls)})
    gate.wait(5)
    return {"v": "final", "n": len(calls)}


with tempfile.TemporaryDirectory() as tmp:
    job = jobs.BackgroundJob("demo", compute, ttl=60, cache_dir=tmp, clock=clock, prefer_interim=True)
    data, meta = job.get(wait=0.2)                       # no value: waits briefly, then shows the interim result
    assert data == {"v": "interim", "n": 1} and meta["interim"] and meta["refreshing"], (data, meta)
    gate.set(); wait_idle(job)
    data, meta = job.get()
    assert data == {"v": "final", "n": 1} and not meta["refreshing"] and not meta["stale"] and meta["age"] == 0
    assert json.loads((Path(tmp) / "demo.json").read_text())["data"]["v"] == "final"     # persisted

    clock.t += 61                                           # stale: answered at once, refresh starts in the background
    gate.clear()
    data, meta = job.get()
    assert data["v"] in ("final", "interim") and meta["refreshing"]
    # prefer_interim: once the new run has published, a stale value gives way to today's interim result
    time.sleep(0.05)
    data, meta = job.get()
    assert data == {"v": "interim", "n": 2} and meta["interim"], (data, meta)
    gate.set(); wait_idle(job)
    assert job.get()[0] == {"v": "final", "n": 2} and len(calls) == 2

    # a restart loads the disk copy (with its original timestamp)
    job2 = jobs.BackgroundJob("demo", lambda publish: {"v": "x"}, ttl=60, cache_dir=tmp, clock=clock)
    assert job2.value and job2.value[1]["v"] == "final" and job2.is_fresh()
    job3 = jobs.BackgroundJob("demo", lambda publish: {"v": "x"}, ttl=60, cache_dir=tmp, clock=Clock(clock.t + 8 * 86400))
    assert job3.value is None                               # older than max_age (7 days): ignored

# a waiting request returns as soon as the run publishes an interim result (it does not sit out the whole wait)
hold = threading.Event()
job = jobs.BackgroundJob("early", lambda publish: (publish({"v": "interim"}), hold.wait(5), {"v": "final"})[2], ttl=60)
t0 = time.time()
data, meta = job.get(wait=5)
assert data == {"v": "interim"} and meta["interim"] and time.time() - t0 < 1.5, (data, time.time() - t0)
hold.set(); wait_idle(job)
assert job.get()[0] == {"v": "final"}

# the market-news LLM step has a hard wall-clock cap (socket timeouts are per read)
import market_news  # noqa: E402
import news_sentiment  # noqa: E402
t0 = time.time()
try:
    market_news._with_deadline(lambda: time.sleep(3), 0.2)
    raise AssertionError("deadline must raise")
except news_sentiment.LLMError as exc:
    assert "0 秒" in str(exc) or "秒没有返回" in str(exc)
assert time.time() - t0 < 1.5
assert market_news._with_deadline(lambda: 42, 1) == 42
try:
    market_news._with_deadline(lambda: (_ for _ in ()).throw(ValueError("boom")), 1)
    raise AssertionError("errors must propagate")
except ValueError:
    pass

# failures keep the last good value and expose the error; ok() rejects incomplete results; ttl_fn shortens the ttl
clock2 = Clock()
results = iter([{"rows": [1]}, {"rows": []}, RuntimeError("upstream down")])


def flaky(publish):
    r = next(results)
    if isinstance(r, Exception):
        raise r
    return r


job = jobs.BackgroundJob("flaky", flaky, ttl=100, ok=lambda d: bool(d.get("rows")), ttl_fn=lambda d: 10, clock=clock2)
job.get(wait=2); wait_idle(job)
assert job.value[1] == {"rows": [1]} and job.error is None
clock2.t += 11                                              # ttl_fn says 10 s
job.get(); wait_idle(job)
assert job.value[1] == {"rows": [1]} and job.error == "结果不完整"
data, meta = job.get(refresh=True, wait=2); wait_idle(job)
assert data == {"rows": [1]} and "upstream down" in meta["error"] and meta["stale"] and not meta["refreshing"], meta
st = job.status()
assert st["runs"] == 3 and st["hasValue"] and not st["fresh"]

# ------------------------------------------------------------------ Health
hc = Clock()
h = jobs.Health({"a": "Source A", "b": "Source B"}, clock=hc)
h.record("b", True, "fine", ms=120)
h.record("a", True)
hc.t += 10
h.record("a", False, "HTTP 429")
hc.t += 5
snap = {e["key"]: e for e in h.snapshot()}
assert [e["key"] for e in h.snapshot()] == ["a", "b"]
assert snap["a"]["state"] == "degraded" and snap["a"]["error"] == "HTTP 429" and snap["a"]["lastOkAgo"] == 15 and snap["a"]["fail"] == 1
assert snap["b"]["state"] == "ok" and snap["b"]["ms"] == 120 and snap["b"]["label"] == "Source B"
h2 = jobs.Health()
h2.record("x", False, "down")
assert h2.snapshot()[0]["state"] == "down"
h3 = jobs.Health({"never": "Never used"})
assert h3.snapshot() == [{"key": "never", "label": "Never used", "state": "idle", "ok": 0, "fail": 0}]

# ------------------------------------------------------------------ gold: Sina parser + server fallback chain
SINA = ('/*<script>location.href=\'//sina.com\';</script>*/\nvar _XAU=([{"date":"2026-12-15","open":"3665.150","high":"3726.430",'
        '"low":"3652.810","close":"3703.320","volume":"0"},{"date":"2026-12-16","open":"3703.630","high":"3706.060","low":"3613.440",'
        '"close":"3658.000","volume":"0"},{"date":"2026-12-17","open":"3659.000","high":"3698.780","low":"3652.910","close":"3685.550","volume":"0"}]);')
g = cn_sources.gold_chart("1mo", get=lambda url: SINA, now=datetime(2026, 12, 17, tzinfo=timezone.utc))["chart"]["result"][0]
assert g["meta"]["source"] == "sina" and g["indicators"]["quote"][0]["close"] == [3703.32, 3658.0, 3685.55]
assert datetime.fromtimestamp(g["timestamp"][-1], timezone.utc).strftime("%Y-%m-%d %H") == "2026-12-17 12"
assert len(cn_sources.sina_global_daily("XAU", get=lambda url: SINA)) == 3
for bad in ("<html>blocked</html>", "var _XAU=([]);"):
    try:
        cn_sources.sina_global_daily("XAU", get=lambda url: bad)
        raise AssertionError("bad Sina payload must raise")
    except RuntimeError:
        pass

# ------------------------------------------------------------------ live handler on a random port
httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.QuantScopeHandler)
port = httpd.server_address[1]
threading.Thread(target=httpd.serve_forever, daemon=True).start()


def req(path, method="GET", host=None):
    con = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    con.request(method, path, headers={"Host": host or f"127.0.0.1:{port}"})
    r = con.getresponse()
    body = r.read()
    con.close()
    return r.status, body, r


try:
    assert req("/")[0] == 200 and req("/index.html")[0] == 200 and req("/app.js")[0] == 200 and req("/styles.css")[0] == 200
    assert req("/index.html", host=f"localhost:{port}")[0] == 200
    # nothing outside the dashboard's own files is served (soclaas.env, data/, sources, tests, backups, dotfiles)
    for path in ("/soclaas.env", "/soclaas.env.example", "/server.py", "/README.md", "/tests/", "/tests/test_jobs.py",
                 "/data/sentiment.sqlite", "/data/", "/backup-v2.8/", "/.gitignore", "/%2e%2e/etc/passwd", "/start.command"):
        status = req(path)[0]
        assert status == 404, (path, status)
        assert req(path, method="HEAD")[0] == 404, path
    assert req("/app.js", method="HEAD")[0] == 200
    # DNS-rebinding guard: another Host header is refused for pages and APIs alike
    for path in ("/", "/api/health", "/api/status"):
        assert req(path, host="evil.example:%d" % port)[0] == 403, path
    status, body, resp = req("/api/health")
    assert status == 200 and json.loads(body)["version"] == server.VERSION
    assert resp.getheader("X-Content-Type-Options") == "nosniff" and resp.getheader("X-Frame-Options") == "DENY"
    status, body, _ = req("/api/status")
    st = json.loads(body)
    assert status == 200 and {j["key"] for j in st["jobs"]} == {"sentiment", "news", "footprint"} and "sources" in st
    assert req("/api/nope")[0] == 404

    # gold: Sina -> LBMA -> Yahoo GC=F, never demo data
    orig = (cn_sources.gold_chart, server.lbma_chart, server.yahoo_chart_json)
    server.CACHE.clear()
    cn_sources.gold_chart = lambda period: (_ for _ in ()).throw(RuntimeError("blocked"))
    server.lbma_chart = lambda period: (_ for _ in ()).throw(RuntimeError("HTTP Error 403: Forbidden"))
    server.yahoo_chart_json = lambda url: {"chart": {"result": [{"meta": {"symbol": "GC=F"}, "timestamp": [1, 2],
                                                                 "indicators": {"quote": [{"close": [3700.0, 3710.0]}]}}]}}
    status, body, _ = req("/api/gold?range=1mo")
    meta = json.loads(body)["chart"]["result"][0]["meta"]
    assert status == 200 and meta["source"] == "yahoo-gc" and meta["symbol"] == "XAUUSD=X" and "期货" in meta["shortName"]
    server.CACHE.clear()
    server.yahoo_chart_json = lambda url: (_ for _ in ()).throw(RuntimeError("429"))
    status, body, _ = req("/api/lbma?range=1mo")                 # old alias
    assert status == 502 and "新浪" in json.loads(body)["detail"] and "LBMA" in json.loads(body)["detail"]
    server.CACHE.clear()
    cn_sources.gold_chart = lambda period: orig[0](period, get=lambda url: SINA, now=datetime(2026, 12, 17, tzinfo=timezone.utc))
    status, body, _ = req("/api/gold?range=1mo")
    assert status == 200 and json.loads(body)["chart"]["result"][0]["meta"]["source"] == "sina"
    assert {e["key"]: e for e in server.HEALTH.snapshot()}["gold"]["state"] == "ok"
    cn_sources.gold_chart, server.lbma_chart, server.yahoo_chart_json = orig

    # market endpoint: 202 while the first run is going, then data + cache meta; errors without data -> 502
    go = threading.Event()
    saved = dict(server.JOBS)
    server.JOBS["sentiment"] = jobs.BackgroundJob("t_sent", lambda publish: (go.wait(5), {"regions": [{"key": "US"}]})[1], 60,
                                                  ok=lambda d: bool(d.get("regions")))
    server.JOB_WAIT["sentiment"] = 0.1
    status, body, _ = req("/api/market-sentiment")
    assert status == 202 and json.loads(body)["pending"] is True
    go.set(); wait_idle(server.JOBS["sentiment"])
    status, body, _ = req("/api/market-sentiment")
    out = json.loads(body)
    assert status == 200 and out["regions"][0]["key"] == "US" and out["cache"]["refreshing"] is False and out["cache"]["age"] == 0
    server.JOBS["footprint"] = jobs.BackgroundJob("t_fp", lambda publish: {"error": "x", "detail": "SSE down"}, 60, ok=lambda d: bool(d.get("series")))
    server.JOB_WAIT["footprint"] = 2
    status, body, _ = req("/api/etf-footprint")
    assert status == 502 and json.loads(body)["detail"] == "SSE down"
    server.JOBS.clear(); server.JOBS.update(saved)

    # per-symbol sentiment: first run longer than the wait -> 202, then the result with cache meta; LRU of 40 symbols
    import news_sentiment
    orig_cs = news_sentiment.compute_sentiment
    release = threading.Event()
    news_sentiment.compute_sentiment = lambda symbol, name, get_json=None: (release.wait(5), {"status": "ok", "symbol": symbol, "items": [{"t": 1}]})[1]
    server.SENTIMENT_WAIT = 0.1
    server.SENT_JOBS.clear()
    status, body, _ = req("/api/sentiment?symbol=ACME&name=Acme")
    assert status == 202 and json.loads(body)["pending"]
    release.set(); wait_idle(server.SENT_JOBS["ACME"])
    status, body, _ = req("/api/sentiment?symbol=ACME")
    out = json.loads(body)
    assert status == 200 and out["symbol"] == "ACME" and out["cache"]["refreshing"] is False
    assert {e["key"]: e for e in server.HEALTH.snapshot()}["soclaas"]["state"] == "ok"
    for i in range(45):
        server.sentiment_job(f"S{i}", None)
    assert len(server.SENT_JOBS) == 40 and "ACME" not in server.SENT_JOBS
    assert req("/api/sentiment?symbol=bad%20symbol")[0] == 400
    news_sentiment.compute_sentiment = orig_cs
finally:
    httpd.shutdown()
    httpd.server_close()

print("jobs / status / static guard / gold tests passed")
