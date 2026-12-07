#!/usr/bin/env bash
# Stamps this build's version everywhere the app reads it: <major>.<minor> from
# src-tauri/tauri.conf.json, then the workflow's run number (0.1.0 -> 0.1.14).
# Each release is newer than the last, which the in-app updater relies on.
# Sets VERSION for later steps.
set -euo pipefail
base=$(node -p "require('./src-tauri/tauri.conf.json').version.split('.').slice(0,2).join('.')")
version="$base.${GITHUB_RUN_NUMBER:?}"
node -e "
  const fs = require('fs');
  for (const f of ['src-tauri/tauri.conf.json', 'package.json']) {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    j.version = '$version';
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\n');
  }"
sed -i.bak "0,/^version = \".*\"/s//version = \"$version\"/" src-tauri/Cargo.toml && rm src-tauri/Cargo.toml.bak
grep -q "^version = \"$version\"" src-tauri/Cargo.toml
echo "VERSION=$version" >> "${GITHUB_ENV:-/dev/null}"
echo "Version $version"
