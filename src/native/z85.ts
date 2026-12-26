/** Z85 text (ZeroMQ RFC 32): each five characters hold four bytes, and Base64 needs six for them. @module */

const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ.-:+=^!/*?&<>()[]{}@%$#";

/** Writes bytes as Z85. Zero bytes fill the last group, so keep the length for {@link decodeZ85}. */
export function encodeZ85(bytes: Uint8Array): string {
  const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
  padded.set(bytes);
  const view = new DataView(padded.buffer);
  let text = "";
  for (let offset = 0; offset < padded.length; offset += 4) {
    const value = view.getUint32(offset);
    for (let power = 85 ** 4; power >= 1; power /= 85) text += alphabet[Math.floor(value / power) % 85];
  }
  return text;
}

/** Reads `length` bytes of Z85. Throws on another length or a character outside the alphabet. */
export function decodeZ85(text: string, length: number): Uint8Array<ArrayBuffer> {
  if (text.length !== Math.ceil(length / 4) * 5) throw new RangeError("Invalid Z85 length.");
  const codes = new Uint8Array(128).fill(255);
  for (let index = 0; index < 85; index++) codes[alphabet.charCodeAt(index)] = index;
  const view = new DataView(new ArrayBuffer(text.length / 5 * 4));
  for (let group = 0; group < text.length / 5; group++) {
    let value = 0;
    for (let index = group * 5; index < group * 5 + 5; index++) {
      const code = codes[text.charCodeAt(index)] ?? 255;
      if (code === 255) throw new TypeError(`Invalid Z85 character at ${index}.`);
      value = value * 85 + code;
    }
    if (value > 0xffffffff) throw new RangeError(`Invalid Z85 group at ${group * 5}.`);
    view.setUint32(group * 4, value);
  }
  return new Uint8Array(view.buffer, 0, length);
}
