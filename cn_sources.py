#!/usr/bin/env python3
"""Tencent Finance (腾讯财经) as a free, key-less source for daily klines and quote snapshots.

Added in v2.7 because Eastmoney's push2 / push2his quote servers started closing connections from some
networks ("Remote end closed connection without response"), and Yahoo Finance has no history for several
China indices (000300.SS, 000905.SS, 399006.SZ, HSTECH.HK ... come back with a single bar).

Codes
-----
Tencent prefixes the market: ``sh000300``, ``sz399006``, ``sh510300``, ``hk00700``, ``hkHSI``, ``hkHSTECH``,
``us.INX`` (S&P 500), ``usSPY.AM`` (NYSE Arca), ``usTLT.OQ`` (Nasdaq), ``usKO.N`` (NYSE). ``tx_code`` converts
both Eastmoney secids (``1.000300``, ``116.00700``, ``107.SPY``) and Yahoo symbols (``000300.SS``, ``0700.HK``,
``^HSI``, ``HSTECH.HK``) to Tencent codes.

Endpoint (verified 2026-12-04)::

    https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=sh000300,day,,,1000,qfq
    -> data[code]["day" | "qfqday"] = [[date, open, close, high, low, volume, {}, turnover%, amount, ...], ...]
       data[code]["qt"][code] = quote fields; [1] name, [3] last, [30] time, [44] float cap (亿), [45] total cap (亿)

``amount`` is in 万元 for Shanghai / Shenzhen codes; the converters below return yuan.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from urllib.request import Request, urlopen

import news_sentiment as ns

KLINE_URL = "https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param={code},day,{beg},{end},{count},{fq}"
MAX_COUNT = 2000
# v2.8 minute bars (A-shares, A-share ETFs and SH/SZ indices only; HK / US codes answer "param error").
# data[code]["m60"] = [["202612101030", open, close, high, low, volume(手), {}, ...], ...]; the time is the bar's END
# in Beijing time; at most 800 bars (m60 ≈ 10 months, m30 ≈ 5 months). Verified 2026-12-10.
MINUTE_URL = "https://ifzq.gtimg.cn/appstock/app/kline/mkline?param={code},{key},,{count}"
MINUTE_KEYS = {"60m": ("m60", 60, 4), "30m": ("m30", 30, 8)}     # interval -> (tencent key, minutes, bars per day)
INTRADAY_DAYS = {"5d": 5, "1mo": 23, "3mo": 66}

_EM_MARKET = {"1": "sh", "0": "sz"}
_EM_US = {"105": ".OQ", "106": ".N", "107": ".AM"}
_EM_SPECIAL = {"100.SPX": "us.INX", "100.NDX": "us.NDX", "100.DJIA": "us.DJI", "100.HSI": "hkHSI",
               "124.HSTECH": "hkHSTECH", "124.VHSI": "hkVHSI", "100.N225": "jpN225"}
_YAHOO_SPECIAL = {"^HSI": "hkHSI", "HSTECH.HK": "hkHSTECH", "^HSTECH": "hkHSTECH", "^VHSI": "hkVHSI", "^GSPC": "us.INX",
                  "^IXIC": "us.IXIC", "^NDX": "us.NDX", "^DJI": "us.DJI"}


def tx_code(symbol: str) -> str | None:
    """Tencent code for an Eastmoney secid or a Yahoo symbol; None when there is no safe mapping."""
    s = symbol.strip()
    if s in _EM_SPECIAL:
        return _EM_SPECIAL[s]
    if s.upper() in _YAHOO_SPECIAL:
        return _YAHOO_SPECIAL[s.upper()]
    m = re.fullmatch(r"(\d{1,3})\.([A-Za-z0-9_]+)", s)
    if m:  # Eastmoney secid
        market, code = m.groups()
        if market in _EM_MARKET:
            return _EM_MARKET[market] + code
        if market in ("116", "128"):
            return "hk" + code.zfill(5)
        if market in _EM_US:
            return "us" + code.replace("_", ".").upper() + _EM_US[market]
        return None
    u = s.upper()
    if u.endswith(".SS") and u[:-3].isdigit():
        return "sh" + u[:-3]
    if u.endswith((".SZ", ".BJ")) and u[:-3].isdigit():
        return ("sz" if u.endswith(".SZ") else "bj") + u[:-3]
    if u.endswith(".HK") and u[:-3].isdigit():
        return "hk" + u[:-3].zfill(5)
    return None


def is_index(code: str) -> bool:
    """sh000xxx / sz399xxx / hk + letters / us.XXX are indices (sz000001 is Ping An Bank, a stock)."""
    return (code.startswith("sh000") or code.startswith("sz399") or code.startswith("us.")
            or (code.startswith("hk") and code[2:].isalpha()))


def _http_json(url: str, timeout: float = 12):
    return json.loads(ns._http_get(url, timeout=timeout))


def _http_text(url: str, referer: str = "https://finance.sina.com.cn/", timeout: float = 15) -> str:
    request = Request(url, headers={"User-Agent": ns.BROWSER_UA, "Accept": "*/*", "Referer": referer,
                                    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"})
    with urlopen(request, timeout=timeout, context=ns._news_ssl_context()) as response:
        return response.read().decode("utf-8", "ignore")


def _num(value) -> float | None:
    try:
        number = float(str(value).replace(",", ""))
    except (TypeError, ValueError):
        return None
    return number if number == number else None


def tx_raw(code: str, count: int = 1000, *, adjust: bool = True, beg: str = "", end: str = "", get=_http_json) -> dict:
    url = KLINE_URL.format(code=code, beg=beg, end=end, count=min(MAX_COUNT, max(1, count)), fq="qfq" if adjust else "")
    data = (get(url) or {}).get("data")
    block = data.get(code) if isinstance(data, dict) else None
    if not isinstance(block, dict):
        raise RuntimeError(f"{code}: 腾讯财经无数据")
    return block


def tx_kline(symbol: str, count: int = 1000, *, adjust: bool = True, beg: str = "", get=_http_json) -> dict:
    """{'name', 'dates', 'close', 'amount'} oldest first, same shape as market_sentiment.em_kline."""
    code = tx_code(symbol)
    if not code:
        raise RuntimeError(f"{symbol}: 无腾讯代码映射")
    block = tx_raw(code, count, adjust=adjust, beg=beg, get=get)
    rows = block.get("qfqday") or block.get("day") or []
    scale = 1e4 if code[:2] in ("sh", "sz", "bj") else 1.0
    dates, close, amount = [], [], []
    for row in rows:
        if not isinstance(row, list) or len(row) < 3:
            continue
        c = _num(row[2])
        if not c or c <= 0 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(row[0])):
            continue
        a = _num(row[8]) if len(row) > 8 else None
        dates.append(str(row[0]))
        close.append(c)
        amount.append((a or 0.0) * scale)
    if not close:
        raise RuntimeError(f"{code}: 腾讯财经无日线")
    quote_ = (block.get("qt") or {}).get(code) or []
    name = quote_[1] if len(quote_) > 1 and quote_[1] else code
    return {"name": name, "dates": dates, "close": close, "amount": amount}


def tx_quote(symbol: str, get=_http_json) -> dict:
    """Latest quote: {'price', 'name', 'date', 'floatCap', 'totalCap'} (caps in yuan / local currency)."""
    code = tx_code(symbol)
    if not code:
        raise RuntimeError(f"{symbol}: 无腾讯代码映射")
    block = tx_raw(code, 2, adjust=False, get=get)
    q = (block.get("qt") or {}).get(code) or []
    price = _num(q[3]) if len(q) > 3 else None
    if not price:
        raise RuntimeError(f"{code}: 腾讯财经无报价")
    stamp = re.sub(r"\D", "", str(q[30])) if len(q) > 30 else ""
    day = f"{stamp[:4]}-{stamp[4:6]}-{stamp[6:8]}" if len(stamp) >= 8 else None
    rows = block.get("day") or block.get("qfqday") or []
    if not day and rows:
        day = str(rows[-1][0])
    a_share = code[:2] in ("sh", "sz", "bj")
    float_cap = _num(q[44]) if a_share and len(q) > 44 else None
    total_cap = _num(q[45]) if a_share and len(q) > 45 else None
    parts = str(q[35]).split("/") if len(q) > 35 else []
    amount = _num(parts[2]) if len(parts) > 2 else None        # yuan (HK: HKD)
    return {"price": price, "name": q[1] if len(q) > 1 else code, "date": day, "amount": amount,
            "floatCap": float_cap * 1e8 if float_cap else None, "totalCap": total_cap * 1e8 if total_cap else None}


def yahoo_chart(symbol: str, period: str = "1y", get=_http_json) -> dict:
    """A Yahoo-shaped chart payload built from Tencent klines (unadjusted close, plus adjclose = qfq close),
    for symbols Yahoo has no history for. Only daily bars."""
    days = {"1mo": 23, "3mo": 66, "6mo": 130, "1y": 260, "2y": 510, "5y": 1270, "10y": 2000, "max": 2000}.get(period, 260)
    code = tx_code(symbol)
    if not code:
        raise RuntimeError(f"{symbol}: 无腾讯代码映射")
    raw = tx_raw(code, days, adjust=False, get=get)
    adj = raw if is_index(code) else tx_raw(code, days, adjust=True, get=get)
    rows = [r for r in (raw.get("day") or []) if isinstance(r, list) and len(r) > 5 and _num(r[2])]
    adj_map = {r[0]: _num(r[2]) for r in (adj.get("qfqday") or adj.get("day") or []) if isinstance(r, list) and len(r) > 2}
    if not rows:
        raise RuntimeError(f"{code}: 腾讯财经无日线")
    tz = "Asia/Hong_Kong" if code.startswith("hk") else "Asia/Shanghai"
    ts = [int(datetime.strptime(r[0], "%Y-%m-%d").replace(hour=7, tzinfo=timezone.utc).timestamp()) for r in rows]
    q = (raw.get("qt") or {}).get(code) or []
    last = _num(q[3]) if len(q) > 3 else _num(rows[-1][2])
    prev = _num(q[4]) if len(q) > 4 else (_num(rows[-2][2]) if len(rows) > 1 else last)
    meta = {"currency": "HKD" if code.startswith("hk") else "CNY", "symbol": symbol, "exchangeTimezoneName": tz, "gmtoffset": 28800,
            "regularMarketPrice": last, "chartPreviousClose": _num(rows[0][2]), "previousClose": prev,
            "shortName": q[1] if len(q) > 1 else symbol, "longName": q[1] if len(q) > 1 else symbol,
            "instrumentType": "INDEX" if is_index(code) else "EQUITY", "dataGranularity": "1d", "range": period, "source": "tencent"}
    quote_ = {"open": [_num(r[1]) for r in rows], "close": [_num(r[2]) for r in rows], "high": [_num(r[3]) for r in rows],
              "low": [_num(r[4]) for r in rows], "volume": [_num(r[5]) for r in rows]}
    return {"chart": {"result": [{"meta": meta, "timestamp": ts, "indicators": {
        "quote": [quote_], "adjclose": [{"adjclose": [adj_map.get(r[0]) or _num(r[2]) for r in rows]}]}}], "error": None}}


def yahoo_chart_intraday(symbol: str, period: str = "1mo", interval: str = "60m", get=_http_json) -> dict:
    """A Yahoo-shaped intraday payload (60m / 30m) from Tencent minute bars, for A-share symbols whose Yahoo intraday
    request fails. Timestamps are bar STARTS (Yahoo convention): Tencent's 10:30 bar becomes 09:30. No adjclose
    (Yahoo has none intraday either); volume is converted from 手 to shares."""
    code = tx_code(symbol)
    if not code or code[:2] not in ("sh", "sz", "bj"):
        raise RuntimeError(f"{symbol}: 腾讯分钟线只覆盖 A 股")
    if interval not in MINUTE_KEYS:
        raise RuntimeError(f"{interval}: 不支持的分钟周期")
    key, minutes, per_day = MINUTE_KEYS[interval]
    count = min(800, (INTRADAY_DAYS.get(period, 23) + 1) * per_day)
    data = (get(MINUTE_URL.format(code=code, key=key, count=count)) or {}).get("data")
    block = data.get(code) if isinstance(data, dict) else None
    rows = [r for r in ((block or {}).get(key) or []) if isinstance(r, list) and len(r) > 5 and _num(r[2])
            and re.fullmatch(r"\d{12}", str(r[0]))]
    if not rows:
        raise RuntimeError(f"{code}: 腾讯财经无分钟线")
    # Beijing time (UTC+8) bar end -> UTC epoch of the bar start
    ts = [int(datetime.strptime(r[0], "%Y%m%d%H%M").replace(tzinfo=timezone.utc).timestamp()) - 8 * 3600 - minutes * 60
          for r in rows]
    q = ((block or {}).get("qt") or {}).get(code) or []
    meta = {"currency": "CNY", "symbol": symbol, "exchangeTimezoneName": "Asia/Shanghai", "gmtoffset": 28800,
            "regularMarketPrice": _num(q[3]) if len(q) > 3 else _num(rows[-1][2]),
            "previousClose": _num(q[4]) if len(q) > 4 else None,
            "shortName": q[1] if len(q) > 1 else symbol, "longName": q[1] if len(q) > 1 else symbol,
            "instrumentType": "INDEX" if is_index(code) else "EQUITY", "dataGranularity": interval, "range": period,
            "source": "tencent"}
    quote_ = {"open": [_num(r[1]) for r in rows], "close": [_num(r[2]) for r in rows], "high": [_num(r[3]) for r in rows],
              "low": [_num(r[4]) for r in rows], "volume": [(_num(r[5]) or 0.0) * 100 for r in rows]}
    return {"chart": {"result": [{"meta": meta, "timestamp": ts, "indicators": {"quote": [quote_]}}], "error": None}}


# ------------------------------------------------------------------ v2.9 London gold spot (Sina global futures service)
# The LBMA price JSON (prices.lbma.org.uk) now answers 403 behind a Cloudflare challenge, even in a browser, so the
# gold tile fell back to demo data. Sina's daily K-line for "XAU" is London spot gold (XAU/USD, USD/oz) from 2006 on,
# updated intraday for the current day. Verified 2026-12-17: var _XAU=([{"date":"2026-12-17","open":"3659.000",
# "high":"3698.780","low":"3652.910","close":"3685.550","volume":"0",...}]);
SINA_GLOBAL_URL = ("https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_{sym}=/"
                   "GlobalFuturesService.getGlobalFuturesDailyKLine?symbol={sym}&source=web")
GOLD_LOOKBACK_DAYS = {"5d": 10, "1mo": 45, "3mo": 110, "6mo": 200, "1y": 380, "2y": 760, "5y": 1900, "10y": 3700, "max": 20000}


def sina_global_daily(sym: str = "XAU", get=_http_text) -> list[dict]:
    """Daily OHLC rows [{date, open, high, low, close}] from Sina's global futures / spot metals service."""
    text = get(SINA_GLOBAL_URL.format(sym=sym))
    match = re.search(r"\((\[.*\])\)", text or "", re.S)
    if not match:
        raise RuntimeError(f"新浪 {sym} 日线格式无法解析")
    rows = []
    for r in json.loads(match.group(1)):
        close = _num(r.get("close"))
        if not close or close <= 0 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(r.get("date", ""))):
            continue
        rows.append({"date": r["date"], "open": _num(r.get("open")) or close, "high": _num(r.get("high")) or close,
                     "low": _num(r.get("low")) or close, "close": close})
    if not rows:
        raise RuntimeError(f"新浪 {sym} 没有日线数据")
    return rows


