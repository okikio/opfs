//! Known-length multipart uploads with one borrowed source and one host transport.

use alloc::{string::String, vec::Vec};

use crate::upload::{Part, Plan};

/// A stable, addressable source. The same byte range must remain unchanged during upload.
pub trait Source<E> {
    /// Reads the selected extent and reports the actual number of bytes. Short reads refuse the upload.
    fn read(&mut self, offset: u64, bytes: &mut [u8]) -> Result<usize, E>;
}

/// Part evidence from an acknowledged provider request, in completion order.
#[derive(Debug, Eq, PartialEq)]
pub struct Receipt {
    /// Original admitted part number.
    pub number: u16,
    /// Provider-issued ETag, treated as opaque text.
    pub etag: String,
}

/// The host decides from actual dispatch and response evidence whether a failed completion may have published.
#[derive(Debug, Eq, PartialEq)]
pub enum Completion<E> {
    /// Completion was never dispatched or the provider authoritatively refused it.
    Rejected(E),
    /// Dispatch occurred and the host cannot establish the outcome.
    Uncertain(E),
}

/// Synchronous host for Rust callers. A cancelled host still has to allow abort with its own cleanup deadline.
pub trait Transport {
    /// Source and transport errors are carried intact.
    type Error;
    /// Owned remote upload handle, including the destination identity.
    type Upload;
    /// Provider receipt after complete response validation.
    type Committed;

    /// Starts an upload and validates the returned identity. An unacknowledged initiation has no known handle.
    fn begin(&mut self, key: &str) -> Result<Self::Upload, Self::Error>;

    /// Sends or retries one admitted part. Retrying uses the same part number and bytes until settled.
    fn part(&mut self, upload: &Self::Upload, part: Part, bytes: &[u8]) -> Result<String, Self::Error>;

    /// Validates the entire completion response, including a possible error inside HTTP 200.
    fn complete(
        &mut self,
        upload: &Self::Upload,
        parts: &[Receipt],
        size: u64,
    ) -> Result<Self::Committed, Completion<Self::Error>>;

    /// Aborts an unpublished upload. Parts may have finished before this method is called.
    fn abort(&mut self, upload: &Self::Upload) -> Result<(), Self::Error>;
}

/// A local or provider failure before an acknowledged publication.
#[derive(Debug, Eq, PartialEq)]
pub enum Error<E> {
    /// Destination key refused before dispatch.
    Key,
    /// The part body or receipt allocation cannot be represented or reserved.
    Allocation,
    /// The source did not supply exactly the admitted part bytes.
    Extent,
    /// A part acknowledgement lacked a bounded ETag.
    ETag,
    /// The original source or provider reason.
    Host(E),
}

/// Includes cleanup failure or recovered upload ownership when publication cannot be established.
#[derive(Debug, Eq, PartialEq)]
pub enum Failure<E, U> {
    /// An error before acknowledging publication, with abort failure preserved separately.
    Rejected {
        /// Original source, validation or provider failure.
        reason: Error<E>,
        /// A separate failure while retiring the upload.
        abort: Option<E>,
    },
    /// Completion might have published. The caller retains the upload identity for reconciliation.
    Uncertain {
        /// Receipt loss or other failure after dispatch.
        reason: E,
        /// Upload identity available for caller reconciliation.
        upload: U,
    },
}

