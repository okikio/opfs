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
    uint8_t complete[65546];
    memset(complete, 0xa5, sizeof complete);
    assert(opfs_snappy_read_parallel(frame, width, complete, sizeof complete, 5, 4) == OPFS_SNAPPY_LIMIT);
    frame[3119] ^= 1;
    assert(opfs_snappy_read_parallel(frame, width, complete, sizeof complete, 6, 4) == OPFS_SNAPPY_CHECKSUM);
    for (size_t i = 0; i < sizeof complete; ++i) assert(complete[i] == 0xa5);

    frame[3119] ^= 1;
    assert(opfs_snappy_read_parallel(frame, width, complete, sizeof complete, 6, 4) == 65545);
    for (size_t i = 0; i < sizeof output; ++i) assert(complete[i] == "opfs"[i % 4]);
    assert(memcmp(complete + 65536, "123456789", 9) == 0 && complete[65545] == 0xa5);
    assert(opfs_snappy_read_parallel(frame, 10, NULL, 0, 1, 4) == 0);
    uint8_t packet[65545];
    memset(packet, 0xa5, sizeof packet);
    assert(opfs_snappy_write_chunk(2, complete, 65536, packet, 65544) == OPFS_SNAPPY_FORMAT);
    assert(opfs_snappy_write_chunk(0, NULL, 0, packet, 65544) == OPFS_SNAPPY_FORMAT);
    assert(opfs_snappy_write_chunk(0, complete, 65537, packet, 65544) == OPFS_SNAPPY_LIMIT);
    assert(opfs_snappy_write_chunk(0, complete, 65536, packet, 3087) == OPFS_SNAPPY_RANGE);
    assert(opfs_snappy_write_chunk(1, complete, 9, NULL, 17) == OPFS_SNAPPY_RANGE);
    for (size_t i = 0; i < sizeof packet; ++i) assert(packet[i] == 0xa5);
    assert(opfs_snappy_write_chunk(0, complete, 65536, packet, 3088) == 3088);
    assert(memcmp(packet, frame + 10, 3088) == 0 && packet[3088] == 0xa5);

    const uint8_t check[] = {1, 13, 0, 0, 229, 176, 138, 199, '1','2','3','4','5','6','7','8','9'};
    assert(opfs_snappy_write_chunk(1, complete + 65536, 9, packet, 17) == 17);
    assert(memcmp(packet, check, sizeof check) == 0);
    puts("Snappy C ABI verified reads, native threaded frames, and bounded writes");
    return 0;
}
