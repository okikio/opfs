//! Runs the Cargo read against a disposable Silo bucket using curl's S3 signing.

use opfs_s3::{
    Get,
    transport::{Body, Head, Response, Transport, read_range},
};
use std::{
    collections::BTreeMap,
    env,
    io::{self, BufRead, BufReader, Read},
    process::{Child, ChildStdout, Command, Stdio},
    time::Instant,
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
    fn request(&self, key: &str, head: bool, headers: &[String]) -> io::Result<Receipt> {
        // Fixture keys are ASCII and path-safe. A production transport must
        // use its own S3 URL construction for arbitrary decoded keys.
        assert_eq!(key, "payload");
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
        if head {
            command.args(["--head", "--output", "/dev/null"]);
        }
        for header in headers {
            command.args(["--header", header]);
        }
        let mut process = command
            .arg(format!("{}/{}", self.bucket_url, key))
            .stdout(Stdio::piped())
            .spawn()?;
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
        let mut receipt = self.request(key, true, &[])?;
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
            false,
            &[
                format!("Range: bytes={start}-{end}"),
                format!("If-Match: {}", get.if_match()),
            ],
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

fn main() {
    let mut silo = Silo {
        bucket_url: env::var("OPFS_SILO_BUCKET_URL").expect("disposable bucket URL"),
        fixture_credentials: env::var("OPFS_SILO_CREDENTIALS").expect("disposable credentials"),
    };
    let benchmark = env::args().any(|arg| arg == "--bench");
    for size in if benchmark { &[4096, 262144][..] } else { &[4096] } {
        let expected: Vec<_> = (255..255 + size).map(|index| (index % 251) as u8).collect();
        let mut samples = Vec::new();
        let rounds = if benchmark { 25 } else { 1 };
        for iteration in 0..rounds {
            let started = Instant::now();
            let range = read_range(&mut silo, "payload", 255, *size, *size).unwrap();
            let elapsed = started.elapsed();
            assert_eq!(range.bytes, expected);
            assert!(range.etag.is_some());
            if iteration >= 5 {
                samples.push(elapsed.as_secs_f64() * 1000.0);
            }
        }
        println!("Cargo read {size} verified bytes from Silo");
        if benchmark {
            samples.sort_by(f64::total_cmp);
            println!("Cargo curl {size}B p50={:.2}ms p95={:.2}ms", samples[9], samples[18]);
        }
    }
}
