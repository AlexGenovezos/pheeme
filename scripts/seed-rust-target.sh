#!/usr/bin/env bash
# Give a new worktree the dependencies another worktree already compiled, so its first Rust build
# compiles Pheeme alone (~470 crates and the bundled SQLCipher and OpenSSL take minutes).
#
#   scripts/seed-rust-target.sh     # before the first cargo command in a new worktree
#
# It copies, never shares. Cargo tells worktrees apart by neither path nor content, so two that
# build into one CARGO_TARGET_DIR can run each other's code. For the same reason nothing built
# from Pheeme's own source is kept. Cargo rebuilds any dependency whose version differs here.
#
# Linux only: it needs flock(1) to skip a worktree with a build in progress.
set -euo pipefail

max_mb=8192 # a donor with more than this is mostly dependencies of old lockfiles

cd "$(dirname "$0")/../src-tauri"
if [ -e target/debug ]; then
  echo "src-tauri/target/debug already exists: nothing to do"
  exit 0
fi
if ! command -v flock >/dev/null; then
  echo "no flock on this machine: the first build will compile everything"
  exit 0
fi

here=$PWD
seed=target/seed.$$
trap 'rm -rf "$here/$seed"' EXIT

# Most recently built first.
donors() {
  git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r tree; do
    debug=$tree/src-tauri/target/debug
    [ -d "$debug/.fingerprint" ] && [ -d "$debug/deps" ] && [ -d "$debug/build" ] || continue
    [ -e "$debug/.cargo-lock" ] && [ -e "$debug/.cargo-build-lock" ] || continue
    printf '%s %s\n' "$(stat -c %Y "$debug/.fingerprint")" "$debug"
  done | sort -rn | cut -d' ' -f2-
}

while IFS= read -r donor; do
  mb=$(cd "$donor" && find deps build .fingerprint -type f ! -path '*pheeme[-_]*' -printf '%s\n' |
    awk '{ s += $1 } END { print int(s / 1048576) }') || continue # files vanish during a build
  if [ "$mb" -gt "$max_mb" ]; then
    echo "skipping $donor: $mb MB of dependencies"
    continue
  fi
  rm -rf "$seed"
  mkdir -p "$seed/debug"
  # Both of cargo's build locks, shared: a build in progress there means trying the next one.
  # posix format keeps sub-second mtimes, which cargo compares.
  if ! flock -sn "$donor/.cargo-lock" flock -sn "$donor/.cargo-build-lock" \
    tar -C "$donor" --format=posix --exclude='*pheeme[-_]*' -cf - deps build .fingerprint |
    tar -C "$seed/debug" -xf -; then
    echo "skipping $donor: busy, or the copy failed"
    continue
  fi
  # Without this tag cargo refuses to clean a directory it didn't make.
  cp "$donor/../CACHEDIR.TAG" "$seed/"
  cp "$donor/../CACHEDIR.TAG" target/
  # Pheeme's tests, benches and examples have names of their own; cargo knows them all.
  # The variable keeps it to the seed even where a cargo config sets a build-dir.
  CARGO_BUILD_BUILD_DIR="$here/$seed" cargo clean --quiet --offline --locked -p pheeme --target-dir "$seed"
  if [ -e target/debug ]; then
    echo "a build started here meanwhile: leaving it alone"
    exit 0
  fi
  mv -T "$seed/debug" target/debug
  echo "copied $mb MB of compiled dependencies from $donor"
  exit 0
done < <(donors)

echo "no worktree to copy from: the first build will compile everything"
