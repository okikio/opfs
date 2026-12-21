//! Plan the parts of a known-size S3 multipart upload before reading any bytes.

const MIN_PART_BYTES: u64 = 5 * 1024 * 1024;
const MAX_PART_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const MAX_PARTS: u16 = 10_000;
const MAX_OBJECT_BYTES: u64 = MAX_PART_BYTES * MAX_PARTS as u64;

/// Caller limits for one upload. The byte budget covers live part bodies.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Limits {
    /// Preferred part size. The planner grows it when the object would need too many parts.
    pub part_bytes: u64,
    /// Maximum aggregate bytes retained in active part bodies, including retries.
    pub in_flight_bytes: u64,
    /// Maximum number of active part requests.
    pub parallel_parts: u16,
}

/// Why an upload cannot be planned before taking ownership of its source.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    /// The empty object should use the single-request path.
    Empty,
    /// The declared size exceeds the S3 object limit.
    ObjectSize,
    /// The configured part size is outside the S3 limits for non-final parts.
    PartSize,
    /// The user disabled all parallel slots or cannot retain one complete part.
    Budget,
}

/// One numbered source range. The offset is zero-based and the number is one-based.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Part {
    /// S3 part number to preserve across retries.
    pub number: u16,
    /// Offset into the source.
    pub offset: u64,
    /// Exact number of bytes to read for this part.
    pub length: u64,
}

/// An allocation-free plan. It carries enough information to compute any part on demand.
///
/// A transport must acquire an active slot before reading a part and keep that slot through
/// acknowledgement or retirement. A retry uses the same slot, part number, and body. The
/// slot count assumes a single retained copy per part and excludes transport overhead.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Plan {
    size: u64,
    part_bytes: u64,
    part_count: u16,
    parallel_parts: u16,
}

impl Plan {
    /// Sizes parts for a known nonempty object and computes the number of safe active slots.
    ///
    /// The preferred part size is a floor. If it must grow to fit 10,000 parts,
    /// the caller's retained-byte budget must still cover the largest planned part.
    pub fn new(size: u64, limits: Limits) -> Result<Self, Error> {
        if size == 0 {
            return Err(Error::Empty);
        }
        if size > MAX_OBJECT_BYTES {
            return Err(Error::ObjectSize);
        }
        if !(MIN_PART_BYTES..=MAX_PART_BYTES).contains(&limits.part_bytes) {
            return Err(Error::PartSize);
        }

        let part_bytes = limits.part_bytes.max(size.div_ceil(u64::from(MAX_PARTS)));
        let part_count = size.div_ceil(part_bytes) as u16;
        // All parts fit when the whole object fits. Otherwise charge each slot the largest
        // part size, since acknowledgements can arrive in any order.
        let byte_slots = if size <= limits.in_flight_bytes {
            u64::from(part_count)
        } else {
            limits.in_flight_bytes / part_bytes
        };
        let parallel_parts = byte_slots.min(u64::from(limits.parallel_parts)) as u16;
        if parallel_parts == 0 {
            return Err(Error::Budget);
        }
        Ok(Self {
            size,
            part_bytes,
            part_count,
            parallel_parts,
        })
    }

    /// Declared byte length of the immutable upload source.
    #[must_use]
    pub const fn size(&self) -> u64 {
        self.size
    }

    /// Total number of numbered parts to upload.
    #[must_use]
    pub const fn part_count(&self) -> u16 {
        self.part_count
    }

    /// Maximum number of simultaneously owned part bodies and requests.
    #[must_use]
    pub const fn parallel_parts(&self) -> u16 {
        self.parallel_parts
    }

