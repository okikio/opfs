# Storage expansion research

This directory preserves the planning inputs for maintainers implementing the remaining storage protocols and formats.
Start with [current implementation status](../../docs/development/expansion.md), then use the [research plan](research/plan.md),
[extension contracts](research/extensions.md) and [preview routing](research/preview.md) to find a proposed capability.
The [group index](groups.md) shows all 45 proposed owners and their remaining boundaries without changing historical
catalog records or treating one implementation as completion of a whole family. The
[TypeScript and Rust route guide](CONSUMERS.md) generates a per-record queue for comparing direct clients, optional
bindings and first-party implementations.

The catalog, routing records and focused inventories are retained byte-for-byte from the local
`storage-expansion-20261105` handoff. They describe proposals at that checkpoint, not current support. The catalog has
895 records; the focused archive/encryption inventory has 136 records, with overlap mapped explicitly. Neither count is
a count of shipped adapters or supported formats.

Run `node planning/storage/research/validate.ts` from the repository root to check IDs, routes, crosswalks, local links
and the original parent catalog SHA256. This validates planning integrity only. Protocol tests, interoperability
fixtures, public exports and the current implementation status remain separate evidence. The catalog hash is
`7fc1fefdfea648cfab176f38b6351b8b5c4d547b5a259ef103861aef8b6851b5`.

Keep new implementation status in `docs/expansion.md` and the capability guides. Do not rewrite historical routing
records to make proposals look implemented. These research inputs are excluded from runtime package publication; no
production module imports them.

## Writable format composition

The [nested write plan](nesting.md) starts with 7z, gzip, and conditional S3 replacement. It also defines the
publication and recovery requirements for Cryptomator vault edits.

## Current implementation sequence

The language migration gates completed before the next Kafka implementation slice. Maintained task runners and fixture
recipes use TypeScript, including scripts previously embedded inside provider fixtures. Each replacement's native proof
remains scoped to its retained receipt. Old executed producers stay as inert snapshots where their byte identities
explain existing evidence. Porting a harness does not retroactively prove its new execution or change the authority of a
frozen native fixture. The [storage model](../../docs/model.md), [preview flow](../../docs/archive/README.md), and
[recovery flow](../../docs/transfer/README.md) explain the contracts each later implementation must preserve.

Then continue the [group index](groups.md), recording each implemented profile and its exclusions rather than marking
whole groups complete. The optional [Kafka client](../../docs/provider/kafka.md) now implements one explicit partition over an
injected authenticated channel, with bounded uncompressed non-idempotent CreateTime records. Fresh Java/candidate
append/read comparisons passed in both directions on one plaintext broker, and Metadata4 success semantics have
independent Admin evidence. The [Kafka sequence](kafka.md) preserves remaining TLS/SASL, multibroker, allocation and
release-gate boundaries. Netlify Blobs now has a bounded native client with independent SDK and local-server
qualification; native range identity and filesystem projection remain unproved. The [Netlify Blobs sequence](netlify.md)
records its admitted fixture and remaining boundaries. The [Arrow IPC sequence](arrow.md) tracks the six-type indexed
and forward-stream reader, its ten-profile native corpus and remaining qualification or format extensions. The
[Arrow guide](../../docs/dataset/arrow.md) explains selected-payload validation and resource ownership. These are separate
capabilities; none completes its wider catalog group.

The [BAM sequence](bam.md) adds bounded sequential alignment previews over checked BGZF blocks. The
[Vercel Blob sequence](VERCEL.md) starts with inert SDK/emulator acquisition before executable fixture admission.

Each next profile needs source review, independent full-byte fixtures, bounded failure and recovery tests, runtime and
type gates, packed public-import checks, applicable benchmarks, a readable capability guide and release note, then the
same branch's CI. Runtime libraries stay within the approved dependency policy. Native test programs remain test-only
and require their own exact identity and license evidence.
