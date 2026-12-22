# Execution environments

## Purpose

`@okikio/opfs` keeps the portable filesystem frontend separate from the runtime/backend driver. The root module remains
safe to import in Window, workers, Deno, Bun, and Node. Runtime-specific code stays on explicit driver/adapter subpaths.

The package does not select behavior from a runtime-brand table. It probes actual browser capabilities and reads
configured driver capabilities/requirements.

## Browser OPFS

Native browser OPFS begins with `navigator.storage.getDirectory()`.

The root convenience path is:

```ts
import { openFileSystem } from "@okikio/opfs";

await using fileSystem = await openFileSystem();
```

The explicit layers are:

```ts
import { createFileSystem } from "@okikio/opfs";
import { createFileAdapter } from "@okikio/opfs/adapter/file";
import { createOpfsDriver } from "@okikio/opfs/driver/opfs";

const root = await navigator.storage.getDirectory();
const driver = createOpfsDriver(root);
const fileSystem = createFileSystem(createFileAdapter(driver));
```

### Window

Use the asynchronous filesystem API. Do not assume sync access is available from Window.

### DedicatedWorker

Use asynchronous methods normally. `openSyncFile()` succeeds only when the actual OPFS file handle exposes synchronous
access in that realm. The library probes the method rather than inferring support from the worker type.

### SharedWorker

Pages can opt into one mounted filesystem in a SharedWorker. Put the server initialization in a same-origin module
worker. The application chooses the worker URL and mount.

```ts
// opfs.worker.ts
import { serveOpfsWorker } from "@okikio/opfs/worker/server";

self.addEventListener("connect", serveOpfsWorker({ mount: "/notes" }));
```

```ts
// Page module
import { connectOpfsWorker } from "@okikio/opfs/worker";

await using notes = await connectOpfsWorker({
  url: new URL("./opfs.worker.ts", import.meta.url),
  name: "notes",
  mount: "/notes",
});

await notes.writeFile("/draft.txt", "edited here");
const draft = new TextDecoder().decode(await notes.readFile("/draft.txt"));
```

Each tab owns its port. Closing it cancels its pending calls and waits for the worker to drain them. Other tabs stay
connected while the browser keeps the worker alive. A silent port expires after two minutes by default. Reconnect to the
same mount if a suspended tab loses its lease or the browser retires the worker. If a write loses its reply, inspect the
stored file before retrying. Reads and writes are buffered up to 8 MiB per call. Use the direct filesystem API for large
streamed transfers. SharedWorkers expose asynchronous OPFS. Dedicated Workers own native synchronous access handles.

The SharedWorker client defaults to a module script. Pass `workerOptions: { type: "classic" }` for a classic entry
script. Other browser worker options, including `credentials`, pass through `workerOptions`. A name in `workerOptions`
takes precedence over the top-level `name`. Use a different worker name when a running worker with the same URL was
started with different options.

An application can provide `createWorker(url, options)` to return a fresh session port and, optionally, a source of
startup errors. The factory can select a native worker or a ponyfill for that connection. OPFS owns the returned port
and its listeners. The application owns any worker it creates and decides when to terminate it.

For example, when using the dedicated-worker mode of `@okikio/sharedworker`, wrap that worker with the ponyfill and
transfer a fresh `MessageChannel` port to the worker's admission listener. Return the other port as
`{ port: port1, errors: ponyfill }` from the factory. The worker calls `serveOpfsPort` on its received port.

### Sessions over MessagePort

Use `serveOpfsPort({ mount })` once in the realm that owns OPFS. For each authorized client, transfer one end of a new
`MessageChannel` to that realm and give the other end to `connectOpfsPort(port, { mount })`. The host opens the same
mount for every admitted port. Each session owns its port and follows the same close and expiry rules as a SharedWorker
session. The SharedWorker convenience API already receives its port from the browser.

```mermaid
sequenceDiagram
  participant App as Client application
  participant Port as Session port
  participant Host as OPFS host
  App->>Port: Connect and confirm the fixed mount
  Port->>Host: Admit session and start its lease
  App->>Port: Send requests and one-way heartbeats
  Port->>Host: Run bounded work on the mounted filesystem
  Host-->>App: Reply with matching request ID
  alt The client disconnects
    App->>Port: Close the session
  else The client disappears
    Host->>Host: Expire that session's lease
  end
  Host->>Host: Retire the port and its pending work
```

