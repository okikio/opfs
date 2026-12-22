#ifndef OPFS_XAR_H
#define OPFS_XAR_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

enum {
    OPFS_XAR_OK = 0,
    OPFS_XAR_RANGE = -2,
    OPFS_XAR_PANIC = -3,
    OPFS_XAR_LIMIT = -4,
    OPFS_XAR_FORMAT = -5,
    OPFS_XAR_CHECKSUM = -6,
    OPFS_XAR_PROFILE = -7,
    OPFS_XAR_NOT_FOUND = -8,
    OPFS_XAR_RECEIPT_BYTES = 16,
    OPFS_XAR_SKIP_MEMBER_CHECKSUMS = 1
};

/*
 * Read length bytes at a logical member offset. Path is a nonempty UTF-8 byte
 * span, without a terminator. Each call verifies the compressed TOC digest
 * when declared and discards its temporary index before returning.
 *
 * The caller owns the immutable archive and path, and both output spans.
 * Outputs must be writable and disjoint from each other and from inputs.
 * Destination can be NULL for a zero-length read. Receipt is required.
 * Failures preserve both outputs.
 *
 * Receipt layout is three little-endian uint32_t counts (packed, decoded,
 * written), archived and extracted checksum statuses (0 absent, 1 pending,
 * 2 verified), then two zero bytes.
 */
int32_t opfs_xar_read(
    const uint8_t *archive, size_t archive_len, const uint8_t *path, size_t path_len,
    uint64_t offset, uint8_t *destination, size_t length, uint32_t flags,
    uint8_t *receipt
);

/*
 * Read 1 to 64 member ranges with 1 to 4 lanes using one verified index.
 * Request fields are little-endian and unpadded:
 *   uint32 count; then count records containing uint64 offset, uint32 length,
 *   uint32 path_len, and path_len UTF-8 bytes without a terminator.
 * Flags use the same member-checksum policy as opfs_xar_read.
 * Output is in request order: for each selection, the 16-byte read receipt
 * followed by exactly length decoded bytes. Capacity must equal the sum of
 * those widths. Aggregate decoded output is limited to 16 MiB.
 * Inputs remain immutable during the synchronous call. Output is writable,
 * disjoint from both inputs, and stays unchanged on error.
 * This symbol is exported by native builds with the threads feature.
 */
int32_t opfs_xar_batch(
    const uint8_t *archive, size_t archive_len, const uint8_t *request,
    size_t request_len, uint32_t workers, uint32_t flags,
    uint8_t *output, size_t capacity
);

/*
 * Return the size of the verified XARI index packet. A NULL destination with
 * zero capacity queries the size. If capacity suffices, writes the complete
 * packet. Errors and short buffers preserve the destination.
 */
int32_t opfs_xar_index(
    const uint8_t *archive, size_t archive_len, uint8_t *destination, size_t capacity
);

#ifdef __cplusplus
}
#endif

#endif
