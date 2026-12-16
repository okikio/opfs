# TypeScript and Rust routes for storage

A developer choosing storage needs to know which runtime can reach it, who supplies credentials, and which operations
survive translation into the application API. Start with the exact catalog ID, then choose a direct client, an injected
binding, or a host service with an explicit transport. Keep the existing TypeScript source importable without a native
addon.

Run the route generator from the repository root:

```sh
node planning/storage/consumer-routes.ts > /tmp/opfs-consumer-routes.tsv
```

The output covers all 895 catalog records, including the 550 storage-option records and 453 entries marked as selectable
backends. An identified candidate still needs operation-level qualification. A family lead only tells the researcher
where to look, and the remaining rows ask for individual research. The generator does not turn a name match into an
implementation or compatibility claim.

| Ecosystem                       | What to evaluate                                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Apache OpenDAL                  | Rust operators for specific storage services. Check the exact Cargo feature and operation set. The npm Node binding has its own release and platform feature sets.                                 |
| Rust object_store               | Object operations for supported S3, GCS and Azure profiles. Compare version selectors, conditional writes and multipart receipts against the OPFS contract.                                        |
| Unstorage                       | TypeScript key-value drivers and a caller-owned store. Check value representation, listing, expiry and deployment runtime before translating filesystem operations.                                |
| Vendor SDKs and native bindings | Direct access when the SDK exposes the required provider state. Keep SDK ownership, browser CORS and credential scope explicit.                                                                    |
| First-party implementation      | Use when no suitable implementation exists, the available library hides required state, or the user wants tighter dependency control. Reuse existing OPFS protocol code when the behavior matches. |

Primary references: [OpenDAL Rust services](https://opendal.apache.org/docs/rust/opendal/services/index.html),
[OpenDAL Node binding](https://opendal.apache.org/docs/nodejs/),
[object_store](https://docs.rs/object_store/latest/object_store/), and [Unstorage](https://github.com/unjs/unstorage).

For each candidate, record the exact maintained repository and package, version or commit, license, build features,
supported hosts, and tested operations. A Rust crate that performs network or filesystem I/O on a server needs a
separate browser route. Wasm callers supply browser capabilities explicitly. A Node addon requires its own runtime, OS
and architecture checks. Users can also inject their own client or use a Rust service through an explicit transport.

Keep test SDKs and benchmark tools in development dependencies. An optional integration may borrow an installed library
or ship through its own entrypoint once the user approves its runtime dependency. For a first-party client, qualify
reads and writes against independent producer or provider evidence, then document where its behavior differs.
