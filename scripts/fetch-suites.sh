#!/bin/sh
# Fetches the conformance suites the tests run against into vendor/ (not checked in).
set -eu
cd "$(dirname "$0")/.."

# The web-platform-tests commit that test/wpt/expectations.json was recorded against.
# To move it: change this, delete vendor/wpt, fetch, and run `bun test/wpt/run.ts --update`.
WPT_COMMIT=13f4efee8daa8422a1b211c341cfb55eb2b70060

mkdir -p vendor
cd vendor
if [ ! -d wpt ]; then
  git init -q wpt
  (
    cd wpt
    git remote add origin https://github.com/web-platform-tests/wpt.git
    git sparse-checkout set resources common dom domparsing domxpath html/syntax/parsing
    git fetch -q --depth 1 --filter=blob:none origin "$WPT_COMMIT"
    git checkout -q FETCH_HEAD
  )
fi
if [ ! -d xmlconf ]; then
  curl -sSL -o xmlts.tar.gz https://www.w3.org/XML/Test/xmlts20130923.tar.gz
  tar xzf xmlts.tar.gz
  rm xmlts.tar.gz
fi
