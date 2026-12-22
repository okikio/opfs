/* Independent framed read using libsnappy's raw decoder and a bitwise CRC32C. */
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include <snappy-c.h>

static uint32_t mask_crc(const unsigned char *bytes, size_t size) {
    uint32_t crc = UINT32_MAX;
    for (size_t at = 0; at < size; at++) {
        crc ^= bytes[at];
        for (unsigned bit = 0; bit < 8; bit++)
            crc = (crc >> 1) ^ ((crc & 1) ? UINT32_C(0x82f63b78) : 0);
    }
    crc = ~crc;
    return ((crc >> 15) | (crc << 17)) + UINT32_C(0xa282ead8);
}

int main(void) {
    const unsigned char identifier[] = {255, 6, 0, 0, 115, 78, 97, 80, 112, 89};
    unsigned char start[sizeof(identifier)];
    if (fread(start, 1, sizeof(start), stdin) != sizeof(start) ||
        memcmp(start, identifier, sizeof(start)) != 0) return 1;

    unsigned char header[4], body[65536 + 4], decoded[65536];
    size_t count;
    while ((count = fread(header, 1, sizeof(header), stdin)) != 0) {
        if (count != sizeof(header) || header[0] > 1) return 2;
        const size_t length = header[1] | ((size_t)header[2] << 8) | ((size_t)header[3] << 16);
        if (length <= 4 || length > sizeof(body) || fread(body, 1, length, stdin) != length) return 3;
        const uint32_t expected = body[0] | ((uint32_t)body[1] << 8) |
            ((uint32_t)body[2] << 16) | ((uint32_t)body[3] << 24);
        const unsigned char *plain = body + 4;
        size_t size = length - 4;
        if (header[0] == 0) {
            size = sizeof(decoded);
            if (snappy_uncompress((const char *)plain, length - 4, (char *)decoded, &size) != SNAPPY_OK) return 4;
            plain = decoded;
        }
        if (expected != mask_crc(plain, size) || fwrite(plain, 1, size, stdout) != size) return 5;
    }
    return ferror(stdin) || fflush(stdout) != 0 ? 6 : 0;
}
