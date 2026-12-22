#!/bin/sh
set -eu

if [ -n "${KIMI_API_KEY:-}" ]; then
  PREPARED_HOME="$(node /usr/local/lib/sage/prepare-kimi-home.mjs)"
  if [ -n "${PREPARED_HOME}" ]; then
    export KIMI_CODE_HOME="${PREPARED_HOME}"
    if [ -n "${KIMI_BASE_URL:-}" ]; then
      export KIMI_CODE_BASE_URL="${KIMI_BASE_URL%/}"
    fi
  fi
fi

if [ "$#" -eq 0 ]; then
  set -- acp
fi

exec kimi "$@"
