/* Generate modern LZ4 dictionary fixtures with liblz4 1.10 or later. */
#define LZ4F_STATIC_LINKING_ONLY
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <lz4frame.h>

static size_t checked(size_t status) {
    assert(!LZ4F_isError(status));
    return status;
}

static void save(const char *name, const void *data, size_t length) {
    FILE *file = fopen(name, "wb");
    assert(file);
    assert(fwrite(data, 1, length, file) == length);
    assert(fclose(file) == 0);
}

int main(void) {
    uint8_t dictionary[512], plain[900], decoded[900], wire[2048];
    uint32_t random = 0x18f34d97;
    for (size_t i = 0; i < sizeof dictionary; i++) {
        random ^= random << 13;
        random ^= random >> 17;
        random ^= random << 5;
        dictionary[i] = (uint8_t)random;
    }
    for (size_t block = 0; block < 3; block++) {
        memcpy(plain + 300 * block, dictionary + 211 - 31 * block, 280);
        memset(plain + 300 * block + 280, (int)block + 5, 20);
    }
    save("dictionary.bin", dictionary, sizeof dictionary);
    save("plain.bin", plain, sizeof plain);
    const char *names[] = {"independent.lz4", "linked.lz4", "untagged.lz4"};
    LZ4F_CDict *preset = LZ4F_createCDict(dictionary, sizeof dictionary);
    assert(preset);
    for (size_t profile = 0; profile < 3; profile++) {
        LZ4F_preferences_t prefs = {0};
        prefs.frameInfo.blockSizeID = LZ4F_max64KB;
        prefs.frameInfo.blockMode = profile == 1 ? LZ4F_blockLinked : LZ4F_blockIndependent;
        prefs.frameInfo.dictID = profile == 2 ? 0 : 0x1234ab78;
        prefs.frameInfo.contentSize = sizeof plain;
        prefs.frameInfo.blockChecksumFlag = LZ4F_blockChecksumEnabled;
        prefs.frameInfo.contentChecksumFlag = LZ4F_contentChecksumEnabled;
        prefs.autoFlush = 1;
        LZ4F_cctx *writer;
        checked(LZ4F_createCompressionContext(&writer, LZ4F_VERSION));
        size_t length = checked(LZ4F_compressBegin_usingCDict(writer, wire, sizeof wire, preset, &prefs));
        for (size_t block = 0; block < 3; block++) {
            length += checked(LZ4F_compressUpdate(writer, wire + length, sizeof wire - length, plain + 300 * block, 300, NULL));
        }
        length += checked(LZ4F_compressEnd(writer, wire + length, sizeof wire - length, NULL));
        checked(LZ4F_freeCompressionContext(writer));

        LZ4F_dctx *reader;
        checked(LZ4F_createDecompressionContext(&reader, LZ4F_VERSION));
        size_t used = length, produced = sizeof decoded;
        assert(checked(LZ4F_decompress_usingDict(reader, decoded, &produced, wire, &used, dictionary, sizeof dictionary, NULL)) == 0);
        assert(used == length && produced == sizeof plain && memcmp(decoded, plain, sizeof plain) == 0);
        checked(LZ4F_freeDecompressionContext(reader));
        save(names[profile], wire, length);
    }
    LZ4F_freeCDict(preset);
}
