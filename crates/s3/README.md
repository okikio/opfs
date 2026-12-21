# Bounded S3 operations in Cargo

`opfs-s3` validates one bounded, revision-bound range. The caller owns HTTP, authentication, timeouts and cancellation.
Use the same endpoint and object key for the HEAD and GET. Deliver GET chunks from the original, untransformed response
body and call `finish` only after EOF and response retirement. If the operation fails or is cancelled, retire the
response and drop the pending body.

```rust
use opfs_s3::{GetMetadata, ReadPlan};

let plan = ReadPlan::new("objects/plan.txt", 4, 8, 16)?.unwrap();
// HEAD status 200, size 9 and a strong revision supplied by the host.
let get = plan.accept_head(200, "9", "\"revision-17\"")?;
assert_eq!(get.range(), (4, 8)); // Inclusive offsets, clamped at EOF.
assert_eq!(get.if_match(), "\"revision-17\"");

let mut body = get.accept(GetMetadata {
    status: 206,
    content_range: "bytes 4-8/9",
    content_length: Some("5"),
    content_encoding: None,
    etag: "\"revision-17\"",
})?;
body.write(b"co")?;
body.write(b"ral")?;
let report = body.finish()?;
assert_eq!(report.bytes, b"coral");
# Ok::<(), opfs_s3::Error>(())
```

The input key remains decoded. The transport encodes it when it builds the request. The revision is a quoted strong
ETag, limited to 256 bytes. Its value is treated as opaque. A conditional failure or mismatched revision has a distinct
error. Unmodified identity responses must agree with both the requested range and the original HEAD size.

Response admission creates one bounded allocation for the result. Chunks copy into that allocation, and a body that
accepted too few or too many bytes cannot publish a result. Independent requests own separate state. Host concurrency,
foreign bindings and Wasm packaging can use the same contract as their adapters qualify.

## Plan a multipart upload

Use `opfs_s3::upload::Plan` when the source length is known. It computes the numbered source ranges and the maximum
number of simultaneous part bodies before the caller starts reading the source.

```rust
use opfs_s3::upload::{Limits, Plan};

const MIB: u64 = 1024 * 1024;
let plan = Plan::new(20 * MIB, Limits {
    part_bytes: 8 * MIB,
    in_flight_bytes: 16 * MIB,
    parallel_parts: 4,
})?;

assert_eq!(plan.part_count(), 3);
assert_eq!(plan.parallel_parts(), 2);
let final_part = plan.part(3).unwrap();
assert_eq!((final_part.offset, final_part.length), (16 * MIB, 4 * MIB));
# Ok::<(), opfs_s3::upload::Error>(())
```

The transport must hold a slot from the first source read through acknowledgement or retirement, including retries. The
budget covers one retained body per slot. The caller also owns HTTP buffers and any extra copies. This API plans ranges
only. Upload requests, abort and publication are still owned by the existing S3 client.

The synchronous `put::put` consumer uses a caller-supplied stable source and signed transport, and reuses one admitted
part buffer until each request settles. Return `Completion::Rejected` only with explicit refusal or evidence that the
provider call was never sent. Return `Completion::Uncertain` when it may have published. The caller can then inspect the
returned upload identity instead of blindly aborting. The disposable Silo example exercises both the range reader and
the multipart writer.
