#!/bin/bash
cd "$(dirname "$0")"
[ -d node_modules ] || npm install --no-audit --no-fund
node server.js & sleep 3
B=$(command -v google-chrome || command -v chromium || command -v chromium-browser)
"$B" --kiosk --autoplay-policy=no-user-gesture-required --no-first-run http://localhost:8080
