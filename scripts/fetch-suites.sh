#!/bin/sh
# Fetches the conformance suites the tests run against into vendor/ (not checked in).
set -eu
cd "$(dirname "$0")/.."
mkdir -p vendor
cd vendor
if [ ! -d wpt ]; then
  git clone --depth 1 --filter=blob:none --sparse https://github.com/web-platform-tests/wpt.git
  (cd wpt && git sparse-checkout set resources common dom domparsing domxpath html/syntax/parsing)
fi
if [ ! -d xmlconf ]; then
  curl -sSL -o xmlts.tar.gz https://www.w3.org/XML/Test/xmlts20130923.tar.gz
  tar xzf xmlts.tar.gz
  rm xmlts.tar.gz
fi
