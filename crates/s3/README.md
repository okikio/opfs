# Bounded S3 reads in Cargo

`opfs-s3` validates one bounded, revision-bound range. The caller owns HTTP,
authentication, timeouts and cancellation. Use the same endpoint and object
key for the HEAD and GET. Deliver GET chunks from the original, untransformed
response body and call `finish` only after EOF and response retirement. If the
operation fails or is cancelled, retire the response and drop the pending body.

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

The input key remains decoded. The transport encodes it when it builds the
request. The revision is a quoted strong ETag, limited to 256 bytes. Its value
is treated as opaque. A conditional failure or mismatched revision has a
distinct error. Unmodified identity responses must agree with both the
requested range and the original HEAD size.

Response admission creates one bounded allocation for the result. Chunks copy
into that allocation, and a body that accepted too few or too many bytes
cannot publish a result. Independent requests own separate state. Host
concurrency, foreign bindings and Wasm packaging can use the same contract as
their adapters qualify.
