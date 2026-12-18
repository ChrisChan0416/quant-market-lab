"""QuantScope v2.9 — background jobs (stale-while-revalidate) and a data-source health registry.

Slow panels (market mood, top news, the CSI 300 ETF footprint) used to compute inside the HTTP request, under a
lock: a cold cache meant 25–40 s of spinner, and a hanging LLM call blocked every later request for minutes.
``BackgroundJob`` keeps the last good result in memory and on disk, answers at once with it, and refreshes in a
daemon thread. A job can also publish an interim result while it runs (top news shows the heuristic ranking while
the LLM is still choosing).

``Health`` records the last success / failure of each upstream source so ``/api/status`` can show which data
provider is down instead of a silent fallback.
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path
from typing import Callable


class BackgroundJob:
    """Runs ``compute(publish)`` in a daemon thread, at most one run at a time, and serves the last good value.

    ``get()`` never blocks longer than ``wait`` seconds:
      * fresh value            -> returned as is;
      * stale value            -> returned at once while a refresh runs (``meta.refreshing``);
      * no value               -> waits up to ``wait`` s for the run, else returns the interim result or None.
    """

    def __init__(self, name: str, compute: Callable, ttl: float, *, ok: Callable[[dict], bool] | None = None,
                 ttl_fn: Callable[[dict], float] | None = None, cache_dir: str | Path | None = None,
                 max_age: float = 7 * 86400, prefer_interim: bool = False, clock: Callable[[], float] = time.time):
        self.name = name
        self.compute = compute
        self.ttl = ttl
        self.ok = ok or (lambda data: True)
        self.ttl_fn = ttl_fn
        self.path = Path(cache_dir) / f"{name}.json" if cache_dir else None
        self.max_age = max_age
        self.prefer_interim = prefer_interim      # e.g. today's heuristic news beats yesterday's LLM pick
        self.clock = clock
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self.value: tuple[float, dict] | None = None
        self.interim: tuple[float, dict] | None = None
        self.error: str | None = None
        self.error_at: float | None = None
        self.started: float | None = None
        self.finished: float | None = None
        self.last_ms: int | None = None
        self.runs = 0
        self._load()

    # ------------------------------------------------------------------ persistence
    def _load(self) -> None:
        if not self.path or not self.path.exists():
            return
        try:
            blob = json.loads(self.path.read_text("utf-8"))
            ts, data = float(blob["ts"]), blob["data"]
            if isinstance(data, dict) and self.clock() - ts < self.max_age:
                self.value = (ts, data)
        except Exception:  # noqa: BLE001 - a broken cache file is simply ignored
            pass

    def _save(self) -> None:
        if not self.path or not self.value:
            return
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"ts": self.value[0], "data": self.value[1]}, ensure_ascii=False), "utf-8")
            tmp.replace(self.path)
        except Exception:  # noqa: BLE001 - the disk copy is a convenience only
            pass

    # ------------------------------------------------------------------ running
    def publish(self, data: dict) -> None:
        """Called from inside ``compute`` to expose a partial result before the run ends."""
        self.interim = (self.clock(), data)

    def _run(self) -> None:
        t0 = self.clock()
        try:
            data = self.compute(self.publish)
            if isinstance(data, dict) and self.ok(data):
                self.value = (self.clock(), data)
                self.error = None
                self._save()
            else:
                detail = (data or {}).get("detail") or (data or {}).get("error") if isinstance(data, dict) else None
                self.error = str(detail or "结果不完整")[:300]
                self.error_at = self.clock()
        except Exception as exc:  # noqa: BLE001 - surfaced through meta / the status panel
            self.error = f"{type(exc).__name__}: {exc}"[:300]
            self.error_at = self.clock()
        finally:
            with self._lock:
                self._thread = None
                self.interim = None
                self.finished = self.clock()
                self.last_ms = int((self.finished - t0) * 1000)

    def start(self) -> threading.Thread:
        with self._lock:
            if self._thread is None:
                self.started = self.clock()
                self.runs += 1
                self._thread = threading.Thread(target=self._run, name=f"job-{self.name}", daemon=True)
                self._thread.start()
            return self._thread

    @property
    def running(self) -> bool:
        return self._thread is not None

    def ttl_of(self, data: dict | None) -> float:
        if data is not None and self.ttl_fn:
            try:
                return float(self.ttl_fn(data))
            except Exception:  # noqa: BLE001
                pass
        return self.ttl

    def is_fresh(self, now: float | None = None) -> bool:
        now = now if now is not None else self.clock()
        return bool(self.value and now - self.value[0] < self.ttl_of(self.value[1]))

    def get(self, refresh: bool = False, wait: float = 0.0) -> tuple[dict | None, dict]:
        now = self.clock()
        if refresh or not self.is_fresh(now):
            thread = self.start()
            if wait > 0 and (refresh or self.value is None):
                # wait for the run, but stop as soon as it publishes an interim result (real time, not self.clock)
                end = time.monotonic() + wait
                while thread.is_alive() and time.monotonic() < end:
                    if self.value is None and self.interim is not None:
                        break
                    thread.join(min(0.2, max(0.0, end - time.monotonic())))
        now = self.clock()
        value, interim = self.value, self.interim
        fresh = self.is_fresh(now)
        if value and (fresh or not (self.prefer_interim and interim)):
            data, as_of, is_interim = value[1], value[0], False
        elif interim:
            data, as_of, is_interim = interim[1], interim[0], True
        else:
            data, as_of, is_interim = None, None, False
        meta = {
            "asOf": round(as_of) if as_of else None,
            "age": round(now - as_of) if as_of else None,
            "stale": bool(data is not None and not is_interim and not fresh),
            "interim": is_interim,
            "refreshing": self.running,
            "runningFor": round(now - self.started) if self.running and self.started else None,
            "error": self.error,
            "errorAge": round(now - self.error_at) if self.error and self.error_at else None,
        }
        return data, meta

    def status(self) -> dict:
        now = self.clock()
        return {"name": self.name, "hasValue": self.value is not None, "age": round(now - self.value[0]) if self.value else None,
                "fresh": self.is_fresh(now), "refreshing": self.running, "runs": self.runs, "lastMs": self.last_ms,
                "error": self.error, "errorAge": round(now - self.error_at) if self.error and self.error_at else None}


class Health:
    """Last success / failure per upstream data source, for /api/status."""

    def __init__(self, labels: dict[str, str] | None = None, clock: Callable[[], float] = time.time):
        self._lock = threading.Lock()
        self._entries: dict[str, dict] = {}
        self.labels = labels or {}
        self.clock = clock

    def record(self, key: str, ok: bool, detail: str = "", ms: float | None = None) -> None:
        now = self.clock()
        with self._lock:
            e = self._entries.setdefault(key, {"key": key, "ok": 0, "fail": 0})
            e["last"] = "ok" if ok else "fail"
            e["at"] = now
            if ms is not None:
                e["ms"] = int(ms)
            if ok:
                e["ok"] += 1
                e["lastOk"] = now
                if detail:
                    e["note"] = str(detail)[:160]
            else:
                e["fail"] += 1
                e["lastFail"] = now
                e["error"] = str(detail)[:220]

    def snapshot(self) -> list[dict]:
        now = self.clock()
        with self._lock:
            rows = [dict(e) for e in self._entries.values()]
        seen = {e["key"] for e in rows}
        out = [{"key": k, "label": label, "state": "idle", "ok": 0, "fail": 0} for k, label in self.labels.items() if k not in seen]
        for e in rows:
            e["label"] = self.labels.get(e["key"], e["key"])
            for k in ("at", "lastOk", "lastFail"):
                if k in e:
                    e[k + "Ago"] = round(now - e.pop(k))
            # a source that failed after its last success is "down"; one that recovered is "ok" with a past error
            e["state"] = "ok" if e["last"] == "ok" else ("degraded" if e.get("lastOkAgo") is not None and e["lastOkAgo"] < 1800 else "down")
            out.append(e)
        order = list(self.labels)
        return sorted(out, key=lambda e: (order.index(e["key"]) if e["key"] in order else len(order), e["key"]))
