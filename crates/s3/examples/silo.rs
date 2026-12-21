//! Runs the Cargo read against a disposable Silo bucket using curl's S3 signing.

use opfs_s3::{
    Get,
    put::{self, Completion, Receipt as PartReceipt},
    transport::{Body, Head, Response, Transport, read_range},
    upload::{Limits, Part, Plan},
};
use std::{
    collections::BTreeMap,
    env,
    io::{self, BufRead, BufReader, Read, Write},
    process::{Child, ChildStdout, Command, Stdio},
};

struct Silo {
    bucket_url: String,
    fixture_credentials: String,
}

struct Curl {
    process: Child,
    stdout: BufReader<ChildStdout>,
}

impl Drop for Curl {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

impl Body for Curl {
    type Error = io::Error;

    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        let count = self.stdout.read(output)?;
        if count == 0 && !self.process.wait()?.success() {
            return Err(io::Error::other("curl failed before successful EOF"));
        }
        Ok(count)
    }
}

struct Receipt {
    status: u16,
    headers: BTreeMap<String, String>,
    body: Curl,
}

impl Silo {
    fn request(
        &self,
        key: &str,
        method: &str,
        query: &str,
        headers: &[String],
        payload: Option<&[u8]>,
    ) -> io::Result<Receipt> {
        // Fixture keys are ASCII and path-safe. A production transport must
        // use its own S3 URL construction for arbitrary decoded keys.
        assert!(matches!(key, "payload" | "cargo-multipart"));
        let mut command = Command::new("curl");
        command.args([
            "--silent",
            "--show-error",
            "--http1.1",
            "--max-time",
            "15",
            "--aws-sigv4",
            "aws:amz:us-east-1:s3",
            "--user",
            &self.fixture_credentials,
            "--dump-header",
            "-",
        ]);
        if method == "HEAD" {
            command.args(["--head", "--output", "/dev/null"]);
        } else {
            command.args(["--request", method]);
        }
        if payload.is_some() {
            command
                .args(["--header", "Expect:", "--data-binary", "@-"])
                .stdin(Stdio::piped());
        }
        for header in headers {
            command.args(["--header", header]);
        }
        let mut process = command
            .arg(format!("{}/{}{}", self.bucket_url, key, query))
            .stdout(Stdio::piped())
            .spawn()?;
        if let Some(payload) = payload {
            let mut child_input = process.stdin.take().expect("piped input");
            if let Err(reason) = child_input.write_all(payload) {
                let _ = process.kill();
                let _ = process.wait();
                return Err(reason);
            }
        }
        let stdout = BufReader::new(process.stdout.take().expect("piped stdout"));
        let mut body = Curl { process, stdout };
        let mut line = String::new();
        (&mut body.stdout).take(8192).read_line(&mut line)?;
        let status = line
            .split_ascii_whitespace()
            .nth(1)
            .and_then(|value| value.parse().ok())
            .ok_or_else(|| io::Error::other("missing HTTP status"))?;
        let mut parsed = BTreeMap::new();
        for _ in 0..64 {
            line.clear();
            let count = (&mut body.stdout).take(8192).read_line(&mut line)?;
            if line == "\r\n" {
                return Ok(Receipt {
                    status,
                    headers: parsed,
                    body,
                });
            }
            if count == 0 || !line.ends_with("\r\n") {
                return Err(io::Error::other("incomplete HTTP header"));
            }
            let (name, value) = line
                .split_once(':')
                .ok_or_else(|| io::Error::other("malformed HTTP header"))?;
            parsed.insert(name.to_ascii_lowercase(), value.trim().to_owned());
        }
        Err(io::Error::other("too many response headers"))
    }
}

impl Transport for Silo {
    type Error = io::Error;
    type Body = Curl;

    fn head(&mut self, key: &str) -> io::Result<Head> {
        let mut receipt = self.request(key, "HEAD", "", &[], None)?;
        if !receipt.body.process.wait()?.success() {
            return Err(io::Error::other("curl HEAD failed"));
        }
        Ok(Head {
            status: receipt.status,
            length: receipt.headers.remove("content-length").unwrap_or_default(),
            etag: receipt.headers.remove("etag").unwrap_or_default(),
        })
    }

    fn get(&mut self, get: &Get<'_, '_>) -> io::Result<Response<Curl>> {
        let (start, end) = get.range();
        let mut receipt = self.request(
            get.key(),
            "GET",
            "",
            &[
                format!("Range: bytes={start}-{end}"),
                format!("If-Match: {}", get.if_match()),
            ],
            None,
        )?;
        Ok(Response {
            status: receipt.status,
            range: receipt.headers.remove("content-range").unwrap_or_default(),
            length: receipt.headers.remove("content-length"),
            encoding: receipt.headers.remove("content-encoding"),
            etag: receipt.headers.remove("etag").unwrap_or_default(),
            body: receipt.body,
        })
    }
}

impl Receipt {
    fn body(mut self) -> io::Result<String> {
        let mut xml = String::new();
        (&mut self.body.stdout).take(65537).read_to_string(&mut xml)?;
        if xml.len() > 65536 || !self.body.process.wait()?.success() {
            return Err(io::Error::other(
                "Silo fixture response did not complete within its bound",
            ));
        }
        Ok(xml)
    }
}

