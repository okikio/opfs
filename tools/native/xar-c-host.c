/* Check the public XAR C ABI against native-produced archives. */
#include "opfs_xar.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static uint32_t count(const uint8_t *bytes) {
    return (uint32_t)bytes[0] | (uint32_t)bytes[1] << 8 |
           (uint32_t)bytes[2] << 16 | (uint32_t)bytes[3] << 24;
}

/* Build the wire fields explicitly so C struct alignment cannot affect the test. */
static size_t selection(uint8_t *record, const char *path, uint8_t offset, uint32_t length) {
    memset(record, 0, 16);
    record[0] = offset;
    for (size_t i = 0; i < 4; ++i) record[8 + i] = (uint8_t)(length >> (8 * i));
    record[12] = (uint8_t)strlen(path);
    memcpy(record + 16, path, strlen(path));
    return 16 + strlen(path);
}

static void batch(const uint8_t *archive, size_t length, uint32_t packed) {
    uint8_t request[96] = {3};
    size_t size = 4;
    size += selection(request + size, "hello.txt", 9, 7);
    size += selection(request + size, "empty", 0, 0);
    size += selection(request + size, "nested/data.bin", 254, 5);
    uint8_t output[3 * OPFS_XAR_RECEIPT_BYTES + 12];
    memset(output, 17, sizeof output);
    assert(opfs_xar_batch(archive, length, request, size, 4, 0, output, sizeof output - 1) == OPFS_XAR_RANGE);
    assert(opfs_xar_batch(archive, length, request, size - 1, 4, 0, output, sizeof output) == OPFS_XAR_RANGE);
    assert(opfs_xar_batch(archive, length, request, size + 1, 4, 0, output, sizeof output) == OPFS_XAR_RANGE);
    assert(opfs_xar_batch(archive, length, request, size, 0, 0, output, sizeof output) == OPFS_XAR_RANGE);
    assert(opfs_xar_batch(archive, length, request, size, 4, 2, output, sizeof output) == OPFS_XAR_RANGE);
    request[0] = 65;
    assert(opfs_xar_batch(archive, length, request, size, 4, 0, output, sizeof output) == OPFS_XAR_RANGE);
    request[0] = 3;
    request[20] = 0xff;
    assert(opfs_xar_batch(archive, length, request, size, 4, 0, output, sizeof output) == OPFS_XAR_RANGE);
    request[20] = 'h';
    for (size_t i = 0; i < sizeof output; ++i) assert(output[i] == 17);
    assert(opfs_xar_batch(archive, length, request, size, 4, 0, output, sizeof output) == OPFS_XAR_OK);
    assert(count(output) == packed);
    assert(output[12] == 2 && output[13] == 2);
    assert(memcmp(output + 16, "XAR ora", 7) == 0);
    assert(count(output + 23 + 8) == 0 && output[23 + 12] == 0);
    assert(count(output + 39 + 8) == 5 && output[39 + 12] == 2);
    const uint8_t expected[] = {254, 255, 0, 1, 2};
    assert(memcmp(output + 55, expected, sizeof expected) == 0);
}

