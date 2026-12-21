/** Independent Python zlib fixtures used by portable and foreign decoders. @module */
/** Reconstruct the dictionary independently of the zlib decoder. */
export const presetZlib = () => Uint8Array.from({ length: 40003 }, (_, at) => ((at * 73) ^ (at >>> 6)) & 255);

/** Reconstruct expected plaintext independently of the Python-produced wire. */
export function zlibDictionaries(fixtures: string) {
  const dictionary = presetZlib();
  return fixtures.trim().split("\n").map((row) => {
    const [length, hex] = row.split("\t") as [string, string];
    const seed = dictionary.subarray(-Number(length));
    const expected = new Uint8Array(seed.length * 4 + 6);
    for (let at = 0; at < seed.length * 4; at += seed.length) expected.set(seed, at);
    expected.set([0, 116, 97, 105, 108, 255], seed.length * 4);
    const wire = Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));
    return { dictionary, expected, wire };
  });
}

/** Deterministic writer vectors, checked separately with Python zlib. */
export function zlibDictionaryWrites(fixtures: string) {
  const dictionary = presetZlib();
  return fixtures.trim().split("\n").map((row) => {
    const [length, hex] = row.split("\t") as [string, string];
    const plain = Uint8Array.from(
      { length: Number(length) },
      (_, at) => dictionary[dictionary.length - 900 + at % 900]!,
    );
    const wire = Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));
    return { dictionary, plain, wire };
  });
}
