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
    OPFS_SNAPPY_CHECKSUM = -12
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

#ifdef __cplusplus
}
#endif

#endif
