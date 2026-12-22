#include "opfs_lzip.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

static void fixture(const char *path, uint8_t *target, size_t size, int require_eof)
{
    FILE *file = fopen(path, "rb");
    assert(file != NULL);
    assert(fread(target, 1, size, file) == size);
    if (require_eof) {
        assert(fgetc(file) == EOF);
    }
    assert(fclose(file) == 0);
}

int main(int argc, char **argv)
{
    assert(argc == 4);
    uint8_t archive[141], empty[36], output[47], sentinel[47], wire[39];
    fixture(argv[1], archive, sizeof archive, 1);
    fixture(argv[2], empty, sizeof empty, 1);
    fixture(argv[3], wire, sizeof wire, 0); /* First member of the writer fixture. */
    memset(sentinel, 0xa5, sizeof sentinel);
    memcpy(output, sentinel, sizeof output);

    assert(opfs_lzip_member(archive, sizeof archive, output, sizeof output) == OPFS_LZIP_FORMAT);
    assert(opfs_lzip_member(archive + 60, 81, output, sizeof output - 1) == OPFS_LZIP_RANGE);
    assert(opfs_lzip_member(archive + 60, 81, NULL, sizeof output) == OPFS_LZIP_RANGE);
    assert(opfs_lzip_member(NULL, 0, output, sizeof output) == OPFS_LZIP_FORMAT);
    uint8_t dictionary = archive[65];
    archive[65] = 24; /* A syntactically valid 16 MiB dictionary exceeds the decoder cap. */
    assert(opfs_lzip_member(archive + 60, 81, output, sizeof output) == OPFS_LZIP_LIMIT);
    archive[65] = dictionary;
    archive[121] ^= 1;
    assert(opfs_lzip_member(archive + 60, 81, output, sizeof output) == OPFS_LZIP_CHECKSUM);
    assert(memcmp(output, sentinel, sizeof output) == 0);
    archive[121] ^= 1;
    assert(opfs_lzip_member(archive + 60, 81, output, sizeof output) == OPFS_LZIP_OK);
    assert(memcmp(output, "Second member with a distinct dictionary code.\n", sizeof output) == 0);
    assert(opfs_lzip_member(empty, sizeof empty, NULL, 0) == OPFS_LZIP_OK);

    const uint8_t source[] = {0, 128, 255};
    memcpy(output, sentinel, sizeof output);
    assert(opfs_lzip_write_member(source, sizeof source, output, sizeof wire - 1) == OPFS_LZIP_LIMIT);
    assert(opfs_lzip_write_member(source, sizeof source, NULL, sizeof output) == OPFS_LZIP_RANGE);
    assert(opfs_lzip_write_member(NULL, sizeof source, output, sizeof output) == OPFS_LZIP_RANGE);
    assert(opfs_lzip_write_member(NULL, 0, NULL, 0) == OPFS_LZIP_LIMIT);
    assert(memcmp(output, sentinel, sizeof output) == 0);
    assert(opfs_lzip_write_member(source, sizeof source, output, sizeof output) == sizeof wire);
    assert(memcmp(output, wire, sizeof wire) == 0);
    assert(memcmp(output + sizeof wire, sentinel + sizeof wire, sizeof output - sizeof wire) == 0);
    assert(opfs_lzip_write_member(source, sizeof source, output, sizeof wire) == sizeof wire);
    assert(opfs_lzip_write_member(NULL, 0, output, sizeof empty) == sizeof empty);
    assert(opfs_lzip_member(output, sizeof empty, NULL, 0) == OPFS_LZIP_OK);
    puts("Lzip C ABI read and write verified exact bytes, empty members, and destination preservation.");
    return 0;
}
