# Snappy writer interoperability

Build the small reference reader against libsnappy 1.2.2. On Homebrew use the local snappy prefix in the following
commands. The reference reader checks the identifier and chunk framing, verifies CRC32C with a bitwise implementation,
and passes compressed bodies to libsnappy. The test driver compares every decoded byte with the original input and
checks refusal of damaged CRCs.

```sh
mkdir -p .tmp/snappy/write
snappy_prefix="$(brew --prefix snappy)"
cc -std=c17 -Wall -Wextra -Werror -O2 -I"$snappy_prefix/include" \
  tests/fixtures/snappy/read.c -L"$snappy_prefix/lib" -lsnappy -o .tmp/snappy/write/read
node tests/fixtures/snappy/check-writer.ts "$PWD/.tmp/snappy/write/read" --rust
```

With `--rust`, the driver also obtains the Cargo writer's output, compares each complete frame with the TypeScript
writer, and passes the Rust frames to libsnappy. Add `--threaded-addon` after `mise run build:native` to compare the
same packets from a four-lane Node-API writer and decode its output with libsnappy. Both options may be used together.

The corpus includes empty input, repeated patterns, noise, and sizes around raw literal, copy, and 64 KiB frame
boundaries. The reference executable is used only for tests. The portable writer has no native runtime dependency.
