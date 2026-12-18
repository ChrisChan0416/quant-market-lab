"""Offline tests for cn_sources.py (Tencent Finance) and the Tencent-first fallbacks added in v2.7."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import cn_sources as cs  # noqa: E402
import market_sentiment as ms  # noqa: E402

# ------------------------------------------------------------------ code mapping (Eastmoney secids and Yahoo symbols)
cases = {"1.000300": "sh000300", "0.399001": "sz399001", "116.00700": "hk00700", "107.SPY": "usSPY.AM", "105.TLT": "usTLT.OQ",
         "106.KO": "usKO.N", "100.SPX": "us.INX", "100.HSI": "hkHSI", "124.HSTECH": "hkHSTECH", "124.VHSI": "hkVHSI",
         "000300.SS": "sh000300", "399006.SZ": "sz399006", "0700.HK": "hk00700", "HSTECH.HK": "hkHSTECH", "^HSI": "hkHSI",
         "600519.SS": "sh600519", "AAPL": None, "^VIX": None, "BTC-USD": None}
for k, v in cases.items():
    assert cs.tx_code(k) == v, (k, cs.tx_code(k), v)
assert cs.is_index("sh000300") and cs.is_index("hkHSTECH") and not cs.is_index("sz000001") and not cs.is_index("sh510300")

# ------------------------------------------------------------------ kline / quote parsing (real response shape, 2026-12-04)
q = ["1", "沪深300", "000300", "4003.05", "4059.93"] + ["0"] * 25 + ["20261204143036"] + ["0"] * 4 + \
    ["4003.05/168561099/453888265254"] + ["0"] * 8 + ["483143.52", "509104.61"]
rows = [[f"2026-{m:02d}-{d:02d}", "1", f"{4000 + i}.5", "1", "1", "100", {}, "0.3", "18068635.77", "0", "0"]
        for i, (m, d) in enumerate((m, d) for m in range(1, 13) for d in range(1, 29))]
resp = {"code": 0, "msg": "", "data": {"sh000300": {"qfqday": rows, "qt": {"sh000300": q}}}}
urls = []


def get(url):
    urls.append(url)
    return resp


k = cs.tx_kline("1.000300", 1000, get=get)
assert len(k["close"]) == 336 and k["close"][0] == 4000.5 and k["name"] == "沪深300"
assert abs(k["amount"][0] - 18068635.77e4) < 1 and "param=sh000300,day,,,1000,qfq" in urls[-1]
qq = cs.tx_quote("000300.SS", get=get)
assert qq == {"price": 4003.05, "name": "沪深300", "date": "2026-12-04", "amount": 453888265254.0,
              "floatCap": 483143.52e8, "totalCap": 509104.61e8}, qq
ch = cs.yahoo_chart("000300.SS", "1y", get=lambda url: {"data": {"sh000300": {"day": rows, "qt": {"sh000300": q}}}})
r = ch["chart"]["result"][0]
assert len(r["timestamp"]) == 336 and r["meta"]["regularMarketPrice"] == 4003.05 and r["meta"]["currency"] == "CNY"
assert r["indicators"]["quote"][0]["close"][-1] == r["indicators"]["adjclose"][0]["adjclose"][-1]

# ------------------------------------------------------------------ market sentiment: Tencent first, Eastmoney second
em_rows = [f"2025-{1 + i // 28:02d}-{1 + i % 28:02d},{100 + i}.5,{1e9 + i:.2f}" for i in range(150)]


def em_only(url):
    if "gtimg" in url:
        raise OSError("Remote end closed connection without response")
    return {"data": {"name": "沪深300", "klines": em_rows}}


assert ms.kline(["1.000300"], get=em_only)["close"][0] == 100.5            # falls back to Eastmoney
assert ms.kline(["1.000300"], get=lambda url: resp)["close"][0] == 4000.5  # Tencent wins when it answers
try:
    ms.kline(["1.000300"], get=lambda url: (_ for _ in ()).throw(OSError("down")))
    raise AssertionError("must raise when every source fails")
except RuntimeError as exc:
    assert "东财" in str(exc)
# ------------------------------------------------------------------ v2.8 intraday (Tencent mkline, real shape 2026-12-10)
mrows = [["202612091030", "1510.00", "1518.89", "1518.92", "1504.00", "11098.65", {}, "8.8783"],
         ["202612091130", "1518.76", "1516.30", "1523.00", "1514.01", "5032.01", {}, "4.0253"],
         ["202612091400", "1514.82", "1522.09", "1529.38", "1513.32", "7213.27", {}, "5.7702"],
         ["202612091500", "1522.81", "1523.00", "1524.35", "1517.70", "8050.51", {}, "6.4400"],
         ["202612101030", "1520.00", "1530.92", "1533.00", "1510.80", "12161.00", {}, "9.73"],
         ["202612101500", "1527.70", "1525.52", "1529.48", "1524.00", "5212.00", {}, "4.17"]]
murls = []
mq = ["1", "贵州茅台", "600519", "1525.52", "1523.00"]
im = cs.yahoo_chart_intraday("600519.SS", "5d", "60m",
                             get=lambda url: (murls.append(url), {"data": {"sh600519": {"m60": mrows, "qt": {"sh600519": mq}}}})[1])
ir = im["chart"]["result"][0]
assert "param=sh600519,m60,,24" in murls[-1], murls
assert len(ir["timestamp"]) == 6 and ir["indicators"]["quote"][0]["close"][-1] == 1525.52
# 2026-12-09 10:30 Beijing bar end -> 09:30 bar start -> 01:30 UTC
from datetime import datetime, timezone
assert datetime.fromtimestamp(ir["timestamp"][0], timezone.utc).strftime("%Y-%m-%d %H:%M") == "2026-12-09 01:30"
assert ir["indicators"]["quote"][0]["volume"][0] == 1109865.0 and ir["meta"]["dataGranularity"] == "60m"
assert ir["meta"]["gmtoffset"] == 28800 and ir["meta"]["shortName"] == "贵州茅台"
for bad in ("0700.HK", "AAPL"):
    try:
        cs.yahoo_chart_intraday(bad, "5d", "60m", get=lambda url: {})
        raise AssertionError("HK / US have no Tencent minute bars")
    except RuntimeError:
        pass

print("tencent source tests passed")
