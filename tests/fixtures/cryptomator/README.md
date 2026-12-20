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
[producer component inventory](producer.cdx.json) also records the shaded Bouncy Castle component and the Python
verifier. The fixture runs on the five JARs in the producer receipt, with Guava 33.7.2-jre. The upstream SIV Mode
release POM still declares Guava 33.5.0-jre in its own test scope. The fixture launches neither the upstream tests nor
Maven. The repository advisory scan still discovers the upstream POM and reports that declaration. The
[prior fixture evidence](https://github.com/okikio/opfs/tree/abe00aaf54cd7a8e608f4274c57ac67aa332b68a/tests/fixtures/cryptomator)
retains its original provenance, license manifests and fixture digest at that revision.

The separate `create.ts` harness exercises the Java producer against Node's native primitives and authored filename
framing. The retained release-backed fixture comes from `produce.py`, whose independent counterpart is PyCryptodome.
