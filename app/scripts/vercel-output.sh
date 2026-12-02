#!/bin/sh
# Static front for Vercel, prebuilt (no install, no build on Vercel): Build Output API v3.
# /api and /rpc are proxied to the demo network on the VPS; the browser only sees vercel.app.
set -e
cd "$(dirname "$0")/.."
VPS="${TILT_VPS:-https://tilt.46-62-214-3.sslip.io}"
npx vite build
rm -rf .vercel/output && mkdir -p .vercel/output
cp -R dist .vercel/output/static
rm -f .vercel/output/static/vercel.json
cat > .vercel/output/config.json <<JSON
{
  "version": 3,
  "routes": [
    { "src": "/api/(.*)", "dest": "$VPS/api/\$1" },
    { "src": "/rpc", "methods": ["POST", "OPTIONS"], "dest": "$VPS/rpc" },
    { "handle": "filesystem" },
    { "src": "/(.*)", "dest": "/index.html" }
  ]
}
JSON
echo ".vercel/output ready (proxy → $VPS)"