The session port and lease belong to one client. The host and its other ports remain available when a tab closes. A new
connection gets a new port and lease.

For a dedicated worker, send the port with `worker.postMessage(message, [port])`. In a service worker, check the sending
client against your application policy before attaching its port. The browser can stop or replace a service worker
between operations. Reconnect after a lost reply and inspect the stored file before retrying a write.

For an iframe, put the host in a document with OPFS access. Send the port with an exact target origin and verify the
sender's origin and window before accepting it. For example, a same-origin iframe can admit only its direct parent:

```ts
// Frame module
import { serveOpfsPort } from "@okikio/opfs/worker/server";

const serve = serveOpfsPort({ mount: "/notes" });
window.addEventListener("message", (event) => {
  if (
    event.source === window.parent && event.origin === window.location.origin &&
    event.data === "opfs-session" && event.ports.length === 1
  ) {
    serve(event.ports[0]!);
  }
});
```

```ts
// Parent module, after the frame has loaded and installed its listener.
import { connectOpfsPort } from "@okikio/opfs/worker";

const frame = document.querySelector("iframe")?.contentWindow;
if (!frame) throw new Error("The storage frame is missing.");
const { port1, port2 } = new MessageChannel();
frame.postMessage("opfs-session", window.location.origin, [port2]);

await using notes = await connectOpfsPort(port1, { mount: "/notes" });
await notes.writeFile("/draft.txt", "edited here");
```

One iframe can serve multiple clients whose ports reach that frame. The application owns that routing, and removing the
frame ends its service. Browser storage partitioning and sandbox settings determine what OPFS the frame can access. An
admitted port grants access to the fixed mount, so hand it only to an authorized peer. BroadcastChannel uses a named
audience within a storage partition. OPFS session requests and replies travel on their dedicated ports.

### ServiceWorker

Use asynchronous methods and keep the event lifetime explicit:

```ts
self.addEventListener("message", (event) => {
  const work = (async () => {
    const fileSystem = await openFileSystem();
    await fileSystem.writeFile("/events/latest.json", "{}", { parents: true });
  })();

  event.waitUntil(work);
});
```

The filesystem cannot extend a ServiceWorker event lifetime by itself.

## Iframes and storage partitioning

A same-origin iframe opens storage for its current storage key normally.

A third-party iframe can receive partitioned storage according to browser policy. Normal `openFileSystem()` does not
attempt to escape that policy.

`@okikio/opfs/iframe` contains the explicit Storage Access API-related OPFS request helpers for browsers that expose
them:

```text
supportsUnpartitionedOpfsRequest
requestUnpartitionedFileSystem
```

The application owns user activation and permission presentation.

A sandboxed opaque-origin iframe can reject storage. Use `probeOpfs()` and the actual normalized error rather than
browser-name guessing.

## Private browsing and quota

Private/incognito modes can change availability, quota, persistence, and lifetime. The package does not fingerprint
private browsing.

```text
probe actual storage capability
        |
        +-- available -> use selected route
        `-- unavailable -> inspect problem/error and choose application fallback
