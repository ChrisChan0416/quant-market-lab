"""Offline test server: serves the app with synthetic Yahoo-shaped price data and fixture fundamentals.
Usage: python3 tests/mock_server.py <port> <fixtures.json>"""
import json, math, random, sys, time
from datetime import datetime, timezone
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import server  # noqa: E402

FIXTURES = json.loads(Path(sys.argv[2]).read_text()) if len(sys.argv) > 2 else {}
BY_SYMBOL = {v["symbol"]: v for v in FIXTURES.values()}
LEVEL = {"AAPL": 255, "0700.HK": 640, "JPM": 300, "^GSPC": 6600, "^HSI": 26000, "^TNX": 4.6}

def chart(symbol, years=5):
    rnd = random.Random(sum(map(ord, symbol)))
    n = int(252 * years); end = int(datetime(2026, 10, 2, 20, tzinfo=timezone.utc).timestamp())
    ts, t = [], end
    while len(ts) < n:
        d = datetime.fromtimestamp(t, timezone.utc).weekday()
        if d < 5: ts.append(t)
        t -= 86400
    ts.reverse()
    mkt = random.Random(7)
    target = LEVEL.get(symbol, 100.0); p = [1.0]
    beta = 1.0 if symbol.startswith("^") else 1.15
    for i in range(1, n):
        m = mkt.gauss(0.0004, 0.011)
        p.append(p[-1] * math.exp(beta * m + (0 if symbol.startswith("^") else rnd.gauss(0.0002, 0.012))))
    scale = target / p[-1]; closes = [x * scale for x in p]
    div_adj = [c * (0.97 ** ((n - 1 - i) / 252)) for i, c in enumerate(closes)]  # ~3%/yr dividend adjustment
    highs = [c * (1 + abs(rnd.gauss(0, .006))) for c in closes]; lows = [c * (1 - abs(rnd.gauss(0, .006))) for c in closes]
    vols = [int(5e7 * (0.6 + rnd.random())) if not symbol.startswith("^") else 0 for _ in closes]
    return {"chart": {"result": [{"meta": {"currency": "HKD" if symbol.endswith(".HK") or symbol == "^HSI" else "USD", "symbol": symbol, "shortName": symbol},
            "timestamp": ts, "indicators": {"quote": [{"close": closes, "high": highs, "low": lows, "volume": vols}], "adjclose": [{"adjclose": div_adj}]}}]}}

