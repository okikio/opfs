# Independent Cryptomator fixtures

Tests and benchmarks read the release-backed `independent.json` from this directory. Released Cryptolib 2.4.0 and
PyCryptodome 4.8.0 independently write and read each case in the opposite direction. The 19 cases preserve the previous
fixture's original bytes, filenames, parent IDs and authored configuration, including an empty file, chunk boundaries,
Unicode, a literal BOM and the nested ZIP. The key is fixed public fixture data. Production code and tests use no Java
or Python packages at runtime.

## Reproduce the fixture

Start with the pinned JVM, wheel, package hashes and tool versions in [provenance.json](provenance.json). The recorded
wheel is for Linux ARM64. Prepare the environment with network access and install the verified wheel from disk with
`python -m pip install --no-index --require-hashes --find-links /wheels -r requirements.txt`. Run acquisition in a
network-enabled disposable runner.

```sh
node tests/fixtures/cryptomator/acquire.ts --output /tmp/cryptomator-artifacts
```

Acquisition checks each Maven artifact against its pinned SHA-256 and the repository's SHA-1 sidecar. It inspects JARs
as data without loading their classes. Review the receipt, then copy the artifacts and this fixture source into a
separate disposable OpenJDK 17 runner without network access. Run the producer with a one-GiB memory limit, one CPU and
a 128-process limit.

```sh
python tests/fixtures/cryptomator/produce.py \
  --artifacts /tmp/cryptomator-artifacts \
  --source tests/fixtures/cryptomator/Native.java \
  --output /tmp/independent.json
```

The producer rechecks all Maven artifact bytes and verifies every recovered original byte and UTF-8 name with both
implementations. It creates a new output file after all cases pass. New production uses fresh encryption randomness.
Compare each original digest, name, parent and case ID for coverage, then record the new output's size and SHA-256.
Publish that digest through the [stored fixture workflow](../../../docs/fixtures.md). Older digests continue to serve
commits that reference them.

The [current licenses and Maven manifests](licenses/) cover the active producer. The
[producer component inventory](producer.cdx.json) also records the upstream SIV source, shaded Bouncy Castle component,
and Python verifier. The fixture uses Guava 33.7.2-jre and a locally built SIV Mode JAR. The offline producer verifies
that its scanner-visible POM changes only the artifact version and Guava test pin from the exact released POM. It
compiles the original Java sources, packages the patched POM and MIT license, and records the rebuilt JAR's digest. The
new fixture came from this rebuilt JAR and the same independent reciprocal checks.

Both earlier fixture generations remain release assets. The
[prior SIV release evidence](https://github.com/okikio/opfs/tree/64e74ea97d598de3990dfbfa296e2f765351ed42/tests/fixtures/cryptomator)
retains the raw upstream POM, the compiled-release producer, and the older fixture digest.
