#ifndef OPFS_LZIP_H
#define OPFS_LZIP_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    OPFS_LZIP_OK = 0,
    OPFS_LZIP_RANGE = -2,
    OPFS_LZIP_PANIC = -3,
    OPFS_LZIP_LIMIT = -10,
    OPFS_LZIP_FORMAT = -11,
    OPFS_LZIP_CHECKSUM = -12,
    OPFS_LZIP_VERSION = -14
};

/*
 * Decode one complete version 1 member. Length is the exact decoded size.
 * Each input or output extent may be at most 64 MiB.
 * The caller lends immutable input and disjoint, exclusive output for the call.
 * A zero-length region may be NULL. Every failure leaves output untouched.
 */
int32_t opfs_lzip_member(const uint8_t *source, size_t source_len, uint8_t *destination, uint32_t length);

/*
 * Encode one complete version 1 member and return its byte length.
 * Input may be at most 8 MiB and destination capacity at most 64 MiB.
 * The caller lends immutable input and disjoint, exclusive output for the call.
 * A zero-length region may be NULL. Empty input writes a valid empty member.
 * A negative status leaves output untouched. Success changes only the returned prefix.
 */
int32_t opfs_lzip_write_member(const uint8_t *source, size_t source_len, uint8_t *destination, uint32_t capacity);

#ifdef __cplusplus
}
#endif

#endif