def intraday(symbol, interval="60m"):
    """v2.8: hourly / half-hourly bars for the 30 sessions up to 2026-10-02 (A-share hours for .SS / .SZ)."""
    rnd = random.Random(sum(map(ord, symbol)) + 1)
    cn = symbol.endswith((".SS", ".SZ"))
    step = 60 if interval == "60m" else 30
    starts = ([(1, 30), (2, 30), (5, 0), (6, 0)] if step == 60 else [(1, 30), (2, 0), (2, 30), (3, 0), (5, 0), (5, 30), (6, 0), (6, 30)]) if cn \
        else [(13 + (30 + k * step) // 60, (30 + k * step) % 60) for k in range(390 // step)]
    days, t = [], datetime(2026, 10, 2, tzinfo=timezone.utc)
    while len(days) < 30:
        if t.weekday() < 5: days.append(t)
        t = datetime.fromtimestamp(t.timestamp() - 86400, timezone.utc)
    ts = [int(d.replace(hour=h, minute=m).timestamp()) for d in reversed(days) for h, m in starts]
    p, closes = LEVEL.get(symbol, 100.0), []
    for _ in ts:
        p *= math.exp(rnd.gauss(0, .004)); closes.append(p)
    # Yahoo labels 60-minute bars "1h" (v2.9 regression: v2.8 rejected that label)
    return {"chart": {"result": [{"meta": {"currency": "CNY" if cn else "USD", "symbol": symbol, "shortName": symbol, "gmtoffset": 28800 if cn else -14400,
            "dataGranularity": "1h" if interval == "60m" else interval}, "timestamp": ts, "indicators": {"quote": [{"close": closes, "high": [c * 1.002 for c in closes],
            "low": [c * .998 for c in closes], "volume": [int(2e6 * (0.5 + rnd.random())) for _ in closes]}]}}]}}


def footprint():
    rnd = random.Random(3); series = []; t = datetime(2026, 1, 2, tzinfo=timezone.utc); idx = 3900.0
    sh = {"510300": 900.0, "510310": 400.0, "510330": 300.0, "159919": 160.0}
    while t <= datetime(2026, 12, 3, tzinfo=timezone.utc):
        if t.weekday() < 5:
            idx *= math.exp(rnd.gauss(0.0002, 0.009))
            for c in sh: sh[c] *= math.exp(rnd.gauss(-0.0003, 0.004))
            aum = sum(sh.values()) * idx / 1000 * 1.2
            fm = 480000 * idx / 3900
            series.append({"d": t.date().isoformat(), "r": round(100 * aum / fm, 4), "aum": round(aum, 1), "fm": round(fm), "idx": round(idx, 2),
                           "sh": {c: round(v, 2) for c, v in sh.items()}})
        t = datetime.fromtimestamp(t.timestamp() + 86400, timezone.utc)
    last = series[-1]
    etfs = [{"code": c, "name": n, "exchange": "SSE" if c != "159919" else "SZSE", "shares": last["sh"][c], "aum": 1000.0, "weight": .25,
             "flow4w": 1.0, "flow13w": 2.0, "source": "mock"} for c, n in (("510300", "华泰柏瑞沪深300ETF"), ("510310", "易方达沪深300ETF"),
                                                                    ("510330", "华夏沪深300ETF"), ("159919", "嘉实沪深300ETF"))]
    return {"latestDate": last["d"], "ratio": last["r"], "change": {"m1": .01, "m3": .02, "y1": .03}, "percentile": 50,
            "high": {"d": last["d"], "r": last["r"]}, "low": {"d": series[0]["d"], "r": series[0]["r"]}, "totalAum": last["aum"],
            "floatMcap": last["fm"], "net": {"w4": 1, "w13": 2, "y1": 3}, "etfs": etfs, "series": series,
            "weekly": [{"d": x["d"], "flow": 1.0, "days": 7} for x in series[::5]], "events": [], "anchors": {"float": [], "szse": {}}, "errors": []}


def mood():
    regions = []
    for k, name, base in (("US", "美股", 40), ("HK", "港股", 25), ("CN", "A股", 30)):
        rnd = random.Random(len(k)); hist, t, sc = [], datetime(2025, 12, 1, tzinfo=timezone.utc), base
        while t <= datetime(2026, 12, 3, tzinfo=timezone.utc):
            if t.weekday() < 5:
                sc = min(98, max(2, sc + rnd.gauss(0, 3))); hist.append({"date": t.date().isoformat(), "score": round(sc, 1)})
            t = datetime.fromtimestamp(t.timestamp() + 86400, timezone.utc)
        regions.append({"key": k, "name": name, "score": hist[-1]["score"], "label": "恐惧", "date": hist[-1]["date"], "history": hist[-260:],
                        "components": [], "index": {"name": name, "last": 1, "date": hist[-1]["date"]}, "forward": [], "errors": []})
    return {"regions": regions, "errors": []}


NEWS_CALLS = {"n": 0}


def news(stage):
    top = [{"rank": i, "title": f"测试新闻 {i}", "summary": "摘要" if stage == "final" else "", "category": "宏观", "regions": ["US"],
            "sentiment": 0.2 if stage == "final" else None, "importance": 0.5, "published": time.time() - 3600 * i, "outlets": ["Reuters"],
            "coverage": 3, "link": "https://example.com/n%d" % i} for i in range(1, 11)]
    out = {"asOf": datetime.now(timezone.utc).isoformat(), "date": "2026-10-02", "windowHours": 24, "collected": 300, "candidates": 60,
           "llm": {"configured": True, "model": "x-test-1"}, "errors": [], "feeds": [{"key": "g", "label": "Google News"}], "top": top,
           "overview": {"summary": "测试概览"} if stage == "final" else {}, "sentiment": {}, "status": "ok" if stage == "final" else "heuristic"}
    if stage == "interim":
        out["llmPending"] = True
    return out


class Handler(server.QuantScopeHandler):
    def market(self, query, kind):
        if kind == "footprint": self.send_json({**footprint(), "cache": {"age": 0, "refreshing": False}}); return
        if kind == "sentiment": self.send_json({**mood(), "cache": {"age": 120, "refreshing": False}}); return
        # v2.9 background-job flow: first call pending (202), then the heuristic list while the LLM runs, then the final pick
        NEWS_CALLS["n"] += 1
        n = NEWS_CALLS["n"]
        if n == 1: self.send_json({"pending": True, "cache": {"refreshing": True, "runningFor": 3}}, status=202); return
        if n == 2: self.send_json({**news("interim"), "cache": {"age": 0, "refreshing": True, "interim": True}}); return
        self.send_json({**news("final"), "cache": {"age": 0, "refreshing": False}})

    def proxy_gold(self, query):
        rng = query.get("range", ["1y"])[0]
        years = {"1mo": .1, "3mo": .25, "6mo": .5, "1y": 1, "2y": 2, "5y": 5}.get(rng, 1)
        data = chart("XAUUSD=X", years)
        r = data["chart"]["result"][0]; r["meta"].update(shortName="伦敦金现货", source="sina")
        scale = 3685.0 / r["indicators"]["quote"][0]["close"][-1]
        for k in ("close", "high", "low"): r["indicators"]["quote"][0][k] = [v * scale for v in r["indicators"]["quote"][0][k]]
        r["indicators"]["adjclose"][0]["adjclose"] = r["indicators"]["quote"][0]["close"][:]
        self.send_json(data)

    def sentiment(self, query):
        self.send_json({"error": "sentiment unavailable in mock"}, status=502)

    def proxy_chart(self, query):
        symbol = query.get("symbol", [""])[0]
        rng = query.get("range", ["1y"])[0]
        interval = query.get("interval", ["1d"])[0]
        if interval in ("60m", "30m"):
            if symbol == "NOINTRA": self.send_json({"error": "x"}, status=502); return
            self.send_json(intraday(symbol, interval)); return
        years = {"1mo": .1, "3mo": .25, "6mo": .5, "1y": 1, "2y": 2, "5y": 5, "10y": 10, "max": 12}.get(rng, 1)
        if symbol == "IPO1": years = min(years, 0.12)  # ~30 bars: a freshly listed stock
        if symbol in ("FAIL",):
            self.send_json({"error": "x"}, status=502); return
        self.send_json(chart(symbol, years))
    def fundamentals(self, query):
        symbol = query.get("symbol", [""])[0].upper()
        if symbol in BY_SYMBOL: self.send_json(BY_SYMBOL[symbol]); return
        self.send_json({"error": "fundamentals unavailable", "detail": "HTTP 401"}, status=502)

if __name__ == "__main__":
    port = int(sys.argv[1])
    srv = server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print("mock on", port, flush=True); srv.serve_forever()
