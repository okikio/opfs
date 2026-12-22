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

#ifdef __cplusplus
}
#endif

#endif
