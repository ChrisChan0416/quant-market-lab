#!/bin/zsh
# 双击启动 QuantScope（也用于更新后重启）。
# v2.9：如果 5173 端口上已经有旧的 QuantScope 在跑，会先关掉它再启动新版本，而不是换到 5174：
# 自选、仓位、多标的对比列表保存在浏览器里，按端口区分，换端口就看不到原来的记录。
set -e

cd "$(dirname "$0")"
PORT=5173
listening() { lsof -t -nP -iTCP:"$1" -sTCP:LISTEN 2>/dev/null; }

if [ -n "$(listening $PORT)" ]; then
  if curl -s -m 2 "http://127.0.0.1:${PORT}/api/health" | grep -q 'quant-scope'; then
    echo "检测到 ${PORT} 端口上已有 QuantScope 在运行，先关闭旧版本…"
    kill $(listening $PORT) 2>/dev/null || true
    for i in {1..40}; do
      [ -z "$(listening $PORT)" ] && break
      sleep 0.25
    done
  fi
fi
while [ -n "$(listening $PORT)" ]; do
  PORT=$((PORT + 1))
done
if [ "$PORT" != "5173" ]; then
  echo "⚠ 5173 端口被其他程序占用，改用 ${PORT}。自选与仓位按端口保存在浏览器里，这个端口上看不到 5173 的记录。"
fi

export QUANTSCOPE_PORT="$PORT"
python3 server.py &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true' EXIT INT TERM

# open the browser once the server answers (at most ~10 s)
for i in {1..40}; do
  curl -s -m 1 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1 && break
  sleep 0.25
done
URL="http://127.0.0.1:${PORT}/?v=$(date +%s)"
if ! open "$URL"; then
  echo "浏览器未能自动打开，请手动访问 $URL"
fi
wait "$SERVER_PID"
