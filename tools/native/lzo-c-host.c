#include "opfs_lzo.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static size_t fixture(const char *path, uint8_t *target, size_t capacity)
{
    FILE *file = fopen(path, "rb");
    assert(file);
    size_t length = fread(target, 1, capacity, file);
    assert(feof(file) && !ferror(file));
    assert(fclose(file) == 0);
    return length;
}

int main(int argc, char **argv)
{
    assert(argc == 4);
    const uint8_t sentinel = 0xa5;
    const uint8_t pattern[] = "streaming LZO overlap with recurring bytes";
    const uint8_t empty[] = { 17, 0, 0 };
    enum { plain_len = 1 << 18 };
    uint8_t *plain = malloc(plain_len);
    uint8_t *decoded = malloc(plain_len);
    assert(plain && decoded);
    for (size_t at = 0; at < plain_len; at++) plain[at] = pattern[at % sizeof pattern];

    uint8_t independent[4096], expected[4096], output[4096];
    size_t packed = fixture(argv[1], independent, sizeof independent);
    size_t written = fixture(argv[2], expected, sizeof expected);
    assert(opfs_lzo1x_read(independent, packed, decoded, plain_len) == OPFS_LZO_OK);
    assert(memcmp(plain, decoded, plain_len) == 0);

    memset(decoded, sentinel, plain_len);
    assert(opfs_lzo1x_read(independent, packed - 1, decoded, plain_len) == OPFS_LZO_FORMAT);
    assert(opfs_lzo1x_read(independent, packed, decoded, plain_len - 1) == OPFS_LZO_LIMIT);
    for (size_t at = 0; at < plain_len; at++) assert(decoded[at] == sentinel);
    assert(opfs_lzo1x_read(empty, sizeof empty, NULL, 0) == OPFS_LZO_OK);

    memset(output, sentinel, sizeof output);
    assert(opfs_lzo1x_write(plain, plain_len, output, written - 1) == OPFS_LZO_LIMIT);
    for (size_t at = 0; at < sizeof output; at++) assert(output[at] == sentinel);
    assert(opfs_lzo1x_write(plain, plain_len, output, sizeof output) == (int32_t)written);
    assert(memcmp(output, expected, written) == 0);
    for (size_t at = written; at < sizeof output; at++) assert(output[at] == sentinel);
    assert(opfs_lzo1x_write(NULL, 0, output, sizeof empty) == (int32_t)sizeof empty);
    assert(memcmp(output, empty, sizeof empty) == 0);

    FILE *result = fopen(argv[3], "wb");
    assert(result);
    assert(opfs_lzo1x_write(plain, plain_len, output, written) == (int32_t)written);
    assert(fwrite(output, 1, written, result) == written);
    assert(fclose(result) == 0);
    free(decoded);
    free(plain);
    puts("LZO1X C ABI verified exact output, empty blocks, and untouched destinations on failure.");
    return 0;
}