static void verify(const char *filename, int stored, uint32_t packed) {
    uint8_t archive[4096];
    FILE *input = fopen(filename, "rb");
    assert(input != NULL);
    const size_t length = fread(archive, 1, sizeof archive, input);
    assert(feof(input) && !ferror(input));
    assert(fclose(input) == 0);

    const int32_t index_size = opfs_xar_index(archive, length, NULL, 0);
    uint8_t index[8192];
    assert(index_size >= 20 && (size_t)index_size < sizeof index);
    memset(index, 17, sizeof index);
    assert(opfs_xar_index(archive, length, index, (size_t)index_size - 1) == index_size);
    assert(index[0] == 17 && index[index_size - 2] == 17);
    assert(opfs_xar_index(archive, length, index, sizeof index) == index_size);
    assert(memcmp(index, "XARI", 4) == 0 && count(index + 4) == 1);
    assert(count(index + 16) == 4 && index[index_size] == 17);

    batch(archive, length, packed);

    const uint8_t path[] = "hello.txt";
    uint8_t output[7];
    uint8_t receipt[OPFS_XAR_RECEIPT_BYTES];
    assert(opfs_xar_read(archive, length, path, sizeof path - 1, 9,
                         output, sizeof output, 0, receipt) == OPFS_XAR_OK);
    assert(memcmp(output, "XAR ora", sizeof output) == 0);
    assert(count(receipt) == packed);
    assert(count(receipt + 4) == 20 && count(receipt + 8) == sizeof output);
    assert(receipt[12] == 2 && receipt[13] == 2);
    assert(receipt[14] == 0 && receipt[15] == 0);

    assert(opfs_xar_read(archive, length, path, sizeof path - 1, 9,
                         output, sizeof output, OPFS_XAR_SKIP_MEMBER_CHECKSUMS, receipt) == OPFS_XAR_OK);
    assert(memcmp(output, "XAR ora", sizeof output) == 0);
    assert(count(receipt) == (stored ? 7u : packed));
    assert(count(receipt + 4) == (stored ? 7u : 20u));
    assert(receipt[12] == 1 && receipt[13] == 1);

    const uint8_t empty[] = "empty";
    assert(opfs_xar_read(archive, length, empty, sizeof empty - 1, 0,
                         NULL, 0, 0, receipt) == OPFS_XAR_OK);
    assert(count(receipt + 8) == 0 && receipt[12] == 0 && receipt[13] == 0);

    memset(output, 17, sizeof output);
    memset(receipt, 23, sizeof receipt);
    const uint8_t missing[] = "missing";
    assert(opfs_xar_read(archive, length, missing, sizeof missing - 1, 0,
                         output, sizeof output, 0, receipt) == OPFS_XAR_NOT_FOUND);
    assert(opfs_xar_read(archive, length, path, sizeof path - 1, UINT64_MAX,
                         output, sizeof output, 0, receipt) == OPFS_XAR_RANGE);
    assert(opfs_xar_read(archive, length, path, sizeof path - 1, 0,
                         NULL, sizeof output, 0, receipt) == OPFS_XAR_RANGE);

    /* Apple fixtures put the compressed TOC digest at the start of the heap. */
    size_t toc = 0;
    for (size_t i = 8; i < 16; ++i) toc = (toc << 8) | archive[i];
    assert(28 + toc < length);
    archive[28 + toc] ^= 1;
    assert(opfs_xar_read(archive, length, path, sizeof path - 1, 0,
                         output, sizeof output, OPFS_XAR_SKIP_MEMBER_CHECKSUMS, receipt) == OPFS_XAR_CHECKSUM);
    for (size_t i = 0; i < sizeof output; ++i) assert(output[i] == 17);
    for (size_t i = 0; i < sizeof receipt; ++i) assert(receipt[i] == 23);
}

/* Only the header, TOC and member exist in this virtual snapshot. */
struct sparse {
    uint8_t prefix[512];
    size_t prefix_len;
    uint64_t member;
    unsigned calls;
    uint64_t offset;
    uint32_t width;
    int short_read;
};

static int32_t sparse_read(void *context, uint64_t offset, uint8_t *output, uint32_t width) {
    struct sparse *archive = context;
    ++archive->calls;
    archive->offset = offset;
    archive->width = width;
    assert(width > 0 && width <= 65536);
    if (offset < archive->prefix_len) {
        assert(width <= archive->prefix_len - offset);
        memcpy(output, archive->prefix + offset, width);
    } else {
        assert(offset >= archive->member && offset + width <= archive->member + 65553);
        memset(output, 'A', width);
        if (archive->short_read && offset == archive->member + 65536) return (int32_t)width - 1;
    }
    return (int32_t)width;
}

