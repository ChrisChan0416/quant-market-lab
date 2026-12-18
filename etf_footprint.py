#!/usr/bin/env python3
"""Head CSI 300 ETFs as a share of the CSI 300 tradable market cap -- a proxy for "national team" holdings.

Central Huijin and other state-linked investors mostly support the market through the four largest
CSI 300 ETFs, so the market value of those ETFs relative to the index's tradable (流通) market cap is a
practical, daily, public proxy for their footprint. It also counts every other holder of those ETFs, so it
is an upper-bound style proxy, not a disclosure.

Data (all free, no key)
-----------------------
* ETF shares, SSE-listed 510300 / 510310 / 510330: SSE "ETF规模" daily statistics, exact, one request per
  date (cached in SQLite forever; the first build fetches weekly points since 2023 + every day of the last
  ~6 months, later runs only fetch new dates).
* ETF shares, SZSE-listed 159919: SZSE publishes only the latest size, so history = quarterly report shares
  (Eastmoney fund archive) + every SZSE snapshot this module has recorded, interpolated between anchors in
  proportion to the SSE ETFs' creations/redemptions (all four see the same state buying), else linearly.
* Prices: Eastmoney daily klines (unadjusted close); CSIndex official closes as a fallback for the index.
* CSI 300 tradable market cap: Eastmoney index snapshot (f117). No free source publishes its history, so each
  run records a dated anchor and history is scaled by the index level from the nearest anchor:
  M(t) = M(anchor) x CSI300(t) / CSI300(anchor). Drift comes only from index rebalancing and share-count
  changes between anchors; it shrinks as anchors accumulate (one per day the platform is used).

Command line::

    python3 etf_footprint.py          # build / update and print the latest reading
"""

from __future__ import annotations

import json
import re
import sqlite3
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.request import Request, urlopen

import cn_sources
import news_sentiment as ns

ROOT = Path(__file__).resolve().parent
DB_PATH = ROOT / "data" / "footprint.sqlite"
START = "2023-01-01"
RECENT_DAILY = 120          # trading days with a daily SSE point; older history is weekly
WORKERS = 6
INDEX_CODE = "000300"
INDEX_SECID = "1.000300"
ETFS = [
    {"code": "510300", "secid": "1.510300", "name": "华泰柏瑞沪深300ETF", "short": "华泰柏瑞", "exchange": "SSE"},
    {"code": "510310", "secid": "1.510310", "name": "易方达沪深300ETF", "short": "易方达", "exchange": "SSE"},
    {"code": "510330", "secid": "1.510330", "name": "华夏沪深300ETF", "short": "华夏", "exchange": "SSE"},
    {"code": "159919", "secid": "0.159919", "name": "嘉实沪深300ETF", "short": "嘉实", "exchange": "SZSE"},
]
SSE_CODES = [e["code"] for e in ETFS if e["exchange"] == "SSE"]
# 159919 quarter-end total shares (亿份) from the fund's quarterly reports (Eastmoney fund archive, read 2026-12-04)
REPORT_SHARES = {"159919": [
    ("2021-12-31", 45.97), ("2022-03-31", 41.72), ("2022-06-30", 42.24), ("2022-09-30", 47.27), ("2022-12-31", 53.28),
    ("2023-03-31", 52.46), ("2023-06-30", 53.47), ("2023-09-30", 81.52), ("2023-12-31", 115.95), ("2024-03-31", 287.14),
    ("2024-06-30", 286.67), ("2024-09-30", 389.22), ("2024-12-31", 379.04), ("2025-03-31", 368.76), ("2025-06-30", 412.41),
    ("2025-09-30", 408.07), ("2025-12-31", 408.19), ("2026-03-31", 199.65), ("2026-06-30", 69.39), ("2026-09-30", 68.66)]}


def today_cn(now: float) -> date:
    return datetime.fromtimestamp(now, timezone(timedelta(hours=8))).date()


