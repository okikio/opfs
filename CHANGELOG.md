# Changelog

## 0.2.0-beta.1 — 2026-12-18

### Minor changes

- [45cd34d5](https://github.com/okikio/opfs/commit/45cd34d560f684aa515fc39ba994dc77a6cf3444) Connect multiple
  same-origin tabs to one fixed OPFS mount through `@okikio/opfs/worker`. Each tab can read, write, and inspect files,
  then close its session without stopping other tabs. The worker detects abandoned sessions through a lease, so cleanup
  does not depend on a browser disconnect event. [Setup and limits](../docs/environments.md#sharedworker).

## 0.2.0-beta — 2026-12-18

### Minor changes

- [1e2bfa97](https://github.com/okikio/opfs/commit/1e2bfa97c255182da951b5a4c5376f898ce67221) ### Access OneDrive files
  through native IDs and upload capabilities

  The optional onedrive subpath addresses an explicitly selected drive through Microsoft Graph IDs. It keeps Graph OAuth
  separate from preauthenticated download and upload URLs.

  ```ts
  import { OnedriveClient } from "@okikio/opfs/onedrive";

  const files = new OnedriveClient({
    driveId: "replace-with-your-drive-id",
    token: () => "replace-with-your-Graph-OAuth-token",
    // Exact deployment origins, obtained from your trusted tenant configuration.
    // These are examples; do not copy them as a general Microsoft host allowlist.
    downloadOrigins: ["https://contoso.sharepoint.com"],
    uploadOrigins: ["https://contoso.sharepoint.com"],
  });
  const bytes = new TextEncoder().encode("hello");
  const upload = await files.createUpload({
    size: bytes.length,
    target: { kind: "create", parentId: "replace-with-a-parent-item-id", name: "hello.txt", conflict: "fail" },
  });
  const result = await files.writeUpload(upload, 0, bytes);
  if (!result.complete) throw new Error("Upload is staged; inspect its missing ranges before continuing.");
  const stream = await files.download(result.item.id, { at: 0, length: 5 });
  console.log(await new Response(stream).text()); // hello
  await files.trash(result.item.id); // Graph DELETE recycles this item; it does not permanently erase it.
  ```

  Exact origin allowlists and manual redirects guard capability requests. Native upload status retains partial and
  possibly sparse missing ranges; it is not a contiguous transfer checkpoint. Lost final receipts remain unknown.
  Authored protocol fixtures do not establish live Graph behavior; filesystem projection and immutable sources are not
  claimed.

  See [the complete profile and limits guide](docs/onedrive.md).
- [4d889fc9](https://github.com/okikio/opfs/commit/4d889fc9803e96a32192d69e95391fd72bb6b7ae) ### Resume acknowledged
  uploads through explicit checkpoints

  New optional `gcs`, `driver/gcs` and `adapter/gcs` subpaths implement Google Cloud Storage JSON operations and
  generation-aware filesystem access. `tus` implements core known-length tus 1.0 uploads. `transfer` reconciles a
  durable checkpoint with provider state, copies bounded source chunks and reports completion only after final
  publication is confirmed. The application owns authentication, exclusive session use and atomic checkpoint
  persistence.

  See the GCS and transfer guides for complete examples, server requirements and recovery limits. Encrypted-write
  restart and durable S3 multipart/Azure block recovery are not added by these exports. GCS emulator tests do not
  establish production credentials, IAM, CORS or durability behavior.
- [b8e39f28](https://github.com/okikio/opfs/commit/b8e39f28c9d6ae9f29b616eff678a55e8e9a96c5) Read and write native SFTP
  v3 handles over explicit subsystem channels

  The native packet client uses an explicitly acquired SSH subsystem channel. Applications own SSH host-key validation
  and authentication, while the client owns bounded requests and server handles; acknowledged writes do not imply atomic
  or durable publication.

  ```ts
  import { openSftpClient } from "@okikio/opfs/sftp";
  import type { SftpOptionsType, SftpReadType } from "@okikio/opfs/sftp";

  export async function preview(
    openChannel: SftpOptionsType["openChannel"],
    path: string,
    signal: AbortSignal,
  ): Promise<SftpReadType> {
    const files = await openSftpClient({ openChannel, signal, timeoutMs: 15_000 });
    const primary: unknown[] = [];
    try {
      const file = await files.openFile(path);
      const result = await file.read(0, 4096);
      await file.close();
      return result;
    } catch (reason) {
      primary.push(reason);
      throw reason;
    } finally {
      try {
        await files.close();
      } catch (cleanup) {
        if (primary.length) throw new AggregateError([...primary, cleanup], "Preview and channel cleanup failed.");
        throw cleanup;
      }
    }
  }
  ```

  See [the capability guide](../docs/sftp.md) for work limits, resource ownership, evidence and unsupported profiles.
- [4c48cccc](https://github.com/okikio/opfs/commit/4c48cccc9f7135ce48e51fcc05010077a61dfd58) ### Stream compressed TAR
  members without collecting an archive

  The optional `archive/compress` subpath exposes native Web compression/decompression streams with explicit producer,
  decoded-byte and delivered-output budgets. `createCompressedTar()` connects the TAR/PAX writer directly to a codec;
  `readCompressedTar()` visits members sequentially and drains past TAR end blocks to validate the compression footer.
  See [the complete streaming example](docs/compression.md) for separate TAR/codec policies and early preview.

  ```ts
  import { createCompressedTar, readCompressedTar } from "@okikio/opfs/archive/compress";

  const gzip = createCompressedTar([
    { name: "hello.txt", size: 5, body: new Blob(["hello"]).stream() },
  ], "gzip");
  const result = await readCompressedTar(gzip, "gzip", async (entry, body) => {
    const decoder = new TextDecoder();
    for await (const bytes of body) console.log(entry.name, decoder.decode(bytes, { stream: true }));
    console.log(decoder.decode());
  });
  console.log(result.compression.integrity); // gzip-crc32
  ```

  An early visitor stop cancels the stream and leaves the checksum pending. Successful gzip/zlib traversal checks CRC32
  and size, or Adler32, independently of the native decoder. These are checksums, not authentication. Raw DEFLATE has no
  checksum, and Deno 2.9.8's decoder can accept a truncated final block; raw EOF therefore reports integrity `none`.
  Callers needing complete raw data must verify a trusted expected length/hash. Native codec allocation and CPU remain
  opaque even though the wrapper bounds admitted work and output. This adds no random access or compression restart
  state.

  Independent Python gzip/zlib and tarfile consumers exercise the writer output. Native Node, Deno and Bun tests cover
  malformed/truncated input, cancellation, slow consumers and owned reader release. The benchmark compares a native
  codec baseline with the wrapper's policy/checksum costs; timings are workload observations, not a general speed claim.
- [7f726701](https://github.com/okikio/opfs/commit/7f72670114d0bfb3bef156c81e4bda6c56b4f048) ### Read content-addressed
  blocks with an explicit trust choice

  The optional `content/cid`, `content/car` and `ipfs` subpaths parse bounded content identifiers, index CAR v1 blocks
  and verify complete SHA2-256 blocks before exposing verified byte snapshots. A gateway-trusted UnixFS representation
  stays explicitly distinct from a verified raw block. Listing CAR sections leaves their integrity unchecked until they
  are read and hashed; declared roots do not establish that the complete DAG is present.

  ```ts
  import { parseCid, verifyBlock } from "@okikio/opfs/content/cid";

  const cid = parseCid("f015512202cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  await verifyBlock(cid.id, new TextEncoder().encode("hello"));
  console.log(cid.id); // Canonical CIDv1 base32; mismatched block bytes reject.
  ```

  See [the complete IPFS example](docs/ipfs.md) for trust choices, cancellation and byte budgets. An unchanged official
  IPLD producer fixture establishes the exercised CAR interoperability; HTTP fixtures establish message handling. These
  exports do not add UnixFS reconstruction, mutable-name resolution, pinning, payment or a filesystem projection.
- [109502ac](https://github.com/okikio/opfs/commit/109502ac5fa09fb6677b8921ad86640ed14a3d91) ### Upload and read Google
  Drive stored files by ID

  The optional drive subpath borrows per-request OAuth acquisition and exposes bounded pages, stored-file ranges and
  fixed-size resumable sessions. Duplicate names retain distinct native IDs.

  ```ts
  import { DriveClient } from "@okikio/opfs/drive";

  // Your application obtains and refreshes this OAuth token. No ambient credentials are read.
  const accessToken = "replace-with-an-OAuth-access-token";
  const drive = new DriveClient({ token: () => accessToken });
  const bytes = new TextEncoder().encode("hello");
  const upload = await drive.createUpload({ name: "hello.txt", mimeType: "text/plain", size: bytes.length });
  const result = await drive.writeUpload(upload, 0, bytes);
  if (!result.complete) throw new Error("Upload is incomplete; query its session before continuing.");

  // The receipt's ID identifies this creation even if another hello.txt already exists.
  const stream = await drive.download(result.file.id, { at: 0, length: 5 });
  console.log(await new Response(stream).text()); // hello
  await drive.trash(result.file.id); // Reversible: drive.update(id, { trashed: false }).
  // drive.remove(id) is a separate permanent deletion, including native folder deletion semantics.
  ```

  Session receipts distinguish acknowledged bytes from validated final publication. Workspace export, filesystem path
  projection and immutable-source identity remain unsupported. Authored protocol fixtures establish message handling,
  not live Drive conformance.

  See [the complete usage and limits guide](docs/drive.md).
- [a7781228](https://github.com/okikio/opfs/commit/a7781228b1a79a05edf446b0dba7fcb3bfc9648e) ### Continue a multipart S3
  upload after process loss

  The optional `transfer/s3` subpath creates and reopens explicit persisted sessions for the existing native S3 client.
  `ListParts` reconciles retained part extents before another write. Completion remains separate from staging every
  byte: a lost final acknowledgment can be attributed through a unique caller-owned metadata marker and exact object
  size. The application must serialize all writers to the key, keep its replay source immutable, never reuse/copy the
  marker and publish session/checkpoint records atomically.

  See [the complete start/restart example](docs/s3-transfer.md) for persistence ownership, cancellation, remote cleanup
  and unknown creation receipts. Parts default to 8 MiB, with a 5–64 MiB implementation range and 10,000-part ceiling.
  Empty objects continue to use ordinary `put()`. A checkpoint identity is not a URL to fetch. Native client
  `listParts()` remains independently useful for explicit provider inspection.

  ```ts
  import type { S3ClientType } from "@okikio/opfs/s3";
  import type { ByteSourceType } from "@okikio/opfs/source";
  import { createS3Session, createS3UploadDestination } from "@okikio/opfs/transfer/s3";
  import { createTransferCheckpoint, resumeTransfer } from "@okikio/opfs/transfer";

  export async function copy(client: S3ClientType, source: ByteSourceType, token: string) {
    const session = await createS3Session(client, { key: "report.bin", size: source.size, token });
    const destination = createS3UploadDestination(client, session);
    let checkpoint = createTransferCheckpoint(source, destination);
    // In-memory illustration only: durably save session and checkpoint before promising process recovery.
    return await resumeTransfer({
      source,
      destination,
      checkpoint,
      chunkBytes: session.partBytes,
      save: async (value) => {
        checkpoint = value;
      },
    });
  }
  ```

  Tests kill separate Node processes after acknowledged part and final publication, reopen saved state and compare the
  published bytes with the AWS SDK against disposable SeaweedFS. This is compatible-server recovery evidence, not proof
  of AWS IAM, production durability, encryption policy or competing writer safety. The client and source remain
  borrowed.
- [7fb6b03f](https://github.com/okikio/opfs/commit/7fb6b03f57eabc140eca8c3e6de8712180b4f233) Read logical version states
  from an explicit OCFL1.1 object inventory and verify exact selected content. Inventory and content fixity remain
  separate from supplied-file coverage and authenticity.

  ```ts
  import { openOcfl } from "@okikio/opfs/archive/ocfl";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function inspectObject(subtle: Pick<SubtleCrypto, "digest">) {
    const encoder = new TextEncoder();
    const content = encoder.encode("preserved\n");
    const digest = async (bytes: Uint8Array) =>
      Array.from(
        new Uint8Array(await subtle.digest("SHA-256", new Uint8Array(bytes).buffer)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
    const checksum = await digest(content);
    const inventory = encoder.encode(JSON.stringify({
      id: "urn:example:preserved",
      type: "https://ocfl.io/1.1/spec/#inventory",
      digestAlgorithm: "sha256",
      head: "v1",
      manifest: { [checksum]: ["v1/content/note.txt"] },
      versions: {
        v1: { created: "2026-01-01T00:00:00Z", state: { [checksum]: ["notes/readme.txt"] } },
      },
    }));
    const file = (path: string, bytes: Uint8Array) => ({
      path,
      source: createBlobSource(new Blob([new Uint8Array(bytes).buffer])),
    });
    const view = await openOcfl([
      file("0=ocfl_object_1.1", encoder.encode("ocfl_object_1.1\n")),
      file("inventory.json", inventory),
      file("inventory.json.sha256", encoder.encode(`${await digest(inventory)} inventory.json\n`)),
      file("v1/inventory.json", inventory),
      file("v1/content/note.txt", content),
    ]);
    const entry = view.entries("v1")[0]!;
    const inventoryEvidence = await view.verifyInventory({ subtle });
    const contentEvidence = await view.verifyContent("v1", entry.path, { subtle });
    const preview = await view.read("v1", entry.path);
    return { entry, inventoryEvidence, contentEvidence, preview, coverage: view.coverage };
  }
  ```

  See the [ocfl guide](../docs/ocfl.md) for ownership, finite limits, unsupported profiles and recovery.
- [3cab2fdc](https://github.com/okikio/opfs/commit/3cab2fdcef92d4fe683a7b342392ae66cdcce8e4) Preview explicitly selected
  LF-native mailbox dialects

  MBOX indexing keeps raw trailing bytes and requires a chosen dialect. Selected message sources expose bounded
  LF-to-CRLF preview conversion and explicit quote/trailing policies; they never claim recovery of original signed
  bytes.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openMbox } from "@okikio/opfs/archive/mbox";
  import { openMime } from "@okikio/opfs/archive/mime";

  export async function previewAttachment(mailbox: Blob) {
    const box = await openMbox(createBlobSource(mailbox), { dialect: "mboxrd" });
    // This producer is known to append exactly one mailbox-owned blank line.
    const message = await box.openMessage(0, { trailing: "remove-one" });
    const mime = await openMime(message.source);
    const attachment = mime.entries.find((entry) => entry.filename !== undefined);
    if (!attachment) return undefined;
    return { filename: attachment.filename, preview: await mime.prefix(attachment.id, 4096) };
  }
  ```

  See [the capability guide](../docs/mbox.md) for ownership, work limits, recovery and independent interoperability
  evidence.
- [75361b17](https://github.com/okikio/opfs/commit/75361b1739fa688880850aa64d44eab635017e5e) ### Preview stored WARC
  blocks with explicit digest scope

  The optional archive/warc subpath indexes physical uncompressed WARC 1.0/1.1 records and reads selected stored-block
  ranges. Ordinal IDs retain duplicate record IDs without overwriting entries.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openWarc } from "@okikio/opfs/archive/warc";

  export async function preview(warcBytes: ArrayBuffer): Promise<void> {
    const archive = await openWarc(createBlobSource(new Blob([warcBytes])));
    const record = archive.entries.find((entry) => entry.type === "response" && entry.readable);
    if (record) {
      const preview = await archive.read(record.id, { length: Math.min(record.size, 1024) });
      console.log(record.recordId, record.fields, preview.bytes, preview.integrity); // integrity: "none"
    }
  }
  ```

  A normal read has no integrity claim. Explicit whole-block SHA1/SHA256 verification uses injected WebCrypto, defaults
  to a 1 MiB materialization ceiling and never verifies HTTP entity digests. ARC, gzip, revisit and segmentation
  reconstruction remain unsupported. Independent warcio fixtures verify the recorded profile.

  See [the complete profile and limits guide](docs/warc.md).
- [a4a1abeb](https://github.com/okikio/opfs/commit/a4a1abeb24c0b669b3bb2224709881406c5ca640) ### Access HDFS files with
  explicit NameNode and DataNode credentials

  Optional `webhdfs`, `driver/webhdfs` and `adapter/webhdfs` subpaths implement a bounded native HTTP profile. File data
  follows one admitted DataNode redirect; NameNode headers and delegation tokens are not automatically forwarded.
  Applications provide separate per-target authentication and exact allowed origins. No cluster discovery or Kerberos
  negotiation runs on import.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createWebhdfsClient } from "@okikio/opfs/webhdfs";
  import { createWebhdfsAdapter } from "@okikio/opfs/adapter/webhdfs";

  const client = createWebhdfsClient({
    endpoint: "https://namenode.example:9871/webhdfs/v1",
    root: "/user/app",
    dataOrigins: ["https://datanode.example:9865"],
    // Supply your cluster's independently authorized credentials for each target.
    auth: (_url, _target) => ({ query: { "user.name": "app" } }),
  });
  const files = createFileSystem(createWebhdfsAdapter(client));
  try {
    // The parent directory must already exist in this conservative file projection.
    await files.writeFile("/hello.txt", "hello");
    console.log(await files.readText("/hello.txt"));
  } finally {
    await files[Symbol.asyncDispose]();
  }
  ```

  The driver supports materialized replacement/native append and bounded file reads. It refuses canonical mkdir, rename,
  copy, positional update and streaming writes where native semantics do not establish the required primitive. Native
  mkdir and rename remain direct client operations. Nonrecursive DELETE cannot silently remove a nonempty directory. An
  append with a lost receipt is an unknown publication outcome, never an instruction to append again automatically.

  See [the complete protocol and authentication guide](docs/webhdfs.md) for redirect restrictions, LISTSTATUS_BATCH
  server requirements, bounds and recovery. Two-origin HTTP fixtures prove the exercised message/credential behavior;
  they do not establish real HDFS, Kerberos, encryption-zone or HA conformance. Reads remain server-trusted, with no
  immutable snapshot or replay identity inferred from a path or modification time.
- [f4100f71](https://github.com/okikio/opfs/commit/f4100f71ede41e43966c3261edc18dab2f9b32be) ### Preview selected
  archive members under explicit budgets

  New optional `archive/zip`, `archive/tar` and `view/zip` subpaths let applications list supported archives and read
  selected members under explicit source, request, decoding and output budgets. ZIP views expose read-only filesystem
  capabilities and refuse ambiguous paths. A prefix can remain checksum-pending; complete CRC verification requires
  consuming the whole member, and CRC does not authenticate its sender.

  See the archive guide for complete examples, ZIP/ZIP64 stored and DEFLATE profiles, the TAR profiles and exact
  unsupported cases. Partial DEFLATE access decodes from the member's start; range access does not imply cheap random
  access within compressed data. Encrypted ZIP members remain unsupported. Streaming archive creation is described in
  the separate writer guides.
- [ad617b6a](https://github.com/okikio/opfs/commit/ad617b6a5fd195146374c968974cf45fd80991cc) Download through explicit
  FTP or certificate-validated FTPS transports

  An explicit socket capability now supports native metadata, suffix downloads and bounded STOR uploads. FTPS requires
  certificate-validating, control-bound TLS from the injected transport; early download cancellation retires the session
  and uncertain publication is never retried automatically.

  ```ts
  import { openFtpClient } from "@okikio/opfs/ftp";
  import type { FtpReceiptType, FtpTransportType } from "@okikio/opfs/ftp";

  export async function download(
    transport: FtpTransportType,
    credentials: { host: string; username: string; password: string },
    path: string,
    destination: WritableStream<Uint8Array>,
    signal: AbortSignal,
  ): Promise<FtpReceiptType> {
    const files = await openFtpClient({
      ...credentials,
      transport,
      mode: "explicit-tls",
      timeoutMs: 60_000,
      signal,
    });
    const primary: unknown[] = [];
    try {
      const transfer = await files.openRead(path);
      await transfer.stream.pipeTo(destination, { signal });
      return await transfer.done;
    } catch (reason) {
      primary.push(reason);
      throw reason;
    } finally {
      try {
        await files.close();
      } catch (cleanup) {
        if (primary.length) throw new AggregateError([...primary, cleanup], "Download and connection cleanup failed.");
        throw cleanup;
      }
    }
  }
  ```

  See [the capability guide](../docs/ftp.md) for ownership, work limits, recovery and independent interoperability
  evidence.
- [a45594d6](https://github.com/okikio/opfs/commit/a45594d6837e9e300c5042dd80991b5dcf2bd5b8) Inspect preservation
  inventories and verify selected BagIt files

  BagIt 1.0 inspection now compares an explicit caller-owned inventory with manifests and supplies bounded selected-file
  SHA256/SHA512 verification. Coverage, fixity and author authentication remain distinct; no filesystem discovery or
  fetch URL execution occurs.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openBagit } from "@okikio/opfs/archive/bagit";

  export async function inspectBag(
    files: readonly { path: string; blob: Blob }[],
    subtle: Pick<SubtleCrypto, "digest">,
  ) {
    const bag = await openBagit([
      { kind: "directory", path: "data" },
      ...files.map(({ path, blob }) => ({ kind: "file" as const, path, source: createBlobSource(blob) })),
    ]);
    const manifest = bag.manifests.find((entry) => entry.algorithm === "sha512" && entry.kind === "payload");
    const row = manifest?.rows[0];
    const selected = manifest && row
      ? await bag.verify(manifest.id, row.path, { subtle, maxVerifyBytes: 1024 * 1024 })
      : undefined;
    return { coverage: bag.coverage, info: bag.info, selected };
  }
  ```

  See [the capability guide](../docs/bagit.md) for work limits, resource ownership, evidence and unsupported profiles.
- [a3a9297b](https://github.com/okikio/opfs/commit/a3a9297b3cb86db3272f191828fe12c100a700c9) Read native Dropbox file
  metadata and content, and use explicit upload-session offset evidence. Caller credentials and account context remain
  explicit; unknown publication is not retried automatically.

  ```ts
  import { DropboxClient } from "@okikio/opfs/dropbox";

  export async function preview(
    token: string,
    fileId: string,
    fetch: typeof globalThis.fetch,
    signal: AbortSignal,
  ): Promise<string> {
    const files = new DropboxClient({ token: () => token, fetch });
    const metadata = await files.stat(fileId, signal);
    if (metadata.kind !== "file" || metadata.rev === undefined) {
      throw new TypeError("Select a stored file.");
    }
    // The native revision route avoids switching to a newly edited file between
    // separate preview reads. Dropbox still controls revision retention/access.
    const bytes = await files.read(`rev:${metadata.rev}`, {
      at: 0,
      length: 1024,
      signal,
    });
    return new TextDecoder().decode(bytes);
  }
  ```

  See the [dropbox guide](../docs/dropbox.md) for ownership, finite limits, unsupported profiles and recovery.
- [c7c2bd09](https://github.com/okikio/opfs/commit/c7c2bd0915a009545d38e3ebe9fa4cfa556d7eba) Preview legacy ZipCrypto
  members with explicit password bytes

  Traditional ZipCrypto reads now support bounded STORED and DEFLATE previews with explicit password bytes. This
  obsolete cipher provides no authentication; short unverified prefixes can be wrong even when the weak password-header
  check passes.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(archiveBytes: ArrayBuffer, password: Uint8Array): Promise<Uint8Array | undefined> {
    const archive = await openZip(createBlobSource(new Blob([archiveBytes])));
    const entry = archive.entries.find((entry) => entry.kind === "file" && entry.encryption === "zipcrypto");
    if (!entry) return undefined;
    const result = await archive.read(entry.id, {
      password,
      maxPasswordBytes: 1024,
      offset: 0,
      length: Math.min(entry.size, 4096),
      verify: true,
      maxSourceBytes: 32 * 1024 * 1024,
      maxDecodedBytes: 64 * 1024 * 1024,
      maxOutputBytes: 4096,
      maxRequests: 1024,
    });
    console.log(result.integrity, result.encryption); // CRC evidence; authentication is always "none".
    return result.bytes;
  }
  ```

  See [the capability guide](../docs/password.md) for work limits, resource ownership, evidence and unsupported
  profiles.
- [af50941e](https://github.com/okikio/opfs/commit/af50941e5937ec82bbd2ba4ca0f4ff1b0d982aa0) ### Bind exact byte reads
  to one object revision

  The optional `source` subpath opens immutable byte snapshots or remote objects pinned to a strong ETag or native
  generation. Shared byte/request budgets reject excessive work before another read. S3 and Azure refuse incompatible
  revision kinds and invalid range responses rather than returning bytes from an unintended extent.

  `adapter/read` exposes an explicitly read-only namespace and rejects writes before source consumption. Independent
  extensions can use `testing/source` to check exact reads, invalid extents, cancellation and fixture cleanup without
  loading a test runner or service on import. See the source and extension guides for ownership and capability limits.

  `openObjectSource()` now accepts the read-only `ObjectSourceBackendType` contract: metadata, ranged reads and optional
  namespace identity. Object clients and drivers can both supply it despite their different limit metadata; custom
  read-only providers do not need unused write, delete or list methods. Opaque immutable version IDs use a separate
  `version` kind, so they cannot be mistaken for an HTTP entity tag or decimal GCS generation.
- [7dff2fa3](https://github.com/okikio/opfs/commit/7dff2fa3030e8478b66bd1bc1e9bbb68d4a2dcd6) ### Reconcile Azure staged
  blocks across process loss

  The optional `transfer/azure` subpath captures a blob's initial ETag or absence and persists a fixed block layout with
  a caller-owned unique token. Restart reads the uncommitted block list instead of trusting process memory. Final
  publication applies the captured condition and session metadata atomically; a matching marker and extent distinguish
  an acknowledged publication from fully staged bytes after a lost final receipt.

  See [the complete continuation example](docs/azure-transfer.md) for application-owned atomic persistence, immutable
  source identity and exclusive writer ownership. The first profile admits at most 10,000 blocks of 4 MiB each; these
  implementation bounds are narrower than modern Azure service limits. Cancellation retains staged blocks. No terminate
  operation is invented because deleting a blob cannot safely stand in for aborting only its uncommitted blocks.

  ```ts
  import type { AzureClientType } from "@okikio/opfs/azure";
  import type { ByteSourceType } from "@okikio/opfs/source";
  import { createAzureSession, createAzureUploadDestination } from "@okikio/opfs/transfer/azure";
  import { createTransferCheckpoint, resumeTransfer } from "@okikio/opfs/transfer";

  export async function copy(client: AzureClientType, source: ByteSourceType, token: string) {
    const session = await createAzureSession(client, { key: "report.bin", size: source.size, token });
    const destination = createAzureUploadDestination(client, session);
    let checkpoint = createTransferCheckpoint(source, destination);
    // In-memory illustration only: durably save both records before promising process recovery.
    return await resumeTransfer({
      source,
      destination,
      checkpoint,
      chunkBytes: session.blockBytes,
      save: async (value) => {
        checkpoint = value;
      },
    });
  }
  ```

  Disposable Azurite tests kill fresh Node processes after block and publication acknowledgments, reopen the saved state
  and compare final bytes and metadata through the Azure SDK. This establishes the exercised emulator behavior, not
  production Azure authorization, durability or concurrent session safety. Borrowed clients and sources remain
  caller-owned.
- [1cdcd3b0](https://github.com/okikio/opfs/commit/1cdcd3b0ed4b639208e023b300a00956daa69e13) ### Read HTTP resources and
  use native WebDAV, B2 and Swift storage

  Optional `http`, `webdav`, `b2` and `swift` subpaths add explicit caller-owned authentication without ambient
  credential discovery. WebDAV uses file drivers/adapters; B2 and Swift use object drivers/adapters. HTTP opens one
  resource rather than inventing a directory listing:

  ```ts
  import { openHttpSource } from "@okikio/opfs/http";

  export async function preview(url: URL, token: string): Promise<Uint8Array> {
    const source = await openHttpSource(url, {
      headers: { authorization: `Bearer ${token}` },
      maxReadBytes: 4096,
    });
    return await source.read(0, Math.min(4096, source.size));
  }
  ```

  HEAD must provide a known length and strong validator. Redirects do not forward credentials. Exact range reads fail on
  ignored ranges or changed revisions. B2 preserves immutable opaque file IDs separately from ETags and GCS generations;
  filesystem removal creates a hide marker so deleting a current version cannot accidentally reveal an older one.

  See the HTTP, WebDAV, B2 and Swift guides for complete filesystem examples, concurrency restrictions and recovery.
  WebDAV and Swift have disposable real-server fixtures. B2 has deterministic protocol-fixture evidence only, and its
  bounded uploads are not resumable. The WebDAV file driver refuses removal because native collection DELETE is
  recursive and cannot atomically require a regular-file resource type. Native DELETE remains an explicit client
  operation. None of these additions imply certification for every deployment or middleware.
- [2fb3dbe4](https://github.com/okikio/opfs/commit/2fb3dbe4ce528fccb6ba10ab7317081c0aa4017f) ### Scan one-shot TAR
  streams and create bounded TAR/PAX or STORED ZIP32 archives

  TAR inspection now understands bounded PAX metadata and GNU long names/links. The new `archive/stream` subpath scans
  one-shot streams with single-use entry bodies and writes deterministic ustar/PAX output. The `archive/write` subpath
  writes STORED ZIP32 streams, including entries with unknown sizes through data descriptors:

  ```ts
  import { createTarStream, readTarStream } from "@okikio/opfs/archive/stream";
  import { createZipStream } from "@okikio/opfs/archive/write";

  const tar = createTarStream([{ name: "hello.txt", size: 5, body: new Blob(["hello"]).stream() }]);
  await readTarStream(tar, async (entry, body) => {
    if (entry.kind === "file") {
      for await (const bytes of body) console.log(new TextDecoder().decode(bytes));
    }
  });
  const zip = createZipStream([{ name: "hello.txt", source: new TextEncoder().encode("hello") }]);
  console.log((await new Response(zip).arrayBuffer()).byteLength);
  ```

  Unconsumed TAR bodies drain under the same budget before the next entry; returning `false` stops and cancels the
  source. Writers acquire sources lazily and retire active readers and iterators on cancellation. The TAR guide explains
  metadata precedence and link handling; ZIP creation enforces a portable relative-name policy. Neither writer extracts
  host files. Independent Python archive consumers check payloads, and the system TAR consumer checks PAX output.

  These are explicit profiles: no sparse TAR, encrypted ZIP output, ZIP64 output or DEFLATE writing. Reader support does
  not imply equivalent writer support. TAR header checksums do not authenticate payloads; ZIP CRC detects corruption
  without authenticating the sender. See the archive guides for finite metadata, source, decoded and output budgets.
- [e3d84582](https://github.com/okikio/opfs/commit/e3d84582e606cedd58b76e3c1d0fd8abf08f315d) Inspect unencoded 7z
  headers and preview stored COPY members

  A strict bounded 7z reader now separates directory/header CRC evidence from payload CRC evidence. Unencoded headers
  can expose compressed or encrypted member metadata; payload reads support single COPY streams only and can scan the
  complete selected file to verify a short preview.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { createArchiveLedger, openSeven } from "@okikio/opfs/archive/seven";

  export async function preview(archiveBytes: ArrayBuffer): Promise<Uint8Array | undefined> {
    const ledger = createArchiveLedger({
      maxSourceBytes: 16 * 1024 * 1024,
      maxRequests: 512,
      maxDecodedBytes: 16 * 1024 * 1024,
      maxOutputBytes: 4096,
    });
    const archive = await openSeven(createBlobSource(new Blob([archiveBytes])), { ledger });
    console.table(archive.entries);
    const file = archive.entries.find((entry) => entry.kind === "file" && entry.readable);
    if (!file) return undefined;
    const result = await archive.read(file.id, { length: Math.min(file.size, 4096), ledger });
    console.log(result.integrity, result.checks, result.work);
    return result.bytes;
  }
  ```

  See [the capability guide](../docs/seven.md) for finite budgets, source ownership, exact unsupported profiles and
  independent fixture evidence.
- [d6fd1ee4](https://github.com/okikio/opfs/commit/d6fd1ee4d7e0607c7cde9ac25694ed856952e2cd) Preview WinZip AES STORED
  members through explicitly supplied native cryptography. Full ciphertext authentication precedes plaintext, while
  headers and filenames remain unauthenticated.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(
    archiveBytes: ArrayBuffer,
    password: Uint8Array,
    subtle: SubtleCrypto,
  ): Promise<Uint8Array | undefined> {
    const archive = await openZip(createBlobSource(new Blob([archiveBytes])));
    const entry = archive.entries.find((entry) => entry.kind === "file" && entry.encryption === "winzip-aes");
    if (!entry) return undefined;
    const options = {
      password,
      aes: { subtle, maxCiphertextBytes: 8 * 1024 * 1024, maxBlocks: 8192 },
      offset: 0,
      length: Math.min(entry.size, 4096),
      verify: false,
      maxSourceBytes: 9 * 1024 * 1024,
      maxDecodedBytes: 17 * 1024 * 1024,
      maxOutputBytes: 4096,
      maxRequests: 16,
    };
    const plan = archive.plan(entry.id, options);
    if (!plan.supported) throw new Error(`Preview exceeds policy: ${plan.reason}`);
    const result = await archive.read(entry.id, options);
    console.log(result.encryption, result.integrity, result.work);
    return result.bytes;
  }
  ```

  See the [aes guide](../docs/aes.md) for ownership, finite limits, unsupported profiles and recovery.
- [c26694de](https://github.com/okikio/opfs/commit/c26694decb327c4373f36991eb07b2c1830cf084) Read native Brotli and
  optional Zstandard streams through the existing bounded compression API. Select the format explicitly; unavailable
  native codecs refuse before acquiring the input, without a fallback dependency.

  ```ts
  import { decompressStream } from "@okikio/opfs/archive/compress";

  export function preview(input: ReadableStream<Uint8Array>, signal: AbortSignal) {
    return decompressStream(input, "brotli", {
      signal,
      maxSourceBytes: 1024 * 1024,
      maxDecodedBytes: 4 * 1024 * 1024,
      maxOutputBytes: 4 * 1024 * 1024,
    });
  }
  ```

  Consume or cancel the returned stream to retire its acquired input reader. Brotli is a standard Web compression
  format; `zstd` requires a host extension. Native frame/window behavior remains runtime-owned, and neither format gains
  an independent checksum or authentication claim here. TAR composition reports integrity `none` at complete native EOF;
  early previews remain pending. See [compression ownership and limits](../docs/compression.md).
- [76c99fea](https://github.com/okikio/opfs/commit/76c99fea8716e325fd9e54db72369106232d76c7) Preview normal GNU and BSD
  ar members without extracting packages

  The normal physical archive reader validates GNU tables and BSD inline names, then returns exact selected payload
  extents. Member sources compose with compressed TAR preview without materializing a whole package; thin external
  references are refused.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { createArchiveLedger, openAr } from "@okikio/opfs/archive/ar";

  export async function preview(archiveBytes: ArrayBuffer): Promise<Uint8Array | undefined> {
    const ledger = createArchiveLedger({
      maxSourceBytes: 4 * 1024 * 1024,
      maxRequests: 512,
      maxDecodedBytes: 4 * 1024 * 1024,
      maxOutputBytes: 4096,
    });
    const archive = await openAr(createBlobSource(new Blob([archiveBytes])), { ledger });
    console.table(archive.entries);
    const file = archive.entries.find((entry) => entry.kind === "file");
    if (!file) return undefined;
    const result = await archive.read(file.id, { offset: 0, length: Math.min(4096, file.size), ledger });
    console.log(result.integrity); // "none": ar has no payload checksum.
    return result.bytes;
  }
  ```

  See [the capability guide](../docs/ar.md) for ownership, work limits, recovery and independent interoperability
  evidence.
- [973e77b1](https://github.com/okikio/opfs/commit/973e77b1752997cf91c997659f8d1091d3209f57) ### Browse selected TAR
  files through a read-only filesystem

  The optional view/tar subpath exposes indexed regular members after strict namespace validation. ZIP and CPIO use the
  same private path admission without converting their integrity contracts.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createBlobSource } from "@okikio/opfs/source";
  import { openTar } from "@okikio/opfs/archive/tar";
  import { createTarAdapter } from "@okikio/opfs/view/tar";

  export async function preview(file: Blob): Promise<Uint8Array> {
    const archive = await openTar(createBlobSource(file), { maxEntries: 10_000 });
    const fs = createFileSystem(createTarAdapter(archive, {
      maxSourceBytes: 4096,
      maxDecodedBytes: 4096,
      maxOutputBytes: 4096,
    }));
    try {
      return await fs.readFile("/notes/hello.txt", { at: 0, length: 4096 });
    } finally {
      await fs[Symbol.asyncDispose]();
    }
  }
  ```

  Links, duplicate paths, traversal and file/directory collisions reject before payload reads. Only requested TAR
  payload extents are fetched; header checksums never verify payload content. Closing a view leaves its source borrowed
  and usable.

  See [the complete usage and limits guide](docs/tar.md).
- [396914c6](https://github.com/okikio/opfs/commit/396914c695352703a6a8e7b6cfd50f63a59fa44a) ### Verify registry content
  before composing an archive source

  The optional oci subpath reads manifests, blobs and tag pages from an explicit registry/repository. Exact manifest
  bytes are SHA256-verified before parsing. A blob becomes an immutable byte source only after a bounded full download
  and hash check; partial streamed ranges remain explicitly server-trusted.

  ```ts
  import { OciClient } from "@okikio/opfs/oci";

  const registry = new OciClient({
    registry: "https://registry.example/",
    repository: "team/artifact",
    headers: () => ({ authorization: "Bearer replace-with-your-registry-token" }),
  });
  const manifest = await registry.getManifest("release");
  console.log(manifest.digest); // SHA-256 of this response's exact bytes; release can move later.
  if (manifest.kind !== "manifest" || manifest.layers?.[0] === undefined) {
    throw new Error("Select a manifest with an appropriate blob descriptor first.");
  }
  const descriptor = manifest.layers[0];
  const source = await registry.openBlobSource(descriptor.digest, {
    size: descriptor.size,
    maxBytes: 16 * 1024 * 1024,
  });
  console.log(source.stability); // immutable: the complete blob has already been fetched and verified.
  console.log(await source.read(0, Math.min(source.size, 64)));
  ```

  Registry credentials are caller-owned and are never forwarded through blob redirects. Optional exact-origin redirect
  allowlists admit credential-free followups. No Docker credential discovery, token challenge negotiation, image
  filesystem extraction, signature verification, pushes or referrers API is claimed. A pinned real Distribution registry
  verifies the pull profile, while authored fixtures test corrupt receipts and credential isolation. Native WebCrypto
  hashes whole bounded materialized values; it does not supply streaming digest verification.

  See [the complete ownership and protocol guide](docs/oci.md).
- [e1d2aa68](https://github.com/okikio/opfs/commit/e1d2aa68f1408e4193413156eafa9e2830eeb1c3) Preview MIME bodies and
  attachments with explicit encoding examination

  MIME multipart indexing scans bounded wire bytes; decoded previews return buffered bytes and never render HTML,
  authenticate senders or decrypt opaque bodies. Complete reads examine the entire transfer encoding, while prefixes
  report whether a suffix remains unexamined.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openMime } from "@okikio/opfs/archive/mime";

  async function previewAttachment(eml: Blob): Promise<Uint8Array | undefined> {
    const mail = await openMime(createBlobSource(eml));
    const attachment = mail.entries.find((part) => part.filenameStatus === "decoded");
    if (!attachment) return undefined;
    const result = await mail.prefix(attachment.id, 1024);
    console.log(attachment.filename, result.complete, result.work);
    return result.bytes;
  }
  ```

  See [the capability guide](../docs/mime.md) for finite budgets, source ownership, exact unsupported profiles and
  independent fixture evidence.
- [d8a22255](https://github.com/okikio/opfs/commit/d8a2225529b33cb423b5cd836deb5fa988d39271) ### Authenticate covering
  segments before returning encrypted previews

  The optional `crypto/tink` subpath implements one raw AES-GCM-HKDF SHA256 streaming payload profile through injected
  WebCrypto. Opening authenticates the final segment before trusting plaintext length; selected reads authenticate all
  covering segments before returning bytes. Explicit whole-envelope verification has its own admission budget.

  The application owns keys, associated data, exact profile parameters and ciphertext identity. This profile composes
  with archive byte sources but does not add password ZIP support, encrypted-write restart or a security-audit claim.
  See the encryption guide and independently produced Tink fixtures for the supported boundaries and interoperability
  evidence.
- [14208e8e](https://github.com/okikio/opfs/commit/14208e8efb116413bbf15898150a57608199981d) ### Use injected Cloudflare
  R2 and Workers KV storage

  Optional `r2`, `driver/r2`, `adapter/r2`, `driver/cloudflare-kv` and `adapter/cloudflare-kv` subpaths compose
  caller-owned Worker bindings without discovering global services or importing a provider SDK. R2 preserves its HTTP
  ETag conditions, exact ranges and upload version as separate facts. KV uses a reserved binary-value layout and bounded
  whole-value reads; its metadata, listing and absence remain eventually consistent. Neither binding profile adds
  multipart upload.

  See [complete binding examples and limits](docs/bindings.md). Focused tests exercise the documented structural binding
  contract, not a deployed Cloudflare account. Unknown native mutation outcomes require caller reconciliation.

  ```ts
  import { createR2Client } from "@okikio/opfs/r2";
  import type { R2BindingType } from "@okikio/opfs/r2";

  export async function save(bucket: R2BindingType): Promise<number> {
    const client = createR2Client(bucket, { maxUploadBytes: 1024 });
    const receipt = await client.put("hello.txt", new TextEncoder().encode("hello"));
    return receipt.size;
  }
  ```
- [00e8596e](https://github.com/okikio/opfs/commit/00e8596eda10dc8950abb5326304ac019edd1df5) ### Preview CPIO members
  without extracting the archive

  Optional archive/cpio and view/cpio subpaths index SVR4 newc/CRC records, resolve archived regular-file hard links,
  and read selected payload extents.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openCpio } from "@okikio/opfs/archive/cpio";

  export async function preview(archiveBytes: ArrayBuffer): Promise<void> {
    const archive = await openCpio(createBlobSource(new Blob([archiveBytes])), {
      maxSourceBytes: 4 * 1024 * 1024,
      maxRequests: 4096,
      maxDecodedBytes: 4 * 1024 * 1024,
      maxEntries: 10000,
      maxNameBytes: 65536,
      maxMetadataBytes: 1024 * 1024,
    });
    const entry = archive.entries.find((entry) => entry.name === "report.txt");
    if (entry?.kind === "file") {
      const preview = await archive.read(entry.id, {
        length: Math.min(4096, entry.size),
        maxSourceBytes: 16 * 1024 * 1024,
        maxDecodedBytes: 16 * 1024 * 1024,
        maxOutputBytes: 4096,
      });
      console.log(preview.bytes, preview.integrity, preview.dataEntryId, preview.work);
    }
  }
  ```

  CRC prefixes verify the entire physical data-owner payload by default; this additive checksum is not authentication.
  newc has no payload checksum. Genuine GNU/BSD producer fixtures verify the supported profile; concatenated archives,
  compressed input and host extraction remain unsupported.

  See [the complete usage and limits guide](docs/cpio.md).
- [30aa381a](https://github.com/okikio/opfs/commit/30aa381a41a91bb20ae5d2c18ad085c63e13676e) ### Store small files
  through a caller-owned D1 binding

  Optional driver/d1 and adapter/d1 subpaths use a versioned row layout, atomic single-row replacement and bounded
  indexed metadata-only directory pages.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createD1Adapter } from "@okikio/opfs/adapter/d1";
  import type { D1BindingType } from "@okikio/opfs/driver/d1";

  export async function note(database: D1BindingType): Promise<Uint8Array> {
    const adapter = await createD1Adapter(database, {
      table: "application_files_v1",
      maxFileBytes: 256 * 1024,
      pageSize: 32,
      maxListEntries: 10_000,
    });
    const fs = createFileSystem(adapter, { coordination: "local" });
    try {
      await fs.writeFile("/notes/a.txt", "hello", { parents: true });
      return await fs.readFile("/notes/a.txt");
    } finally {
      await fs[Symbol.asyncDispose]();
    }
  }
  ```

  The implementation admits at most 1 MiB decoded files and whole-value reads; it supplies no compare-and-swap or
  multi-page snapshot. Native SQLite plus authored D1 envelopes verify SQL and uncertain acknowledgements, not deployed
  Cloudflare behavior. The application owns table migration and binding lifetime.

  See [the complete usage and limits guide](docs/d1.md).
- [9966e887](https://github.com/okikio/opfs/commit/9966e887bd13fc749e3d09d17d131ea0e649a90e) ### Inspect cabinet
  directories and read uncompressed members

  The optional archive/cab subpath indexes standalone CAB v1.3 metadata and reads exact NONE folder ranges. A verified
  preview can read complete covering blocks shared with neighboring files.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openCab } from "@okikio/opfs/archive/cab";

  export async function preview(archiveBytes: ArrayBuffer): Promise<void> {
    const archive = await openCab(createBlobSource(new Blob([archiveBytes])), {
      maxSourceBytes: 4 * 1024 * 1024,
      maxRequests: 4096,
      maxDecodedBytes: 4 * 1024 * 1024,
      maxFolders: 256,
      maxEntries: 10000,
      maxBlocks: 10000,
      maxNameBytes: 256,
      maxMetadataBytes: 1024 * 1024,
    });
    const entry = archive.entries.find((entry) => entry.name === "report.txt");
    if (!entry || !archive.folders[entry.folderId]?.readable) return;
    const result = await archive.read(entry.id, {
      length: Math.min(4096, entry.size),
      maxSourceBytes: 65536,
      maxDecodedBytes: 65536,
      maxOutputBytes: 4096,
    });
    console.log(result.bytes, result.integrity, result.blocks, result.work);
  }
  ```

  MSZIP/LZX/Quantum payload decoding, cabinet sets and nonzero CFDATA reserved-area payloads remain unsupported.
  Independent gcab/cabextract fixtures and accepted mathematical vectors verify the narrow profile; reserved-byte
  diagnostics explain its explicit refusal.

  See [the complete profile and limits guide](docs/cab.md).

## 0.1.0-beta — 2026-12-16

This beta packages the current OPFS library for testing on npm and JSR. The Node, Bun, Deno, and browser adapters share
the same filesystem contract. Use the `beta` npm tag or request the exact JSR version to try it.

## 0.2.0 — 2026-12-16

### Minor changes

- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) S3-compatible listing can
  now select its explicit encoding dialect with `listEncoding: "form"`. The default remains `percent`, which preserves
  literal plus characters under Amazon S3's encoding contract.

  The pinned SeaweedFS4.41 emulator encodes a space as `+` while declaring `EncodingType=url`. Previously a file named
  `a b` appeared as `a+b` during listing. Recursive cleanup then attempted the wrong file and correctly refused to
  remove the still-populated directory. Select the provider's dialect once; the client, driver, adapter and filesystem
  share it:

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";
  import { createS3DriverFromClient } from "@okikio/opfs/driver/s3";
  import { createObjectAdapter } from "@okikio/opfs/adapter/object";
  import { createFileSystem } from "@okikio/opfs";

  const client = createS3Client({
    endpoint: "https://storage.example",
    bucket: "reports",
    region: "us-east-1",
    credentials: { accessKeyId: "your-key", secretAccessKey: "your-secret" },
    listEncoding: "form",
  });
  await using fs = createFileSystem(createObjectAdapter(createS3DriverFromClient(client), { prefix: "app" }));
  await fs.writeFile("/a b", "space");
  await fs.writeFile("/a+b", "plus");
  console.log((await Array.fromAsync(fs.readDir("/"))).map((entry) => entry.name));
  // a b and a+b remain distinct; list ordering belongs to the provider.
  await fs.emptyDir();
  ```

  Only declared URL-encoded keys and prefixes use this policy. Raw fields and continuation tokens remain exact; literal
  `%2B` text is not heuristically decoded. `client.listEncoding` exposes the immutable choice without network I/O.
  Physical objects are not renamed or migrated, and any previously created plus aliases require deliberate repair. The
  emulator regression exercises distinct space, plus, percent and nested names, pagination, byte reads and complete
  recursive cleanup. This does not claim that every compatible service uses the same encoding or that emulator proof
  establishes live Amazon S3 behavior.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Object uploads and copies
  now return their own publication receipts. Previously a successful request was followed by `HEAD`; a concurrent writer
  could replace the object before that read and make the receipt describe another operation. `size` now comes from
  observed input or the pinned source, while ETag, version, and request identity come from the publication response. Use
  `head()` separately to read current state.

  ```ts
  import { AzureCommitError, createAzureClient } from "@okikio/opfs/azure";

  const blobs = createAzureClient({
    endpoint: "https://example.blob.core.windows.net",
    container: "reports",
    credential: { kind: "sas", token: "APPLICATION_SCOPED_SAS" },
  });

  try {
    const receipt = await blobs.put("today.txt", new TextEncoder().encode("ready\n"), {
      mediaType: "text/plain",
      ifNoneMatch: "*",
    });
    console.log(receipt.size, receipt.etag, receipt.requestId);
  } catch (error) {
    if (!(error instanceof AzureCommitError)) throw error;
    console.log(error.effect, await blobs.head(error.key));
  }
  ```

  Publication receives one transport attempt. A lost acknowledgement can follow a committed write, so the client raises
  `AzureCommitError` or `S3CommitError` with `effect: "unknown"` and the original cause. It neither blindly replays the
  publication nor aborts an uncertain S3 multipart completion. A later HEAD helps reconciliation but cannot prove which
  writer published it. Ordinary validation and authorization failures keep their original errors. S3 multipart/copy
  success requires a complete correctly shaped XML acknowledgement; `completeUpload()` returns its own `S3CommitType`
  identity instead of `void`.

  Azure block uploads and ranged copies now use a private 128-bit random attempt token plus a two-byte part number. Part
  retries retain the same identity. Concurrent attempts can fail when Azure discards a peer's staged blocks, but a
  successful commit cannot silently splice the peer's bytes. Source conditions are checked at HEAD and all copied ranges
  are pinned to the resulting ETag. An intervening source replacement fails rather than producing a mixed revision.

  **Azure migration:** the new decoded block-ID length is 18 bytes; the old length was 10. Stop old writers and finish
  or drain their staged uploads before upgrading against the same blob names. Azure requires equal lengths while old
  uncommitted blocks remain. Use a fresh object namespace when draining is impractical. The client never deletes a
  visible blob to clear staged work. This explicit compatibility boundary is why the change carries a minor bump.

  Empty streams must satisfy their declared size before any publication. Provider lists preserve exact whitespace,
  decode only the service's declared name encoding, and leave continuation tokens opaque. Fetch-normalized `.`/`..`
  object-key segments reject before dispatch. Physical preflight now distinguishes single-request bytes, multipart
  streams, Azure REST version limits, and disabled block upload. The focused runtime suite covers these behaviors with
  controlled overlap and response-loss models; these cases do not establish full live-cloud conformance or a performance
  claim.

  ### Keep applied properties stable while an operation runs

  A publication owns its options before asynchronous source or credential work starts. Nested metadata and source Date
  conditions are copied; the signal stays borrowed so cancellation remains live. Request headers and returned receipts
  use the same Fetch-normalized properties, including configured metadata defaults. For example,
  `{ metadata: { OWNER: " before " } }` sends and acknowledges `owner: "before"`. Mutating the options object while
  awaiting `put()` cannot change the receipt into a description of properties that were never published.

  S3 success XML must contain exactly one direct, nonempty scalar `ETag` in its expected result element. Nested and
  contradictory fields produce an unknown outcome rather than fabricating an acknowledged revision. The pure admission
  route and direct `copy()` also reject configured `copy: false` before source I/O.

  A server/proxy HTTP 5xx response to publication also has an unknown outcome: a gateway can fail after the upstream
  commit. The original structured provider error remains the cause, including status and request identity. Ordinary
  provider rejection responses retain their provider error. Reconciliation precedes any application retry.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Object-storage filesystems
  continue to validate the destination at the facade and again at the adapter before publication. This is the default
  for applications that need the existing validation path when saving binary state or exported reports. No consumer
  needs to enable a performance route to keep that behavior.

  An explicit `{ optimizations: { writeAdmission: true } }` option delegates destination admission to an adapter
  declaring `capabilities.validatesReplacement`. Delegation applies only to already materialized ArrayBuffer and view
  inputs. The adapter still reads fresh metadata, rejects file/directory collisions, and sends the current ETag
  precondition. This is validation at the adapter, not disabled validation.

  For an existing root-level file on S3 or Azure Blob, the two request paths are:

  ```text
  default: facade HEAD + marker HEAD + LIST -> adapter HEAD + marker HEAD + LIST -> PUT
  opt-in:                                     adapter HEAD + marker HEAD + LIST -> PUT
  ```

  Nothing is cached between writes. Parent checks, locks, cancellation, acknowledgement, and resource ownership keep
  their existing contracts. The opt-in route removes three requests from this warm binary replacement workflow; it does
  not establish a universal latency percentage or a live-cloud throughput claim. Keep the default when you require both
  validation stages.

  This complete Deno example uses an existing S3 bucket. Supply your endpoint, bucket, region, and credentials through
  the named environment variables before running it with environment and network permissions:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createS3Client } from "@okikio/opfs/s3";
  import { createS3DriverFromClient } from "@okikio/opfs/driver/s3";
  import { createObjectAdapter } from "@okikio/opfs/adapter/object";

  function required(name: string): string {
    const value = Deno.env.get(name);
    if (!value) throw new Error(`Set ${name} before running this example.`);
    return value;
  }

  const client = createS3Client({
    endpoint: required("S3_ENDPOINT"),
    bucket: required("S3_BUCKET"),
    region: required("AWS_REGION"),
    credentials: {
      accessKeyId: required("AWS_ACCESS_KEY_ID"),
      secretAccessKey: required("AWS_SECRET_ACCESS_KEY"),
    },
  });
  await using fs = createFileSystem(createObjectAdapter(createS3DriverFromClient(client)));
  const bytes = new TextEncoder().encode("new report");
  await fs.writeFile("/report.bin", bytes);
  console.log(new TextDecoder().decode(await fs.readFile("/report.bin")));
  console.log(fs.inspect().adapter.native.validatesReplacement); // true
  console.log(fs.inspect().optimizations.writeAdmission); // false
  ```

  Set `{ optimizations: { writeAdmission: true } }` in `createFileSystem()` only when explicitly choosing adapter-owned
  validation for binary replacements. Leaving the option absent, or setting it to false, keeps both validation stages.
  Custom adapters must explicitly declare the replacement-validation guarantee; omitting it keeps facade validation.
  Strings, Blobs, streams, append, and update retain facade validation. In particular, an invalid destination is
  rejected before the facade encodes a string, reads a Blob, or acquires an iterable producer. The provider benchmark
  includes both admission routes, independent request-count controls, complete byte checks, and the official SDK
  comparisons.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) File copy now publishes from
  an exclusively owned sibling on native hosts, preserving an existing destination if copying fails. Move validates the
  source before any overwrite removal. Existing tree/kind replacement defaults to rejection; choose `preserve: false`
  explicitly for best-effort recursion. `exclusive: true` requests admitted atomic no-replace; host copy supports it,
  while portable host rename rejects before mutation. Inspection and pure plans expose the scoped publication facts.
  Host acknowledgement does not promise crash-durable publication.

  ```ts
  await fs.copy("/draft.bin", "/published.bin", { overwrite: true });
  console.log(fs.inspect().adapter.publication);
  console.log(fs.plan({ operation: "move", path: "/draft.bin", destination: "/new.bin", exclusive: true }));
  ```

  Positional resources serialize complete native operations, cap pending buffers/operations, and reserve a winning
  close/abort slot. The default is 64 MiB/64 per resource; awaiting each write requires no new controls. Preserve caller
  buffers until settlement. Synchronous reads clamp EOF cursors, and handle seek/truncate obey their WritableStream
  terminal state. Host removal unlinks links without traversing their target, rejects stable alias ancestors and
  includes foreign entries in structural enumeration. Web Storage deletion snapshots keys before yielding.

  Deno KV v3 replaces generation-age deletion with durable writer state, immutable-part CAS/accounting, atomic
  publication and retirement, renewable read pins and versioned collector claims. Applied-but-unacknowledged pin
  operations reconcile the same token and decrement only present records. Reader suspension beyond its lease rejects;
  age never alone permits collection. `adapter.driver.collect()` returns bounded progress/cursor, `maintenance` is pure
  and `probe()` reads live retention. Optional aggregate partition admission prevents unlimited retained bodies when
  maintenance stalls.

  ```ts
  const adapter = createDenoKvAdapter(db, { prefix: "new-reports" });
  const fs = createFileSystem(adapter);
  await fs.writeFile("/result.bin", bytes);
  console.log(await adapter.driver.probe());
  const pass = await adapter.driver.collect();
  if (pass.cursor !== undefined) await adapter.driver.collect({ cursor: pass.cursor });
  ```

  Stop legacy writers and export/import their visible files to a fresh v3 prefix before switching consumers. There is no
  automatic destructive layout migration. Read-only logical access still needs private pin writes. Repeated maintenance
  and application quota remain necessary unless aggregate limits are configured.

  Reverse KV bridges now default to marked `/.opfs-kv` ownership, reject `/`, preserve exact JS-string keys (including
  empty segments and lone UTF-16 units), and clear only owned value leaves. Unstorage performs its own documented
  normalization first. Legacy namespaces require explicit export/import. Object adapters reject simultaneous file/prefix
  identities; pure plans translate physical prefixes and actual native/fallback sources before admission.

  [Storage ownership and publication](../docs/storage.md) teaches the full contracts, migration, resource costs and
  residual runtime/provider boundaries. Focused fault tests and real local runtime tests establish the listed cases; no
  numeric performance improvement or universal cloud guarantee is claimed.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Host storage now accepts an
  explicit deployment profile. Ordinary roots retain the existing API and owned sibling copy staging. A native runtime
  exposing `copyFile`, `link`, and `rename` does not establish that every mounted filesystem supports those primitives:
  real Mountpoint and BlobFuse runs rejected different parts of staged copying.

  Select the actual known mount mode once at the composition root:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createNodeAdapter } from "@okikio/opfs/adapter/node";

  const fs = createFileSystem(createNodeAdapter({ root: "/mnt/s3/app", profile: "mountpoint-s3" }));
  try {
    await fs.writeFile("/draft", "new result");
    console.log(fs.plan({ operation: "copy", path: "/draft", destination: "/result" }).supported); // false
    // Explicit best-effort copying uses read/write and may expose a partial destination on failure.
    await fs.copy("/draft", "/result", { preserve: false });
  } finally {
    await fs.close();
  }
  ```

  Node, Deno, and Bun share the same option. The mountpoint-s3 preset targets general-purpose S3 with the documented
  writable/delete flags; blobfuse-block targets block-blob mode. Both reject default strong publication before metadata,
  parents, staging, directory traversal, locks, or source acquisition. Turning off native copy/move cannot bypass the
  requirement. No EPERM inference or automatic weaker retry is added. Atomic exclusive no-replace remains a separate
  requirement and rejects a direct writer.

  Complete caller declarations, including read-only policy, are available through `@okikio/opfs/driver/host`. Profiles
  are validated, copied, frozen, and inspectable. Read-only policy reaches indirect parents and KV/unstorage namespace
  mutations before I/O. Mutable resources in the two mount presets remain conservatively unadmitted until their complete
  workflow is independently established. This is a deployment contract, not live discovery or a crash durability
  promise. [Host roots](../docs/host.md) teaches ordinary and advanced examples, supported modes, ownership, publication
  alternatives, and limits. Existing application publication queues remain application-owned.

### Patch changes

- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Directory admission now
  follows object-store continuation pages instead of treating one empty page as absence. This credential-free protocol
  model demonstrates the public composition and a later-page descendant:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createObjectAdapter } from "@okikio/opfs/adapter/object";
  import { defineObjectDriver } from "@okikio/opfs/driver/object";
  import type { ObjectBackendType } from "@okikio/opfs/driver/object";

  const backend: ObjectBackendType = {
    name: "paged-demo",
    capabilities: { rangeRead: false, streamRead: false, streamWrite: false, copy: false, conditionalWrite: false },
    async head() {
      return null;
    },
    async get() {
      return new Blob().stream();
    },
    async put() {
      throw new Error("This read-only model has no publication operation.");
    },
    async delete() {
      throw new Error("This read-only model has no deletion operation.");
    },
    async list({ prefix, cursor }) {
      if (prefix !== "reports/") return { objects: [], prefixes: [] };
      if (cursor === undefined) return { objects: [], prefixes: [], cursor: "next" };
      return { objects: [{ key: "reports/result", size: 1 }], prefixes: [] };
    },
  };
  const fs = createFileSystem(createObjectAdapter(defineObjectDriver(backend, { name: backend.name }), {
    maxListPages: 100,
  }));
  try {
    console.log((await fs.stat("/reports")).kind); // directory
    console.log(fs.inspect().optimizations.writeAdmission); // false
  } finally {
    await fs.close();
  }
  ```

  S3 and Azure adapter option aliases expose the same `maxListPages` policy. The default is 10,000 pages per scan, an
  application bound rather than a service limit. Exhausted policy, repeated cursors, foreign-prefix responses, and
  provider errors reject explicitly. Empty-directory deletion checks all needed pages; lazy consumer return stops more
  requests. Facade and adapter destination validation remain enabled by default. Explicit binary write-admission
  delegation still retains adapter validation. Conditional providers now use fresh exact-object preconditions for bytes,
  streams, and absent creation; native copy carries the source ETag observed by admission. These are exact-object
  fences, not atomic ownership of the whole prefix hierarchy. Nonconditional providers retain their weaker contract.

  The same review prevents diagnostics from changing live routes, retains construction-time read-only policy, rejects
  record/bridge mutation before indirect storage work, excludes malformed or foreign namespace aliases, and protects a
  Deno KV reader whose pin renews after the collector's expired listing snapshot. Pin deletion uses its current version
  and deadline together, retaining exact accounting. [Adapter contracts](../docs/adapters.md) and
  [storage ownership](../docs/storage.md) describe the boundaries and scan costs.

  Direct host-driver signals now remain active after a read stream opens and between awaited append/update setup,
  partial writes, and final truncation. Aborting releases the native source or acquired file before subsequent work is
  admitted. Bun retains its ordinary fast path and uses the Node-compatible cancellation lane for signal-aware complete
  reads and replacements. Already dispatched host work can still complete; these controls do not promise rollback.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Request normalization also
  preserves the event that owns the failure. A concrete quota or permission rejection keeps that category when caller
  cancellation is observed beside it, including equal-valued observations. An owned preparation abort winner keeps
  `aborted` when its terminal observer fails; the complete aggregate stays in `cause`. Borrowed aggregate shapes cannot
  grant that cancellation category.

  ### Keep storage failures and resource retirement failures inspectable

  A rejected operation can have two distinct failures: the write or copy fails, then retiring its input or private stage
  also fails. The caller now receives both events. Filesystem normalization keeps the primary category, such as
  `aborted` or `not-supported`, and retains the complete owned aggregate as its cause.

  ```ts
  import { createFileSystem, FileSystemError } from "@okikio/opfs";
  import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

  const fs = createFileSystem(createMemoryAdapter(), { maxBufferedWriteBytes: 2 });
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Uint8Array.of(1, 2, 3));
    },
    cancel() {
      throw new Error("The application producer failed to retire.");
    },
  }, { highWaterMark: 0 });
  try {
    await fs.writeFile("/video", source);
  } catch (error) {
    if (error instanceof FileSystemError) {
      console.log(error.code, error.operation, error.path);
      if (error.cause instanceof AggregateError) {
        for (const failure of error.cause.errors) console.error(failure);
      }
    }
  } finally {
    await fs.close();
  }
  ```

  This value-store example exceeds the configured byte limit and also fails producer cancellation. The primary category
  remains `too-large`; its cause exposes both events. A source that retires successfully leaves only the primary
  failure.

  The category comes from the actual primary event recorded by this library's release owner. An arbitrary aggregate's
  first error or `cause` does not grant that authority. Separate events remain separate even when both reject with the
  same Error object, `null`, or `undefined`. An explicitly supplied undefined cause also remains an own property;
  omitting the constructor argument leaves the cause absent.

  Cause presence follows the native Error contract in both compiled JavaScript and runtimes that strip TypeScript. The
  declaration adds no runtime field. A supplied cause uses Error options, including `undefined`, so the property is
  non-enumerable instead of appearing in ordinary object keys. This matters when diagnostics distinguish an omitted
  cause from an explicitly observed undefined rejection.

  Record write admission now waits for input cancellation even when the configured mode or policy rejects the write.
  Native facade writes join their exact byte owner after failed driver acquisition. Byte metrics use the same owned
  stream lifetime instead of a detached transform pipeline. None of these paths can report retirement complete while
  their physical cancellation is still pending.

  The streaming copy fallback has the same rule. After acquiring a readable source, failure to acquire the destination
  writer retires that source and waits for cancellation. A simultaneous caller abort and a producer cancellation failure
  remain independently inspectable beside the destination failure.

  Recursive copy and directory clearing join every admitted sibling before releasing their tree lock. A traversal can
  reject with `undefined` or `null`; either value is a real failure, rather than evidence of success. Independent
  siblings that reject with the same value remain two events. Delivery of one recorded child failure through the bounded
  queue's race does not invent a third event. These operations are still partial mutations, so a caller must inspect the
  tree before retrying after failure.

  Repeated facade `close()` and asynchronous disposal calls now join the same adapter disposal outcome. A second close
  cannot succeed while the first physical disposal is pending or after it failed. Closing stops new facade admission;
  callers retain ownership of returned streams and file resources. Settle their work before closing a facade configured
  with `disposeAdapter: true`.

  Byte admission also distinguishes a genuinely empty view from a detached or resized out-of-bounds view. Both invalid
  views can report zero `byteLength`, which previously let a host stream writer skip them as empty input. The shared
  check uses intrinsic typed-array validation before native mutation; it reads no payload and makes no copy. The
  [ECMAScript typed-array contract](https://tc39.es/ecma262/multipage/indexed-collections.html#sec-%typedarray%.prototype.at)
  defines that backing-store validation. A caller still owns later mutations of borrowed buffers. Host replacement can
  truncate before consuming input, so rejecting an invalid view does not promise rollback of the old file.

  Preserving copy also distinguishes an owned stage from its old pathname:

  ```text
  reserve private stage → copy bytes → move stage to destination
         │                    │                    │
         └── failure ─────────┘          successful move consumes the stage
         retire owned stage                         leave old name alone
         keep cleanup faults              a new entry there has a different owner
  ```

  When publication fails, cleanup removes the retained stage and reports independent removal faults alongside the copy
  failure. When a move succeeds, the stage has been consumed. A later entry at its old name belongs to someone else and
  must not be removed by this operation. These rules preserve existing destination bytes on the declared preserving
  route; they do not add transactions across unrelated adapters or protection against every external filesystem race.

  Behavior controls hold rejected-input cancellation open, retain null and undefined cleanup reasons, inspect primary
  categories and all causes, and recreate an entry at a consumed stage name. They also require the original destination
  bytes to survive failed publication, hold destination-rejection cancellation and disposal open, and retain independent
  concurrent and traversal failures. Passing these controls establishes those scenarios; final runtime, browser and
  provider gates exercise the complete composed routes.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Join IndexedDB
  transactions before publishing their result

  An IndexedDB request can succeed before its transaction commits. The driver now installs terminal observation before
  object-store and request effects, and waits for the actual transaction `complete` or `abort` event. This applies to
  `get`, `set`, `delete`, direct-child listing, and the transaction-backed file write. Reads and listings release their
  transaction observation before returning stored values to the caller.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { openIndexedDbAdapter } from "@okikio/opfs/adapter/indexeddb";

  const adapter = await openIndexedDbAdapter({ name: "project-files" });
  await using fs = createFileSystem(adapter);
  await fs.writeFile("/notes.txt", "Remember the transaction boundary.");
  console.log(await fs.readTextFile("/notes.txt"));
  // Remember the transaction boundary.
  // Disposing fs releases the database handle opened by openIndexedDbAdapter.
  ```

  The native transaction still supplies atomic replacement and same-store serialization for the driver's
  read-modify-write file operations. These changes add lifecycle accounting; they do not turn several independent facade
  calls into one transaction. They also do not promise strict disk flushing in every browser. `complete` acknowledges
  commit under the browser's selected durability policy. See the
  [IndexedDB transaction lifecycle](https://w3c.github.io/IndexedDB/#transaction-lifecycle) and
  [durability options](https://w3c.github.io/IndexedDB/#enumdef-idbtransactiondurability), currently specified in the
  IndexedDB 3.0 Editor's Draft.

  A bubbling request `error` event is not sufficient to declare that the transaction aborted: the application can cancel
  that event and let the transaction commit. The exported `committed(transaction)` helper now waits for actual
  `complete` or `abort` and preserves caller-installed event attributes. `result(request)` acknowledges the request and
  also releases its event observation; it does not acknowledge commit on its own.

  ```ts
  import { committed, result } from "@okikio/opfs/driver/indexeddb";

  const opened = indexedDB.open("native-records", 1);
  opened.onupgradeneeded = () => opened.result.createObjectStore("entries");
  const db = await result(opened);
  try {
    const transaction = db.transaction("entries", "readwrite");
    const done = committed(transaction); // Install terminal observation before mutation.
    await Promise.all([result(transaction.objectStore("entries").put("hello", "greeting")), done]);
    // A successful request has now been followed by actual commit.
  } finally {
    db.close();
  }
  ```

  `result(request)` also accepts a native request whose event already finished. It installs observation, reads the
  declared `readyState` once, and admits the final `error` and, on success, `result` fields. That completed-state
  receipt belongs to this acquired request; replay of its terminal event acknowledges the receipt without reading the
  fields again or adding the same failure twice. A field getter that throws is an admission fault, not proof that the
  native request failed. A transaction or internally opened database owner still joins its actual later terminal
  observation and retains separately observed faults. The standalone helper acknowledges only the acquired request's
  observable result, including a declared shadowed error field; it does not prove commit or own interruption of a
  caller's request. `committed(transaction)` must be installed before terminal dispatch because native transactions have
  no equivalent completed-state replay field.

  ### Keep the original failure when retirement also fails

  Native APIs can be wrapped by application instrumentation. A wrapper can install a listener and then throw, or throw
  while removing it. The driver reserves removal before each setup effect and attempts every reserved removal once. If
  listener installation is refused, it also tries the declared `on*` event channel, preserves its prior handler and
  receiver, and restores the original handler and own descriptor during retirement. The same native `Event` delivered
  through both channels is one receipt; equal error values from different effects are separate observations.

  A setup or operation failure triggers an attempted transaction abort. The abort event with null native transaction
  error acknowledges that rollback; it is not an invented second failure. A separately observed request or transaction
  error, abort-method refusal, handler fault, or removal failure is retained. One failure rejects with that original
  value; several reject with an `AggregateError` in observation order, including actual null and undefined values. Its
  primary remains available to filesystem error normalization.

  An abort method that refuses before its native effect can leave a transaction or upgrade free to commit; connection
  closure is not rollback of an already committed schema. A removal failure after successful commit does not mean that
  the write was rolled back. Check the operation's actual storage outcome before retrying a write that failed during
  retirement. Caller cancellation is checked at admission and recorded before abort is attempted; a reentrant options
  getter cannot publish a new write after that cancellation was claimed.

  The fallback also observes explicit PromiseLike work returned by its saved handler. It joins that work after physical
  terminal observation, listener removal and unpublished connection closure. This is package retirement ownership, not a
  claim that native event dispatch awaits async handlers. A handler that never settles can hold this cooperative join;
  it must not await the very operation whose retirement is waiting for it. Plain return values remain inert, and the
  original value still reaches native event dispatch, including false for cancellation. Callback rejection and a
  separate then getter or invocation failure remain separate observations. The ownership boundary is the saved handler's
  returned PromiseLike settlement and the direct then invocation. The invocation's own return value is outside that
  settlement protocol and is not recursively followed. The first requested settlement adopts its resolved value:
  `resolve(heldPromise)` keeps the join pending until that promise settles. A later resolve or reject cannot replace
  that choice, while an actual synchronous then invocation throw is retained separately. The native fallback controls
  hold a nested promise, verify that listener retirement and unpublished connection closure already occurred, and then
  release or reject the nested promise before the operation settles.

  An internally opened database remains unpublished until schema upgrade, open completion, observation retirement and
  driver construction succeed. An upgrade failure attempts abort of the acquired upgrade transaction; a construction
  failure closes the unpublished database handle. Each package-owned abort or close is attempted once, including when a
  borrowed method performs its effect and then throws. A late open success following refused observation closes the
  exposed handle rather than publishing a driver.

  There is an operational limit when both declared observation channels refuse setup. The driver can attempt transaction
  abort and retain best-effort hooks, but an open request has no cancellation API before its upgrade transaction is
  acquired. An immediately rejected open Promise cannot certify the physical retirement of an unobservable pending
  request or deliver a later cleanup failure through that same Promise. A borrowed capability that never exposes its
  terminal outcome has no invented timeout or alternate native bypass. Injected databases remain caller-owned unless
  `disposeDatabase` transfers ownership.

  The maintained browser controls use actual IndexedDB databases, requests, transactions and AbortController signals.
  They check original stored values after rollback, committed replacements, terminal event receipts, preserved handlers,
  all removal attempts, raw equal-valued failures and unpublished connection closure. Source formatting and lint are
  separate from those runtime controls; this note makes no timing, throughput or cross-browser pass claim.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Classify file creation
  against the entry observed under its lock

  `getFileHandle(path, { create: true })` now rejects with `type-mismatch` when its locked recheck finds a directory.
  Previously, a directory that appeared after the first missing-entry check could receive a file-shaped handle. The
  second check already avoided overwriting an existing file; it now also refuses the wrong entry kind.

  ```text
  initial stat: missing → acquire file lock → locked stat
                                           ├─ missing: create an empty file
                                           ├─ file: return a handle without truncating it
                                           └─ directory: reject type-mismatch and release the lock
  ```

  For example, an application that imports a directory while another task requests a file handle can classify the
  refusal using the public error fields:

  ```ts
  import { createFileSystem, FileSystemError } from "@okikio/opfs";
  import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

  await using fs = createFileSystem(createMemoryAdapter(), { disposeAdapter: true });
  await fs.ensureDir("/imports");
  try {
    await fs.getFileHandle("/imports", { create: true });
  } catch (error) {
    if (!(error instanceof FileSystemError) || error.code !== "type-mismatch") throw error;
    console.log(error.operation, error.path); // get-file /imports
  }
  ```

  The lock coordinates participating facade operations. This check does not make external host writers atomic, and a
  returned handle is not a permanent reservation of its entry kind. A creation refusal releases its lock so the
  application can correct the path and retry. An existing file remains intact when the recheck finds it.

  `readDir()` also reports `operation: "read-dir"` when its physical-entry guard refuses a link or foreign entry. It
  previously reported `empty-dir`, which could send diagnostic or recovery code down the wrong route. The guard still
  refuses traversal before metadata lookup or child enumeration. Callers should classify the stable code, operation and
  path instead of matching the human-readable message.

  Held native-storage controls cover both kinds appearing after absence, unchanged existing bytes, zero writes on
  refusal, and successful retry after lock release. Separate listing controls cover link and foreign refusal plus an
  ordinary-directory positive control. These changes add one local kind comparison; no performance measurement or
  broader external-writer guarantee is claimed.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Browser fixture startup now
  has an explicit owner before storage assertions begin. Run the same public task:

  ```sh
  mise run test:browser tests/browser/iframe.spec.ts tests/browser/readiness.spec.ts --retries=0
  ```

  A retained Chromium cross-origin trace showed navigation complete while the child fixture's module graph was still
  loading. The default 30-second test deadline expired; API readiness and the exact embedding assertions completed only
  during teardown. The trace does not distinguish cold dependency transforms from browser scheduling or animation-frame
  polling. It establishes that the old harness charged unrelated acquisition to the functional body.

  HTTP200 still admits each fixture server. A separate Playwright fixture now owns a new page, bounded native navigation
  and exact callable API admission before handing it to the test. Numeric polling observes module installation without
  requiring a rendered frame. The ordinary body remains 30 seconds; malformed APIs, real load faults and missing
  readiness remain failures. While native navigation is in flight, listeners retain load faults without aborting its
  transaction. After bounded native navigation settles, recorded faults or failed main-response status refuse admission
  before API polling. Later faults can cancel the stable API wait; native rejection and recorded load errors remain
  independent. The containing page owns an iframe's retirement, while its provided browser context remains borrowed.

  ```mermaid
  flowchart LR
    server[HTML server admitted] --> page[Acquire owned page]
    page --> api[Native navigation and callable API admission]
    api --> body[Original behavior and byte assertions]
    body --> close[Await owned page close]
  ```

  The 90-second fixture slot is shared by setup and teardown in pinned Playwright 1.62.1, with the suspended test body
  excluded. Completed acquisition has at most 60 seconds, leaving 30 seconds of that slot for retirement. Native waits
  check remaining time before dispatch. Page creation and close have no cancellable timeout of their own, so the
  framework and outer watchdog still own a pending native call. A reserved interval is not a guarantee that a hung OS
  operation stops.

  Tests use the admitted page directly:

  ```ts
  // Inside tests/browser/example.spec.ts
  import { expect } from "@playwright/test";
  import { test } from "./ready.ts";

  test("the fixture exposes a callable probe", async ({ ready: page }) => {
    expect(await page.evaluate(() => typeof Reflect.get(globalThis, "opfsTest")?.probe)).toBe("function");
  });
  ```

  Persistence and isolation stories keep their authored writes, actual reloads/closes and independently observed reads
  in the body, with explicit finite multi-document scenario owners. Benchmark imports have a separate document admission
  before sampling; the timed callbacks and their exact-byte warmup/sample loops remain unchanged. Correctness pages no
  longer eagerly import the benchmark support graph. No retry, global suite timeout or capability skip was added. Worker
  import handshakes remain a separate review boundary rather than an implied repaired behavior.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Prepare one committed
  source snapshot, even while the original checkout changes

  Checking a working-tree hash before and after release gates did not prove that all gates saw the same code. A gate
  could observe version A, a builder could pack version B, and an editor could restore A before the final hash. Those
  bytes could receive a source receipt for code they did not contain.

  `release:prepare` now requires a clean committed revision and runs gates and packing in an owned clone of that exact
  revision. Installed dependency bytes are copied independently; workspace aliases point into the clone. A restored edit
  in the original checkout cannot enter the tarball. A retained original edit refuses preparation. Planning and
  versioning remain available while editing.

  ```sh
  mise run release -- --operation plan
  mise run release -- --operation version
  # Review the generated versions, changelogs and source; commit that reviewed state.
  mise run release -- --operation version
  # Inspect .tmp/releases/prepared.json and its gate evidence before publication.
  mise run release -- --operation publish both
  mise run release -- --operation publish both
  ```

  Each gate checks source identity before and after execution. Snapshot reports are retained with source provenance
  under a unique release evidence directory; existing local reports and dependency workspaces are preserved. Copied
  archives are hashed again, and the receipt binds them to revision, source and durable gate evidence. Registry upload
  rejects a changed archive, source or evidence receipt. An independent regression edits the original A→B→A between
  gates, extracts the actual tarball member and compares it with authored expected bytes from A.

  This uses additional disk space for owned dependency and downloaded-source copies. Downloaded Deno source metadata can
  seed a cold owned cache; compiler state and semantic databases are not shared. External source aliases reject rather
  than borrow another checkout. Unix read-only permissions prevent accidental mutation, not hostile same-user tasks.
  Snapshot cleanup settles before a receipt is issued, and a gate failure remains distinct from a cleanup failure.
  Failed cleanup is recorded as failure even when the preceding gate passed.

  These are release-input guarantees, not evidence that a package version is published. Existing registry and fresh
  public consumer checks remain necessary.

  Preparation also rejects Unix UID 0 with an instruction to use an ordinary account. Root bypasses readonly source
  permissions, so ordinary-account execution is part of this release contract. Same-user hostile tools that deliberately
  change permissions remain outside the accidental-write guard.

  Maintainer preparation also refuses Windows, where this task has no proven physical source-write guard. Use the
  ordinary-account Unix CI runner to prepare a release. Library consumer runtime support is unchanged.

  Task output paths follow the same ownership boundary: coverage cleanup and Playwright traces/screenshots recreate
  leaves under writable `.tmp/reports/`, while maintained source and its ancestors remain readonly. This lets a release
  gate clean its previous output without granting it permission to replace source files.

  OPFS quality has two canonical phases. Ordinary `mise run check` runs `mise run prepare:deps && mise run check`,
  preserving the full previous sequence. The first command runs real `deno ci`: Deno removes and recreates the root
  `node_modules` entry even when its contents are writable. Release preparation therefore runs that dependency phase
  once in the owned clone before making its root readonly. It records the actual command status, raw stdout/stderr, and
  source hash/revision before and after installation. It checks the original checkout too. A failed install or a
  retained source/revision change refuses preparation before any immutable source gate.

  After installation, preparation removes write permissions from every maintained file and source ancestor through the
  clone root. It invokes the committed `quality:source` task, which owns the complete quality remainder, followed by the
  existing runtime, browser, provider, Linux, benchmark and package gates. Source gates never thaw the root or repeat
  destructive dependency installation. No environment flag can replace installation proof with a claimed success. The
  installation phase has a distinct permission boundary: maintained inputs are identity-checked there; physical readonly
  protection begins before source gates. Same-owner hostile actions remain outside the ordinary-tool guard.

  Dependency logs are streamed into a unique `.tmp/releases/snapshot-<revision>-<attempt>/dependencies/` directory.
  Their exact hashes and paths are retained in gate evidence and checked before upload. The publish workflow carries
  those raw files into resumed jobs. Capture and SHA-256 verification use streams and a fixed 64 KiB hashing buffer, so
  a large dependency log is not loaded as one large in-memory result. Cold preparation can download and install the full
  locked graph, and Deno may discard the initial independently copied dependency tree; this costs disk space and
  installation time. A failing phase still retains its raw diagnostic evidence and awaits owned snapshot cleanup.
  SPARQL's `deps` task checks its dependency firewall and does not run `deno ci`, so its canonical verification DAG
  stays inside the protected source phase.

  A dependency log write failure stops the directly owned task CLI and waits for its reported status and both raw
  streams. Logging, stop and close failures remain independent errors and refuse a prepared receipt. Stopping
  `deno task` does not prove that every spawned install descendant stopped; a descendant can retain a pipe. The bounded
  outer aggregate/container watchdog remains the final process boundary. Preparation does not claim process-group or
  daemon-wide ownership.

  Raw dependency output is copied as bytes through explicitly owned stream readers and file writes. A short file write
  retains the unwritten suffix before the next read; a zero-byte or invalid write refuses preparation instead of losing
  output or looping forever. This preserves binary diagnostics and split UTF-8 bytes as well as ordinary console text.
  Reader cancellation, lock release, and file close failures remain independent evidence failures. Successful console
  output alone cannot prove useful capture: behavioral controls compare the retained bytes through three-byte file
  writes and require write rejection or zero progress to block every source gate and prepared receipt.

  Browser fixture servers load their TypeScript configuration natively in Deno. The bundled loader can emit a temporary
  module beside a maintained configuration file; protected source correctly refuses that write. Native loading keeps
  fixture startup inside the same readonly contract as the rest of preparation, without relaxing permissions or enabling
  live source changes.

  ### Retain browser-profile diagnostics without borrowing their targets

  Release preparation now distinguishes executable input admission from diagnostic report capture. A retained Firefox
  profile lock could be dangling after the browser closed, causing report copying to stop at `realpath` and discard
  later independent reports. Report links now remain inert metadata with their exact raw target bytes; contained,
  escaped, absolute, cyclic and dangling targets are never followed or recreated. Native sockets, FIFOs and devices
  likewise remain metadata. Strict source, dependency and cache copying is unchanged.

  Each attempt exclusively acquires `.tmp/releases/reports-<revision>-<attempt>/reports` and a uniquely named sibling
  JSON-lines catalog. Inspect the actual paths and catalog SHA in the gate journal's `reports` fields; previous journals
  remain readable, and dependency logs retain their existing snapshot namespace. Regular binary files copy
  independently. One file failure retains its original cause and partial observation while sibling reports continue.
  Catalog-write, handle-close, hashing and cleanup failures remain distinct. The original failed gate still fails
  preparation, and partial diagnostics do not authorize publication. Root/parent alias and destination collision guards
  remain mandatory. There is no change to browser assertions, profile ownership, library APIs or public task commands.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Reject hostile storage
  metadata before recursive work or allocation

  Recursive listing, walk, copy, remove and empty-directory operations require one valid direct-child name from every
  adapter. Record stores require consistent canonical path, parent and name fields. File records reject malformed or
  noncanonical base64 and advertised sizes that differ from the decoded length. Deno KV manifests are checked against
  configured part/count/size policy before acquiring pins or allocating part arrays. Existing malformed durable entries
  need application repair; these checks deliberately do not reinterpret their identity.

  Object adapter mapping options now also accept `maxListEntries`, with a default of 1,000,000 raw objects and prefixes
  per scan. Duplicate entries count. This budget is separate from the existing 10,000-page default, and inspection
  reports both in `adapter.limits`. Raise a budget explicitly for a legitimate larger namespace. Exhaustion rejects with
  `too-large`; it cannot certify absence or an empty directory.

  Windows host drivers refuse alternate data stream names and Win32 trimming/device aliases before I/O. Portable record,
  object and browser names retain their existing grammar. Host roots still require trusted permissions and symlink
  policy.

  ### Keep a move's source stable through its fallback phases

  An emulated move holds the facade's tree lock through copy and source removal. A participating writer queued during
  copy now runs after the source has been removed, so its new data survives. This coordination does not make the two
  backend commits crash-atomic or serialize independent backend writers. Materialized copy also rejects observed bytes
  above `maxBufferedWriteBytes` even when the adapter advertises a smaller size.

  ### Retain request deadlines through the acquired response body

  S3/Azure request deadlines and caller cancellation now remain active after headers. EOF, source errors and consumer
  cancellation retire the timer and reader. An unread body is actively cancelled when its caller aborts. An
  acknowledgement returned by an injected Fetch after an already observed abort remains readable for publication
  reconciliation.

  Control XML and error bodies have an 8 MiB observed-byte ceiling. XML is also limited to 64 nesting levels, 128
  attributes per element and 100,000 nodes, and tree traversal no longer recurses. These safety limits do not apply to
  file payloads. Oversized acknowledgements fail rather than certifying publication; applications should reconcile
  uncertain operations.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Wait for owned
  byte-stream retirement

  An aborted file write now waits for its acquired producer cancellation and reader release before reporting its
  terminal failure. Previously the wrapper could report an abort while native cancellation was still pending, and a
  second cleanup request could return before that cancellation completed. Internal byte consumers now join one
  retirement result.

  ```ts
  import { createFileSystem, FileSystemError } from "@okikio/opfs";
  import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

  await using files = createFileSystem(createMemoryAdapter(), { coordination: "local" });
  const controller = new AbortController();
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>({
    pull() {
      controller.abort("stop this write");
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });

  try {
    await files.writeFile("/report.bin", source, { signal: controller.signal });
  } catch (error) {
    if (!(error instanceof FileSystemError)) throw error;
    console.log(error.code, cancelled, source.locked); // aborted true false
  }
  ```

  When cancellation or reader release also fails, the filesystem error keeps its primary category, such as `aborted`,
  and its cause retains all independently observed failures. Equal-valued failures from separate actions are still
  separate events. Actual native EOF or read failure releases the reader without issuing a second cancellation that only
  repeats the stream's stored error. A caller-owned reader lock is never taken by operation cleanup.

  Streamed and async iterable write chunks must be genuine `Uint8Array` values, including when no signal is supplied.
  Invalid JavaScript chunks reject and retire the acquired producer instead of being silently skipped. Materialized
  `ArrayBufferView` inputs still use their raw byte range. Buffered fallback writes preserve their existing
  `maxBufferedWriteBytes` policy and await producer retirement before reporting `too-large`; the payload limit is not an
  RSS limit, and the completed buffer can coexist with retained chunk views.

  Cancellation remains cooperative. A Web reader's `cancel()` promise joins physical cleanup even when the Web stream
  closes pending reads earlier. An async iterator whose pending `next()` never settles cannot be interrupted merely by
  queuing `return()`. This change adds no arbitrary cleanup deadline. Applications do not need a new option or internal
  reader API; the internal reader and metrics owners share this lifecycle on their behalf.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep append and
  truncation on one mutable host file

  Streaming append with `truncate: true` previously opened an append-mode descriptor and then asked it to truncate. On
  Windows, that descriptor lacks the mutable-write rights required by the truncation operation, so bytes could be
  appended before the write rejected with a native permission error. A complete append without a signal also used a fast
  path that ignored the requested truncation.

  Node and Bun's delegated Node-compatible lane now acquire one mutable file for append with truncation. The driver
  reads that descriptor's EOF once, writes each chunk at the advancing cursor and truncates the same descriptor after
  input retirement. Complete bytes, empty input and streamed chunks use that owner with or without a signal:

  ```ts
  import { createNodeDriver } from "@okikio/opfs/driver/node";

  const driver = createNodeDriver({ root: "/trusted/cache" });
  await driver.writeFile("/journal.bin", new Uint8Array([1, 2]), { mode: "replace" });
  await driver.writeFile("/journal.bin", new Uint8Array([3, 4]), { mode: "append", truncate: true });
  console.log([...await driver.readFile("/journal.bin")]); // [1, 2, 3, 4]
  ```

  ```text
  acquire mutable file → capture EOF → partial writes → retire input → truncate same file → close
  ```

  The descriptor remains pinned to its file if the namespace path changes. Acquisition also creates an absent file
  exclusively; a competing creation is reopened for update once, preserving its existing bytes instead of clearing them.
  The same acquisition rule protects update-mode writes. Another disappearance or native admission failure rejects
  rather than starting an unbounded retry loop.

  Append with truncation requires cooperating writers, as it already does in the Deno lane. Another writer's later bytes
  can be overwritten by positioned writes or removed by the final truncation. Use the filesystem facade's cooperating
  path locks or application coordination when writers share a file. Ordinary Node append without truncation keeps native
  append mode. Cancellation prevents further admission and joins acquired cleanup; neither route promises rollback or
  durability.

  The controls exercise actual host bytes for absent and existing files, empty and multi-chunk input, direct bytes and
  streams, and live or absent signals. Additional controls force partial native writes, rename the acquired file while
  writing, retain a competing creation's prefix and inspect exact operation/close failures. These controls establish
  those scenarios when their native runtime lanes pass; formatting alone is not runtime or Windows proof.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Compare complete bytes
  with bounded failure evidence

  Benchmark preflights now compare visible byte length and every byte, so an equivalent `Buffer`, `Uint8Array` subclass
  or nonzero-offset view satisfies the same oracle. The comparison runs before sampling. Timing callbacks and expected
  payloads stay unchanged.

  Previously, a whole-array assertion also compared prototypes. A failed large-buffer assertion could format both
  complete arrays while reporting the error. The new failure retains the first differing offset and two scalar bytes, or
  the two lengths:

  The internal preflight accepts equivalent views and reports a useful first mismatch:

  ```ts
  expectBytes(Buffer.from([0, 255]), Uint8Array.of(0, 255), "read"); // passes
  expectBytes(Uint8Array.of(0, 17), Uint8Array.of(0, 255), "read"); // rejects
  // Error cause: { offset: 1, actual: 17, expected: 255 }
  ```

  The common native, provider and FUSE preflights and the layer-comparison workload use this boundary. Corruption at any
  offset, missing bytes and extra bytes still reject. A focused control checks every offset of an independently authored
  payload, a large tail mismatch, prototype variation and bounded failure evidence.

  An earlier native provider run reached the container's memory limit. This repair makes byte-oracle failure diagnostics
  bounded; it does not establish the cause of that kill, a performance gain, or a bound on a native client's
  allocations.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Share one abort signal
  across composed byte-stream layers

  Cancel a streamed host write through the filesystem API:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createNodeAdapter } from "@okikio/opfs/adapter/node";

  await using fileSystem = createFileSystem(createNodeAdapter({ root: "./data" }));
  const controller = new AbortController();
  const response = await fetch("https://example.com/export.bin", { signal: controller.signal });
  if (!response.ok || response.body === null) throw new Error("Export body is unavailable.");
  const writing = fileSystem.writeFile("/export.bin", response.body, { signal: controller.signal });
  controller.abort(new Error("The export is no longer needed."));
  try {
    await writing;
  } catch (failure) {
    console.log(failure);
  }
  ```

  The facade and native driver can both receive that signal. Previously, each byte-stream wrapper registered its own
  abort owner. A single caller abort during a held source pull could therefore produce an aggregate containing two
  filesystem abort failures. Its cause became another wrapper's failure rather than the caller's original reason, even
  when the native producer cancelled successfully. This also affected writes through actual mounted object storage.

  A live first-party reader chain now owns an exact signal once. Adding the same signal through the facade, driver or
  bounded materialization reuses the existing stream. Byte counters stay in the chain and continue observing admitted
  bytes. Coverage follows private, exact stream identities; matching error messages, matching reasons and stream-shaped
  objects cannot grant it.

  Reusing coverage retains the existing producer's error context. For example, writing a stream opened for `/source` to
  `/destination` with the same signal does not turn that producer's `read` abort into a second `write` abort.
  Destination failures still belong to the destination operation; the source's physical failure keeps its source path
  and operation.

  ```text
  caller signal → one byte-stream abort owner → native producer
                           ↑
                    byte observations
                           ↑
                   facade / driver reuse
  ```

  A different signal remains an independent cancellation owner, including when both signals carry the same reason.
  Likewise, an actual producer-read, cancellation, reader-release or listener-detachment failure remains observable
  beside the caller abort. Equal values, including `null` and `undefined`, do not collapse independent events. Calling
  native `AbortController.abort(undefined)` uses the platform's default abort reason; the error retains the actual
  `signal.reason`.

  Signal coverage expires when the owning chain starts retirement. A wrapper that has already completed at EOF cannot
  claim active cancellation coverage for a new operation. Unsignalled raw streams still receive byte validation and
  owned reader retirement. No public option or driver contract changes.

  Reader terminal observation and signal-listener setup now belong to the acquired reader's transaction. Setup refusal
  cancels and releases that reader; listener removal is attempted after the physical retirement promise is cached. A
  borrowed method which installs a listener and then throws cannot skip rollback, and a throwing removal cannot leave
  the terminal read pending. Independent cleanup failures remain ordered beside the setup or abort failure.

  Maintained controls use genuine native streams, held producer pulls, exact signal identity, intermediate observers,
  EOF and early retirement. They check actual cancellation counts and unlocked source readers before fixture rescue.
  Native method instrumentation exercises setup, detachment and release failures without replacing the underlying lock
  or cancellation semantics. This is an ownership correction, not a measured performance claim: repeated same-signal
  composition avoids another reader/listener wrapper, while a genuinely different signal retains its existing cost.
  Cancellation still joins the producer's real promise. A producer whose cancellation never settles has no invented
  interruption or deadline guarantee.

  A borrowed reader's `read()` refusal does not prove that its native producer stopped. The owner now uses actual
  `reader.closed` settlement for terminal proof, so a borrowed read method which throws or rejects before native reading
  still cancels and releases the acquired source. The same rule prevents a fabricated `done: true` result from skipping
  retirement while native `closed` is still pending. A method which starts native reading and then throws also retires
  that acquired reader; its real pending read settles through native cancellation.

  Stored read and closed failures are correlated only when the invoked method is the exact captured local native read
  capability. Borrowed and foreign read methods remain supported and are still invoked. When their failure and a native
  closed failure both occur, cleanup retains both observations without guessing from equal reasons. Those observations
  can describe the same physical source event; their presence does not certify two independent producer failures. This
  conservative distinction preserves an unknown method's actual refusal beside an independently errored source. Native
  method controls cover pre-effect refusal, a started native read, equal-valued cancellation/release faults and an
  unknown EOF result; genuine foreign-realm failure coverage requires the separate browser lane.

  Borrowed read-result fields now form one snapshot inside the pending read transaction. The owner reads `done` and
  `value` once and returns a fresh plain result, so a getter cannot escape through a later native pull or supply one
  value for validation and another for publication. A getter which aborts and then throws retains its later fault beside
  the actual abort while the source still cancels and releases. Synchronous byte observation also retains a later fault
  when the observer starts that same stream's retirement and then throws; the deferred cleanup owner consumes the fault
  without waiting on the pull which is already joining retirement.

  Delivery correlation applies only to an actual exact-native read or cancellation rejection. A successful read followed
  by a field-getter fault is a different observation, and a borrowed cancellation method which fails before native
  cancellation cannot certify delivery of an already-published source error. Unknown and foreign methods keep their
  conservative observation semantics. Maintained controls use real acquired native readers, actual source error state,
  reentrant getters and self-retiring observers, with resource receipts asserted before fixture rescue.

  A byte observer can synchronously abort the signal and then return its chunk. Each source-bound observation layer now
  checks the upstream owner's claimed terminal state before publication, so that chunk cannot escape after abort. The
  layer joins its immediate upstream owner's cached physical outcome and releases its own reader. Joining only the
  deepest producer would leave intermediate readers locked. An observer which aborts and then throws retains that later
  fault beside the already-claimed caller abort; retirement never waits on the active pull which is itself joining
  cleanup.

  Source binding requires the exact captured native `getReader` method invoked on the exact source. Borrowed acquisition
  can deliberately return another stream's reader. Such an acquisition stops inherited signal coverage and private
  upstream terminal propagation, while the actual reader still receives its own cancellation and release. Its bytes and
  EOF remain authoritative even when the original source's private owner has already failed. A layer's own signal still
  covers the reader it actually acquired. This distinction also prevents an unrelated native read or cancellation from
  marking an original source's equal-valued error as delivered.

  A source-bound native rejected read of an actual private owner error publication and the cached physical outcome refer
  to the same owned event. Cleanup uses that publication receipt once. Other read/acquisition methods retain their
  actual observations conservatively; equal reasons never grant correlation. Maintained controls include zero, one and
  thirty-two observation layers, synchronous abort followed by return or throw, equal-valued native cancellation/release
  failures, and borrowed acquisition from an unrelated native stream. They assert native locks and all intermediate
  readers before rescue. These controls and the separate genuine browser-realm lane cover different authority
  boundaries.

  Closed observation now needs its own native state receipt. The owner snapshots the declared `closed` accessor before
  invoking it, then uses the captured local native getter only as a branded identity probe. The declared promise must be
  that same native state promise and its invoked `then` must be the captured local native method. This probe neither
  substitutes another promise nor bypasses a borrowed getter or read method. Missing native proof keeps a valid borrowed
  capability usable, but a borrowed getter, replaced `then` or foreign capability cannot certify that the underlying
  native source stopped. A fabricated closed fulfillment therefore cannot skip cancellation of a live acquired reader.

  A proven native closed failure can correlate with an actual local native read failure or a source-bound private owner
  publication. Other closed failures remain separate observations, including a borrowed promise which rejects during
  reader release. Equal reason values never supply this proof. An unknown or foreign closed observation and read can
  still describe the same physical fault; preserving both reports uncertainty rather than certifying independent source
  errors. Direct source-bound native read or cancellation delivery has its own receipt and does not require a caller to
  observe `closed` first.

  The work returned by the declared closed subscription is also an acquired operation. A returned PromiseLike rejection
  starts retirement or remains alongside a primary which has already started retirement. Cleanup observes that work
  immediately and joins it after cancellation and reader release, so release-dependent subscription work can settle.
  Synchronous subscription refusal is retained once; a rejection callback followed by a separate throw retains both
  actual events. Returned work never certifies producer EOF. Native closed rejection caused only by releasing that
  proven native reader is excluded; an unknown declared closed rejection during release remains observable.

  This adds native identity checks and one observer-work receipt per acquired reader. No new measurement or performance
  threshold is claimed. Borrowed subscription work which never settles can hold cooperative retirement even after the
  reader has been released; the library cannot invent a way to interrupt that work. Maintained controls cover false
  closed fulfillment, proxy forwarding, native read/closed correlation, independently rejected observer children,
  release-dependent children, late declared closed rejection and equal-valued read/closed/child events. They assert
  actual cancellation, release and unlocked readers before fixture rescue; runtime and type gates assess these controls
  separately.

  Read and cancellation delivery also snapshot data-method provenance before declared access. A borrowed getter can
  release its receiver, acquire a different reader on the same source, delete itself and return a native method.
  Invoking that method on the old released reader can then reject independently of the original closed observation.
  Looking up the descriptor after that getter, or checking only that the source is locked again, would grant false
  correlation. Only an own exact native data method or the immediate local native prototype's exact data method grants
  this receipt; accessors and unknown prototype chains remain invoked and keep conservative observations. The closed
  accessor follows the same before-invocation rule, so deleting itself cannot turn borrowed effects into native state
  proof. Controls exercise release, reacquisition and self-deleting getters. They distinguish the actual acquired
  reader's retirement from a separate replacement reader deliberately retained by the fixture, and release that separate
  capability explicitly.

  Delivery eligibility is monotonic for an acquired reader. Before invoking an unknown accessor or borrowed read/cancel
  method, the capability gives up stored-event correlation. Restoring a native method later cannot restore that proof:
  the earlier effect may already have exposed or released the reader. The declared closed promise's `then` also needs
  native data-method provenance captured before access; a getter returning native `then` cannot grant native state
  authority. A never-observed `closed` adds no requirement to a direct pure native call. Controls restore instrumented
  local prototype getters and methods before a later public call, then check that an original private failure remains
  undelivered and that separate released-reader faults remain observable. Unknown prototype intermediaries cannot
  advertise a native descriptor as proof of their actual property lookup effects.

  Iterable byte inputs use the same cancellation ownership principle. A borrowed iterator result can expose fallible
  `done` and `value` getters, and even looking up `next` can run user code. Previously, a getter which cancelled the
  stream and then threw could lose its fault because cleanup tracked only the earlier `next()` promise. A getter which
  cancelled and returned could also cause another field access or an attempted late enqueue after cancellation.

  The iterable owner now reserves its pending transaction before `next` lookup. That transaction includes actual `next`
  settlement and one snapshot of each admitted result field. It checks cancellation after method lookup, settlement,
  `done` and `value`, so a terminal winner prevents another borrowed effect or byte publication. Actual EOF reads `done`
  only; an unused EOF `value` is not accessed and an already completed iterator needs no early-exit `return()`.

  ```text
  next lookup / call → actual settlement → done → live value → byte validation → publish
            │                    │           │        │
            └──────── cancellation owns admitted effects ────────┘
                                        ↓
                           return() + pending snapshot outcome
  ```

  Cancellation still attempts `return()` once and joins the admitted next/result transaction. It does not await the
  active pull which is itself waiting for cleanup. A late next rejection, or a getter which cancels and then throws,
  therefore remains in cancellation cleanup beside an independent `return()` failure. Equal values, including rejected
  `undefined`, remain separate events. Consumer cancellation itself closes the native read; its cleanup promise carries
  these actual retirement failures. A held arbitrary next or return promise remains cooperative and can keep cleanup
  pending; no deadline or interruption capability is invented.

  Finite controls cancel from method lookup, method invocation, `done` and `value`, with both return and throw outcomes.
  They check each admitted field once, no post-cancel field access, actual iterator return counts, late rejection
  retention and explicit consumer-reader release. Separate positive controls cover real EOF and a never-pulled iterator.
  This changes ownership and publication behavior without introducing a new public iterator protocol or a performance
  claim.

  A native identity probe can fail by returning a rejected promise as well as by throwing. Its actual promise is now
  observed immediately through the captured native settlement method, without looking up another borrowed `then`. A
  different probe promise grants no declared closed authority and adds no invented source failure to the operation. The
  caller's real read, declared closed and cleanup outcomes remain authoritative. Maintained controls retain exact native
  rejection objects and their event order rather than assuming that every platform uses the same error subclass for
  reader release; scoped descriptor instrumentation restores the complete original descriptor in `finally`.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Stop stalled upload
  input and preserve publication facts through cleanup

  Upload a native byte stream without buffering the complete file:

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";

  const accessKeyId = Deno.env.get("AWS_ACCESS_KEY_ID");
  const secretAccessKey = Deno.env.get("AWS_SECRET_ACCESS_KEY");
  if (!accessKeyId || !secretAccessKey) throw new Error("S3 credentials are required.");
  const client = createS3Client({
    endpoint: "https://s3.amazonaws.com",
    bucket: "application-files",
    region: "us-east-1",
    credentials: { accessKeyId, secretAccessKey },
    concurrency: 2,
  });
  const response = await fetch("https://example.com/export.bin");
  if (!response.ok || response.body === null) throw new Error("Export body is unavailable.");
  const receipt = await client.put("exports/current.bin", response.body);
  console.log(receipt.size, receipt.etag);
  ```

  Previously, a failed admitted part could remain detached while the pool awaited the next producer chunk. That could
  leave the write pending, emit an unhandled rejection, and prevent multipart cleanup. The operation now owns the
  ordered scheduler and the native input reader. Every mapper receives immediate terminal handlers; a real mapper
  failure stops input admission, interrupts the pending native read, and joins all admitted work. Consumer return has
  the same join obligation. It does not abort already admitted provider requests.

  ```text
  source order → at most one pending read → at most concurrency admitted/results
                           ↑                              │
                           └── actual mapper failure ─────┘
                                        │
                             native input interrupt
                                        │
                          join input + admitted work
                                        │
                      reader release + safe remote cleanup
  ```

  Completed results waiting for their turn remain inside the bound and are yielded in source order. Azure block lists
  therefore preserve bytes when network completion order differs. This keeps resident chunk/result counts bounded; it is
  an ownership and correctness guarantee, not a measured speedup. A custom async iterator with an uninterruptible
  pending `next()` cannot acquire this native-read guarantee merely by exposing `return()`.

  All streamed byte chunks must be genuine `Uint8Array` views with readable backing storage. Detached and currently
  out-of-bounds resizable views are refused; genuine empty views remain valid. Admission cannot prevent a caller from
  detaching or resizing borrowed backing storage after the check. Buffer, subclasses, offsets and cross-realm byte views
  are accepted. Strings, ordinary objects, DataView, other typed arrays and tag spoofs reject before they can silently
  publish an empty/truncated object. Read EOF/error is actual terminal evidence. Conversion failure cancels a readable
  source; release and cancellation failures remain independent, including repeated equal values.

  The rejection records actual observed events. A sole producer or cleanup reason stays exact, including `undefined` and
  `null`. Mapper-only failures remain an operation-owned `AggregateError`; independent source, mapper and retirement
  failures all remain inspectable. No error name, human message or aborted flag grants new cleanup/retry authority.

  S3 final publication records its own dispatch/refusal/unknown/acknowledged state. A foreign CommitError during staging
  cannot suppress required multipart abort. Conversely an owned unknown completion wrapped beside reader-release failure
  cannot grant abort, and a valid completion followed by release failure cannot become unacknowledged. Put and multipart
  copy use this state. Azure also derives known HTTP refusal from its actually returned response, rather than a foreign
  provider error class. No publication is automatically replayed.

  Deno KV's streaming lane uses the same interruptible input. Failed unpublished-generation cleanup and reader-pin
  release are retained beside the original operation fault. Repeated pin release joins one physical result; it cannot
  resolve while the first release is held or has failed. Only an actually acquired absent generation record allows
  idempotent missing-state cleanup. Lookup and schema failures stay visible, while the in-memory writer owner is always
  retired.

  Cancellation and provider SDK calls still require their real promises to settle. This adds no invented cancellation
  capability or timeout for arbitrary sources/mapper callbacks, and does not establish the cause of historical mapped
  Docker gateway connection timeouts.

  Multipart allocation now has the same ownership boundary. The client captures a validated `UploadId` before response
  retirement; a reader-release failure cannot erase that known remote allocation. Streamed put and multipart copy drain
  input/work and abort once, while direct `createUpload()` aborts a validated allocation that it could not successfully
  transfer. Cleanup uses a fresh bounded signal, and independent abort failure remains beside the original retirement
  failure. Missing, nested, repeated or unexpected allocation acknowledgements do not authorize a guessed identity.

  Materialized S3/Azure `put()` uses intrinsic byte admission too, so a genuine cross-realm `Uint8Array` no longer falls
  through to stream acquisition. S3's public `uploadPart()` and the internal materialized part/block routes validate
  readable backing before dispatch. Genuine empty views remain valid; detached and out-of-bounds views with the same
  reported zero byte length reject instead of silently uploading an empty value. Buffer, subclasses and offset views
  retain their exact bytes. This keeps the existing byte/stream union and raw request BodyInit contract; it adds no
  BufferSource redesign, automatic retry or measured speed claim.

  The scheduler also keeps iterator protocol completion separate from operation success. A rejected `next()` contains
  the complete joined input/mapper/retirement outcome. Closing that already-completed iterator returns native
  `done: true` instead of replaying the delivered failure. Otherwise consumers such as affected native `Array.fromAsync`
  implementations can repeatedly call `return()` after each rejection and spin without delivering the original error.
  Concurrent terminal calls during physical shutdown still join that real outcome; only later completed-protocol calls
  avoid its replay. Every `return(value)` awaits its own supplied value, and a rejected value or a later `throw(reason)`
  remains a fresh caller event. No original failure is erased, no cleanup is retried, and protocol completion is not
  proof that the earlier write succeeded. The discriminator bounds close attempts while checking the complete original
  failure independently.

  Body admission also validates the native readable branch before applying an optimization refusal. A plain object or
  `getReader`/`cancel` pretender no longer enters Azure disabled-block cleanup and creates a second synthetic
  cancellation error. Both clients inspect the native stream brand without reader acquisition or bytes; foreign native
  prototypes remain accepted where the runtime preserves the intrinsic native brand. A copied prototype which destroys
  the runtime brand is not evidence of cross-realm support; maintained browser controls use actual iframe realms.
  Azure's disabled real stream still awaits its one actual cancellation and retains an independent fault. S3's actual
  `delayedMultipart` true/false modes share this admission; there is no invented multipart-disable option. Polyfills
  without native Web stream slots are outside this byte/native-stream union, and raw request BodyInit is unchanged.

  Low-level `request()` uses the same native stream admission for one-shot replay and Fetch duplex. A native stream with
  a foreign prototype therefore still receives one attempt, including a retryable HTTP response. Azure Shared Key also
  requires its explicit `content-length`; a changed prototype cannot bypass that signing requirement. These checks do
  not consume the stream. The returned raw response still belongs to the caller.

  Materialized shared-buffer and resizable-buffer byte views now receive a fixed ordinary byte copy before provider
  hashing, signing and dispatch. Fetch BodyInit must accept the transmitted backing store, so genuine shared bytes must
  not become an uncertain publication solely because Deno refuses their original backing. Fixed offset views over clean
  local backing with its native prototype and no own metadata avoid this additional copy. Foreign, custom-prototype and
  own-metadata backing also receives a clean wire copy because hosts can inspect its ordinary properties. A copy from
  concurrently modified shared memory is not an atomic snapshot; the caller owns synchronization. This is a correctness
  cost at the wire boundary, not a claim that all borrowed input is immutable. Borrowed backing must keep its bytes and
  lookup shape valid and unchanged until settlement, without added properties or prototype changes.

  Byte-range metadata now has the same native authority as byte admission. A genuine `Uint8Array` can have its own
  `byteLength`, `buffer` or `byteOffset` property, and subclasses can replace `subarray` or iteration. Previously a
  readable two-byte view with a shadowed zero length could send two native bytes while S3 signed the empty payload,
  Azure prepared `content-length: 0`, and both clients returned a zero-size receipt. Chunking and buffered limits could
  also use that false length. Admission alone was therefore insufficient.

  The clients, byte owner, collector and chunker now capture the readable range through native getters and create a
  plain fixed-length byte view before counting, slicing, observing or signing. Clean local fixed backing stays borrowed
  without an extra byte copy. Shared, resizable, foreign, custom-prototype and own-metadata backing receives its clean
  fixed wire copy before limits, credentials and publication receipts, so a credential callback cannot resize the source
  and change the acknowledged size afterward. The copy is not a synchronization primitive for concurrent shared-memory
  writers.

  ```ts
  const bytes = Uint8Array.of(7, 8);
  Object.defineProperty(bytes, "byteLength", { value: 0 });
  const receipt = await client.put("shadowed.bin", bytes, { size: 2 });
  console.log(receipt.size); // 2: the native two-byte range owns length, hash and receipt.
  ```

  Materialized filesystem `ArrayBufferView` inputs keep their raw-byte range, including `DataView` and other typed
  arrays. Streamed chunks and materialized provider `put()` retain their narrower genuine `Uint8Array` contract; this
  adds no accepted input kinds. Native unreadable backing still rejects. The ordinary fixed view remains borrowed:
  applications must keep its bytes and backing valid while an operation uses them. These controls prove specific
  payload, limit and receipt behavior; they do not claim an immutable snapshot of all borrowed input or a measured
  performance gain.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Refuse corrupt SQL kinds
  and missing file fields before projection

  SQL-backed filesystem records have two kinds: `file` and `directory`. The db0/SQLite and Drizzle drivers now check the
  stored discriminator before choosing a projection. Previously, any value other than `directory` selected the file
  branch and was replaced with `file` before validation. An externally edited `kind = 'unknown'` row could therefore be
  opened as an ordinary file.

  File rows also require actual base64 data and a media-type string. An empty file uses `data = ''` with size zero; an
  unknown media type uses `media_type = ''`. SQL null or an absent field is refused instead of being converted into
  those valid strings. Directory rows keep their legitimate nullable file columns and do not acquire file requirements.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createSqliteAdapter } from "@okikio/opfs/adapter/sqlite";
  import { DatabaseSync } from "node:sqlite";

  const db = new DatabaseSync(":memory:");
  try {
    const adapter = await createSqliteAdapter({
      prepare(sql) {
        const statement = db.prepare(sql);
        const inputs = (values: readonly (string | number | boolean | null | undefined)[]) =>
          values.map((value) => value === undefined ? null : typeof value === "boolean" ? Number(value) : value);
        return {
          all: (...values) => statement.all(...inputs(values)),
          get: (...values) => statement.get(...inputs(values)),
          run: (...values) => statement.run(...inputs(values)),
        };
      },
    });
    await using fs = createFileSystem(adapter);
    await fs.writeFile("/empty.txt", new Uint8Array());
    console.log(await fs.readText("/empty.txt")); // a genuine empty file
  } finally {
    db.close(); // injected databases remain caller-owned by default
  }
  ```

  A direct driver read/list rejects malformed stored rows; the facade retains the original admission error as its cause.
  The operation does not rewrite the database. Repair the original row deliberately or migrate to a validated namespace.
  The maintained native scenarios mutate real SQLite persistence through both db0 and Drizzle's actual query builder,
  check get/list/facade refusal and unchanged stored rows, then perform explicit repair. Portable controls separately
  exercise malformed runtime discriminator values, missing/null file fields, genuine empty files and directories with
  nullable SQL columns. These are admission controls, not a claim that every SQL dialect or connector has been executed.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Native cancellation controls
  now publish their readiness record only after its byte has been written and the file has closed. A final-path
  `writeFileSync()` first creates a file and then writes it. On Windows, the waiting parent observed that empty file
  between those steps and correctly rejected its bytes. The test had mistaken file creation for completed publication.

  The child now writes an exclusive private stage and renames it to the final marker within the same fixture directory:

  ```text
  empty private stage -> parent proves final marker absent -> approval directory
                      -> write byte -> close stage -> rename to ready.bin -> cancel child
  ```

  The control deliberately holds the stage empty until the parent approves publication, so an ordinary fast write cannot
  hide this case. After publication, the parent still requires the exact marker byte and the stage's absence. It then
  cancels the actual running child and checks the admitted stdout bytes, original cancellation reason, native exit and
  pipe close. The single finite readiness budget includes both phases; no elapsed-time assertion or additional retry can
  turn malformed published bytes into success.

  This is a fixture publication repair. Same-directory rename supplies a visibility boundary for the cooperating native
  fixture; it does not establish durable storage after a power loss or a security boundary against hostile writers.
  Library validation and native command capture contracts are unchanged.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Own the release fixture
  environment

  Release tests create private Git repositories, cached dependencies and registry doubles. Their child commands now
  start with a cleared environment and explicitly select platform lookup and locale settings plus fixture inputs. This
  makes an absent optional input stay absent: deleting the fixture archive digest can no longer reveal a digest
  inherited from an outer OPFS/RDF release run. Git redirection, runtime injection flags, provenance settings and
  inherited registry credential variables are also excluded unless a scenario explicitly supplies them.

  For example, an outer composed release can select its real OPFS archive while the fixture selects an intentionally
  malformed archive. The fixture must reach archive identity or export validation rather than reject an unrelated outer
  digest first:

  ```sh
  OPFS_SOURCE=../opfs \
  OPFS_TARBALL=../opfs/.release/npm/okikio-opfs-0.1.0.tgz \
  OPFS_ARCHIVE_SHA256="$(sha256sum ../opfs/.release/npm/okikio-opfs-0.1.0.tgz | cut -d ' ' -f 1)" \
  mise run check:versions
  ```

  A real-child control observes both absence and explicit overrides. An owned outer child receives deliberately foreign
  variables, then its inner fixture command must remove them. The test never changes the parent operating-system
  environment. Nested authored gates inherit the fixture's already-selected environment so they keep its registry
  doubles and owned temporary/cache paths. Production release selection, archive validation and upload guards are
  unchanged. The command above is a Unix example; the release fixture suite already excludes Windows because it uses
  POSIX tools. It tests release tooling rather than certifying provider behavior.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Maintainer Linux and
  mounted-provider tasks now copy immutable inputs into their disposable containers rather than binding the maintained
  Git checkout. Keep using the same commands:

  ```sh
  mise run test:linux
  mise run test:clients
  ```

  Nested Docker mounts can expose a different owner for the checkout root while retaining the `.git` directory's owner.
  This made real release preparation fail Git's repository-ownership checks after otherwise successful Linux tests.
  Matching inner UIDs did not repair that daemon behavior. The new admission path consults Git only in the outer
  checkout and transfers an independently owned archive. It does not configure Git trust exceptions, thaw source or
  change the checkout owner.

  The archive contains the complete admitted source, installed dependencies and, for Linux, the manual Deno cache.
  Contained dependency aliases are rebased inside the copy; escaped aliases reject. Package-manager hardlinks remain
  valid inputs, but copied files never share physical hardlink storage. Exact path, kind, mode, bytes and alias guards
  run before and after workloads. Linux tests run as ordinary UID/GID 1000 against root-owned read-only inputs. FUSE
  retains privilege only inside its private client and freezes its copied tree with an internal read-only mount.

  The five Linux lanes, FUSE correctness oracles and benchmark workloads retain their behavior. Copies and hashes add
  setup work and temporary-disk use, which reports distinguish from timed library operations. New reports retain
  archive, worker and actual image identities under `.tmp/reports/linux/` and `.tmp/reports/fuse/`; a source mismatch or
  cleanup failure refuses success. Library APIs and consumer runtime requirements are unchanged.

  Windows host modes and UID/GID observations remain unknown rather than being presented as POSIX protection. Binary
  copying, archive header/alias controls, installed dependency retention and cancellation run on all hosts; host POSIX
  mode and link-privilege controls are explicit. Private Linux admission always checks bytes, kinds, links and ownership
  before establishing declared read-only modes. Directory aliases use contained owned junctions on Windows; file aliases
  require Developer Mode or symlink privilege and otherwise report that requirement. Portable streaming tar headers use
  the already locked Testcontainers archiver dependency, so the tasks no longer require the host's `env` or `tar`
  command.

  Private host staging now stays owner-writable, while the Linux archive still declares and enforces read-only modes.
  Disposal checks the acquired canonical root and observable root/ancestor identity before native recursive removal; it
  never chmods or traverses substituted borrowed roots. A replacement refuses cleanup and retains the failure.
  Descendant aliases are unlinked without acquiring their outside targets. Repeated close calls retain the same promise.

  Windows Bun staging now uses the native canonical-path API for roots, ancestors and contained aliases. Its promise API
  could report a volume root as `C:` instead of the absolute `C:\`, so valid private-directory acquisition failed before
  copying began. The tasks now require absolute native results throughout admission. They retain ancestor identity
  checks, exact file kinds and bytes, contained aliases and guarded cleanup; no drive-root exception or Windows test
  skip is added. A volume-root behavioral control runs on every host. Existing maintainer commands and library APIs are
  unchanged.

  Runtime identity is observed by a copied native shell supervisor after the actual Node, Bun or Deno process starts and
  before its worker imports library behavior. The worker publishes its PID and nonce in a private physical gate; the
  supervisor binds that readiness to its launched child, live parent and process starttime. It records raw proc status
  and NUL-preserving launch/runtime argument bytes. Root admission requires UID/GID zero with only CHOWN
  effective/permitted; ordinary execution requires all four UID/GID values of 1000, zero
  inheritable/permitted/effective/ambient sets and NoNewPrivs=1. The bounding set remains CHOWN for both roles; it is
  not claimed to be zero. The supervisor verifies the live process again before approval and before each retirement
  signal. Gate and journal identities are rechecked before use or removal. Readiness and approval bytes are finite and
  exact.

  Deno never reads protected proc files or gains allow-all for this evidence. Its only extra read/write authority is the
  acquired temporary handshake directory. The supervisor and handshake module are independently transport-hashed before
  loading, alongside the worker and receipt; they are also retained as preparation input hashes. The images provide
  native sh, stat, chown, sha256sum, cat, head, wc, od, cmp, chmod, mv, rm and sleep. Native startup admission is
  limited to 30 seconds; post-approval completion and uncooperative wait are bounded by the caller command and
  exact-container cleanup deadlines, not by a claimed shell guarantee. Child exit, supervisor rejection and independent
  cleanup faults remain separate observations. The gate is a trusted-worker provenance boundary, not a hostile
  concurrent filesystem sandbox.

  The exact supervisor path now has an LF checkout attribute so Windows Git cannot convert its admitted shell bytes to
  CRLF. Retirement distinguishes the original `preCleanupExit`, actual `cleanupExit`, and post-cleanup `finalExit`. A
  changed owner refuses removal and records `cleanupExit: null`; cleanup failure or refusal returns 74 without hiding
  the original failure. The native CLI's actual status remains authoritative, and inert upstream attributes stay
  unchanged.

  Privileged FUSE pure source admission remains explicit and separate from ordinary Linux test execution.

  Transport archives keep directory headers at owner-only `0700` while the unchanged admission manifest declares final
  `0555` directories. This allows extraction to populate every descendant without DAC override, even when
  root/descendant headers are noncontiguous and tar restores a directory early. Root admission checks complete bytes,
  kinds, contained links and owner before applying and verifying final manifest modes. These temporary transport
  permissions confer no access to maintained host paths and do not weaken ordinary-user read-only inputs. Independent
  tar-header controls preserve exact child/receipt bytes and final manifest values; actual CHOWN-only extraction remains
  a separate Linux proof.

  Failed Linux commands now retain their actual exit and independent binary diagnostics before the task raises an error.
  Each invocation writes `call-NNNN/stdout.bin`, `stderr.bin` and `metadata.json` below its acquired run report,
  including bootstrap rejection and exact-container cleanup. Previously a failed CLI embedded decoded output in an error
  message, and the lane journal kept only the outer stack; the useful cause disappeared from that journal.

  For example, an actual child exit 9 with complete pipe capture remains failure. A quota or report-write fault is a
  separate observation and cannot replace that exit. Each pipe admits at most 16MiB; overflow retains the prefix and
  refuses success. Deadline or cancellation kills only the acquired CLI. A finite drain grace never turns forced pipe
  closure into EOF or claims that a daemon-side container was removed. Both raw writes and metadata are attempted
  independently, and original structured causes survive in the outcome. Report acquisition happens before the first CLI;
  if it fails, no durable command evidence is claimed. The existing Linux commands, ordinary runtime authority, exact
  owned-container cleanup and benchmark workloads remain unchanged.

  FUSE now uses the same bounded native collector for source admission and Docker image inspection. Its acquired report
  root exists before the first native command; raw files and call metadata are retained before success or failure is
  returned to the caller. Progress saves also verify the original independent metadata file before overwriting it.
  Recursive admission, workload and cleanup causes remain visible when a journal write fails. Testcontainers exec
  observations retain their decoded output and actual exit code separately, including failed extraction and copied-tree
  checks; they do not claim raw pipe capture or EOF. Failed benchmark-output reads also refuse validation, after both
  output files and the progress journal are attempted, even if the returned text looks valid. Mounted correctness and
  the 16-case benchmark are unchanged.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Refuse native Fetch
  stream coercion before signing or dispatch

  A genuine browser stream can be accepted by the library while the runtime's native `Request` converts that stream to
  text. A request that then sends `[object ReadableStream]` has neither the caller's payload nor its declared byte
  length. Default raw S3 and Azure requests now check native Request stream admission before credential callbacks or
  dispatch. The check creates one private closed stream, observes that Request retains that exact body without inventing
  a text Content-Type and caches the result for the current constructor pair. Importing or constructing a client does no
  probe work and the check opens no network connection or reader on caller input.

  For a stream upload, use the public bounded upload path:

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";

  const client = createS3Client({
    endpoint: "https://s3.example.com",
    bucket: "assets",
    region: "us-east-1",
    credentials: { accessKeyId: "application-key", secretAccessKey: "application-secret" },
  });
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([17, 31]));
      controller.close();
    },
  });
  const receipt = await client.put("payload.bin", source, { size: 2 });
  console.log(receipt.size); // 2; put() sends bounded byte bodies.
  ```

  ```text
  raw request + default Fetch → native stream admission → credentials → one dispatch
                              ↘ unsupported TypeError; caller retains input
  public put(stream)         → bounded byte parts → ordinary materialized dispatch
  ```

  An explicitly injected `fetch` remains a transport capability supplied by the application. It can consume raw stream
  bytes independently of native Request support; it also owns reader retirement and its network semantics. Raw streams
  remain one-shot and are not replayed after a retryable response. The library does not replace an unsupported raw
  stream with an unbounded buffer. Azure Shared Key raw streams still require their explicit Content-Length.

  The native check establishes constructor admission, not cloud interoperability, CORS permission or network streaming
  support. Browser controls distinguish unsupported defaults from capable custom transports with real iframe streams,
  exact payload bytes and input ownership counts. Available native-default realms still consume native Request bodies.
  OPFS byte controls also use the package probe before root acquisition and retain explicit absence evidence instead of
  assuming every browser profile permits storage. Runtime test results must accompany these claims; a formatted fixture
  does not prove a live cloud or an unavailable native capability.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep request rejection
  and caller abort as observed events

  Request cancellation used to omit a rejection when its value equalled `signal.reason`. That equality can describe
  native Fetch forwarding the caller's reason, or two authored events that happen to throw the same value. It cannot
  establish which event occurred. Request preparation now has an attempt-owned abort token. If cancellation wins while
  preparation is pending, it keeps its exact scalar reason and cannot dispatch an HTTP request. If preparation wins by
  rejecting, that operation remains primary. Only the attempt's own timeout winner can authorize preparation replay.

  A concrete Fetch rejection and an observed caller abort now remain two observations, even when Fetch forwards the same
  reason. This records what happened without claiming two independently caused failures. For example, this complete
  injected-transport example performs no network work:

  ```ts
  import { sendRequest } from "@okikio/opfs/request";

  const caller = new AbortController();
  const reason = new Error("Stop this request");
  try {
    await sendRequest(async (signal) => ({
      input: new URL("https://storage.example/object"),
      init: { ...(signal === undefined ? {} : { signal }) },
    }), {
      signal: caller.signal,
      replayable: false,
      fetch: async () => {
        caller.abort(reason); // actual caller event
        throw reason; // actual transport rejection
      },
    });
  } catch (failure) {
    if (!(failure instanceof AggregateError)) throw failure;
    console.log(failure.errors[0] === reason, failure.errors[1] === reason); // true true
    console.log(failure.cause === reason); // true: the operation remains primary
  }
  ```

  An additional observer or response-retirement fault stays additional evidence; it does not become clean cancellation.
  Borrowed aggregates remain nested. Applications that compared every Fetch cancellation directly with `signal.reason`
  should retain the operation's aggregate rather than discard an entry by value. Private integration metadata binds
  composed cancellation observations to the exact caller signal and records whether abort, operation, or an earlier
  attempt deadline was primary. It adds no public policy flag and does not infer causal independence or traverse
  borrowed errors.

  Uncooperative signing or credential callbacks can continue internally after cancellation; their observed eventual
  result cannot publish a request. The retry engine still owns abort during backoff, outside an active attempt. Its
  scalar result is not presented as a tagged concrete Fetch rejection. Raw response ownership, response body retirement,
  nonreplayable requests and ordinary retry policy remain unchanged. Authored controls cover equal-valued events, scalar
  winners, borrowed provenance and additional observer faults. Real native Fetch propagation and emulator cancellation
  remain separate runtime gates; this entry does not claim those gates or a performance result from the source change.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep a failed KV
  transaction beside a failed outcome inspection

  A KV transaction can apply even when its acknowledgement is lost. The library inspects the same immutable generation,
  part or pin identity before deciding whether the operation actually completed. Use the driver normally; inspect its
  cause when transport and inspection both fail:

  ```ts
  import { createDenoKvDriver } from "@okikio/opfs/driver/deno-kv";
  import { createFileSystem } from "@okikio/opfs";
  import { createRecordAdapter } from "@okikio/opfs/adapter/record";

  const db = await Deno.openKv("application.db");
  const driver = createDenoKvDriver(db, { partition: "always" });
  const fs = createFileSystem(createRecordAdapter(driver));
  try {
    await fs.writeFile("/snapshot.bin", Uint8Array.of(17, 31));
  } catch (error) {
    console.error(error); // Includes actual operation and independent inspection failures.
    // Do not assume this means that a dispatched mutation never applied.
  } finally {
    const failures: unknown[] = [];
    try {
      await fs.close();
    } catch (reason) {
      failures.push(reason);
    }
    try {
      db.close();
    } catch (reason) {
      failures.push(reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Facade and owned database retirement failed.");
  }
  ```

  Previously, a second failed KV read could replace the original commit rejection during writer admission, immutable
  part mutation, pin renewal, reclamation, or tombstone removal. These boundaries now retain both actual events in
  order. An inspection failure is not proof that the mutation failed to apply. Successful inspection of the known
  applied state still reconciles the lost acknowledgement without a false error. Removal requires an actually acquired
  absent value and absent versionstamp; inconsistent state is a visible inspection failure.

  ```text
  actual commit rejects → inspect the same identity
                            ├─ applied state → acknowledge
                            ├─ unchanged state → original commit reason
                            └─ inspection fails → [commit reason, inspection reason]
  ```

  The two reasons remain separate even when both are `undefined`, `null`, or the same object. Only library-created
  composition records grant primary-error diagnostic provenance; a borrowed aggregate cannot authorize publication or
  reclamation. An acknowledged inspection does not replay the transaction or change its CAS fences.

  Namespace initialization keeps its explicit `maxRetries` attempt budget. It can acknowledge a lost create response
  after acquiring and validating the existing policy. When inspection fails, prior commit failures remain visible.
  Exhausting the budget still reports deliberate admission failure, with each failed attempted commit retained beside
  it. This adds bounded diagnostic storage proportional to that configured budget, and no extra unbounded retries or
  background work.

  A failed commit whose boundary performs no inspection continues to report its sole original rejection. Admission
  conflicts still use their existing finite retry budgets. These changes do not establish that every failed transport
  request was unapplied, and callers must continue to treat uncertain durable state conservatively.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Provider benchmark
  preflights now keep the observer's loopback listener separate from the fixture's upstream address. Use the same tasks
  from a workstation or an owned Docker runner:

  ```sh
  OPFS_PROVIDER_VERIFY=1 mise run bench:providers
  mise run bench:providers
  ```

  The parent task starts SeaweedFS and Azurite through Testcontainers, passes their selected endpoints to Node and Bun,
  and releases the services after both programs finish. Inside a Docker runner, those endpoints can use the Docker
  gateway instead of `localhost`. The previous observer rejected that valid fixture route before any publication
  preflight, so a full release preparation could fail after its other correctness gates passed.

  ```text
  untimed SDK/client -> observer at 127.0.0.1 -> fixed caller-owned fixture endpoint
  actual timing      -----------------------> original fixture endpoint
  ```

  Only the observer listener must be loopback. Forwarding retains one fixed HTTP hostname and port, literal request
  paths, Azurite's account path, signed Host headers, two-way backpressure and cancellation. A Host header naming
  another server cannot change that destination. URL userinfo, query and fragment are rejected before listener
  acquisition instead of being silently discarded. No extra proxy hop enters the timing samples.

  This is a private benchmark transport, not a production proxy or a network ownership/security certificate. The fixture
  parent owns the selected endpoints and explicit development credentials through cleanup. Admission of a gateway-shaped
  URL proves the address policy only; actual provider requests, receipt identity, exact bytes and cleanup must still
  pass. Existing request-count, acknowledgement, stream lifetime and failure oracles remain in force, including the
  64-call bound and 30-second operational watchdog. These budgets do not establish a latency target or live AWS/Azure
  conformance.

  Fixture retirement also keeps one terminal promise. A second close cannot report success while the first stop is still
  pending or failed. If an endpoint lookup or constructor fails after both containers were acquired, both are stopped in
  reverse order. Every stop is attempted; the original startup reason and each independent cleanup failure remain
  observable. The controlled resource tests do not substitute for actual Testcontainers cleanup evidence.

  Testcontainers values now load only when the parent starts an actual provider acquisition. Reading fixture constants
  or using the controlled ownership seam does not run SDK host/Docker configuration discovery. The Deno ownership
  controls keep their existing permissions; no system-inspection grant or skipped control is added. Actual provider
  factories use the same SDKs, images, readiness checks and fixed development credentials before timed workloads begin.

  Direct untimed setup and byte checks now emit short structured phase records on stderr, with fixture origins only. A
  start record identifies the pending operation; pass records successful return; fail retains bounded original causes.
  The actual operation result or rejection remains authoritative, and an independent recording fault cannot replace it.
  Native Mitata JSON stays on stdout. No requests, retries, timers or transport options are added, and timed callbacks
  are unchanged. An observed preflight can pass before a later direct request fails; keep those boundaries separate
  instead of calling a partial attempt a completed measurement. Fresh successful probes did not establish a general
  network cause for the earlier direct Fetch connection timeout.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Test cancellation after
  the provider accepts a part

  The real-provider cancellation scenario first writes an old object, then starts a streamed replacement with one part
  and a stalled producer. A successful part response for that exact object triggers caller cancellation. The scenario
  checks that the producer was cancelled once and unlocked, the old bytes remain complete, and S3 has no unfinished
  multipart upload for the key.

  ```text
  seed old bytes → begin streamed replacement → provider accepts one part → caller aborts
                                                                    ↓
                                                 await upload and producer retirement
                                                                    ↓
                                           compare old bytes and inspect multipart state
  ```

  Previously a five-second rescue started before the initial write. A slow setup or a legitimate large-part transfer
  could consume that budget, and the rescue closed the producer normally. That mixed a timing assumption with the
  cancellation contract. Setup now finishes before the upload owns its 60-second operational watchdog. Expiry aborts
  with a distinct failure and waits for actual upload settlement; it cannot manufacture normal EOF or certify successful
  cancellation. The outer runner remains responsible for terminating an implementation that never settles after abort.
  This budget protects the test run and does not define a provider latency target.

  A failed part response, an unrelated key, a seed write or multipart creation cannot trigger the cancellation oracle.
  Manual-alarm controls cover actual source cancellation and delayed reader retirement, refusal of an operation that
  ignores abort, original rejection identity, and independent deadline, operation and timer-retirement failures. The
  same TypeScript controls run through the maintained runtime test tasks.

  This changes test ownership rather than publication retry policy. An opaque Fetch failure during the initial PUT still
  has an unknown publication outcome, because entering Fetch does not reveal whether the service committed the write.
  The library retains that cause and does not automatically replay the PUT. A fresh provider run and a successful
  focused control do not turn an earlier failed preparation into a successful one, or establish full live-cloud
  conformance.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Retire internal provider
  responses before an operation returns

  Typed S3 and Azure operations now own the complete lifetime of responses that they keep internally. For example, a
  missing-object DELETE can return an XML error body even though `delete()` treats HTTP 404 as already removed. That
  body must be retired before the operation returns; the caller receives `void` and has no response to release.

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";

  const objects = createS3Client({
    endpoint: "https://storage.example.com",
    bucket: "reports",
    region: "us-east-1",
    credentials: { accessKeyId: "APPLICATION_KEY", secretAccessKey: "APPLICATION_SECRET" },
  });

  await objects.delete("already-removed.bin"); // Its accepted 404 response is retired internally.

  const response = await objects.request({ method: "GET", key: "report.bin" });
  try {
    // A raw request transfers the response body to you.
    console.log(await response.text());
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
  ```

  The same ownership applies to headers-only upload acknowledgements, staged blocks and parts, metadata and copy-source
  responses. An unused body is cancelled rather than materialized, so an unexpected proxy payload does not require an
  unbounded buffer. XML publication acknowledgements still require the entire body to parse successfully before they can
  confirm success. An explicitly terminal read is not cancelled a second time. Successful `get()` streams and raw
  `request()` responses retain their existing caller-owned lifetime.

  Whole XML/error text now has an explicit native reader owner. EOF or a settled stream error establishes terminal
  consumption; `bodyUsed` alone is not that proof. This matters on Deno, where an already errored `Response.text()` can
  reject before marking the body used. The owner preserves the HTTP error and original stream cause without reporting
  the same read fault again as disposal. Each read attempts to release its acquired lock and retains any release fault.
  A conversion failure while the source is still readable instead awaits cancellation, retaining independent
  cancellation and lock-release faults.

  A body partly read by a previous reader still needs cancellation after that reader releases its lock. A used-body flag
  cannot substitute for EOF. An injected response whose reader remains borrowed instead refuses retirement; the
  operation leaves that outside reader untouched and retains any independent acknowledgement failure first.

  UTF-8 still uses replacement decoding and removes exactly one initial BOM, including when multibyte characters or the
  BOM cross chunk or empty-chunk boundaries. Incremental decoding preserves BOMs first, then the completed text removes
  only its first decoded BOM. A second or middle BOM remains data; invalid or truncated UTF-8 retains replacement
  characters. This common path avoids the different streaming BOM behavior observed in the supported runtimes. XML
  parsing still materializes complete text and has no new payload-size limit. Header-only cleanup continues to cancel
  without reading an arbitrary provider/proxy payload. A started internal text read is drained before its callback's
  outcome is returned, including early callback failure; independently observed callback and read events remain present
  even when they throw the same object.

  Only a read fault delivered before its callback settles can classify that callback's outcome. A callback that starts
  text reading, installs a detached rejection handler and returns a header acknowledgement still leaves the read owned
  by the operation. A later handler can observe the fault but cannot turn that early acknowledgement into success.

  Publication and retirement are separate terminal obligations:

  ```text
  dispatch once → classify provider acknowledgement → retire unused response body → return receipt
                           │                                  │
                 unknown outcome after loss          retain disposal failure
  ```

  A disposal failure after a valid acknowledgement is returned as the actual disposal fault; it is not converted into an
  unknown publication outcome or used to replay the write. If acknowledgement processing and disposal both fail, an
  `AggregateError` keeps the classified operation failure first and the original disposal failure second, with the first
  as its cause. Thrown `undefined` and `null` remain distinct from successful settlement. The operation waits for actual
  body retirement before returning, including a delayed underlying cancellation.

  Intermediate retry responses are also owned: the next attempt starts only after retirement succeeds. Independent
  disposal failure refuses retry and retains the HTTP retry marker with the cleanup fault, even when the attempt's
  signal expires during disposal. A received HTTP response is not additionally counted as a rejected Fetch. Provider
  error-body read or XML parse failures enrich `S3Error.cause` and `AzureError.cause` while HTTP status and available
  service identity remain primary; malformed proxy content does not invent a service error code. A custom Fetch stream
  must settle its underlying cancellation; this change does not add a separate disposal timeout.

  The request layer also keeps ownership when an injected `RequestMetrics` observer throws. A response observer failure
  retires the acquired response before rejection. A Fetch failure followed by a rejected-observer failure keeps the
  Fetch reason first; a terminal failure followed by a failure-observer fault keeps the prior reason first. Each
  independent fault remains present even when a callback throws `undefined` or `null`. Observers cannot authorize
  another Fetch, and no observer fault is counted as a new transport failure.

  Retry permission comes from the current attempt's actual response, transport rejection, or owned preparation deadline.
  A credential callback or observer that rethrows a retained retry error from an earlier request cannot borrow its retry
  permission. External errors keep their original identity; only transport reasons created by this request are
  unwrapped. This protects custom instrumentation and credential sources without changing ordinary publication's
  single-attempt rule. Live caller cancellation retains the native `AbortSignal.reason`, including an explicit `null`.
  If a create or Fetch operation settles with a different fault while cancellation is also observed, both reasons remain
  present and no retry is admitted. Observing an aborted signal does not replace an independently settled failure.

  The controls include accepted missing deletes, S3 part ETags, Azure streamed blocks and URL-copy blocks,
  acknowledgement versus disposal failures, and raw response/stream transfer. These ownership fixes do not establish the
  cause of the separately observed Docker gateway connection timeouts, change publication retry policy, or certify
  live-cloud behavior.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Container ownership
  regressions now compare the physical resources that each fixture actually acquired. The private Linux runner starts
  children with a `077` umask, so `mkdir(path, { mode: 0o755 })` can create a `0700` directory. A previous test
  correctly observed refused cleanup and retained bytes, then failed because it expected the requested creation mode
  instead of the mode the OS established.

  The preservation scenarios now record native device, inode, owner, full mode, link count and size before the attempted
  cleanup. They compare those independently acquired values afterward and check binary sentinels containing zero and
  non-UTF-8 bytes. The admission-failure case also requires the original error object as both the first aggregate member
  and cause, plus a distinct cleanup error that identifies the acquired original and replacement directory. A missing
  sentinel, changed mode, replaced inode or lost primary error remains a failure.

  An exact permission requirement belongs to fixture setup. The attestation scenario explicitly establishes `0700` on
  its new directories before comparing their owners and modes. The guard must reject the replacement because its
  physical identity changed while leaving that replacement and its approval bytes intact.

  Run the maintained native controls with the existing Deno permissions and without type checking:

  ```sh
  deno test --no-check --allow-run --allow-env --allow-read --allow-write \
    tests/container.test.ts tests/attest.test.ts
  ```

  The same test sources run in the Node and Bun compatibility suites and the isolated Linux lanes. The runner keeps its
  private umask, exact archive validation and independent cleanup checks. This change concerns validation evidence; it
  does not alter storage APIs, production permission policy or performance guarantees. These cooperative native identity
  observations do not create an atomic boundary against hostile concurrent filesystem mutation.
- [3ad5489](https://github.com/okikio/opfs/commit/3ad5489f1041141d24df2c70a96b771bfd34aefa) Fix wrong bytes in OPFS
  files on WebKit when the data is a view into part of a larger buffer. WebKit 27.2 (the build in Playwright 1.65.1)
  writes such a view from the start of its buffer instead of from the view's own offset. Before this release, an OPFS
  write of `subarray()` output, or of any view with a nonzero `byteOffset`, could store the wrong bytes in Safari
  without an error.

  ```ts
  import { createOpfsDriver } from "@okikio/opfs/driver/opfs";

  const driver = createOpfsDriver(await navigator.storage.getDirectory());
  const packet = Uint8Array.of(99, 4, 5, 99);
  await driver.writeFile("/payload.bin", packet.subarray(1, 3), { mode: "replace" });
  console.log(await driver.readFile("/payload.bin"));
  // Before, on WebKit: Uint8Array [99, 4]
  // Now, everywhere:   Uint8Array [4, 5]
  ```

  The OPFS driver now copies a view that does not cover its whole buffer before it reaches the native writable stream.
  This applies to `writeFile`, `writeStream` and positional writes through `openWritableFile`. The copy costs one pass
  over the written bytes, and only for partial views; a `Uint8Array` that owns its whole buffer is still passed without
  a copy, on every engine.

  `openSyncFile` returns the browser's own `FileSystemSyncAccessHandle`, and the library does not mediate its writes.
  This release does not change that handle and has not measured its behavior on WebKit.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Read cancellation
  results without discarding independent failures

  Streamed S3 and Azure writes stop input admission, wait for admitted parts or blocks, and retire the source reader
  before rejecting. Their terminal error depends on where cancellation is actually observed. A producer read can reject
  with the exact caller reason; an admitted provider operation can reject first and remain in the operation-owned pool's
  `AggregateError`. The client preserves that aggregate even when it has only one error.

  ```text
  successful part HTTP response → caller aborts → owned response retirement
                                        │                    │
                             next input read rejects   part mapper rejects first
                                        │                    │
                                 exact input reason    pool aggregate of mapper faults
  ```

  At concurrency one, the pool waits for that part's retirement before asking for another input chunk. Cancelling the
  Fetch response can therefore reject the part mapper before the producer performs another read. This is an observed
  operation failure, not permission to replace the result using an aborted signal flag.

  The provider cancellation controls now require the exact caller signal to be aborted. They recognize its exact reason,
  or one direct pool aggregate containing that sole failure. A request-owned observation can also record that concrete
  Fetch rejected with the forwarded caller reason while that same request observed the signal's abort. The fixture
  accepts that exact signal-bound Fetch tuple only when it has no extra observer or retirement failures; one pool
  envelope can retain it unchanged.

  ```text
  Fetch rejects with caller reason + exact signal abort observed
                           │
          request keeps both observations in its failure
                           │
        optional one-member pool envelope keeps that failure
  ```

  This does not infer two independent causal origins or discard either observation. Preparation or deadline failures,
  another signal, borrowed lookalike tuples, empty or nested pool envelopes, unrelated causes and extra faults remain
  failures. Even an extra observer or retirement fault equal to the caller reason is still another event. An inactive
  signal cannot certify a cancellation merely because its default reason is undefined. The tests capture the upload's
  actual rejected result immediately, drain it in teardown and avoid reporting the same consumed failure a second time.
  A successful undefined result cannot be mistaken for a thrown undefined reason.

  Deterministic controls hold response retirement open after part acknowledgement. They require the write to remain
  pending, then verify its actual mapper aggregate, source cancellation and lock release, no final publication, and S3
  multipart abort. Real provider controls still require a successful part response, unchanged previous object bytes and
  no remaining S3 multipart upload. The watchdog never manufactures EOF or retries a publication. This documents
  existing error ownership; it does not flatten provider errors or establish the cause of mapped Docker gateway
  connection timeouts. Additional controls use actual injected Fetch cancellation and actual pool mapping, while
  negative records require wrong signals, preparation/operation mismatches, borrowed metadata and equal-valued extra
  faults to be refused. These authored controls do not replace exact-source Node, Deno, Bun and real-provider execution.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Reject damaged KV
  partitions before delivering bytes or publishing a patch

  Deno KV files use immutable byte parts and a small manifest that fixes each part's position. A shortened part must not
  shift the next part into that position. Previously, streaming reads could report success with too few bytes, and a
  patch could copy a shortened predecessor into a new generation. Checking only the complete byte count also missed a
  shortened part followed by an oversized part with the same total length.

  Every partition read now validates the exact expected length before delivering its bytes. Whole-record reads, byte
  ranges, streams, append, and update share that rule. The manifest must also declare the part count implied by its
  logical size and part size. Invalid manifests reject before reader pin acquisition. Invalid parts reject with the
  `unknown` filesystem category, release the read's pin, and leave the original logical entry in place when a patch
  fails.

  ```text
  manifest: size=4, partBytes=2, parts=2
             |
             +-- part 0: [1]       -> reject: expected two bytes
             `-- part 1: [2,3,4]   -> equal total cannot repair the wrong boundary
  ```

  Normal immutable insertion does not produce these shapes. The controls deliberately modify the driver's private
  `${prefix}:v3` database namespace to model damaged storage or an external write. Applications must reserve that
  namespace for the driver. Length validation detects malformed layout; it is not a cryptographic integrity check and
  cannot detect a same-length byte substitution.

  Use the existing API normally. A read failure is evidence to inspect or restore the stored file, not permission to
  replay a write automatically:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createDenoKvAdapter } from "@okikio/opfs/adapter/deno-kv";

  const db = await Deno.openKv("application.db");
  const fs = createFileSystem(createDenoKvAdapter(db, { prefix: "documents", partBytes: 48 * 1024 }));
  try {
    await fs.writeFile("/report.bin", new Uint8Array(100_000));
    const finalByte = await fs.readFile("/report.bin", { at: 99_999, length: 1 });
    console.log(finalByte[0]); // 0; only the overlapping physical part is read.
  } finally {
    const failures: unknown[] = [];
    try {
      await fs.close();
    } catch (reason) {
      failures.push(reason);
    }
    try {
      db.close();
    } catch (reason) {
      failures.push(reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Filesystem and database retirement failed.");
  }
  ```

  Valid empty files retain their single empty part, and a final partial part retains its exact remaining length. Ranges
  still fetch only overlapping parts. Validation adds constant arithmetic and a byte-length comparison per fetched part;
  it adds no provider requests, no full-file buffering, and no background work. These are source-level costs, not a
  measured performance claim.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Native command regression
  controls now separate cold runtime admission from the behavior they test. Run the same portable contracts through the
  repository tasks:

  ```sh
  mise run test
  mise run test:node
  mise run test:bun
  ```

  A success control previously allowed only ten seconds for a new runtime to start, write its binary sentinels and exit.
  On a constrained Docker runner, it could observe a null exit code before the expected-status assertion. The assertion
  ran before the command record was written, so the failed test did not retain enough facts to distinguish a deadline
  from another native status. That failed attempt remains a failure; these changes do not establish its missing cause.

  The positive controls now use a finite 180-second operational budget. Cancellation first waits for a physically
  written marker, with a 170-second readiness budget and time left for child retirement. Native controls also supply an
  outer per-test runner budget longer than their child and cleanup lifetimes, rather than relying on a shorter Bun CLI
  default. A child that has already settled without that marker fails admission immediately. The expected binary bytes,
  status, signal, pipe EOF, quota and cleanup outcomes still decide whether the control passes. The intentional
  one-second automatic deadline remains a separate control.

  ```text
  native acquisition -> actual command facts -> physical record -> behavioral verdict -> owned retirement
                                    \________________ failure retains facts and original reasons __/
  ```

  A common test scope records each settled observation before a later assertion or cleanup can fail. Diagnostics
  preserve the exact original reason, including `undefined` or `null`, and independent cleanup failures. No status is
  invented for an acquisition that did not produce an observation. The physical binary records are temporary fixtures;
  structured failure diagnostics are not a claim that every raw fault stream is durably archived.

  This is a test admission and diagnostic repair. It establishes neither a latency target nor a performance gain for the
  published library. Native capture's production deadline policy and validation rules retain their existing contracts.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Cancel record planning
  before replacing persisted data

  Record adapters now capture each operation's settings once and check cancellation after successful metadata/body
  acquisition, before fresh mutation or result publication. Previously an append waiting for `get()` could continue into
  `set()` after the caller aborted. The same ownership rule covers replace planning, directory creation, stat, native
  materialized reads and stream acquisition across record backends.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createLocalStorageAdapter } from "@okikio/opfs/adapter/localstorage";

  const fs = createFileSystem(createLocalStorageAdapter(localStorage, { prefix: "drafts" }));
  const controller = new AbortController();
  try {
    await fs.writeFile("/draft.txt", "first");
    await fs.writeFile("/draft.txt", " next", { mode: "append", signal: controller.signal });
  } finally {
    await fs.close();
  }
  ```

  Cancellation stops admission of new effects; it cannot roll back a mutation already dispatched to a store. Its actual
  acknowledgement or rejection remains authoritative. An append/update implemented by separate record get/set operations
  still requires cooperating writers; a backend-native transactional mode has its own stronger contract. Use the public
  filesystem's `writeFile` with its append mode when constructing lower-level operations directly.

  An acquired native read stream that cannot be published because cancellation arrived is cancelled exactly once before
  refusal completes. The adapter joins the producer's actual cancellation; an independent cancellation fault remains
  alongside the primary package `aborted` error. An uncooperative producer can keep that join pending. This does not
  promise prompt physical retirement of arbitrary borrowed store effects.

  Stored records are copied through their admitted schemas, so adapter decisions do not replay mutable getters.
  Directory projection now owns its acquired iterator explicitly: malformed child metadata and an independently failed
  `return()` both remain observable. Actual EOF performs no extra return, including cancellation caused by its done
  getter. A consumer ending listing early still returns the acquired iterator once.

  Finite controls cover delayed metadata for read/stat/append/replace/mkdir, raw undefined/null/Error cancellation
  causes, preabort without option or storage effects, changing settings, actual store rejection, already-dispatched
  acknowledgement, late acquired stream retirement and independent cleanup failure. These are behavior controls, not
  timing benchmarks or browser durability claims.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Retain native retirement
  failures and stop using consumed stage names

  A failed host write used to lose its original reason when the file descriptor also failed to close. Other paths did
  the opposite: source cancellation, OPFS staged abort and private-copy cleanup failures disappeared. Native writes now
  retain the operation failure and every independently observed retirement failure. A sole reason keeps its exact
  identity; multiple reasons remain in an `AggregateError`, including separate events that throw the same value. Reader
  EOF and stored producer errors release the lock without manufacturing a second failure by cancelling an
  already-terminal stream.

  For host copy, successful rename consumes the private stage name. Cleanup now skips that name instead of possibly
  removing another entry recreated there. Link publication leaves the stage owned, so its removal is awaited and a real
  removal failure rejects the copy. Destination bytes may already be visible when post-publication cleanup fails;
  retrying a copy blindly would not establish what happened. Failed reservation never grants permission to remove a
  collision.

  Browser OPFS positional writes also use the existing resource-local queue. For example, a close admitted after a write
  waits for that write, and a later abort shares the same winning terminal action:

  ```ts
  import { createOpfsDriver } from "@okikio/opfs/driver/opfs";

  const driver = createOpfsDriver(await navigator.storage.getDirectory());
  await driver.writeFile("/state.bin", new Uint8Array([0]), { mode: "replace" });
  const file = await driver.openWritableFile!("/state.bin", { maxPendingBytes: 1024 });
  const written = file.write(new Uint8Array([1, 2]), { at: 0 });
  const closed = file.close();
  console.log(file.abort("late cancellation") === closed); // true: close already won
  await Promise.all([written, closed]);
  ```

  The queue bounds accepted work on this file, not application publication across files. Ordinary operations after
  terminal admission reject. A failed terminal action remains failed for repeated calls; queue settlement does not claim
  successful native cleanup. Existing Node and Deno queues keep the same contract.

  All native stream writers reject non-byte JavaScript chunks rather than silently omitting them. Genuine byte-array
  views remain accepted. OPFS can abort its staged image before commit, whereas host replacement may already have
  truncated its file before invalid input arrives. Neither path gains a provider-universal rollback or durability
  guarantee.

  Authored controls use actual host stages and descriptors with injected independent faults, exact outside-entry bytes,
  source lock state and held OPFS write/terminal actions. Structural OPFS controls prove the driver's ownership
  contract; real browser behavior is a separate gate. No performance or fresh runtime result is inferred from these
  source changes.

  Deno finite-range cancellation also waits for an admitted read after closing the descriptor. This prevents late
  controller writes and early cleanup certification. A real close-induced read rejection remains retirement evidence,
  rather than being filtered by an error name. Held-read controls distinguish descriptor close from read settlement and
  preserve two independent failures even when their reasons are the same object.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Record-backed filesystems
  now refuse malformed SQL integer metadata and stored records whose reported path differs from its physical Cache or
  Web Storage key. This protects directory consumers from seeing a child that cannot subsequently be opened at the path
  listing returned.

  For example, a Cache entry for `/a` containing a valid record that says `/b` previously appeared as `/b` in its parent
  listing. Exact reads still used physical keys, so `/a` failed validation and `/b` was absent. The driver now rejects
  that listing with `TypeError`; the facade retains it as the cause of `FileSystemError`. The read does not move,
  overwrite or repair the corrupt entry. Unrelated keys outside the reserved namespace remain outside this projection.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createLocalStorageAdapter } from "@okikio/opfs/adapter/localstorage";

  const fs = createFileSystem(createLocalStorageAdapter(localStorage, { prefix: "reports" }));
  try {
    await fs.writeFile("/daily.txt", "accepted result");
    for await (const child of fs.readDir("/")) console.log(child.name);
  } finally {
    await fs.close(); // the injected storage area remains caller-owned
  }
  ```

  Keep the configured namespace exclusive to this record format. When older or externally edited persistence is corrupt,
  inspect and explicitly repair or migrate the original records; a listing failure is not permission to recursively
  clear unrelated application data.

  SQL connectors can return BIGINT metadata as decimal strings. The db0/SQLite record layer previously parsed a numeric
  prefix: `"3junk"` or `"3.5"` became `3`, and a matching three-byte payload could be accepted. It now requires a
  complete nonnegative decimal integer string and a JavaScript safe-integer result. Leading decimal zeros remain
  accepted; signs, whitespace, fractions, exponents, nondecimal notation, trailing text and overflow reject. Genuine
  number and bigint metadata retain the same safe-integer boundary. Canonical base64 and its exact decoded size remain
  independently validated.

  The maintained controls exercise the public driver and facade with independently authored bytes and paths. Native Node
  SQLite tests retain string metadata in caller-owned TEXT columns so SQLite affinity cannot erase the malformed lexeme
  before admission. Browser controls mutate real Cache Storage and localStorage JSON at an unchanged key, prove get/list
  refusal and absence of the ghost path, then exercise explicit repair. These controls do not certify PostgreSQL/MySQL
  connector compatibility, browser crash durability, or every storage engine behind an ecosystem wrapper. No performance
  improvement is claimed; key comparison adds constant work per listed record and complete integer admission scans the
  connector's supplied decimal text.

  Writes bind admitted size/timestamp integers as canonical decimal text. This matters for caller-owned TEXT columns:
  native SQLite can otherwise store a JavaScript number `0` as the text `"0.0"`, which the complete integer reader
  correctly refuses. INTEGER/BIGINT columns apply their ordinary SQL affinity to the same exact decimal parameter. Write
  admission keeps the safe-integer boundary; connector transport cannot silently introduce a fractional spelling into
  the persisted format.

  The exported db0 backend also admits one complete record image before its asynchronous path hash. Changing the
  caller-owned record while hashing is pending cannot mix an original path identifier with later payload or metadata.
  This copy does not transfer ownership of the input record or database.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Finish each mounted
  cancellation scenario before reusing its filesystem

  The Mountpoint and BlobFuse correctness run stalls a real producer, aborts its write, then writes and reads
  `[1, 2, 3]` at the same path. That final byte comparison proves the path can be used again; a timeout alone cannot
  prove that a reader, file, or path lock was released.

  Previously an admission or cancellation deadline could make the case fail while its write was still running. The
  harness recorded the failed case and moved on; only the later filesystem close owned that outstanding operation. Each
  case now owns its producer, both operational alarms, and the pending write together. On every exit it aborts and
  awaits the write before another case can run. An alarm refuses the scenario and never supplies normal EOF. Both
  admission and cancellation have a 60-second operational budget rather than a five-second admission or 1.5-second speed
  assertion.

  ```text
  producer admitted → caller abort → write settles → source unlocked/cancelled once → same-path exact bytes
         ↓ operational refusal
  abort → await actual write settlement → retain original refusal and independent retirement failures
  ```

  The import-safe scenario owner also runs against the memory facade in the maintained runtime controls. Manually held
  alarms and cleanup gates check that timeout, early failure, and alarm-acquisition failure cannot return before the
  owned write settles. The controls retain `undefined`, `null`, and Error rejection identity and an independent late
  failure. A write that reports settlement while retaining its source reader is an independent failure. These controls
  exercise ownership rather than simulate Docker or claim mounted-provider success.

  The five concurrent create/read checks also await every started sibling before the next case. All independent failures
  remain in the failed row through the existing bounded diagnostic serializer, including `undefined`, `null`, and
  aggregated retirement causes. This does not change the authored create/read bytes or benchmark callbacks.

  Run the actual mount workflow with `mise run test:clients`. Its existing mount capability exclusions and byte
  workloads remain unchanged. A backend that ignores cancellation forever still needs the outer runner to terminate it;
  the harness does not report invented cleanup. Historical mounted passes and earlier failed preparations remain
  separate evidence from this revised source.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Persistent browser fixtures
  now separate native acquisition and retirement from the ordinary test-body budget. Keep using `mise run test:browser`;
  assertions, capability oracles, retries and the global suite timeout are unchanged.

  For the five Firefox byte, cancellation, isolation and reopen scenarios, run:

  ```sh
  mise run test:browser --project=firefox tests/browser/opfs.spec.ts --retries=0
  ```

  A retained Firefox trace showed the first functional evaluation starting only about 100ms before the test's shared
  30-second deadline. Browser launch, page creation, navigation and fixture readiness had already consumed that budget;
  the timeout then closed the page. A later test failed during browser acquisition before running library behavior. This
  was not evidence that the round-trip operation itself waited 30 seconds.

  Each persistent context now launches with a native deadline of at most 30 seconds, shortened when its acquired owner
  has less time left. Separate 90-second fixture setup/teardown retains native retirement time. The native acquisition
  settles through Playwright's cancellation mechanism; the fixture does not leave a `Promise.race()` loser running after
  it times out. Context close is registered immediately and returns one settling promise; profile removal follows
  context release in reverse ownership order.

  ```mermaid
  flowchart LR
    profile[Acquire disposable profile] --> launch[Launch within remaining owner budget]
    launch --> own[Register context release]
    own --> behavior[Run behavioral assertions]
    behavior --> close[Await native context close]
    close --> remove[Remove owned profile]
  ```

  The same-profile reopen case retains its authored write, native close, reopen and independently observed read. Its
  explicit 180-second scenario budget accounts for two acquisitions and closes. Its 30-second scenario reserve plus the
  acquisition owner's additional 30-second retirement reserve leave at least 60 seconds before the scenario deadline at
  acquisition dispatch. The second launch checks that remaining lifetime before dispatch. It still caps each native
  launch at 30 seconds. Profiles now use the same disposable owner rather than leaving cache/profile trees in report
  output. These are finite operational budgets, not new performance claims or a guarantee that an unresponsive OS call
  can be interrupted. Actual supported browser failures remain gate failures.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Preserve the task result
  when Git refuses its checkout

  A completed Linux task could disappear from the preparation journal when a later Git request failed. Its captured
  stderr was also discarded, leaving a generic source-enumeration error after the owned snapshot had already been
  removed. That made a task failure, an ownership refusal, and a missing Git repository difficult to distinguish.

  Preparation now records the actual task code/signal separately from source-hash and revision admission. Both post-task
  requests retain their own failures, and a zero exit does not certify unknown source identity. Exact failed Git
  stdout/stderr bytes, arguments and checkout paths survive in structured journal diagnostics. Cleanup faults remain
  separate; no ownership exception or weaker source scan replaces the failed Git request.

  Use the existing command from the checkout root:

  ```sh
  mise run release -- --operation version
  ```

  Successful preparation keeps the existing candidate and archive workflow. A failed initial admission writes
  `.tmp/releases/authority-<attempt>.json`; a failed snapshot keeps its `gates-<revision>-<attempt>.json` record with
  execution and integrity outcomes. Inspect that evidence before repairing the owning runner. Version2 journals require
  both successful task execution and verified source identity; older successful receipts retain their existing checks. A
  supervisor interruption may leave pending or partial evidence, which cannot become publication authority.

  ### Admit native Git ceilings without selecting another repository

  A damaged snapshot must not borrow an intact ancestor repository. Git commands keep ordinary repository discovery and
  its ownership checks, but set `GIT_CEILING_DIRECTORIES` to the canonical parent of the requested checkout. An invalid
  or missing local Git repository then fails instead of selecting an original checkout above it. The authority boundary
  rejects ambient `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
  `GIT_ALTERNATE_OBJECT_DIRECTORIES` and `GIT_NAMESPACE` selection overrides. The journal records only the rejected
  variable name in `selection.variable`, not its value.

  A parent path must fit one native ceiling entry. Unix uses `:` as the list separator and rejects a parent containing a
  colon. Git for Windows uses `;`, so a drive-letter path such as `C:\releases` remains one entry, while a parent
  containing a semicolon rejects. The pure ceiling admission applies to Git requests on either platform; it does not add
  Unix permission requirements to Windows plan or upload commands. Preparation itself still requires the documented
  ordinary Unix account. This follows
  [Git's discovery contract](https://git-scm.com/docs/git#Documentation/git.txt-codeGITCEILINGDIRECTORIEScode), its
  [native separator parsing](https://github.com/git/git/blob/v2.51.2/setup.c#L1368-L1374) and
  [Windows separator definition](https://github.com/git/git/blob/v2.51.2/compat/mingw.h#L36). No explicit `--git-dir`
  selection or ownership exception replaces discovery admission.

  ### Retain failed report bytes before retiring their owner

  Snapshot `.tmp/reports` are copied once into the attempt's outer reports directory before cleanup on both success and
  failure. A failed gate does not need a successful fresh Git identity request to retain binary captures and JSON
  reports. The journal marks them `outcome:failed` and `sourceIdentity:expected`: source/revision name the admitted
  attempt inputs, not a newly verified failed snapshot. A copy that fails keeps `copyState:partial` and its independent
  diagnostic while cleanup continues. Only completely successful preparation labels retained reports with verified
  source identity.

  The acquired temporary root and cloned source root must retain their physical identities before any snapshot Git
  request, source read, task dispatch, package copy or report read. Replaced owners produce `SnapshotError` with
  `snapshot.stage:admission`; this is an admission failure, not an invented Git exit. Both post-task integrity attempts
  record their own refusal after the actual task result has been observed. Source files and copied package paths also
  reject nested aliases before reading. Canonical OS prefix aliases such as `/var` and `/private/var` are resolved at
  acquisition; a later gate-created alias does not acquire the outside tree.

  The report root and its `.tmp` parent must be physical directories under that admitted source root. A regular file or
  an outside parent/root alias rejects before capture. Child report aliases retain the existing confined copy rule.
  Serialized failures use `ReportError` with `report.stage:admission` for owner/root admission, or `report.stage:copy`
  for capture after admission. The original cause is retained separately. Consumers can inspect these stable fields
  without matching human diagnostic wording.

  These illustrative selected fields show why a completed failing task, refused source identity and rejected report root
  remain different observations; they are not an actual run receipt:

  ```json
  {
    "passed": false,
    "steps": [{
      "task": "consumer-check",
      "code": 9,
      "execution": { "state": "exited", "success": false, "signal": null },
      "integrity": { "source": { "state": "failed" }, "revision": { "state": "failed" } }
    }],
    "diagnostics": [{ "name": "ReportError", "report": { "stage": "admission" } }]
  }
  ```

  Actual journals also retain completion times, independent causes, reported Git status/raw bytes when Git was
  dispatched, and cleanup faults. Failed or partial retained reports cannot authorize a prepared receipt or publication.
  Retention is local best-effort evidence, not a promise after supervisor interruption or an indefinitely open
  descendant stream.

  ### Restore only physical objects inside the acquired owner

  Preparation records each protected file/directory's original mode and exact device/inode identity before removing
  write permissions. Positive safe integer identities are required; absent, zero or rounded numeric identities cannot
  distinguish owned objects reliably. Cleanup walks the acquired physical temporary root without following symbolic
  links and restores only identities in that protection record. Renaming a protected subtree inside the owner keeps its
  identity, so its permissions can be restored at the new path. Replacing a frozen path with an outside alias never
  grants permission to change that target's mode or bytes. Immutable copied OPFS inputs follow this same rule.

  An unregistered output directory whose gate removed all permissions remains a real cleanup failure; restoration does
  not silently repair arbitrary task output. Descendant restoration errors and the attempted native removal remain
  independent. A replaced temporary root blocks both report capture and cleanup there; the tool leaves the unadmitted
  location alone and records the refusal. A supervisor must use its own previously acquired namespace to retire any
  safely displaced private root. Child-written path markers are observations, never deletion authority.

  The restoration scan adds metadata work per owned entry, including private caches. Gates must be settled and
  quiescent: [Deno's filesystem API](https://docs.deno.com/api/deno/file-system/) exposes path-based `chmod` and
  `remove`, not an atomic handle-based permission-and-deletion transaction. Checks cannot prevent hostile concurrent
  same-user replacement between admission and a syscall, nor promise cleanup after abrupt process termination. These
  limits do not relax source admission, Git trust checks or successful-receipt requirements.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Own buffered reads
  before publishing their stream

  Value-oriented backends, such as memory and record stores, expose a file as one materialized stream chunk. Previously
  `openReadStream()` returned while an internal asynchronous `start()` was still reading the record. A caller abort
  could reach both that pending adapter read and the returned stream wrapper, producing two synthetic aborted failures
  from the same facade request.

  The open promise now owns that materialization before publishing the stream. Opening a missing or malformed buffered
  file rejects the open promise rather than publishing a stream whose first read discovers the acquisition failure.
  After successful opening, one stream owner observes caller cancellation. Native streaming remains incremental and does
  not materialize the body.

  ```ts
  import { createFileSystem, FileSystemError } from "@okikio/opfs";
  import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

  await using fs = createFileSystem(createMemoryAdapter(), { coordination: "local" });
  await fs.writeFile("/state.bin", Uint8Array.of(17, 31), { parents: true });
  const controller = new AbortController();
  const source = await fs.openReadStream("/state.bin", { signal: controller.signal });
  const reader = source.getReader();
  try {
    controller.abort("screen closed");
    await reader.read();
  } catch (reason) {
    if (!(reason instanceof FileSystemError) || reason.code !== "aborted") throw reason;
    console.log(reason.cause); // "screen closed": one cancellation observation
  } finally {
    reader.releaseLock();
  }
  ```

  Cancellation before opening reaches no adapter operation. Cancellation during a buffered read waits for that acquired
  operation to settle, then refuses publication. An actual adapter rejection retains its own cause; checking a later
  signal state does not replace it. When a native stream arrives after cancellation, the facade retires it once and
  joins physical cancellation before rejecting. A failed retirement remains beside the acquisition failure in the
  normalized aggregate cause, including an independently observed equal-valued, null or undefined failure.

  This changes the buffered route's publication boundary, not its memory cost: it still materializes the selected range
  and exposes one chunk, with no added byte copy. Open metrics now count a successful buffered acquisition only after
  that materialization succeeds. Caller options are captured once and cancellation is checked before the next option or
  adapter effect. Existing optimization switches continue to select native versus materialized routes.

  An arbitrary backend that does not settle cannot be preempted by an AbortSignal. Opening and retirement may therefore
  remain pending while the borrowed backend owns physical work. This change does not claim provider atomicity, a memory
  ceiling, or a new cleanup-observer API.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep workload support in
  benchmark input receipts

  A benchmark program could keep the same hash while its shared cancellation barrier, browser cleanup or upstream
  provenance changed. The native collector's old selected roots omitted those inputs, and browser collection had no
  before/after source guard. Dependency installs and generated outputs inside admitted trees could also enter a receipt.

  Native, provider, browser and FUSE collectors now use one maintained support catalog. It includes production and
  benchmark programs, test support, raw upstream provenance, manifests and command wrappers. Correctness test
  definitions and nested dependency/output/VCS trees are excluded; benchmark Playwright specifications remain measured
  programs. Required roots must be regular owned paths, and symbolic links are never followed. Keep executable local
  workload support in these maintained roots rather than linking it from an excluded or external tree.

  Use the canonical collectors from the repository root:

  ```sh
  node bench/report.ts
  OPFS_PROVIDER_VERIFY=1 mise run bench:providers
  mise run bench:browser
  mise run test:clients
  ```

  The native and FUSE reports retain their existing metadata and raw output. Browser collection adds
  `.tmp/reports/browser-bench/inputs.json`; provider orchestration adds `provider-inputs.json` in its report directory.

  Native, FUSE and standalone provider invocations now acquire fresh report directories atomically. The readable
  timestamp is followed by an owned random suffix. Two invocations starting in the same millisecond therefore keep
  separate progress and raw evidence instead of overwriting one another's metadata. Provider children still write into
  their explicitly supplied parent report directory. Receipts retain running or invalid admission separately from
  workload results. An unchanged input receipt does not mean tests passed or timings are valid. A missing required input
  or changed source rejects collection, with failure evidence retained beside raw workload output.

  This catalog deliberately includes some support that a particular workload does not execute; it is not a parsed
  complete import graph. Before/after hashes cannot detect a temporary edit restored between observations or prove
  installed dependency bytes. Use a frozen owned source snapshot and retain runtime/provider identities for comparisons.
  No latency, allocation or throughput change is claimed.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep raw request-buffer
  signing and transmission on the same native bytes

  A low-level `request()` can receive an `ArrayBuffer` from another JavaScript realm. Native Fetch can read those bytes,
  but the client previously used a local `instanceof ArrayBuffer` check when deciding how to hash an S3 body or derive
  Azure's Shared Key content length. A foreign three-byte body could therefore use `UNSIGNED-PAYLOAD` in S3 or omit the
  known length in Azure, while Fetch still transmitted all three bytes.

  Raw buffers now use native brand, size and readability checks before credentials or dispatch. Own metadata cannot
  change that range. Detached buffers reject rather than become empty bodies, and genuine empty buffers remain valid.
  Fixed ordinary buffers retain identity without a byte copy only when they have this realm's captured native prototype
  and no own metadata. Hosts can read ordinary backing properties, including `byteLength` and `detached`, during
  BodyInit extraction. Resizable, foreign, custom-prototype or own-metadata backing therefore receives one clean fixed
  copy before hashing, signing and retries. Byte views use the same backing policy with a copy of only their admitted
  native range. Each attempt keeps that captured body even when the original input changes; caller getters are not
  consulted.

  This function accepts an already configured, caller-owned S3 client:

  ```ts
  import type { S3ClientType } from "@okikio/opfs/s3";

  export async function writeRaw(client: S3ClientType): Promise<number> {
    const body = new ArrayBuffer(3, { maxByteLength: 6 });
    new Uint8Array(body).set([1, 2, 3]);
    const writing = client.request({ method: "PUT", key: "raw.bin", body });
    body.resize(0);
    const response = await writing;
    try {
      return response.status;
    } finally {
      await response.body?.cancel();
    }
  }
  ```

  The request keeps the initial three bytes because this resizable input is captured before the asynchronous signing and
  transport steps. A clean local fixed buffer remains borrowed, so its caller still keeps bytes valid and unchanged
  until the request settles, without adding backing properties or changing its prototype. A required raw-buffer copy
  costs the native body length; it is not a performance speedup. Existing S3 raw-buffer hashing costs remain unchanged
  for fixed inputs. Copying still requires caller cooperation during admission.

  ```text
  native raw range → clean local fixed backing without own keys: borrow identity
                   → other genuine backing: copy once → hash/length → sign → repeated attempts
  ```

  The maintained controls calibrate clean authored native `Request` bytes, then send actual same-realm and foreign-realm
  original buffers through the client. They inspect authorization inputs and consume exact native request bytes,
  including false own metadata, custom prototypes, empty and detached inputs, retries, immediate caller changes and
  credential-time mutation. Raw and view backing with a true or throwing `detached` property must not trigger caller
  getters; clean local fixed backing retains its no-copy path. Browser controls use actual same-origin iframe buffers,
  independently compare S3 hashes and Azure lengths, and mutate caller RAB storage at dispatch to test the fixed wire
  snapshot. These are transport/signing controls with synthetic credentials, not evidence that a live cloud provider
  accepted a request. Raw `SharedArrayBuffer` is still outside the declared `BodyInit` contract; shared-backed byte
  views retain their separate fixed wire conversion.

  Browser controls also construct fixed and resizable raw buffers in actual same-origin iframes. They compare the bytes
  consumed by native `Request`, S3 payload hashes from independent Web Crypto, and Azure's prepared `Content-Length`.
  Growing and replacing the caller's resizable bytes at dispatch must leave the admitted fixed wire snapshot intact. An
  actual iframe native resize probe records feature absence. These controls do not claim cloud-network acceptance or
  native `Request` support for bare resizable backing.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Read exact zero-length
  ranges without requesting a byte

  Direct S3 and Azure clients, and their object drivers, now apply the same finite range admission. Previously,
  `length: 0` produced an inclusive one-byte HTTP range. The filesystem adapter already returned no bytes, so
  applications using a client directly saw different behavior.

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";

  const client = createS3Client({
    endpoint: "https://s3.us-east-1.amazonaws.com",
    bucket: "example-bucket",
    region: "us-east-1",
    credentials: { accessKeyId: "replace-with-your-access-key", secretAccessKey: "replace-with-your-secret-key" },
  });
  const empty = await client.get("report.json", { at: 100, length: 0 });
  console.log((await new Response(empty).arrayBuffer()).byteLength); // 0
  const first = await client.get("report.json", { length: 1 }); // requests bytes=0-0
  ```

  A zero-length read returns a local empty stream before credential refresh, authorization or Fetch. It does not check
  whether the object exists. Offsets and lengths must be nonnegative safe integers, and the inclusive end must remain a
  safe integer. Invalid ranges reject before dispatch; rounding and clamping cannot repair them. A captured pre-aborted
  signal also rejects, preserving its observable reason, including null or undefined.

  Nonzero reads retain provider HTTP errors and EOF behavior. In particular, a range starting at or beyond EOF can still
  fail with the provider's range status; the direct protocol client does not promise filesystem slice semantics. Caller
  settings are captured once before authorization. The stream returned for a remote read remains the caller's
  responsibility to consume or cancel.

  Maintained controls use real loopback Fetch through both clients and drivers to inspect headers, returned bytes,
  refusal and absent credential/transport effects. These controls establish the client boundary; real provider
  interoperability remains a separate gate.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) The offline Linux Deno lanes
  now disable Deno's optional native `node` launcher while keeping the complete copied cache sealed. Run the same
  maintainer command:

  ```sh
  mise run test:linux
  ```

  Deno 2.9.7 can create a cached `node` alias to its executable in the container image before application code starts.
  That executable lies outside the admitted input tree. Source admission correctly rejected the new alias instead of
  accepting an unguarded runtime dependency. The two Deno containers now use the supported `DENO_DISABLE_NODE_SHIM=1`
  environment setting during root admission, ordinary worker startup and Deno test execution.

  This policy belongs to the offline maintainer lanes. It does not change application environments or library behavior.
  The selected portable, upstream, Deno filesystem and Deno KV tests use Deno directly; their maintained test closure
  does not require a child named `node`. The independent Node 22 and Node 24 lanes still use real Node. Deno's `node:`
  built-in compatibility remains available. If a future Deno fixture launches a runtime child, use the explicit native
  Deno executable, such as `Deno.execPath()`, or admit a separate Node emulation fixture rather than relying on an
  implicit external alias.

  Disabling the launcher alone did not prevent root startup from adding analysis databases and SQLite journal files to
  the copied cache before read-only admission. Root admission now gets a separate UUID-named output cache under `/tmp`.
  That worker uses only local copied modules and native built-ins, so it needs no downloaded dependencies. The container
  owns these disposable runtime outputs, and its receipt declares their path. Ordinary Deno worker startup and tests
  still use the complete root-owned read-only input cache. Inputs are never pruned or made writable to admit startup
  outputs.

  All source, dependency and cache byte, mode, membership and alias guards remain in force. The same complete input
  cache must pass before/after admission; input changes still reject the lane. The independently observed root and
  ordinary worker identities retain their native Deno authority. Later workload subprocess credentials rely on exec
  inheritance and NoNewPrivs rather than a separate proc observation of every descendant. This change makes no
  performance claim and does not certify an arbitrary Deno cache or future runtime version. Setup and output-cache
  disposal remain separate from measured library work.

## 0.1.1 — 2026-12-16

### Patch changes

- Keep npm and JSR on the same OPFS source revision. The release includes the reviewed S3 continuation and response
  handling fixes.

## 0.1.0

2026-10-06

### Preserve Drizzle column types without importing unrelated dialect declarations

The Drizzle driver now exposes a small column contract that retains the table builder's inferred string and number
values. Importing the driver no longer requires consumers to type-check every SQL dialect reached by Drizzle's public
column declarations. Applications still supply actual Drizzle columns; construction rejects missing columns and plain
objects that imitate the column shape before querying the database.

For example, a text path column and a numeric size column remain valid, while a text size column fails the public type
contract. Existing Drizzle tables retain their inference. This change addresses the OPFS declaration boundary;
applications that directly import other Drizzle entry points still depend on those upstream declarations and their peer
requirements.

### Use the configured Blob operation version for SAS requests

Azure SAS requests now select the client's configured REST version through `api-version`, including source URLs for
server-side copy. Previously, Azure could use the token's older signing version to execute an operation even though the
client planned its upload against newer block limits.

The token's signed `sv`, signature and permissions remain intact. The configured client version takes precedence over an
`api-version` embedded in the token or a low-level request query, matching the existing `x-ms-version` header rule.
Applications that need older Blob operation semantics should set the client `version` option explicitly.

### Preserve a multipart source failure after admitted work finishes

A multipart upload can have two independent failures: the input iterator can reject while an already admitted part
upload also fails. The upload now waits for admitted work to settle and preserves both failures. An iterator rejection
is retained even when its rejection value is `undefined`.

This matters when a network-backed input stops midway through an S3 or Azure transfer. Previously, a pooling primitive
could lose the source rejection while draining its remaining operations, leaving the caller without the failure that
interrupted the input.

| Failure                                   | Observable result                                 |
| ----------------------------------------- | ------------------------------------------------- |
| Input fails; admitted operations succeed  | Input rejection is preserved                      |
| An operation fails; input succeeds        | Operation rejection is preserved                  |
| Input and an operation fail independently | Both reasons are retained in an aggregate failure |

Applications should await the transfer's terminal result. A progress notification reports activity; it does not prove
the upload completed. This repair does not add a public pooling API or change caller ownership of provider clients.

### Inspect a storage route before transferring data

OPFS now separates the backend driver, OPFS adapter, and portable filesystem facade. Applications can use native backend
capabilities where they are available and use explicit portable fallbacks elsewhere. Each driver describes its
requirements and limits, so a large upload does not have to discover an unsupported route after reading the input.

```ts
import { createFileSystem } from "@okikio/opfs";
import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

await using files = createFileSystem(createMemoryAdapter(), { coordination: "local" });
await files.writeFile("/state/config.json", '{"enabled":true}', { parents: true });
const bytes = await files.readFile("/state/config.json");
console.log(new TextDecoder().decode(bytes)); // {"enabled":true}
```

For persistent storage, select a browser OPFS, Node, Deno, Bun, database, S3, or Azure adapter explicitly. Memory
storage lasts only as long as the supplied adapter. Applications retain ownership of injected clients, databases, and
externally opened storage resources.

```text
backend client -> driver -> adapter -> filesystem -> ecosystem bridge
                  native     OPFS       paths, locks      consumer API
                  limits     primitives cancellation
```

This layering matters for object stores: a directory is a key prefix, and append, rename, range reads, and multipart
uploads have backend-specific costs. S3 and Azure Blob clients implement the documented operation subsets; this release
does not claim complete vendor API coverage, a Google Cloud Storage client, or POSIX semantics for every backend.

**Migration:** code using backend-specific internals should select a public driver or adapter subpath. Importing the
root does not connect to providers or initialize a browser worker. Host roots are lexical mappings and can follow
existing symlinks; they are not a filesystem security sandbox.
