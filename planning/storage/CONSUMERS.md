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

## Native object services examined

| Catalog record | JavaScript or TypeScript choice                                                                              | Rust choice                                                                               | First-party decision                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Volcengine TOS | Official `@volcengine/tos-sdk` for Node and a separately documented browser SDK.                             | OpenDAL `services-tos` for native TOS and `services-tos-s3` for the AWS-signing endpoint. | Start with a native byte source using caller-supplied signing. Qualify versioned reads before writes or filesystem projection. |
| QingStor       | Official `qingstor-sdk` JavaScript client. Its browser guide uses a separate signing server.                 | OpenDAL `services-qingstor` targets the S3-compatible endpoint.                           | Compare the native endpoint and SDK signatures separately. A native Rust client is still a candidate for custom work.          |
| UPYUN          | Official JavaScript SDK supports Node and browser. The native REST API distinguishes files from directories. | OpenDAL `services-upyun` exposes the native service.                                      | Start with native metadata and exact file I/O. Preserve deletion and multipart distinctions before any filesystem projection.  |

Sources: [TOS SDK list](https://docs.volcengine.com/docs/torch-object-storage/sdk-overview?lang=en),
[OpenDAL native TOS](https://opendal.apache.org/docs/rust/opendal/services/struct.Tos.html),
[TOS S3 endpoint](https://opendal.apache.org/docs/rust/opendal_service_s3/struct.TosS3.html),
[QingStor SDK](https://github.com/qingstor/qingstor-sdk-js),
[OpenDAL QingStor](https://opendal.apache.org/docs/rust/opendal/services/struct.Qingstor.html),
[UPYUN SDK](https://github.com/upyun/node-sdk), [UPYUN REST API](https://docs.upyun.com/api/rest_api/), and
[OpenDAL UPYUN](https://opendal.apache.org/docs/rust/opendal/services/struct.Upyun.html).

The TOS byte source signs each finalized HEAD or GET request through an application callback. The optional native
`versionId` selector must match the response version header, and each range must satisfy the strong ETag and exact
extent checks. This preserves the wire inputs needed by independent signers without installing either SDK. Local Fetch
tests exercise authorization ordering and refusal paths. Native provider and SDK interoperability remain pending. See
[TOS HeadObject](https://docs.volcengine.com/docs/torch-object-storage/head-object?lang=en) and
[TOS GetObject](https://docs.volcengine.com/docs/torch-object-storage/get-object?lang=en).

### Alibaba OSS, Tencent COS and Huawei OBS

| Catalog ID    | TypeScript or JavaScript                                                                                                                                                                          | Rust                                                                                                                                                                              | Decision                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `alibaba-oss` | [ali-oss](https://github.com/ali-sdk/ali-oss) for browser and Node.js. [Official TypeScript V2](https://help.aliyun.com/en/oss/developer-reference/oss-typescript-sdk-v2-preview/) is in preview. | [OpenDAL `services-oss`](https://opendal.apache.org/docs/rust/opendal/services/struct.Oss.html) or [Alibaba OSS Rust V2](https://github.com/aliyun/alibabacloud-oss-rust-sdk-v2). | OPFS reads ranges of regular objects with a caller-owned signer. Use the SDKs as comparison implementations.          |
| `tencent-cos` | [Node.js SDK](https://github.com/tencentyun/cos-nodejs-sdk-v5) or [browser SDK](https://github.com/tencentyun/cos-js-sdk-v5).                                                                     | [OpenDAL `services-cos`](https://opendal.apache.org/docs/rust/opendal/services/struct.Cos.html).                                                                                  | Test native COS request signing, versioning and CRC64 before adopting the object contract.                            |
| `huawei-obs`  | Separate [Node.js and BrowserJS SDKs](https://support.huaweicloud.com/intl/en-us/sdkreference-obs/obs_02_0001.html).                                                                              | [OpenDAL `services-obs`](https://opendal.apache.org/docs/rust/opendal/services/struct.Obs.html).                                                                                  | OPFS reads versioned ranges through the native bucket endpoint. Compare against the SDK before expanding the profile. |

The [OSS HeadObject](https://www.alibabacloud.com/help/en/oss/developer-reference/headobject) response identifies the
object type. OPFS requires a regular object because a version of a
[symlink](https://www.alibabacloud.com/help/en/oss/developer-reference/putsymlink) can point to the latest version of
its target. The [OSS GetObject](https://www.alibabacloud.com/help/en/oss/developer-reference/getobject) API can also
send the full object when a range is invalid. The client refuses that response for an exact range read. Local Fetch
tests cover both cases. OSS credentials and live SDK interoperability still need provider qualification.

Tencent COS now has a first-party range reader. It accepts an object URL and an application-provided signer that sees
the exact `versionId`, `Range`, and `If-Match` values. The client refuses redirects, including redirects to an origin
configured in COS. The exact extent and version checks apply to the selected bytes. COS can return an object-wide CRC64
field, which does not establish the integrity of a partial response. See
[COS HEAD](https://intl.cloud.tencent.com/document/api/436/7745) and
[COS GET](https://cloud.tencent.com/document/api/436/7753).

Huawei OBS now has an equivalent first-party reader for the bucket object endpoint. It checks the `x-obs-version-id`
response against a requested version and refuses the native `Symlink` object type. Browser callers need the OBS response
headers exposed by CORS. Customer-provided server-side encryption keys and website redirects are outside this read
profile. See [OBS object metadata](https://support.huaweicloud.com/intl/en-us/api-obs/obs_04_0084.html) and
[OBS object download](https://support.huaweicloud.com/intl/en-us/api-obs/obs_04_0083.html).

### QingStor native reads

`openQingStorSource` uses the native `version_id` query key and QingStor's own header signing. The caller can sign for a
browser with `x-qs-date` if the bucket's CORS policy allows the request. The source requires a strong HEAD validator and
checks the GET version receipt when a version was requested. Rust consumers can use OpenDAL's QingStor S3 endpoint for
S3 operations. A consumer needing native QingStor signing can supply its own transport and signer. See
[QingStor versions](https://docsv4.qingcloud.com/user_guide/development_docs/api/api_list/storage/object_storage/bucket/version/),
[Get Object](https://docsv4.qingcloud.com/user_guide/development_docs/api/api_list/storage/object_storage/object/basic_opt/get/),
and [browser signing](https://docsv4.qingcloud.com/user_guide/storage/object_storage/beat_practices/app_integration/).

### UPYUN and other native storage routes

The UPYUN REST API reports native file and folder metadata through HEAD. Its documented file GET returns a complete
body. `openUpyunFile` exposes those operations independently and transfers ownership of the download stream to the
caller. For resumable uploads, preserve the session UUID and last acknowledged part number before sending the next part.
Recovery after a lost acknowledgement still needs independent provider evidence. See the
[UPYUN REST API](https://docs.upyun.com/api/rest_api/), [JavaScript SDK](https://github.com/upyun/node-sdk), and
[OpenDAL UPYUN](https://opendal.apache.org/docs/rust/opendal/services/struct.Upyun.html).

| Catalog record                            | TypeScript or JavaScript                                                                                                                                                                                                                | Rust                                                                                                                                                                                | Decision                                                                                                                                                                                                   |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Akamai NetStorage                         | [ts-netstorageapi-akamai](https://boffincoders.github.io/akamai-netstorageapi-typescript/guide/), with [NetStorageKit-Node](https://github.com/akamai/NetStorageKit-Node) as a wire comparison. Akamai lists the latter as unsupported. | A custom implementation can use an HTTP transport with an application-owned signer. No native Rust service client was established by this review.                                   | Qualify Usage API signing and file operations separately from configuration. [Signature contract](https://techdocs.akamai.com/netstorage-usage/reference/each-call-needs-signature-header-authentication)  |
| Native Ceph RADOS                         | [node-librados](https://www.npmjs.com/package/node-librados) is a native addon candidate for server Node.js.                                                                                                                            | [librados](https://docs.rs/librados/latest/librados/) wraps the C library. [rados-rs](https://github.com/tchaikov/rados-rs) implements the native protocol in Rust.                 | Borrow a cluster and pool from the consumer, then qualify object version and extent behavior before exposing a driver.                                                                                     |
| OpenStack Swift and hosted Swift profiles | OPFS `swift` can use a supplied storage endpoint and token. [pkgcloud](https://github.com/pkgcloud/pkgcloud) is a comparison for its OpenStack and Rackspace providers.                                                                 | [OpenDAL `services-swift`](https://opendal.apache.org/docs/rust/opendal_service_swift/index.html).                                                                                  | Rackspace, IBM classic Swift, and Memset need account-specific endpoint and authorization qualification. [Swift project](https://github.com/openstack/swift), [hosted profiles](https://rclone.org/swift/) |
| Netlify Blobs                             | OPFS `netlify` or the official [`@netlify/blobs` SDK](https://docs.netlify.com/build/data-and-storage/netlify-blobs/).                                                                                                                  | A custom HTTP client could use the same operations. This review found no dedicated Rust implementation to qualify.                                                                  | Preserve explicit consistency, store authorization, and mutation receipts.                                                                                                                                 |
| Vercel Blob                               | OPFS `vercel` or [`@vercel/blob`](https://vercel.com/docs/vercel-blob/using-blob-sdk).                                                                                                                                                  | [OpenDAL `services-vercel-blob`](https://opendal.apache.org/docs/rust/opendal_service_vercel_blob/) and the [`vercel-blob` crate](https://docs.rs/vercel-blob/latest/vercel_blob/). | Compare authorization, retry and multipart behavior against the exact public-store profile.                                                                                                                |

### File and object service choices

| Catalog records                | TypeScript or JavaScript                                                                                                                               | Rust                                                                                                                                                                                                                                            | Contract to verify                                                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| MinIO                          | [MinIO JavaScript SDK](https://github.com/minio/minio-js) or OPFS S3.                                                                                  | [MinIO Rust SDK](https://github.com/minio/minio-rs) or OpenDAL's MinIO preset.                                                                                                                                                                  | Test the endpoint and addressing style on the deployed MinIO release.                                                        |
| Wasabi and DigitalOcean Spaces | AWS SDK for JavaScript v3 with a provider endpoint, or OPFS S3. [Spaces examples](https://docs.digitalocean.com/products/spaces/reference/aws-sdks/).  | [OpenDAL Wasabi and Spaces presets](https://opendal.apache.org/docs/rust/opendal_service_s3/struct.S3.html).                                                                                                                                    | Check retention, range and multipart receipts independently on both providers.                                               |
| WebHDFS and native HDFS        | OPFS WebHDFS covers HTTP and DataNode redirects. A JavaScript application needing native HDFS can use a caller-owned native service.                   | [OpenDAL WebHDFS](https://opendal.apache.org/docs/rust/opendal/services/struct.Webhdfs.html), [`hdfs-native`](https://docs.rs/hdfs-native/latest/hdfs_native/) for Rust HDFS RPC and [`hdrs`](https://docs.rs/hdrs/latest/hdrs/) for `libhdfs`. | WebHDFS and HDFS RPC use different transports and configuration.                                                             |
| FTP and FTPS                   | OPFS FTP over caller sockets or [`basic-ftp`](https://www.npmjs.com/package/basic-ftp) in Node.                                                        | [`suppaftp`](https://docs.rs/suppaftp/latest/suppaftp/) with a TLS feature for FTPS.                                                                                                                                                            | An FTP control channel and the separate data channel each need explicit retirement. FTPS verifies both peers.                |
| SFTP                           | OPFS SFTP over an authenticated channel or [`ssh2-sftp-client`](https://github.com/theophilusx/ssh2-sftp-client).                                      | [`openssh-sftp-client`](https://github.com/openssh-rust/openssh-sftp-client) uses an OpenSSH transport. [`russh-sftp`](https://github.com/AspectUnk/russh-sftp) can use [`russh`](https://github.com/Eugeny/russh).                             | Keep host-key verification and subsystem startup with the SSH transport owner.                                               |
| WebDAV and WebDAV SEARCH       | OPFS WebDAV or [`webdav`](https://github.com/perry-mitchell/webdav-client) for core methods. For SEARCH supply a Fetch request and bounded XML parser. | [`reqwest_dav`](https://docs.rs/reqwest_dav/latest/reqwest_dav/) for core operations or a custom reqwest request for SEARCH.                                                                                                                    | Discover which grammar the server advertises before using a search query. [RFC 5323](https://www.rfc-editor.org/rfc/rfc5323) |

For WARC interoperability, [`warcio.js`](https://github.com/webrecorder/warcio.js) and the Rust
[`warcat`](https://docs.rs/warcat/latest/warcat/) crate are independent reader/writer candidates. The
[WACZ 1.1.1 format](https://specs.webrecorder.net/wacz/1.1.1/) composes a ZIP directory, WARC files, CDXJ index lines,
and a package manifest. OPFS can open a selected gzip record once an index provides its extent. The WACZ preview binds
plain index rows to manifest-declared ZIP members by path and size. The separate resource verification operation checks
the complete resource against its declared SHA-256. Package authentication, compressed indexes and replay remain open.