# Public announcements of state ETF buying (dates of the announcements)
EVENTS = [
    {"date": "2023-10-23", "label": "中央汇金宣布买入 ETF"},
    {"date": "2024-02-06", "label": "中央汇金宣布扩大 ETF 增持"},
    {"date": "2025-04-07", "label": "中央汇金宣布增持 ETF"},
]

SSE_URL = ("https://query.sse.com.cn/commonQuery.do?isPagination=true&pageHelp.pageSize=100"
           "&pageHelp.pageNo={page}&pageHelp.beginPage={page}&sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE={date}"
           "&jsonCallBack=jsonpCallback1")  # same form as the SSE website (verified); _json strips the wrapper
SZSE_URL = "https://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=JSON&CATALOGID=1945&TABKEY=tab1&txtQueryKeyAndJC={code}"
F10_URL = "https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=gmbd&mode=0&code={code}"
KLINE_URL = ("https://push2his.eastmoney.com/api/qt/stock/kline/get?secid={secid}&fields1=f1,f2,f3"
             "&fields2=f51,f53&klt=101&fqt=0&beg={beg}&end=20500101")
SNAP_URL = "https://push2.eastmoney.com/api/qt/stock/get?secid={secid}&fields=f43,f57,f58,f84,f85,f116,f117"
CSINDEX_URL = "https://www.csindex.com.cn/csindex-home/perf/index-perf?indexCode={code}&startDate={beg}&endDate={end}"


