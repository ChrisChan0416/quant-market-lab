"""Offline tests for etf_footprint.py (no network): parsers, sampling, interpolation, scaling, the full pipeline."""
import json
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import etf_footprint as fp  # noqa: E402

# ------------------------------------------------------------------ parsers (real response shapes)
sse_page = {"pageHelp": {"total": 3, "data": [
    {"STAT_DATE": "2026-11-13", "SEC_CODE": "510300", "TOT_VOL": "4562328.77"},
    {"STAT_DATE": "2026-11-13", "SEC_CODE": "510310", "TOT_VOL": "2585584.4"},
    {"STAT_DATE": "2026-11-13", "SEC_CODE": "510320", "TOT_VOL": "90106.85"},
    {"STAT_DATE": "2026-11-13", "SEC_CODE": "510330", "TOT_VOL": "1539564.98"}]}}
got = fp.sse_shares("2026-11-13", get=lambda url, **kw: ("jsonpCallback1(" + json.dumps(sse_page) + ")").encode())
assert got == {"510300": 4562328.77e4, "510310": 2585584.4e4, "510330": 1539564.98e4}, got
assert fp.sse_shares("2026-11-16", get=lambda url, **kw: b'{"pageHelp":{"total":0,"data":[]}}') == {}

szse = [{"metadata": {"cols": {"dqgm": "当前规模<br>（万份）<span class='tip'>…</span><br>（2026-11-13）"}, "subname": "2026-11-16"},
         "data": [{"sys_key": "159919", "dqgm": "1,356,501.66"}]}]
assert fp.szse_current("159919", get=lambda url, **kw: json.dumps(szse, ensure_ascii=False).encode()) == ("2026-11-13", 1356501.66e4)

f10 = ("var gmbd_apidata={ content:\"<table><tbody><tr><td>2026-09-30</td><td class='tor'>36.51</td><td class='tor'>37.24</td>"
       "<td class='tor'>68.66</td><td class='tor'>317.63</td><td class='tor'>-12.53%</td></tr><tr><td>2025-12-31</td><td class='tor'>20.54</td>"
       "<td class='tor'>20.42</td><td class='tor'>408.19</td><td class='tor'>1,971.24</td><td class='tor'>-1.29%</td></tr></tbody></table>\"}")
assert fp.report_shares("159919", get=lambda url, **kw: f10.encode()) == [("2025-12-31", 408.19e8), ("2026-09-30", 68.66e8)]

kl = {"data": {"klines": ["2026-11-13,4016.29", "2026-11-16,3979.80", "bad"]}}
assert fp.kline_closes("1.000300", "2026-11-01", get=lambda url, **kw: json.dumps(kl).encode()) == {"2026-11-13": 4016.29, "2026-11-16": 3979.80}
snap = {"data": {"f43": 397980, "f117": 48101465748396.48}}
assert fp.index_snapshot(get=lambda url, **kw: json.dumps(snap).encode()) == (48101465748396.48, 3979.80, None)
# Tencent first (v2.7): float cap field [44] is in 亿元, quote date from field [30]
tq = ["1", "沪深300", "000300", "4003.05", "4059.93"] + ["0"] * 25 + ["20261204143036"] + ["0"] * 4 + ["4003.05/168561099/453888265254"] + ["0"] * 8 + ["483143.52", "509104.61"]
tx = {"code": 0, "data": {"sh000300": {"day": [["2026-12-04", "4085.97", "4003.05", "4085.97", "3997.68", "168561099"]], "qt": {"sh000300": tq}}}}
both = lambda url, **kw: json.dumps(tx if "gtimg" in url else snap).encode()
assert fp.index_snapshot(get=both) == (483143.52e8, 4003.05, "2026-12-04")

# ------------------------------------------------------------------ sampling, interpolation, scaling
trading = [(date(2026, 1, 1) + timedelta(days=i)).isoformat() for i in range(300) if (date(2026, 1, 1) + timedelta(days=i)).weekday() < 5]
s = fp.sample_dates(trading, recent=20)
assert s[-20:] == trading[-20:] and len(s) < len(trading)
assert "2026-03-31" in s and "2026-06-30" in s          # quarter ends are always sampled (report anchors)
assert all(date.fromisoformat(d).weekday() == 4 for d in s[:-20] if d not in ("2026-03-31", "2026-06-30", "2026-09-30"))

keys = ["2026-01-02", "2026-01-09", "2026-01-16", "2026-01-23"]
sse_total = {"2026-01-02": 100.0, "2026-01-09": 190.0, "2026-01-16": 200.0, "2026-01-23": 200.0}
anchors = [("2026-01-02", 10.0), ("2026-01-23", 30.0)]
# SSE ETFs did 90% of their move in week 1 -> the SZSE ETF is assumed to follow the same path
assert abs(fp.interpolate_shares(anchors, "2026-01-09", sse_total, keys) - 28.0) < 1e-9
flat = {k: 100.0 for k in keys}                          # SSE path flat -> plain linear in time
assert abs(fp.interpolate_shares(anchors, "2026-01-09", flat, keys) - (10 + 20 * 7 / 21)) < 1e-9
assert fp.interpolate_shares(anchors, "2026-02-01", sse_total, keys) == 30.0      # after the last anchor: hold
assert fp.interpolate_shares(anchors, "2025-01-01", sse_total, keys) is None      # long before the first anchor: unknown

