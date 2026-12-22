#ifndef OPFS_SNAPPY_H
#define OPFS_SNAPPY_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    OPFS_SNAPPY_OK = 0,
    OPFS_SNAPPY_RANGE = -2,
    OPFS_SNAPPY_PANIC = -3,
    OPFS_SNAPPY_LIMIT = -10,
    OPFS_SNAPPY_FORMAT = -11,
    OPFS_SNAPPY_CHECKSUM = -12,
    OPFS_SNAPPY_SPAWN = -13
};

/*
 * Verify a data chunk body (masked CRC32C and payload, excluding the frame header).
 * Kind 0 selects compressed data and kind 1 selects stored data.
 * The caller owns immutable body bytes and an exclusive, disjoint output range.
 * Length must equal the declared decoded size. A zero-length output may be NULL.
 * On failure the destination remains unchanged.
 */
int32_t opfs_snappy_chunk(
    uint32_t kind, const uint8_t *body, size_t body_len, uint8_t *destination, uint32_t length
);

/*
 * Write one data packet without the stream identifier. Strategy 0 compresses
 * when smaller, strategy 1 stores plaintext. Source length must be 1..65536.
 * Capacity may be at most 65544 bytes. The result is bytes written or a negative
 * status. The caller owns immutable input and exclusive disjoint destination
 * storage. Failure and bytes beyond the written extent leave memory unchanged.
 */
int32_t opfs_snappy_write_chunk(
    uint32_t strategy, const uint8_t *source, size_t source_len, uint8_t *destination, uint32_t capacity
);

/*
 * Present on native builds with threads. Verifies one complete framed stream
 * before publishing any bytes and returns the decoded width. Wire headers
 * (including skips and IDs) count toward chunks. Workers must be in 1..4.
 * The caller owns immutable source bytes and a disjoint destination of capacity
 * bytes. A zero-capacity destination may be NULL. Failure preserves all output.
 */
int32_t opfs_snappy_read_parallel(
    const uint8_t *source, size_t source_len, uint8_t *destination, uint32_t capacity,
    uint32_t chunks, uint32_t workers
);

/*
 * Present on native builds with threads. Writes a complete Snappy frame,
 * including its identifier. Strategy 0 uses match search; 1 stores plaintext.
 * Header count includes the identifier. Workers must be in 1..4.
 * Source and capacity may each be at most 64 MiB. Empty source may be NULL.
 * The destination is caller-owned and disjoint. Returns the written width
 * after joining every started lane, or a negative status without changing it.
 */
int32_t opfs_snappy_write_parallel(
    uint32_t strategy, const uint8_t *source, size_t source_len, uint8_t *destination,
    uint32_t capacity, uint32_t chunks, uint32_t workers
);

#ifdef __cplusplus
}
#endif

#endif
