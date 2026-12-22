#ifndef OPFS_LZO_H
#define OPFS_LZO_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    OPFS_LZO_OK = 0,
    OPFS_LZO_RANGE = -2,
    OPFS_LZO_PANIC = -3,
    OPFS_LZO_LIMIT = -10,
    OPFS_LZO_FORMAT = -11,
    OPFS_LZO_VERSION = -14
};

/*
 * Decode one complete raw LZO1X block into an exact-size destination.
 * Success returns OPFS_LZO_OK. A refusal leaves the entire destination intact.
 * Each extent is capped at 64 MiB. Invalid or extra wire bytes are refused.
 * Nonempty regions must be disjoint and live during the call. The caller must
 * keep the source immutable and grant exclusive access to the destination.
 * Null is allowed only with a zero-length region.
 */
int32_t opfs_lzo1x_read(const uint8_t *source, size_t source_len, uint8_t *destination, size_t length);

/*
 * Encode one legacy LZO1X block into caller storage. The same bounds and
 * ownership rules apply. Success returns the packed length and preserves the
 * unused suffix. Refusal leaves the entire destination intact.
 */
int32_t opfs_lzo1x_write(const uint8_t *source, size_t source_len, uint8_t *destination, size_t capacity);

#ifdef __cplusplus
}
#endif

#endif
