/* Test-only liblzo2 producer and consumer. */
#include <lzo/lzo1x.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv)
{
    enum { capacity = 1024 * 1024 };
    if (argc != 2 || lzo_init() != LZO_E_OK) return 2;
    unsigned char *input = malloc(capacity);
    unsigned char *output = malloc(capacity);
    void *scratch = malloc(LZO1X_999_MEM_COMPRESS);
    if (!input || !output || !scratch) return 2;
    lzo_uint count = fread(input, 1, capacity, stdin);
    if (ferror(stdin) || !feof(stdin) || count > capacity / 2) return 2;
    lzo_uint written = capacity;
    int status;
    if (strcmp(argv[1], "read") == 0) {
        status = lzo1x_decompress_safe(input, count, output, &written, NULL);
    } else if (strcmp(argv[1], "dense") == 0) {
        status = lzo1x_999_compress(input, count, output, &written, scratch);
    } else if (strcmp(argv[1], "fast") == 0) {
        status = lzo1x_1_compress(input, count, output, &written, scratch);
    } else {
        return 2;
    }
    if (status != LZO_E_OK || fwrite(output, 1, written, stdout) != written) return 1;
    free(scratch);
    free(output);
    free(input);
    return 0;
}
