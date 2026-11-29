#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
xcrun clang -fobjc-arc -fblocks -Wall -Wextra -Werror -Wno-unused-parameter \
  src-tauri/src/desktop/notifications.m src-tauri/tests/notifications.m \
  -framework Foundation -framework UserNotifications -o "$scratch/notifications-test"
"$scratch/notifications-test"