# --------------------------------------------------------------------------------------------- HTTP
def http_get(url: str, headers: dict | None = None, timeout: float = 15) -> bytes:
    base = {"User-Agent": ns.BROWSER_UA, "Accept": "*/*", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"}
    if "sse.com.cn" in url:
        base["Referer"] = "https://www.sse.com.cn/"  # the SSE query service rejects requests without it
    elif "fundf10.eastmoney.com" in url:
        base["Referer"] = "https://fundf10.eastmoney.com/"  # answers 404 without it (seen 2026-12)
    request = Request(url, headers={**base, **(headers or {})})
    with urlopen(request, timeout=timeout, context=ns._news_ssl_context()) as response:
        return response.read()


def _json(raw: bytes):
    text = raw.decode("utf-8", "replace").strip()
    match = re.match(r"^[\w$]+\((.*)\)\s*;?$", text, re.S)  # tolerate JSONP
    return json.loads(match.group(1) if match else text)


def _num(value) -> float | None:
    try:
        number = float(str(value).replace(",", ""))
    except (TypeError, ValueError):
        return None
    return number if number == number else None


# --------------------------------------------------------------------------------------------- sources
def sse_shares(day: str, get=http_get) -> dict[str, float]:
    """{code: shares} for the SSE-listed head ETFs on one date ({} when the SSE has no data for that day)."""
    found: dict[str, float] = {}
    for page in range(1, 11):
        data = _json(get(SSE_URL.format(date=day, page=page)))
        help_ = data.get("pageHelp") or {}
        rows = help_.get("data") or data.get("result") or []
        for row in rows:
            code = str(row.get("SEC_CODE", ""))
            vol = _num(row.get("TOT_VOL"))
            if code in SSE_CODES and vol:
                found[code] = round(vol * 1e4)       # 万份 -> 份
        total = int(_num(help_.get("total")) or 0)
        if len(found) == len(SSE_CODES) or not rows or page * 100 >= total:
            break
    return found


def szse_current(code: str, get=http_get) -> tuple[str, float] | None:
    """(date, shares) of an SZSE ETF's latest published size."""
    data = _json(get(SZSE_URL.format(code=code)))
    table = data[0] if isinstance(data, list) else data
    label = ((table.get("metadata") or {}).get("cols") or {}).get("dqgm", "")
    stamp = re.search(r"(\d{4}-\d{2}-\d{2})", label) or re.search(r"(\d{4}-\d{2}-\d{2})", str((table.get("metadata") or {}).get("subname")))
    rows = table.get("data") or []
    shares = _num(rows[0].get("dqgm")) if rows else None
    return (stamp.group(1), round(shares * 1e4)) if stamp and shares else None


def report_shares(code: str, get=http_get) -> list[tuple[str, float]]:
    """Quarter-end total shares from fund reports (Eastmoney fund archive), oldest first."""
    text = get(F10_URL.format(code=code)).decode("utf-8", "replace")
    rows = re.findall(r"<td>(\d{4}-\d{2}-\d{2})</td>(?:<td[^>]*>[^<]*</td>){2}<td[^>]*>([\d,.]+)</td>", text)
    return sorted((d, round(float(v.replace(",", "")) * 1e8)) for d, v in rows)


def kline_closes(secid: str, beg: str, get=http_get) -> dict[str, float]:
    """Unadjusted daily closes: Tencent Finance first, Eastmoney second (v2.7)."""
    try:
        data = cn_sources.tx_kline(secid, cn_sources.MAX_COUNT, adjust=False, beg=beg, get=lambda url: _json(get(url)))
        if data["close"]:
            return dict(zip(data["dates"], data["close"]))
    except Exception:  # noqa: BLE001 - fall back to Eastmoney
        pass
    data = (_json(get(KLINE_URL.format(secid=secid, beg=beg.replace("-", "")))) or {}).get("data") or {}
    out = {}
    for row in data.get("klines") or []:
        parts = row.split(",")
        close = _num(parts[1]) if len(parts) > 1 else None
        if close and close > 0:
            out[parts[0]] = close
    if not out:
        raise RuntimeError(f"{secid}: 东方财富无日线数据")
    return out


def csindex_closes(beg: str, end: str, get=http_get) -> dict[str, float]:
    data = _json(get(CSINDEX_URL.format(code=INDEX_CODE, beg=beg.replace("-", ""), end=end.replace("-", ""))))
    out = {}
    for row in data.get("data") or []:
        d, close = str(row.get("tradeDate", "")), _num(row.get("close"))
        if len(d) == 8 and close:
            out[f"{d[:4]}-{d[4:6]}-{d[6:]}"] = close
    if not out:
        raise RuntimeError("中证指数公司无数据")
    return out


def index_snapshot(get=http_get) -> tuple[float, float, str | None]:
    """(tradable market cap in yuan, index level, quote date) right now: Tencent first, Eastmoney second."""
    errors = []
    try:
        q = cn_sources.tx_quote(INDEX_SECID, get=lambda url: _json(get(url)))
        if q.get("floatCap") and q.get("price"):
            return q["floatCap"], q["price"], q.get("date")
        errors.append("腾讯财经快照缺少流通市值")
    except Exception as exc:  # noqa: BLE001
        errors.append(f"腾讯：{exc}")
    try:
        data = (_json(get(SNAP_URL.format(secid=INDEX_SECID))) or {}).get("data") or {}
        mcap, level = _num(data.get("f117")), _num(data.get("f43"))
        if mcap and level:
            return mcap, level / 100, None
        errors.append("东方财富快照缺少流通市值")
    except Exception as exc:  # noqa: BLE001
        errors.append(f"东方财富：{exc}")
    raise RuntimeError("；".join(errors))


# --------------------------------------------------------------------------------------------- storage
def connect(db_path=None) -> sqlite3.Connection:
    path = Path(db_path or DB_PATH)
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path), timeout=10)
    con.executescript("""
        CREATE TABLE IF NOT EXISTS sse_shares (date TEXT, code TEXT, shares REAL, PRIMARY KEY (date, code));
        CREATE TABLE IF NOT EXISTS sse_fetched (date TEXT PRIMARY KEY, n INTEGER, fetched REAL);
        CREATE TABLE IF NOT EXISTS share_anchor (code TEXT, date TEXT, shares REAL, source TEXT, PRIMARY KEY (code, date));
        CREATE TABLE IF NOT EXISTS float_anchor (date TEXT PRIMARY KEY, float_mcap REAL, index_level REAL, recorded REAL);
        CREATE TABLE IF NOT EXISTS prices (code TEXT, date TEXT, close REAL, PRIMARY KEY (code, date));
    """)
    return con