def gold_chart(period: str = "1y", get=_http_text, now: datetime | None = None) -> dict:
    """Yahoo-shaped daily payload for London spot gold (symbol XAUUSD=X), from Sina."""
    rows = sina_global_daily("XAU", get)
    now = now or datetime.now(timezone.utc)
    cutoff = (now - timedelta(days=GOLD_LOOKBACK_DAYS.get(period, 380))).strftime("%Y-%m-%d")
    rows = [r for r in rows if r["date"] >= cutoff]
    if len(rows) < 2:
        raise RuntimeError("新浪伦敦金数据不足")
    # noon UTC keeps the calendar date in every time zone the dashboard is likely to be opened in
    ts = [int(datetime.strptime(r["date"], "%Y-%m-%d").replace(hour=12, tzinfo=timezone.utc).timestamp()) for r in rows]
    meta = {"currency": "USD", "symbol": "XAUUSD=X", "shortName": "伦敦金现货", "longName": "London Gold Spot (XAU/USD)",
            "exchangeTimezoneName": "Europe/London", "gmtoffset": 0, "instrumentType": "CURRENCY",
            "regularMarketPrice": rows[-1]["close"], "previousClose": rows[-2]["close"], "dataGranularity": "1d",
            "range": period, "source": "sina"}
    quote_ = {"open": [r["open"] for r in rows], "high": [r["high"] for r in rows], "low": [r["low"] for r in rows],
              "close": [r["close"] for r in rows], "volume": [0] * len(rows)}
    return {"chart": {"result": [{"meta": meta, "timestamp": ts, "indicators": {"quote": [quote_]}}], "error": None}}
