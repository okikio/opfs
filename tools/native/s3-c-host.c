/* Runs a single metadata call through a dynamically linked OPFS C ABI. */
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>

extern int32_t opfs_s3_check(const uint8_t *frame, size_t length);

int main(void) {
    uint8_t frame[2049];
    const size_t length = fread(frame, 1, sizeof frame, stdin);
    if (ferror(stdin)) return 1;
    printf("%d\n", (int)opfs_s3_check(frame, length));
    return ferror(stdout) ? 1 : 0;
}
