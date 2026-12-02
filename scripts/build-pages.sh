#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTPUT_DIR="$ROOT_DIR/dist"

rm -rf "$OUTPUT_DIR"
mkdir -p "$OUTPUT_DIR"

# Publier uniquement le front-end et ses ressources runtime.
cp \
  "$ROOT_DIR/index.html" \
  "$ROOT_DIR/manifest.json" \
  "$ROOT_DIR/sw.js" \
  "$ROOT_DIR/supabase-storage-client.js" \
  "$ROOT_DIR/favicon-64.png" \
  "$ROOT_DIR/icon-192.png" \
  "$ROOT_DIR/icon-512.png" \
  "$ROOT_DIR/icon-maskable-512.png" \
  "$ROOT_DIR/logo-header.png" \
  "$OUTPUT_DIR/"

printf 'Cloudflare Pages output prepared at %s\n' "$OUTPUT_DIR"