```

Quota is a dynamic fact. A driver/facade should not advertise one fixed unlimited capacity when the browser/provider
does not guarantee it.

## Web Locks

`coordination: "auto"` uses Web Locks when available and otherwise falls back to one-realm local FIFO locks.

`web-locks` can coordinate cooperating same-storage-key browser realms using the same lock names. `local` cannot
coordinate a separate tab/worker process. `none` disables library coordination.

## Deno

Use the convenience adapter:

```ts
import { createDenoAdapter } from "@okikio/opfs/adapter/deno";
```

or the explicit driver:

```ts
import { createDenoDriver } from "@okikio/opfs/driver/deno";
```

The configured `root` becomes virtual `/`. The runtime needs the filesystem permissions selected by the host
application. The virtual path mapper rejects lexical escape, but Deno follows symbolic links during normal file I/O. Use
a trusted host root; this option is not a sandbox against another process that can modify that directory.

Deno KV is a separate record driver under `driver/deno-kv`. It is not the host-filesystem driver.

## Node

Use `driver/node` and `adapter/node`. The driver uses `node:fs`/`node:fs/promises`/`node:stream` through the explicit
runtime subpath and maps virtual paths below one configured host root.

Node supports native streaming, ranges, copy, rename/move, positional writes, and synchronous random access where
implemented by the driver. The root check is lexical. Existing or concurrently created symbolic links can resolve
outside the configured directory, so use a trusted root rather than relying on it for security isolation.

The package engine range starts at Node 22.18. A validation host below that version can provide supplemental evidence
but cannot stand in for the declared runtime matrix.

## Bun

Use `driver/bun` and `adapter/bun`.

The driver resolves Bun lazily. It uses Bun's native file primitives for the paths where they provide a clear benefit
and the Node-compatible file driver for operations that require stronger host-filesystem behavior. It inherits the same
trusted-root/symbolic-link constraint as Node.

Bun runtime tests are required before claiming Bun behavior complete. Structural TypeScript compatibility alone is not
runtime evidence.

## Native host filenames

Virtual path normalization does not give every backend the same filename namespace. Native Node, Deno, and Bun drivers
pass mapped paths to the host filesystem. On Windows, ordinary filenames cannot contain `<`, `>`, `:`, `"`, `|`, `?`, or
`*`; reserved device names and trailing periods/spaces have additional restrictions. Applications should choose names
valid for their selected filesystem. The driver preserves native failures through `FileSystemError.cause` rather than
silently removing punctuation or renaming files. The normalized error code depends on the failure the runtime exposes.
See [Microsoft's file naming conventions](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file).

For example, `世界 %#.bin` retains Unicode, a space, percent and hash characters while avoiding the Windows-reserved
question mark. Browser, memory and provider tests continue to use `世界 %?#.bin` where the actual backend supports that
name. This host restriction does not become a universal OPFS or object-store filename rule. Native tests run the same
byte/range/streaming oracle with a valid host name and add a Windows-specific rejected-name/recovery scenario.

## Electron

A trusted Electron main process can use the Node file driver. Do not expose an arbitrary host root directly to untrusted
renderer content merely because the public API looks like OPFS. A renderer should use a controlled IPC service or
browser OPFS according to the application's security model.

## Record/database environments

localStorage, IndexedDB, Cache Storage, RxDB, unstorage, db0, Drizzle, and SQLite integrations work where their injected
upstream resource and the required Web primitives are available.

The driver describes backend requirements. The adapter/facade describes effective filesystem routes. Database-backed
record storage generally cannot claim native streaming unless the driver implements a dedicated byte lane. A backend's
transaction support does not make the generic adapter's read-modify-write append/update sequence atomic across tabs,
processes, or hosts. Cross-owner safety must come from a native driver write mode, provider condition, or
application-level serialization.

## Server coordination

`coordination: "local"` is one JavaScript realm only. It does not serialize two Node/Deno/Bun processes or two machines.

When cross-process same-path atomicity is required, use the actual backend primitive:

```text
database transaction
advisory lock
lease
provider conditional write
provider-specific lock/serialization
```

A facade-local lock cannot upgrade a best-effort database replacement into a distributed transaction.

## Import safety

The root package and provider-neutral core do not import runtime-specific implementations automatically.

Use explicit subpaths for:

```text
driver/node
driver/deno
driver/bun
driver/deno-kv
driver/s3
driver/azure
adapter/*
```

No driver reads environment variables or configures global application logging at import time.

Native host structural operations use no-follow entries and reject stable alias ancestors. Roots remain trusted host
namespaces; checks cannot prevent hostile path swaps. Positional resources order accepted native work and bound pending
buffers. Host mutation acknowledgement is not a universal crash-durability guarantee. Browser OPFS correctness suites
use disposable persistent profiles so WebKit is tested in a realm with native OPFS; unsupported actual capabilities
still report skips. [Storage ownership](storage.md) describes the runtime guarantees and recovery boundaries.

Host driver root profiles distinguish configured primitive admission from live mount/permission observations. Known
limited modes reject strong copy/move before effects; runtime restrictions, positive native-host behavior, and actual
mounted-client negative/byte oracles remain separate. See [host roots](provider/host.md).