    /// Returns the exact source range for an S3 part number within this plan.
    #[must_use]
    pub const fn part(&self, number: u16) -> Option<Part> {
        if number == 0 || number > self.part_count {
            return None;
        }
        let offset = (number - 1) as u64 * self.part_bytes;
        let remaining = self.size - offset;
        let length = if remaining < self.part_bytes {
            remaining
        } else {
            self.part_bytes
        };
        Some(Part { number, offset, length })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1024 * 1024;
    const LIMITS: Limits = Limits {
        part_bytes: 8 * MIB,
        in_flight_bytes: 16 * MIB,
        parallel_parts: 4,
    };

    #[test]
    fn preserves_part_identity_and_short_final_range() {
        let plan = Plan::new(16 * MIB + 5, LIMITS).unwrap();
        assert_eq!(plan.part_count(), 3);
        assert_eq!(plan.parallel_parts(), 2);
        assert_eq!(
            plan.part(1),
            Some(Part {
                number: 1,
                offset: 0,
                length: 8 * MIB,
            })
        );
        assert_eq!(
            plan.part(3),
            Some(Part {
                number: 3,
                offset: 16 * MIB,
                length: 5,
            })
        );
        assert_eq!(plan.part(0), None);
        assert_eq!(plan.part(4), None);
    }

    #[test]
    fn grows_parts_to_fit_the_provider_limit() {
        let size = 8 * MIB * 10_000 + 1;
        let plan = Plan::new(size, LIMITS).unwrap();
        assert_eq!(plan.part_count(), 10_000);
        assert_eq!(plan.part(1).unwrap().length, 8 * MIB + 1);
        assert_eq!(plan.parallel_parts(), 1);
        let tail = plan.part(10_000).unwrap();
        assert_eq!(tail.offset + tail.length, size);
    }

    #[test]
    fn accepts_the_exact_object_ceiling_without_allocating_part_bodies() {
        let plan = Plan::new(
            MAX_OBJECT_BYTES,
            Limits {
                in_flight_bytes: MAX_PART_BYTES,
                ..LIMITS
            },
        )
        .unwrap();
        assert_eq!(plan.part_count(), MAX_PARTS);
        assert_eq!(plan.parallel_parts(), 1);
        let tail = plan.part(MAX_PARTS).unwrap();
        assert_eq!(tail.length, MAX_PART_BYTES);
        assert_eq!(tail.offset + tail.length, MAX_OBJECT_BYTES);
    }

    #[test]
    fn admits_a_short_tail_with_the_other_parts_when_all_bytes_fit() {
        let plan = Plan::new(
            8 * MIB + 1,
            Limits {
                in_flight_bytes: 8 * MIB + 1,
                ..LIMITS
            },
        )
        .unwrap();
        assert_eq!(plan.parallel_parts(), 2);
        let single = Plan::new(
            1,
            Limits {
                in_flight_bytes: 1,
                ..LIMITS
            },
        )
        .unwrap();
        assert_eq!(single.part(1).unwrap().length, 1);
    }

    #[test]
    fn rejects_invalid_sizes_and_unfunded_parts_before_dispatch() {
        assert_eq!(Plan::new(0, LIMITS), Err(Error::Empty));
        assert_eq!(Plan::new(MAX_OBJECT_BYTES + 1, LIMITS), Err(Error::ObjectSize));
        assert_eq!(
            Plan::new(
                10 * MIB,
                Limits {
                    part_bytes: 5 * MIB - 1,
                    ..LIMITS
                }
            ),
            Err(Error::PartSize)
        );
        assert_eq!(
            Plan::new(
                10 * MIB,
                Limits {
                    part_bytes: MAX_PART_BYTES + 1,
                    ..LIMITS
                }
            ),
            Err(Error::PartSize)
        );
        assert_eq!(
            Plan::new(
                10 * MIB,
                Limits {
                    in_flight_bytes: 8 * MIB - 1,
                    ..LIMITS
                }
            ),
            Err(Error::Budget)
        );
        assert_eq!(
            Plan::new(
                10 * MIB,
                Limits {
                    parallel_parts: 0,
                    ..LIMITS
                }
            ),
            Err(Error::Budget)
        );
    }
}