def _prices(con, code: str) -> dict[str, float]:
    return dict(con.execute("SELECT date, close FROM prices WHERE code = ? ORDER BY date", (code,)).fetchall())


# --------------------------------------------------------------------------------------------- maths
def _d(s: str) -> date:
    return date.fromisoformat(s)


def sample_dates(trading: list[str], recent: int = RECENT_DAILY) -> list[str]:
    """Every day of the last `recent` sessions, the last session of every earlier week and of every quarter."""
    keep = set(trading[-recent:])
    week: dict[tuple, str] = {}
    quarter: dict[tuple, str] = {}
    for d in trading:
        dt = _d(d)
        week[dt.isocalendar()[:2]] = d
        quarter[(dt.year, (dt.month - 1) // 3)] = d
    keep.update(week.values())
    keep.update(quarter.values())
    return sorted(keep)


def _at_or_before(series: dict[str, float], keys: list[str], d: str):
    """Value at d, else the last one before d (keys sorted)."""
    if d in series:
        return series[d]
    lo, hi = 0, len(keys)
    while lo < hi:
        mid = (lo + hi) // 2
        if keys[mid] <= d:
            lo = mid + 1
        else:
            hi = mid
    return series[keys[lo - 1]] if lo else None


def interpolate_shares(anchors: list[tuple[str, float]], d: str, sse_total: dict[str, float], sse_keys: list[str]) -> float | None:
    """Shares of an ETF without daily data: between two anchors, follow the SSE ETFs' path (state buying hits all
    of them together) when that path moved by more than 2% in the same direction, otherwise interpolate linearly."""
    if not anchors:
        return None
    if d <= anchors[0][0]:
        return anchors[0][1] if (_d(anchors[0][0]) - _d(d)).days <= 120 else None
    if d >= anchors[-1][0]:
        return anchors[-1][1]
    for (a, sa), (b, sb) in zip(anchors, anchors[1:]):
        if a <= d < b:
            frac = (_d(d) - _d(a)).days / max(1, (_d(b) - _d(a)).days)
            pa, pb, pd = (_at_or_before(sse_total, sse_keys, x) for x in (a, b, d))
            if pa and pb and pd and abs(pb - pa) > 0.02 * pa and (pb - pa) * (sb - sa) > 0:
                frac = min(1.0, max(0.0, (pd - pa) / (pb - pa)))
            return sa + frac * (sb - sa)
    return anchors[-1][1]


def float_mcap(d: str, level: float, anchors: list[tuple[str, float, float]]) -> float | None:
    """CSI 300 tradable market cap on d, scaled by index level from the nearest anchor at/after d (else before)."""
    if not anchors or not level:
        return None
    after = [a for a in anchors if a[0] >= d]
    date_, mcap, anchor_level = after[0] if after else anchors[-1]
    return mcap * level / anchor_level


def percentile(values: list[float], x: float) -> float | None:
    if len(values) < 10:
        return None
    below = sum(1 for v in values if v < x)
    equal = sum(1 for v in values if v == x)
    return round(100 * (below + 0.5 * equal) / len(values), 1)


# --------------------------------------------------------------------------------------------- pipeline
def retry_pause() -> None:
    time.sleep(0.8)


def compute_footprint(get=http_get, db_path=None, now: float | None = None, start: str = START) -> dict:
    now = now or time.time()
    errors: list[str] = []
    con = connect(db_path)
    try:
        # 1. prices (index + ETFs); cached so a source outage does not blank the chart
        def fetch_prices(item):
            code, secid = item
            try:
                return code, kline_closes(secid, start, get), None
            except Exception as exc:  # noqa: BLE001
                return code, {}, f"{code} 行情：{exc}"
        with ThreadPoolExecutor(WORKERS) as pool:
            for code, closes, err in pool.map(fetch_prices, [(INDEX_CODE, INDEX_SECID)] + [(e["code"], e["secid"]) for e in ETFS]):
                if err:
                    errors.append(err)
                con.executemany("INSERT OR REPLACE INTO prices VALUES (?,?,?)", [(code, d, c) for d, c in closes.items()])
        index_last = max(_prices(con, INDEX_CODE) or {"": 0})
        if (today_cn(now) - _d(index_last)).days > 4 if index_last else True:   # every price source failed or lags
            try:
                end = datetime.fromtimestamp(now, timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
                closes = csindex_closes(index_last or start, end, get)
                con.executemany("INSERT OR REPLACE INTO prices VALUES (?,?,?)", [(INDEX_CODE, d, c) for d, c in closes.items()])
            except Exception as exc:  # noqa: BLE001
                errors.append(f"中证指数公司：{exc}")
        con.commit()
        index_closes = {d: c for d, c in _prices(con, INDEX_CODE).items() if d >= start}
        trading = sorted(index_closes)
        if len(trading) < 20:
            raise RuntimeError("沪深300 行情不可用（东方财富与中证指数公司均失败）")

        # 2. SSE daily shares (exact) -- only dates we have not fetched yet
        samples = sample_dates(trading)
        fetched = dict(con.execute("SELECT date, n FROM sse_fetched").fetchall())
        today = datetime.fromtimestamp(now, timezone(timedelta(hours=8))).date()
        # an empty answer for a recent date is retried (the SSE publishes T+1; a dropped request also looks empty)
        todo = [d for d in samples if d not in fetched or (fetched[d] == 0 and (today - _d(d)).days <= 45)]

        def fetch_sse(d):
            try:
                return d, sse_shares(d, get), None
            except Exception as exc:  # noqa: BLE001
                return d, None, str(exc)
        failed: list[str] = []

        def keep(d, shares):
            con.executemany("INSERT OR REPLACE INTO sse_shares VALUES (?,?,?)", [(d, c, s) for c, s in shares.items()])
            con.execute("INSERT OR REPLACE INTO sse_fetched VALUES (?,?,?)", (d, len(shares), now))
        with ThreadPoolExecutor(WORKERS) as pool:
            for d, shares, err in pool.map(fetch_sse, todo):
                if shares is None:
                    failed.append(d)
                else:
                    keep(d, shares)
        # v2.9: the SSE query service drops some parallel requests; retry those dates once, one at a time
        failures = 0
        for i, d in enumerate(failed):
            if i:
                retry_pause()
            d, shares, err = fetch_sse(d)
            if shares is None:
                failures += 1
            else:
                keep(d, shares)
        con.commit()
        if failures:
            errors.append(f"上交所 ETF 规模：{failures}/{len(todo)} 个日期获取失败，下次刷新会重试")

        # 3. anchors for the SZSE ETF and the index tradable market cap
        for etf in ETFS:
            if etf["exchange"] != "SZSE":
                continue
            # published quarter-end shares ship with the code, so a failing fund-archive request no longer cuts
            # the history; the live fetch only adds newer quarters
            con.executemany("INSERT OR IGNORE INTO share_anchor VALUES (?,?,?,?)",
                            [(etf["code"], d, round(v * 1e8), "report") for d, v in REPORT_SHARES.get(etf["code"], [])])
            try:
                con.executemany("INSERT OR IGNORE INTO share_anchor VALUES (?,?,?,?)",
                                [(etf["code"], d, s, "report") for d, s in report_shares(etf["code"], get)])
            except Exception as exc:  # noqa: BLE001
                last_known = max((d for d, _ in REPORT_SHARES.get(etf["code"], [])), default="")
                if (today - _d(last_known)).days > 135 if last_known else True:   # a newer quarterly report is due
                    errors.append(f"{etf['code']} 最新季报份额获取失败（{exc}），暂用 {last_known or '—'} 及深交所快照")
            try:
                snap = szse_current(etf["code"], get)
                if snap:
                    con.execute("INSERT OR REPLACE INTO share_anchor VALUES (?,?,?,?)", (etf["code"], snap[0], snap[1], "szse"))
            except Exception as exc:  # noqa: BLE001
                errors.append(f"深交所 {etf['code']} 规模：{exc}")
        try:
            mcap, level, quote_day = index_snapshot(get)
            # label the anchor with the quote's own date: when the kline source lags, trading[-1] is an older day
            # whose close does not match this level (the v2.6 bug that skewed late-Nov ratios)
            con.execute("INSERT OR REPLACE INTO float_anchor VALUES (?,?,?,?)", (quote_day or trading[-1], mcap, level, now))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"沪深300 流通市值快照：{exc}")
        con.commit()

        # 4. assemble the series on dates where every SSE ETF has an exact figure
        sse: dict[str, dict[str, float]] = {}
        for d, code, s in con.execute("SELECT date, code, shares FROM sse_shares WHERE date >= ?", (start,)):
            sse.setdefault(d, {})[code] = s
        exact = sorted(d for d, v in sse.items() if len(v) == len(SSE_CODES) and d in index_closes)
        if not exact:
            raise RuntimeError("上交所 ETF 规模数据不可用")
        sse_total = {d: sum(sse[d].values()) for d in exact}
        anchors = {e["code"]: [(d, s) for d, s in con.execute(
            "SELECT date, shares FROM share_anchor WHERE code = ? ORDER BY date", (e["code"],))] for e in ETFS if e["exchange"] == "SZSE"}
        f_anchors = [tuple(r) for r in con.execute("SELECT date, float_mcap, index_level FROM float_anchor ORDER BY date")]
        if not f_anchors:
            raise RuntimeError("还没有沪深300 流通市值（东方财富快照失败），请稍后刷新")
        prices = {e["code"]: _prices(con, e["code"]) for e in ETFS}
        price_keys = {c: sorted(p) for c, p in prices.items()}

        series = []
        for d in exact:
            shares, aum = {}, {}
            for etf in ETFS:
                code = etf["code"]
                s = sse[d][code] if etf["exchange"] == "SSE" else interpolate_shares(anchors.get(code, []), d, sse_total, exact)
                p = _at_or_before(prices[code], price_keys[code], d) if price_keys[code] else None
                if s is None or not p:
                    break
                shares[code], aum[code] = s, s * p
            else:
                fm = float_mcap(d, index_closes[d], f_anchors)
                total = sum(aum.values())
                series.append({"d": d, "r": round(100 * total / fm, 4), "aum": round(total / 1e8, 1), "fm": round(fm / 1e8),
                               "idx": index_closes[d], "shares": shares, "aumBy": aum})
        if not series:
            raise RuntimeError("份额与行情无法对齐")
        lag = (today_cn(now) - _d(series[-1]["d"])).days
        if lag > 5:
            errors.append(f"最新数据停在 {series[-1]['d']}（{lag} 天前）：行情或上交所份额没有更新，稍后点“刷新”重试")

        return summarize(series, f_anchors, anchors, errors, now, start, len(todo) - failures)
    finally:
        con.close()


def _point_before(series: list[dict], days: int) -> dict | None:
    target = (_d(series[-1]["d"]) - timedelta(days=days)).isoformat()
    older = [p for p in series if p["d"] <= target]
    return older[-1] if older else None


def flow(prev: dict, cur: dict, code: str | None = None) -> float:
    """Net creation between two points, in yuan: AUM(t) - AUM(t-1) x CSI300(t)/CSI300(t-1).

    Value-based on purpose: an ETF share split / consolidation (510310 merged its shares in Sep 2024) changes the
    share count and the price but not the value, so it does not show up as a fake subscription or redemption."""
    growth = cur["idx"] / prev["idx"]
    codes = [code] if code else list(cur["aumBy"])
    return sum(cur["aumBy"][c] - prev["aumBy"][c] * growth for c in codes)


def weekly(series: list[dict]) -> list[dict]:
    """Last point of each ISO week, with the week's net creation (亿元)."""
    weeks: dict[tuple, dict] = {}
    for p in series:
        weeks[_d(p["d"]).isocalendar()[:2]] = p
    pts = [weeks[k] for k in sorted(weeks)]
    return [{"d": cur["d"], "flow": round(flow(prev, cur) / 1e8, 1), "days": (_d(cur["d"]) - _d(prev["d"])).days}
            for prev, cur in zip(pts, pts[1:])]


def window_flow(series: list[dict], days: int, code: str | None = None) -> float | None:
    """Net creation over the last `days` calendar days, chaining every available point (亿元)."""
    start = _point_before(series, days)
    if not start:
        return None
    pts = [p for p in series if p["d"] >= start["d"]]
    return round(sum(flow(a, b, code) for a, b in zip(pts, pts[1:])) / 1e8, 1)


def summarize(series, f_anchors, anchors, errors, now, start, fetched) -> dict:
    last = series[-1]
    weeks = weekly(series)
    seen = {}
    for p in series:
        seen[_d(p["d"]).isocalendar()[:2]] = p["r"]
    ratios_weekly = list(seen.values())     # one value per week, so the daily recent window is not over-weighted
    high, low = max(series, key=lambda p: p["r"]), min(series, key=lambda p: p["r"])

    def change(days):
        old = _point_before(series, days)
        return round(last["r"] - old["r"], 3) if old else None

    total = sum(last["aumBy"].values())
    etfs = []
    for etf in ETFS:
        code = etf["code"]
        sh, aum = last["shares"][code], last["aumBy"][code]
        szse_dates = [d for d, _ in anchors.get(code, [])]
        source = "上交所日度份额" if etf["exchange"] == "SSE" else (
            f"深交所 {szse_dates[-1]} 份额" if szse_dates and szse_dates[-1] >= last["d"] else "季报 + 深交所快照插值")
        etfs.append({**etf, "shares": round(sh / 1e8, 2), "price": round(aum / sh, 3), "aum": round(aum / 1e8, 1),
                     "weight": round(aum / total, 4), "flow4w": window_flow(series, 28, code),
                     "flow13w": window_flow(series, 91, code), "source": source})
    return {
        "asOf": datetime.fromtimestamp(now, timezone.utc).isoformat(timespec="seconds"),
        "start": start,
        "latestDate": last["d"],
        "ratio": last["r"],
        "change": {"m1": change(30), "m3": change(91), "y1": change(365)},
        "percentile": percentile(ratios_weekly, last["r"]),
        "high": {"d": high["d"], "r": high["r"]},
        "low": {"d": low["d"], "r": low["r"]},
        "totalAum": last["aum"],
        "floatMcap": last["fm"],
        "net": {"w4": window_flow(series, 28), "w13": window_flow(series, 91), "y1": window_flow(series, 365)},
        "etfs": etfs,
        # v2.8: idx (CSI 300 close) and per-ETF shares (亿份) feed the period-analysis panel
        "series": [{"d": p["d"], "r": p["r"], "aum": p["aum"], "fm": p["fm"], "idx": round(p["idx"], 2),
                    "sh": {c: round(v / 1e8, 2) for c, v in p["shares"].items()}} for p in series],
        "weekly": weeks,
        "events": EVENTS,
        "anchors": {"float": [a[0] for a in f_anchors], "szse": {c: [d for d, _ in v][-3:] for c, v in anchors.items()}},
        "stats": {"points": len(series), "sseFetched": fetched},
        "errors": errors,
    }


def _main() -> int:
    data = compute_footprint()
    print(f"{data['latestDate']}  头部沪深300ETF / 沪深300流通市值 = {data['ratio']:.2f}%  "
          f"(规模 {data['totalAum']:.0f} 亿元 / 流通市值 {data['floatMcap'] / 1e4:.1f} 万亿元，历史分位 {data['percentile']}%)")
    print(f"近 4 周净申购 {data['net']['w4']:+.0f} 亿元，近 13 周 {data['net']['w13']:+.0f} 亿元，近 1 年 {data['net']['y1']:+.0f} 亿元")
    for e in data["etfs"]:
        print(f"  {e['code']} {e['name']:<12} {e['shares']:>8.2f} 亿份 {e['aum']:>8.1f} 亿元  {e['source']}")
    for err in data["errors"]:
        print("  !", err)
    return 0


if __name__ == "__main__":
    sys.exit(_main())