static void positional(const char *filename) {
    struct sparse archive = {0};
    FILE *input = fopen(filename, "rb");
    assert(input != NULL);
    archive.prefix_len = fread(archive.prefix, 1, sizeof archive.prefix, input);
    assert(feof(input) && !ferror(input));
    assert(fclose(input) == 0);
    archive.member = archive.prefix_len + UINT64_C(4294967419);
    const uint64_t size = archive.member + 65553;
    const int32_t length = opfs_xar_index_at(size, sparse_read, &archive, NULL, 0);
    uint8_t index[512], receipt[OPFS_XAR_RECEIPT_BYTES];
    assert(length >= 20 && (size_t)length <= sizeof index);
    assert(archive.calls == 2 && archive.offset == 28);
    memset(index, 17, sizeof index);
    assert(opfs_xar_index_at(size, sparse_read, &archive, index, (size_t)length - 1) == length);
    for (size_t i = 0; i < sizeof index; ++i) assert(index[i] == 17);
    assert(opfs_xar_index_at(size, sparse_read, &archive, index, sizeof index) == length);
    assert(memcmp(index, "XARI", 4) == 0 && count(index + 16) == 1);

    const uint8_t path[] = "sparse";
    uint8_t bytes[65553];
    archive.calls = 0;
    assert(opfs_xar_read_at(size, sparse_read, &archive, path, sizeof path - 1, 8,
                           bytes, 4, OPFS_XAR_SKIP_MEMBER_CHECKSUMS, receipt) == OPFS_XAR_OK);
    assert(archive.calls == 3 && archive.offset == archive.member + 8 && archive.width == 4);
    assert(memcmp(bytes, "AAAA", 4) == 0);
    assert(count(receipt) == 4 && count(receipt + 4) == 4 && count(receipt + 8) == 4);

    archive.short_read = 1;
    archive.calls = 0;
    memset(bytes, 17, sizeof bytes);
    memset(receipt, 23, sizeof receipt);
    assert(opfs_xar_read_at(size, sparse_read, &archive, path, sizeof path - 1, 0,
                           bytes, sizeof bytes, OPFS_XAR_SKIP_MEMBER_CHECKSUMS, receipt) == OPFS_XAR_SOURCE);
    assert(archive.calls == 4 && archive.offset == archive.member + 65536 && archive.width == 17);
    for (size_t i = 0; i < sizeof bytes; ++i) assert(bytes[i] == 17);
    for (size_t i = 0; i < sizeof receipt; ++i) assert(receipt[i] == 23);

    uint8_t request[64] = {2};
    size_t width = 4;
    width += selection(request + width, "sparse", 8, 4);
    width += selection(request + width, "sparse", 0, sizeof bytes);
    uint8_t packet[2 * OPFS_XAR_RECEIPT_BYTES + 4 + sizeof bytes];
    memset(packet, 17, sizeof packet);
    archive.calls = 0;
    assert(opfs_xar_batch_at(size, sparse_read, &archive, request, width, OPFS_XAR_SKIP_MEMBER_CHECKSUMS,
                            packet, sizeof packet - 1) == OPFS_XAR_RANGE);
    assert(archive.calls == 0);
    assert(opfs_xar_batch_at(size, sparse_read, &archive, request, width, OPFS_XAR_SKIP_MEMBER_CHECKSUMS,
                            packet, sizeof packet) == OPFS_XAR_SOURCE);
    assert(archive.calls == 5 && archive.offset == archive.member + 65536 && archive.width == 17);
    for (size_t i = 0; i < sizeof packet; ++i) assert(packet[i] == 17);

    archive.short_read = 0;
    archive.calls = 0;
    assert(opfs_xar_batch_at(size, sparse_read, &archive, request, width, OPFS_XAR_SKIP_MEMBER_CHECKSUMS,
                            packet, sizeof packet) == OPFS_XAR_OK);
    assert(archive.calls == 5);
    assert(count(packet) == 4 && memcmp(packet + OPFS_XAR_RECEIPT_BYTES, "AAAA", 4) == 0);
    assert(count(packet + OPFS_XAR_RECEIPT_BYTES + 4) == sizeof bytes);
    assert(packet[sizeof packet - 1] == 'A');
}

static void attribute(const char *filename) {
    uint8_t archive[4096];
    FILE *file = fopen(filename, "rb");
    assert(file != NULL);
    const size_t width = fread(archive, 1, sizeof archive, file);
    assert(feof(file) && !ferror(file));
    assert(fclose(file) == 0);
    const uint8_t selector[] = "member\0com.okikio.fixture";
    uint8_t bytes[5], receipt[OPFS_XAR_RECEIPT_BYTES];
    assert(opfs_xar_read(archive, width, selector, sizeof selector - 1, 3,
                         bytes, sizeof bytes, OPFS_XAR_ATTRIBUTE_SELECTOR, receipt) == OPFS_XAR_OK);
    assert(memcmp(bytes, "OPFS-", 5) == 0);
    assert(count(receipt) == 20 && count(receipt + 4) == 12 && receipt[12] == 2 && receipt[13] == 2);
    memset(bytes, 17, sizeof bytes);
    assert(opfs_xar_read(archive, width, selector, sizeof selector - 1, 3,
                         bytes, sizeof bytes, 0, receipt) == OPFS_XAR_RANGE);
    for (size_t i = 0; i < sizeof bytes; ++i) assert(bytes[i] == 17);
}

/* The alias is first in the Apple TOC and shares the original's checksum receipts. */
static void hardlink(const char *filename) {
    uint8_t archive[4096];
    FILE *file = fopen(filename, "rb");
    assert(file != NULL);
    const size_t width = fread(archive, 1, sizeof archive, file);
    assert(feof(file) && !ferror(file));
    assert(fclose(file) == 0);
    uint8_t bytes[8], receipt[OPFS_XAR_RECEIPT_BYTES];
    assert(opfs_xar_read(archive, width, (const uint8_t *)"alias", 5, 4,
                         bytes, sizeof bytes, 0, receipt) == OPFS_XAR_OK);
    assert(memcmp(bytes, "hardlink", sizeof bytes) == 0);
    assert(count(receipt + 4) == 34 && receipt[12] == 2 && receipt[13] == 2);
}

int main(int argc, char **argv) {
    assert(argc == 10);
    verify(argv[1], 0, 28);
    verify(argv[2], 1, 20);
    verify(argv[3], 1, 20);
    verify(argv[4], 0, 62);
    verify(argv[5], 0, 44);
    verify(argv[6], 0, 76);
    positional(argv[7]);
    attribute(argv[8]);
    hardlink(argv[9]);
    puts("XAR C ABI verified native-produced file, attribute and hardlink ranges and a sparse snapshot");
    return 0;
}
