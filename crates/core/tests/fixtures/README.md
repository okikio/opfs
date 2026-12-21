# XZ range fixture

`xz.xz` was encoded independently with XZ Utils 5.8.4. Its three 4 KiB
blocks carry CRC64 checks. The final 64 zero bytes are valid XZ Stream
Padding and exercise the scalar and SIMD padding paths.

```sh
python3 -c 'import sys; sys.stdout.buffer.write(bytes((i*71 + i//256)%256 for i in range(12288)))' |
  xz -c --check=crc64 --block-size=4096 --lzma2=dict=64KiB > xz.xz
dd if=/dev/zero bs=64 count=1 >> xz.xz
```

SHA-256 `f627ca7b98b0438055f76f39f2f02c0a625cf7ad019adde3e315fc4324100e80`.