/// This fixture accepts only Silo's known response envelope. Production hosts own XML parsing.
fn scalar<'a>(xml: &'a str, envelope: &str, field: &str) -> io::Result<&'a str> {
    let root = xml.trim_start();
    let root = if root.starts_with("<?xml") {
        root.split_once("?>").map_or("", |(_, tail)| tail.trim_start())
    } else {
        root
    };
    if !root.starts_with(&format!("<{envelope}")) || !root.trim_end().ends_with(&format!("</{envelope}>")) {
        return Err(io::Error::other("unexpected Silo response envelope"));
    }
    root.split_once(&format!("<{field}>"))
        .and_then(|(_, tail)| tail.split_once(&format!("</{field}>")))
        .map(|(value, _)| value)
        .filter(|value| !value.is_empty() && !value.contains('<'))
        .ok_or_else(|| io::Error::other("missing Silo response field"))
}

fn query_id(id: &str) -> String {
    let mut result = String::with_capacity(id.len());
    for b in id.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            result.push(char::from(b));
        } else {
            use std::fmt::Write as _;
            write!(result, "%{b:02X}").expect("format into String");
        }
    }
    result
}

impl put::Transport for Silo {
    type Error = io::Error;
    type Upload = (String, String);
    type Committed = String;

    fn begin(&mut self, key: &str) -> io::Result<Self::Upload> {
        let response = self.request(key, "POST", "?uploads", &[], None)?;
        if response.status != 200 {
            return Err(io::Error::other("Silo refused multipart initiation"));
        }
        let body = response.body()?;
        let id = scalar(&body, "InitiateMultipartUploadResult", "UploadId")?;
        Ok((key.to_owned(), query_id(id)))
    }

    fn part(&mut self, (key, id): &Self::Upload, part: Part, bytes: &[u8]) -> io::Result<String> {
        let query = format!("?partNumber={}&uploadId={id}", part.number);
        let mut receipt = self.request(key, "PUT", &query, &[], Some(bytes))?;
        if receipt.status != 200 {
            return Err(io::Error::other("Silo refused a multipart part"));
        }
        let etag = receipt
            .headers
            .remove("etag")
            .filter(|etag| !etag.is_empty() && etag.bytes().all(|b| b.is_ascii_hexdigit() || matches!(b, b'"' | b'-')))
            .ok_or_else(|| io::Error::other("missing or unexpected Silo ETag"))?;
        receipt.body()?;
        Ok(etag)
    }

    fn complete(
        &mut self,
        (key, id): &Self::Upload,
        parts: &[PartReceipt],
        size: u64,
    ) -> Result<String, Completion<Self::Error>> {
        let mut body = String::from("<CompleteMultipartUpload>");
        for part in parts {
            use std::fmt::Write as _;
            write!(
                body,
                "<Part><PartNumber>{}</PartNumber><ETag>{}</ETag></Part>",
                part.number, part.etag
            )
            .expect("format into String");
        }
        body.push_str("</CompleteMultipartUpload>");
        let response = self
            .request(
                key,
                "POST",
                &format!("?uploadId={id}"),
                &[
                    "Content-Type: application/xml".into(),
                    format!("x-amz-mp-object-size: {size}"),
                ],
                Some(body.as_bytes()),
            )
            .map_err(Completion::Uncertain)?;
        // Only a fully received explicit refusal can authorize cleanup.
        let status = response.status;
        let xml = response.body().map_err(Completion::Uncertain)?;
        if (400..500).contains(&status) {
            return Err(Completion::Rejected(io::Error::other("Silo refused completion")));
        }
        if status != 200 {
            return Err(Completion::Uncertain(io::Error::other(
                "Silo completion status is uncertain",
            )));
        }
        scalar(&xml, "CompleteMultipartUploadResult", "ETag")
            .map(str::to_owned)
            .map_err(Completion::Uncertain)
    }

    fn abort(&mut self, (key, id): &Self::Upload) -> io::Result<()> {
        let response = self.request(key, "DELETE", &format!("?uploadId={id}"), &[], None)?;
        if !matches!(response.status, 204 | 404) {
            return Err(io::Error::other("Silo refused multipart abort"));
        }
        response.body()?;
        Ok(())
    }
}

struct Payload;

impl put::Source<io::Error> for Payload {
    fn read(&mut self, offset: u64, bytes: &mut [u8]) -> io::Result<usize> {
        for (i, byte) in bytes.iter_mut().enumerate() {
            *byte = ((offset + i as u64) % 251) as u8;
        }
        Ok(bytes.len())
    }
}

fn main() {
    let mut silo = Silo {
        bucket_url: env::var("OPFS_SILO_BUCKET_URL").expect("disposable bucket URL"),
        fixture_credentials: env::var("OPFS_SILO_CREDENTIALS").expect("disposable credentials"),
    };
    let range = read_range(&mut silo, "payload", 255, 4096, 4096).unwrap();
    let expected: Vec<_> = (255..255 + 4096).map(|index| (index % 251) as u8).collect();
    assert_eq!(range.bytes, expected);
    assert!(range.etag.is_some());
    println!("Cargo read {} verified bytes from Silo", range.bytes.len());
    let part_bytes = 5 * 1024 * 1024;
    let size = part_bytes + 919;
    let plan = Plan::new(
        size,
        Limits {
            part_bytes,
            in_flight_bytes: part_bytes,
            parallel_parts: 3,
        },
    )
    .unwrap();
    put::put(&mut silo, &mut Payload, "cargo-multipart", plan).unwrap();
    let read = read_range(&mut silo, "cargo-multipart", 0, size as usize, size as usize).unwrap();
    assert_eq!(read.bytes.len(), size as usize);
    assert!(read.bytes.iter().enumerate().all(|(i, &byte)| byte == (i % 251) as u8));
    println!("Cargo multipart published and read back {size} verified bytes from Silo");
}
