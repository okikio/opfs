#include "opfs_snappy.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
    assert(argc == 2);
    uint8_t frame[4096];
    FILE *file = fopen(argv[1], "rb");
    assert(file != NULL);
    size_t width = fread(frame, 1, sizeof frame, file);
    assert(feof(file) && !ferror(file));
    assert(fclose(file) == 0);
    assert(width == 3141);

    uint8_t output[65536];
    memset(output, 0xa5, sizeof output);
    assert(opfs_snappy_chunk(0, frame + 14, 3084, output, sizeof output - 1) == OPFS_SNAPPY_RANGE);
    assert(opfs_snappy_chunk(2, frame + 14, 3084, output, sizeof output) == OPFS_SNAPPY_FORMAT);
    frame[14] ^= 1;
    assert(opfs_snappy_chunk(0, frame + 14, 3084, output, sizeof output) == OPFS_SNAPPY_CHECKSUM);
    for (size_t i = 0; i < sizeof output; ++i) assert(output[i] == 0xa5);

    frame[14] ^= 1;
    assert(opfs_snappy_chunk(0, frame + 14, 3084, output, sizeof output) == OPFS_SNAPPY_OK);
    for (size_t i = 0; i < sizeof output; ++i) assert(output[i] == "opfs"[i % 4]);
    assert(opfs_snappy_chunk(1, frame + 3119, 13, output, 9) == OPFS_SNAPPY_OK);
    assert(memcmp(output, "123456789", 9) == 0 && output[9] == 'p');
    assert(opfs_snappy_chunk(0, frame + 3136, 5, NULL, 0) == OPFS_SNAPPY_OK);
    puts("Snappy C ABI verified compressed, stored, and empty chunks and preserved output on refusal");
    return 0;
}