f_anchors = [("2026-06-30", 50e12, 5000.0), ("2026-11-16", 48e12, 4000.0)]
assert fp.float_mcap("2026-11-16", 4000.0, f_anchors) == 48e12
assert fp.float_mcap("2026-08-01", 4500.0, f_anchors) == 48e12 * 4500 / 4000          # nearest anchor after
assert fp.float_mcap("2026-05-01", 5500.0, f_anchors) == 50e12 * 5500 / 5000
assert fp.percentile(list(range(100)), 50) == 50.5 and fp.percentile([1, 2], 1) is None

# share consolidation: shares halve while the price doubles (index flat) -> no fake redemption; real creations count
series = [
    {"d": "2026-01-02", "idx": 4000.0, "aumBy": {"A": 100e8 * 2}},
    {"d": "2026-01-09", "idx": 4000.0, "aumBy": {"A": 50e8 * 4}},          # 2:1 consolidation
    {"d": "2026-01-16", "idx": 4400.0, "aumBy": {"A": 50e8 * 4.4}},        # market +10%, no creation
    {"d": "2026-01-23", "idx": 4400.0, "aumBy": {"A": 60e8 * 4.4}},        # 10 亿份 created at 4.4
]
w = fp.weekly(series)
assert [x["flow"] for x in w] == [0.0, 0.0, 44.0], w
assert fp.window_flow(series, 21) == 44.0 and fp.window_flow(series, 21, "A") == 44.0 and fp.window_flow(series, 60) is None

# ------------------------------------------------------------------ full pipeline on synthetic feeds
days = [d for d in trading if d <= "2026-10-23"]
idx = {d: 4000.0 + i for i, d in enumerate(days)}
shares = {d: 100e8 + i * 1e8 for i, d in enumerate(days)}          # steady creations


def fake_get(url, **kw):
    if "push2his" in url:
        secid = url.split("secid=")[1].split("&")[0]
        scale = 1.0 if secid == "1.000300" else 0.001
        return json.dumps({"data": {"klines": [f"{d},{idx[d] * scale:.3f}" for d in days]}}).encode()
    if "push2.eastmoney" in url:
        return json.dumps({"data": {"f43": int(idx[days[-1]] * 100), "f117": 40e12}}).encode()
    if "query.sse" in url:
        d = url.split("STAT_DATE=")[1].split("&")[0]
        rows = [{"SEC_CODE": c, "TOT_VOL": str(shares[d] / 1e4)} for c in fp.SSE_CODES] if d in shares else []
        return json.dumps({"pageHelp": {"total": len(rows), "data": rows}}).encode()
    if "szse.cn" in url:
        return json.dumps([{"metadata": {"cols": {"dqgm": f"（{days[-1]}）"}}, "data": [{"dqgm": "500,000"}]}]).encode()
    if "fundf10" in url:
        return b"<td>2026-03-31</td><td>1</td><td>1</td><td>40.00</td><td>1</td>"
    raise AssertionError(url)


db = tempfile.mktemp(suffix=".sqlite")
NOW_TS = datetime(2026, 10, 23, 9, tzinfo=timezone.utc).timestamp()
out = fp.compute_footprint(get=fake_get, db_path=db, start="2026-01-01", now=NOW_TS)
last = out["series"][-1]
expected_aum = 3 * shares[days[-1]] * idx[days[-1]] * 0.001 + 50e8 * idx[days[-1]] * 0.001
assert out["latestDate"] == days[-1] and abs(last["aum"] - expected_aum / 1e8) < 0.2, (last, expected_aum / 1e8)
assert abs(out["ratio"] - 100 * expected_aum / 40e12) < 1e-3
assert out["net"]["w4"] > 0 and out["percentile"] > 90 and not out["errors"], out["errors"]
assert [e["code"] for e in out["etfs"]] == ["510300", "510310", "510330", "159919"]
assert abs(sum(e["weight"] for e in out["etfs"]) - 1) < 1e-3
# v2.8 period panel inputs: CSI 300 level and per-ETF shares (亿份) on every series point
assert abs(last["idx"] - idx[days[-1]]) < 0.01 and set(last["sh"]) == {"510300", "510310", "510330", "159919"}
assert abs(last["sh"]["510300"] - shares[days[-1]] / 1e8) < 0.01, last["sh"]
calls = []
out2 = fp.compute_footprint(get=lambda url, **kw: (calls.append(url), fake_get(url))[1], db_path=db, start="2026-01-01", now=NOW_TS)
assert not [u for u in calls if "query.sse" in u and "STAT_DATE=2026-0" in u], "SSE history must come from the cache"
assert out2["ratio"] == out["ratio"]
print("etf footprint tests passed")
