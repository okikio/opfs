/** Generate a review queue from the frozen catalog without modifying catalog records. */
import { readFileSync } from "node:fs";
import process from "node:process";

interface Entry {
  readonly id: string;
  readonly name: string;
  readonly source_role: string;
  readonly selectable_backend: boolean;
  readonly proposed_owner: string;
}

const { entries } = JSON.parse(
  readFileSync(new URL("./research/routing.json", import.meta.url), "utf8"),
) as { entries: Entry[] };

const openDal = "https://opendal.apache.org/docs/rust/opendal/services/index.html";
const objectStore = "https://docs.rs/object_store/latest/object_store/";
const unstorage = "https://github.com/unjs/unstorage";

type Route = readonly [typescript: string, rust: string, boundary: string];
const exact = new Map<string, Route>([
  ["minio", [
    "MinIO minio JavaScript SDK or OPFS S3",
    "MinIO minio crate or OpenDAL Minio preset",
    "Validate path and host addressing against the selected MinIO release",
  ]],
  ["wasabi", [
    "AWS SDK for JavaScript v3 configured for Wasabi or OPFS S3",
    "OpenDAL Wasabi preset",
    "Qualify region, retention and conditional operations against the account",
  ]],
  ["digitalocean-spaces", [
    "AWS SDK for JavaScript v3 configured for Spaces or OPFS S3",
    "OpenDAL Spaces preset",
    "Use the Spaces API endpoint; a CDN URL has separate read behavior",
  ]],
  ["hdfs-native", [
    "Caller-owned native service bridge; OPFS WebHDFS is a separate protocol",
    "hdfs-native or hdrs",
    "Separate transport, authentication and JVM/native requirements",
  ]],
  ["webhdfs", [
    "OPFS webhdfs client and adapter",
    "OpenDAL services-webhdfs",
    "Qualify NameNode redirects or the HttpFS gateway configuration",
  ]],
  ["ftp", [
    "OPFS FTP over injected sockets or basic-ftp for Node",
    "suppaftp",
    "Preserve reply order and separate control from data sockets",
  ]],
  ["ftps", [
    "OPFS FTP with a caller-owned TLS upgrade or basic-ftp",
    "suppaftp with explicit TLS feature",
    "Qualify peer trust on both connections",
  ]],
  ["sftp", [
    "OPFS SFTP over an injected channel or ssh2-sftp-client",
    "openssh-sftp-client or russh-sftp",
    "The SSH owner verifies the host key and negotiates the subsystem",
  ]],
  ["webdav", [
    "OPFS WebDAV or webdav for Node and browsers",
    "reqwest_dav",
    "Qualify conditions, locks and server extensions separately",
  ]],
  ["webdav-search", [
    "Custom Fetch SEARCH request with an explicit XML query",
    "Custom reqwest SEARCH request and bounded XML parser",
    "Discover supported search grammars before sending queries",
  ]],
  ["amazon-s3", [
    "Existing OPFS S3 client",
    "AWS SDK for Rust or object_store",
    "Native server or delegated browser signing",
  ]],
  ["google-cloud-storage", [
    "Existing OPFS GCS JSON client",
    "OpenDAL GCS or object_store",
    "Verify generation and resumable session semantics separately",
  ]],
  ["azure-blob", [
    "Existing OPFS Azure Blob client",
    "OpenDAL Azblob or object_store",
    "Qualify block commits, conditions and credential scope",
  ]],
  ["db-sqlite", [
    "Existing host SQLite route; node:sqlite on Node",
    "rusqlite",
    "Database ownership and transactions stay with the caller",
  ]],
  ["db-redis", [
    "Existing OPFS RESP client over injected transport",
    "redis crate",
    "Native sockets or an explicit gateway",
  ]],
  ["browser-opfs", [
    "Browser FileSystem APIs",
    "Wasm using caller-owned browser handles",
    "Browser permission and worker constraints remain in force",
  ]],
  ["browser-indexeddb", [
    "Browser IndexedDB API",
    "Wasm through a caller-supplied IndexedDB binding",
    "Preserve database transaction lifetime",
  ]],
  ["alibaba-oss", [
    "ali-oss or official OSS TypeScript V2 preview; OPFS native read source",
    "OpenDAL services-oss or official Alibaba OSS Rust V2",
    "Refuse symlinks and verify the returned version for exact reads",
  ]],
  ["tencent-cos", [
    "cos-nodejs-sdk-v5 or cos-js-sdk-v5; OPFS native read source",
    "OpenDAL services-cos",
    "Qualify COS XML signing and CRC64 independently",
  ]],
  ["huawei-obs", [
    "Huawei OBS SDK for Node.js or BrowserJS; OPFS native read source",
    "OpenDAL services-obs",
    "Qualify the native version header and endpoint addressing",
  ]],

  ["volcengine-tos", [
    "Official @volcengine/tos-sdk; OPFS native read source",
    "OpenDAL services-tos or services-tos-s3",
    "Native TOS and AWS-signed endpoints need separate proof",
  ]],
  ["qingstor", [
    "Official qingstor-sdk or OPFS native read source with caller signing",
    "OpenDAL services-qingstor (S3 endpoint)",
    "Qualify native signing separately",
  ]],
  ["akamai-netstorage", [
    "ts-netstorageapi-akamai or NetStorageKit-Node",
    "Custom Usage API transport with reqwest",
    "Sign the Usage API action and literal path; a Configuration API client cannot read files",
  ]],
  ["rados", [
    "node-librados native Node addon",
    "librados or rados-rs",
    "Keep the cluster and pool lifetime with the native caller",
  ]],
  ["rackspace-cloud-files", [
    "Existing OPFS Swift client; pkgcloud Rackspace provider as comparison",
    "OpenDAL services-swift",
    "Qualify the supplied Rackspace endpoint and token separately",
  ]],
  ["ibm-classic-swift", [
    "Existing OPFS Swift client for retained Swift endpoints",
    "OpenDAL services-swift",
    "Confirm account access and Swift endpoint; current IBM COS S3 is a separate API",
  ]],
  ["memset-memstore", [
    "Existing OPFS Swift client for an available account",
    "OpenDAL services-swift",
    "Verify current service availability and endpoint authentication",
  ]],
  ["swift-api", [
    "Existing OPFS Swift client or pkgcloud OpenStack provider",
    "OpenDAL services-swift",
    "Keep the storage endpoint separate from Identity service authorization",
  ]],
  ["netlify-blobs", [
    "Existing OPFS Netlify client or @netlify/blobs",
    "Custom HTTP transport; no dedicated Rust implementation verified",
    "Compare consistency modes and conditional receipts with the official SDK",
  ]],
  ["upyun", [
    "Official upyun JavaScript SDK or OPFS native metadata and download",
    "OpenDAL services-upyun",
    "Retain native file/directory and multipart distinctions",
  ]],
  ["vercel-blob", [
    "Existing scoped OPFS API13 client or Vercel SDK",
    "OpenDAL services-vercel-blob or vercel-blob crate",
    "Public URL authority differs from account API authority",
  ]],
]);
const families = new Map<string, Route>([
  ["s3-profile", [
    "Probe the existing TypeScript S3 client against this provider",
    "Probe OpenDAL S3 or object_store",
    "Verify provider signing, errors, conditions and multipart behavior",
  ]],
  ["object-native", [
    "Inspect the exact SDK or design a Fetch client",
    "Search OpenDAL for this exact API and inspect its crate feature",
    "A branded service and its S3 endpoint are separate identities",
  ]],
  ["cloud-drive", [
    "Inspect the official SDK or build a first-party Fetch client",
    "Search OpenDAL for the exact drive, then assess a custom client",
    "Keep IDs, revisions and upload sessions visible",
  ]],
  ["host-profile", [
    "Evaluate the runtime filesystem API over a configured mount",
    "Evaluate Rust filesystem operations over the same mount",
    "Host owns the mount, permissions and filesystem semantics",
  ]],
  ["runtime-binding", [
    "Use an injected binding from the intended runtime",
    "Investigate a runtime binding or a separate server interface",
    "A binding has its own runtime and resource ownership",
  ]],
  ["record-store", [
    "Look for the database's TypeScript client or an unstorage driver",
    "Look for the database's Rust client or an OpenDAL service",
    "Qualify transactions, expiry, revisions and consistency independently",
  ]],
]);

const quote = (value: string): string => value.replaceAll("\t", " ").replaceAll("\n", " ");
const output = [[
  "id",
  "name",
  "catalog role",
  "selectable",
  "group",
  "research status",
  "TypeScript lead",
  "Rust lead",
  "boundary",
]];
for (const row of entries) {
  const direct = exact.get(row.id);
  const route = direct ?? families.get(row.proposed_owner);
  const status = direct ? "identified candidate" : route ? "family lead only" : "individual research required";
  output.push([
    row.id,
    row.name,
    row.source_role,
    String(row.selectable_backend),
    row.proposed_owner,
    status,
    route?.[0] ?? "Find exact vendor APIs, SDKs or native host support",
    route?.[1] ?? "Look for a maintained exact crate, then assess a first-party implementation",
    route?.[2] ?? "Determine operation, host, authority and independent verification before selection",
  ]);
}
process.stdout.write(output.map((row) => row.map(quote).join("\t")).join("\n") + "\n");
if (process.stderr.isTTY) process.stderr.write(`Primary discovery indexes: ${openDal}, ${objectStore}, ${unstorage}\n`);
