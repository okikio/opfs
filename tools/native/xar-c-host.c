/* Check the public XAR C ABI against native Apple archives. */
#include "opfs_xar.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static uint32_t count(const uint8_t *bytes) {
    return (uint32_t)bytes[0] | (uint32_t)bytes[1] << 8 |
           (uint32_t)bytes[2] << 16 | (uint32_t)bytes[3] << 24;
}

static void verify(const char *filename, int stored) {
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

    const uint8_t path[] = "hello.txt";
    uint8_t output[7];
    uint8_t receipt[OPFS_XAR_RECEIPT_BYTES];
    assert(opfs_xar_read(archive, length, path, sizeof path - 1, 9,
                         output, sizeof output, 0, receipt) == OPFS_XAR_OK);
    assert(memcmp(output, "XAR ora", sizeof output) == 0);
    assert(count(receipt) == (stored ? 20u : 28u));
    assert(count(receipt + 4) == 20 && count(receipt + 8) == sizeof output);
    assert(receipt[12] == 2 && receipt[13] == 2);
    assert(receipt[14] == 0 && receipt[15] == 0);

    assert(opfs_xar_read(archive, length, path, sizeof path - 1, 9,
                         output, sizeof output, OPFS_XAR_SKIP_MEMBER_CHECKSUMS, receipt) == OPFS_XAR_OK);
    assert(memcmp(output, "XAR ora", sizeof output) == 0);
    assert(count(receipt) == (stored ? 7u : 28u));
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

int main(int argc, char **argv) {
    assert(argc == 4);
    verify(argv[1], 0);
    verify(argv[2], 1);
    verify(argv[3], 1);
    puts("XAR C ABI verified three Apple archives");
    return 0;
}