/// Uploads a preplanned immutable object with one reused part buffer.
///
/// This synchronous path uses one active slot even when the plan allows more. The host owns signing,
/// replay policy, provider identities and deadlines. An uncertain completion preserves the upload handle
/// and leaves remote state available for reconciliation.
/// # Errors
/// Fails on invalid input or provider failure and reports any failed cleanup separately.
pub fn put<T: Transport>(
    transport: &mut T,
    source: &mut impl Source<T::Error>,
    key: &str,
    plan: Plan,
) -> Result<T::Committed, Failure<T::Error, T::Upload>> {
    let rejected = |reason| Failure::Rejected { reason, abort: None };
    if key.is_empty() || key.len() > crate::MAX_KEY_BYTES {
        return Err(rejected(Error::Key));
    }
    let first = plan.part(1).ok_or_else(|| rejected(Error::Extent))?;
    let capacity = usize::try_from(first.length).map_err(|_| rejected(Error::Allocation))?;
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(capacity)
        .map_err(|_| rejected(Error::Allocation))?;
    let mut receipts = Vec::new();
    receipts
        .try_reserve_exact(usize::from(plan.part_count()))
        .map_err(|_| rejected(Error::Allocation))?;
    let upload = transport.begin(key).map_err(|reason| rejected(Error::Host(reason)))?;

    let parts = (|| {
        for number in 1..=plan.part_count() {
            let part = plan.part(number).ok_or(Error::Extent)?;
            // The first part is the largest and its length was checked against usize above.
            bytes.resize(part.length as usize, 0);
            if source.read(part.offset, &mut bytes).map_err(Error::Host)? != bytes.len() {
                return Err(Error::Extent);
            }
            let etag = transport.part(&upload, part, &bytes).map_err(Error::Host)?;
            if etag.is_empty() || etag.len() > crate::MAX_ETAG_BYTES {
                return Err(Error::ETag);
            }
            receipts.push(Receipt { number, etag });
        }
        Ok(())
    })();
    drop(bytes);
    if let Err(reason) = parts {
        return Err(Failure::Rejected {
            reason,
            abort: transport.abort(&upload).err(),
        });
    }

    match transport.complete(&upload, &receipts, plan.size()) {
        Ok(receipt) => Ok(receipt),
        Err(Completion::Rejected(reason)) => Err(Failure::Rejected {
            reason: Error::Host(reason),
            abort: transport.abort(&upload).err(),
        }),
        Err(Completion::Uncertain(reason)) => Err(Failure::Uncertain { reason, upload }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::upload::Limits;
    use alloc::{format, vec};

    const PART: usize = 5 * 1024 * 1024;

    struct Bytes {
        short_tail: bool,
    }

    impl Source<&'static str> for Bytes {
        fn read(&mut self, offset: u64, bytes: &mut [u8]) -> Result<usize, &'static str> {
            for (index, byte) in bytes.iter_mut().enumerate() {
                *byte = ((offset + index as u64) % 251) as u8;
            }
            Ok(bytes.len() - usize::from(self.short_tail && offset > 0))
        }
    }

    #[derive(Default)]
    struct Store {
        calls: Vec<&'static str>,
        completion: Option<Completion<&'static str>>,
        abort_fails: bool,
    }

    impl Transport for Store {
        type Error = &'static str;
        type Upload = u64;
        type Committed = u64;

        fn begin(&mut self, key: &str) -> Result<u64, Self::Error> {
            assert_eq!(key, "object");
            self.calls.push("begin");
            Ok(19)
        }

        fn part(&mut self, upload: &u64, part: Part, bytes: &[u8]) -> Result<String, Self::Error> {
            assert_eq!(*upload, 19);
            assert_eq!(part.offset, (u64::from(part.number) - 1) * PART as u64);
            assert_eq!(bytes.len() as u64, part.length);
            assert!(
                bytes
                    .iter()
                    .enumerate()
                    .all(|(index, &byte)| byte == ((part.offset + index as u64) % 251) as u8)
            );
            self.calls.push("part");
            Ok(format!("part-{}", part.number))
        }

        fn complete(&mut self, upload: &u64, parts: &[Receipt], size: u64) -> Result<u64, Completion<Self::Error>> {
            assert_eq!(*upload, 19);
            assert_eq!(size, PART as u64 + 7);
            assert_eq!(parts.iter().map(|part| part.number).collect::<Vec<_>>(), [1, 2]);
            assert_eq!(parts[1].etag, "part-2");
            self.calls.push("complete");
            self.completion.take().map_or(Ok(size), Err)
        }

        fn abort(&mut self, upload: &u64) -> Result<(), Self::Error> {
            assert_eq!(*upload, 19);
            self.calls.push("abort");
            if self.abort_fails {
                Err("cleanup failed")
            } else {
                Ok(())
            }
        }
    }

    fn plan() -> Plan {
        Plan::new(
            PART as u64 + 7,
            Limits {
                part_bytes: PART as u64,
                in_flight_bytes: PART as u64,
                parallel_parts: 2,
            },
        )
        .unwrap()
    }

    #[test]
    fn multipart_put_commits_exact_numbered_parts() {
        let mut store = Store::default();
        assert_eq!(
            put(&mut store, &mut Bytes { short_tail: false }, "object", plan()),
            Ok(PART as u64 + 7)
        );
        assert_eq!(store.calls, ["begin", "part", "part", "complete"]);
        store.calls.clear();
        assert_eq!(
            put(&mut store, &mut Bytes { short_tail: false }, "", plan()),
            Err(Failure::Rejected {
                reason: Error::Key,
                abort: None
            })
        );
        assert!(store.calls.is_empty());
    }

    #[test]
    fn multipart_put_distinguishes_refusal_from_an_unobserved_commit() {
        for (completion, expected, calls) in [
            (
                Completion::Rejected("refused"),
                Failure::Rejected {
                    reason: Error::Host("refused"),
                    abort: Some("cleanup failed"),
                },
                vec!["begin", "part", "part", "complete", "abort"],
            ),
            (
                Completion::Uncertain("receipt lost"),
                Failure::Uncertain {
                    reason: "receipt lost",
                    upload: 19,
                },
                vec!["begin", "part", "part", "complete"],
            ),
        ] {
            let mut store = Store {
                completion: Some(completion),
                abort_fails: true,
                ..Store::default()
            };
            assert_eq!(
                put(&mut store, &mut Bytes { short_tail: false }, "object", plan()),
                Err(expected)
            );
            assert_eq!(store.calls, calls);
        }
        let mut store = Store::default();
        assert_eq!(
            put(&mut store, &mut Bytes { short_tail: true }, "object", plan()),
            Err(Failure::Rejected {
                reason: Error::Extent,
                abort: None
            })
        );
        assert_eq!(store.calls, ["begin", "part", "abort"]);
    }
}
