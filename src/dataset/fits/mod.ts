/** Bounded FITS 4.0 primary/image HDU inspection and numeric previews. @module */
import { assertInteger, createFormatLedger, FormatBudget, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import type { FormatLedger } from "../../format/budget.ts";
import type { FitsBitpixType, FitsDataset, FitsHduType, FitsOpenOptionsType } from "./types.ts";
import { integerValue, parseCardValue, policy } from "./parse.ts";
import { Dataset } from "./dataset.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Indexes primary and IMAGE HDUs only. Unsupported extension kinds refuse the complete open. */
export async function openFits(input: ByteSource, options: FitsOpenOptionsType = {}): Promise<FitsDataset> {
  options = { ...options };
  const size = input.size, identity = input.identity, stability = input.stability;
  assertInteger(size, "FITS source size");
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("Invalid FITS source identity.");
  }
  if (stability !== undefined && stability !== "immutable" && stability !== "provider" && stability !== "caller") {
    throw new TypeError("Invalid FITS source stability.");
  }
  if (!stability && options.allowUnverifiedSource !== true) {
    throw unsupported("FITS requires stable source evidence or allowUnverifiedSource: true.");
  }
  const source: ByteSource = {
    size,
    ...(identity === undefined ? {} : { identity }),
    ...(stability ? { stability } : {}),
    read: input.read.bind(input),
  };
  const own = createFormatLedger(options), opening = options.ledger;
  const lifetime: FormatLedger = {
    reserve(kind, count) {
      own.reserve(kind, count);
      opening?.reserve(kind, count);
    },
    inspect: () => own.inspect(),
  };
  const maxHdus = policy(options.maxHdus, 1024, "maxHdus");
  const maxHeaderBytes = policy(options.maxHeaderBytes, 8 * 1024 * 1024, "maxHeaderBytes");
  const maxAxes = policy(options.maxAxes, 16, "maxAxes");
  const maxElements = policy(options.maxElements, 1024 * 1024, "maxElements");
  const budget = new FormatBudget(source, { ...options, ledger: lifetime }, options.signal);
  if (!size || size % 2880) throw invalid("FITS source must contain complete 2880-byte records.");
  const hdus: FitsHduType[] = [];
  let position = 0, headerTotal = 0;
  while (position < size) {
    if (hdus.length >= maxHdus) throw new FormatError("budget-exceeded", "FITS HDU count limit exceeded.");
    const headerOffset = position;
    const cards: string[] = [];
    let ended = false;
    while (!ended) {
      if (2880 > maxHeaderBytes - headerTotal) {
        throw new FormatError("budget-exceeded", "FITS aggregate header limit exceeded.");
      }
      budget.decoded(2880);
      const block = await budget.read(position, 2880);
      position += 2880;
      headerTotal += 2880;
      for (let offset = 0; offset < block.length; offset += 80) {
        const bytes = block.subarray(offset, offset + 80);
        for (const byte of bytes) if (byte < 32 || byte > 126) throw invalid("FITS header is not printable ASCII.");
        const card = String.fromCharCode(...bytes);
        if (card.slice(0, 8) === "END     ") {
          if (card.slice(8).trim()) throw invalid("FITS END card must be blank after its keyword.");
          for (const byte of block.subarray(offset + 80)) {
            if (byte !== 32) throw invalid("FITS header fill must use spaces.");
          }
          ended = true;
          break;
        }
        cards.push(card);
      }
    }
    const keys = cards.map((card) => card.slice(0, 8).trimEnd());
    const get = (key: string): string | undefined => {
      const index = keys.indexOf(key);
      if (index !== -1 && keys.indexOf(key, index + 1) !== -1) {
        throw invalid(`Duplicate FITS interpretation keyword ${key}.`);
      }
      return index === -1 ? undefined : cards[index];
    };
    const required = (key: string, index: number): string => {
      const card = get(key);
      if (!card || keys[index] !== key) throw invalid(`FITS mandatory keyword ${key} is missing or out of order.`);
      // Mandatory numeric/logical cards occupy the fixed 20-column value field.
      if (
        key !== "XTENSION" &&
        (card[29] === " " || (card.slice(30).trim() && !card.slice(30).trimStart().startsWith("/")))
      ) throw invalid(`FITS mandatory ${key} is not fixed-format.`);
      if (key === "SIMPLE" && !/^ {19}[TF]$/.test(card.slice(10, 30))) {
        throw invalid("FITS SIMPLE must be fixed-format logical.");
      }
      if (key !== "SIMPLE" && key !== "XTENSION" && !/^ *[+-]?\d+$/.test(card.slice(10, 30))) {
        throw invalid(`FITS ${key} must be a fixed-format integer.`);
      }
      return card;
    };
    const primary = hdus.length === 0;
    if (primary) {
      if (parseCardValue(required("SIMPLE", 0)) !== true) throw unsupported("FITS primary SIMPLE must be T.");
    } else if (parseCardValue(required("XTENSION", 0)) !== "IMAGE") {
      throw unsupported("Only FITS IMAGE extensions are supported; table sizing/semantics are not implemented.");
    }
    if (!primary && cards[0]!.slice(10, 20) !== "'IMAGE   '") {
      throw invalid("FITS IMAGE XTENSION must be an eight-character fixed-format string.");
    }
    const bitpixNumber = Number(integerValue(required("BITPIX", 1)));
    if (![8, 16, 32, 64, -32, -64].includes(bitpixNumber)) throw unsupported("Unsupported FITS BITPIX.");
    const bitpix = bitpixNumber as FitsBitpixType;
    const axesCount = toSafeInteger(integerValue(required("NAXIS", 2)), "FITS extent");
    if (axesCount > 999) throw invalid("FITS NAXIS exceeds 999.");
    if (axesCount > maxAxes) throw new FormatError("budget-exceeded", "FITS axis count limit exceeded.");
    const axes: number[] = [];
    let elementsBig = axesCount ? 1n : 0n;
    for (let i = 0; i < axesCount; i++) {
      const axis = toSafeInteger(integerValue(required(`NAXIS${i + 1}`, i + 3)), "FITS extent");
      axes.push(axis);
      elementsBig *= BigInt(axis);
    }
    if (!primary) {
      if (
        integerValue(required("PCOUNT", axesCount + 3)) !== 0n || integerValue(required("GCOUNT", axesCount + 4)) !== 1n
      ) throw unsupported("FITS IMAGE requires PCOUNT=0 and GCOUNT=1.");
    }
    const groups = get("GROUPS"), inherit = get("INHERIT");
    if (groups && parseCardValue(groups) !== false) throw unsupported("FITS random groups are not supported.");
    if (inherit && parseCardValue(inherit) !== false) throw unsupported("FITS inherited headers are not supported.");
    const numberOf = (key: string, fallback: number): number => {
      const card = get(key);
      if (!card) return fallback;
      const value = parseCardValue(card);
      if (typeof value !== "number" && typeof value !== "bigint") throw invalid(`FITS ${key} must be numeric.`);
      const result = Number(value);
      if (!Number.isFinite(result)) throw invalid(`FITS ${key} must be finite.`);
      return result;
    };
    const blankCard = get("BLANK");
    let blank: bigint | undefined;
    if (blankCard) {
      if (bitpix < 0) throw invalid("FITS BLANK is not defined for floating-point arrays.");
      blank = integerValue(blankCard);
      const min = bitpix === 8 ? 0n : -(1n << BigInt(bitpix - 1));
      const max = bitpix === 8 ? 255n : (1n << BigInt(bitpix - 1)) - 1n;
      if (blank < min || blank > max) throw invalid("FITS BLANK exceeds the stored integer type.");
    }
    const stringOf = (key: string): string | undefined => {
      const card = get(key);
      if (!card) return undefined;
      const value = parseCardValue(card);
      if (typeof value !== "string") throw invalid(`FITS ${key} must be a string.`);
      if (value.endsWith("&")) throw unsupported(`FITS long-string ${key} is not interpreted.`);
      return value;
    };
    const unit = stringOf("BUNIT"), sum = stringOf("DATASUM")?.trim(), checksum = stringOf("CHECKSUM");
    let datasum: number | undefined;
    if (sum) {
      if (!/^\d+$/.test(sum) || BigInt(sum) > 0xffffffffn) throw invalid("Invalid FITS DATASUM value.");
      datasum = Number(sum);
    }
    const elements = toSafeInteger(elementsBig, "FITS extent"),
      dataBytes = toSafeInteger(elementsBig * BigInt(Math.abs(bitpix) / 8), "FITS extent");
    const paddedDataBytes = toSafeInteger(((BigInt(dataBytes) + 2879n) / 2880n) * 2880n, "FITS extent");
    if (paddedDataBytes > size - position) throw invalid("FITS data extent exceeds source.");
    hdus.push(
      Object.freeze({
        id: hdus.length,
        kind: primary ? "primary" : "image",
        bitpix,
        axes: Object.freeze(axes),
        elements,
        headerOffset,
        headerBytes: position - headerOffset,
        dataOffset: position,
        dataBytes,
        paddedDataBytes,
        cards: Object.freeze(cards),
        bscale: numberOf("BSCALE", 1),
        bzero: numberOf("BZERO", 0),
        ...(blank === undefined ? {} : { blank }),
        ...(unit === undefined ? {} : { unit }),
        ...(datasum === undefined ? {} : { datasum }),
        ...(checksum ? { checksum } : {}),
      }),
    );
    position += paddedDataBytes;
  }
  options.signal?.throwIfAborted();
  return Object.freeze(
    new Dataset({
      source,
      signal: options.signal,
      lifetime,
      opening,
      maxElements,
      hdus,
      identity,
      stability,
      work: budget.inspect(),
    }),
  );
}

export type {
  FitsBitpixType,
  FitsDataset,
  FitsHduType,
  FitsOpenOptionsType,
  FitsReadOptionsType,
  FitsReadType,
  FitsValuesType,
  FitsVerificationType,
} from "./types.ts";
