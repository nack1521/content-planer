import { formatSatangDecimal } from "@/lib/v1/billing/money-tax";
import { MAX_MONEY_SATANG } from "@/lib/v1/dal/constants";

export const PROMPTPAY_PROXY_TYPES = [
  "mobile",
  "national_id",
  "tax_id",
  "ewallet",
] as const;

export type PromptPayProxyType = (typeof PROMPTPAY_PROXY_TYPES)[number];

const PROMPTPAY_AID = "A000000677010111";

function tlv(tag: string, value: string): string {
  if (value.length > 99) {
    throw new RangeError(`EMVCo TLV value for tag ${tag} exceeds 99 bytes`);
  }
  return `${tag}${String(value.length).padStart(2, "0")}${value}`;
}

/**
 * Computes CRC16-CCITT (FALSE): polynomial 0x1021, initial value 0xFFFF,
 * uppercase 4-character hex string per EMVCo / BOT Thai QR Payment Standard.
 */
export function computeCrc16Ccitt(payload: string): string {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i += 1) {
    crc ^= (payload.charCodeAt(i) & 0xff) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/**
 * Normalizes and validates a PromptPay proxy identifier into its EMVCo sub-tag
 * and canonical digit representation.
 */
export function normalizePromptPayProxy(
  proxyType: PromptPayProxyType,
  rawValue: string
): { subTag: "01" | "02" | "03"; emvValue: string; canonicalValue: string } {
  const digits = rawValue.replace(/\D/g, "");

  if (proxyType === "mobile") {
    let emvMobile: string;
    if (/^0\d{9}$/.test(digits)) {
      emvMobile = `0066${digits.slice(1)}`;
    } else if (/^66\d{9}$/.test(digits)) {
      emvMobile = `00${digits}`;
    } else if (/^0066\d{9}$/.test(digits)) {
      emvMobile = digits;
    } else {
      throw new RangeError("PromptPay mobile number must be a valid 10-digit Thai number");
    }
    return {
      subTag: "01",
      emvValue: emvMobile,
      canonicalValue: `0${emvMobile.slice(4)}`,
    };
  }

  if (proxyType === "national_id" || proxyType === "tax_id") {
    if (!/^\d{13}$/.test(digits)) {
      throw new RangeError("PromptPay national/tax ID must be exactly 13 digits");
    }
    return {
      subTag: "02",
      emvValue: digits,
      canonicalValue: digits,
    };
  }

  if (proxyType === "ewallet") {
    if (!/^\d{15}$/.test(digits)) {
      throw new RangeError("PromptPay e-Wallet ID must be exactly 15 digits");
    }
    return {
      subTag: "03",
      emvValue: digits,
      canonicalValue: digits,
    };
  }

  throw new RangeError(`Unsupported PromptPay proxy type: ${String(proxyType)}`);
}

export function maskPromptPayProxy(
  proxyType: PromptPayProxyType,
  canonicalValue: string
): string {
  const digits = canonicalValue.replace(/\D/g, "");
  if (digits.length <= 4) {
    return "****";
  }
  const tail = digits.slice(-4);
  if (proxyType === "mobile" && digits.length === 10) {
    return `${digits.slice(0, 3)}-XXX-${tail}`;
  }
  return `${"*".repeat(digits.length - 4)}${tail}`;
}

export interface PromptPayPayloadInput {
  proxyType: PromptPayProxyType;
  proxyValue: string;
  amountSatang: number;
}

/**
 * Builds a Dynamic Thai PromptPay EMVCo QR payload string per BOT standard.
 */
export function buildPromptPayPayload(input: PromptPayPayloadInput): string {
  if (
    !Number.isInteger(input.amountSatang) ||
    input.amountSatang <= 0 ||
    input.amountSatang > MAX_MONEY_SATANG
  ) {
    throw new RangeError("PromptPay dynamic QR requires a positive satang amount");
  }

  const normalized = normalizePromptPayProxy(input.proxyType, input.proxyValue);
  const amountStr = formatSatangDecimal(input.amountSatang);
  const merchantInfo = tlv("00", PROMPTPAY_AID) + tlv(normalized.subTag, normalized.emvValue);

  const bodyWithoutCrc =
    tlv("00", "01") +
    tlv("01", "12") +
    tlv("29", merchantInfo) +
    tlv("53", "764") +
    tlv("54", amountStr) +
    tlv("58", "TH") +
    "6304";

  return `${bodyWithoutCrc}${computeCrc16Ccitt(bodyWithoutCrc)}`;
}

// =============================================================================
// Minimal ISO/IEC 18004 QR Code Encoder (ECC Level M, Byte Mode, Versions 1..10)
// Pure TypeScript, zero external dependencies, ~2 KiB gzipped.
// =============================================================================

interface QrVersionSpec {
  version: number;
  totalCodewords: number;
  ecPerBlock: number;
  blocks: readonly [count: number, dataCodewords: number][];
  alignments: readonly number[];
}

// Exact ISO/IEC 18004 Table 9 (ECC Level M) and Table E.1 alignment centers.
const QR_M_SPECS: readonly QrVersionSpec[] = [
  { version: 1, totalCodewords: 26, ecPerBlock: 10, blocks: [[1, 16]], alignments: [] },
  { version: 2, totalCodewords: 44, ecPerBlock: 16, blocks: [[1, 28]], alignments: [6, 18] },
  { version: 3, totalCodewords: 70, ecPerBlock: 26, blocks: [[1, 44]], alignments: [6, 22] },
  { version: 4, totalCodewords: 100, ecPerBlock: 18, blocks: [[2, 32]], alignments: [6, 26] },
  { version: 5, totalCodewords: 134, ecPerBlock: 24, blocks: [[2, 43]], alignments: [6, 30] },
  { version: 6, totalCodewords: 172, ecPerBlock: 16, blocks: [[4, 27]], alignments: [6, 34] },
  { version: 7, totalCodewords: 196, ecPerBlock: 18, blocks: [[4, 31]], alignments: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecPerBlock: 22, blocks: [[2, 38], [2, 39]], alignments: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecPerBlock: 22, blocks: [[3, 36], [2, 37]], alignments: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecPerBlock: 26, blocks: [[4, 43], [1, 44]], alignments: [6, 28, 50] },
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) {
    return 0;
  }
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function totalDataCodewords(spec: QrVersionSpec): number {
  let sum = 0;
  for (const [count, dc] of spec.blocks) {
    sum += count * dc;
  }
  return sum;
}

function selectVersionSpec(byteLength: number): QrVersionSpec {
  for (const spec of QR_M_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBits = totalDataCodewords(spec) * 8;
    const neededBits = 4 + countBits + byteLength * 8;
    if (neededBits <= capacityBits) {
      return spec;
    }
  }
  throw new RangeError("QR payload exceeds maximum supported length (213 bytes)");
}

function encodeDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const capacityBytes = totalDataCodewords(spec);
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100) + character count
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const capacityBits = capacityBytes * 8;
  const termLen = Math.min(4, capacityBits - bits.length);
  pushBits(0, termLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const out = new Uint8Array(capacityBytes);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j += 1) {
      b = (b << 1) | bits[i + j];
    }
    out[byteIdx++] = b;
  }

  // Alternating pad codewords 0xEC, 0x11
  let padToggle = 0;
  while (byteIdx < capacityBytes) {
    out[byteIdx++] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }
  return out;
}

function interleaveCodewords(data: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxDataLen = 0;

  for (const [count, dc] of spec.blocks) {
    if (dc > maxDataLen) {
      maxDataLen = dc;
    }
    for (let b = 0; b < count; b += 1) {
      const slice = data.subarray(offset, offset + dc);
      offset += dc;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEcc(slice, spec.ecPerBlock));
    }
  }

  const result = new Uint8Array(spec.totalCodewords);
  let pos = 0;
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        result[pos++] = block[i];
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      result[pos++] = ec[i];
    }
  }
  return result;
}

function computeFormatInfoBits(maskPattern: number): number {
  // ECC level M = 00 (binary)
  const data = (0b00 << 3) | (maskPattern & 0b111);
  let rem = data << 10;
  const poly = 0x537; // x^10 + x^8 + x^5 + x^4 + x^2 + x + 1
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionInfoBits(version: number): number {
  let rem = version << 12;
  const poly = 0x1f25;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function placeFunctionPatterns(spec: QrVersionSpec): {
  size: number;
  modules: Uint8Array;
  isFunction: Uint8Array;
} {
  const size = 4 * spec.version + 17;
  const modules = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    const idx = r * size + c;
    modules[idx] = dark ? 1 : 0;
    isFunction[idx] = 1;
  };

  // Finder patterns + 1-module white separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        const dark = inOuter && (dist === 0 || dist === 1 || dist === 3);
        setFn(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.alignments;
  for (const cr of centers) {
    for (const cc of centers) {
      // Skip overlaps with the 3 finder patterns
      if (
        (cr <= 8 && cc <= 8) ||
        (cr <= 8 && cc >= size - 9) ||
        (cr >= size - 9 && cc <= 8)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info areas + fixed dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    setFn(8, i, false);
    setFn(i, 8, false);
  }
  setFn(size - 8, 8, true); // Dark module

  // Version information for versions >= 7
  if (spec.version >= 7) {
    const vBits = computeVersionInfoBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFn(a, b, dark);
      setFn(b, a, dark);
    }
  }

  return { size, modules, isFunction };
}

function writeFormatInfo(
  modules: Uint8Array,
  size: number,
  maskPattern: number
): void {
  const bits = computeFormatInfoBits(maskPattern);
  const bit = (i: number) => (bits >>> i) & 1;

  // Around top-left finder
  const tlCoords: readonly [number, number][] = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  for (let i = 0; i < 15; i += 1) {
    const [r, c] = tlCoords[i];
    modules[r * size + c] = bit(14 - i);
  }

  // Split across bottom-left and top-right finders
  for (let i = 0; i < 7; i += 1) {
    modules[(size - 1 - i) * size + 8] = bit(14 - i);
  }
  for (let i = 7; i < 15; i += 1) {
    modules[8 * size + (size - 15 + i)] = bit(14 - i);
  }
}

function placeDataBits(
  modules: Uint8Array,
  isFunction: Uint8Array,
  size: number,
  codewords: Uint8Array
): void {
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = right - dc;
        const idx = r * size + c;
        if (isFunction[idx]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          dark = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        modules[idx] = dark;
      }
    }
    upward = !upward;
  }
}

function shouldInvertMask(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function computePenaltyScore(modules: Uint8Array, size: number): number {
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in row or column
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r * size];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const val = modules[r * size + c];
      if (val === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const val = modules[r * size + c];
      if (val === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r * size + c];
      if (
        v === modules[r * size + c + 1] &&
        v === modules[(r + 1) * size + c] &&
        v === modules[(r + 1) * size + c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isPattern = (line: Uint8Array, start: number): boolean => {
    const a =
      line[start] === 1 &&
      line[start + 1] === 0 &&
      line[start + 2] === 1 &&
      line[start + 3] === 1 &&
      line[start + 4] === 1 &&
      line[start + 5] === 0 &&
      line[start + 6] === 1 &&
      line[start + 7] === 0 &&
      line[start + 8] === 0 &&
      line[start + 9] === 0 &&
      line[start + 10] === 0;
    const b =
      line[start] === 0 &&
      line[start + 1] === 0 &&
      line[start + 2] === 0 &&
      line[start + 3] === 0 &&
      line[start + 4] === 1 &&
      line[start + 5] === 0 &&
      line[start + 6] === 1 &&
      line[start + 7] === 1 &&
      line[start + 8] === 1 &&
      line[start + 9] === 0 &&
      line[start + 10] === 1;
    return a || b;
  };
  const colBuf = new Uint8Array(size);
  for (let r = 0; r < size; r += 1) {
    const rowSlice = modules.subarray(r * size, (r + 1) * size);
    for (let c = 0; c <= size - 11; c += 1) {
      if (isPattern(rowSlice, c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) {
      colBuf[r] = modules[r * size + c];
    }
    for (let r = 0; r <= size - 11; r += 1) {
      if (isPattern(colBuf, r)) penalty += 40;
    }
  }

  // Rule 4: dark/light balance
  let darkCount = 0;
  for (let i = 0; i < modules.length; i += 1) {
    darkCount += modules[i];
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export interface QrMatrixResult {
  version: number;
  size: number;
  maskPattern: number;
  eccLevel: "M";
  modules: Uint8Array;
}

/**
 * Encodes a UTF-8 string into an ISO/IEC 18004 QR Code matrix (ECC Level M).
 */
export function encodeQrMatrix(text: string): QrMatrixResult {
  const bytes = new TextEncoder().encode(text);
  const spec = selectVersionSpec(bytes.length);
  const data = encodeDataCodewords(bytes, spec);
  const codewords = interleaveCodewords(data, spec);

  const { size, modules: baseModules, isFunction } = placeFunctionPatterns(spec);
  placeDataBits(baseModules, isFunction, size, codewords);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(baseModules);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        const idx = r * size + c;
        if (!isFunction[idx] && shouldInvertMask(mask, r, c)) {
          candidate[idx] ^= 1;
        }
      }
    }
    writeFormatInfo(candidate, size, mask);
    const penalty = computePenaltyScore(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    maskPattern: bestMask,
    eccLevel: "M",
    modules: bestModules,
  };
}

/**
 * Renders a QR matrix into a compact inline SVG with 4-module quiet zone.
 */
export function renderQrSvg(
  matrix: QrMatrixResult,
  options?: { quietZone?: number }
): string {
  const quiet = options?.quietZone ?? 4;
  const fullSize = matrix.size + quiet * 2;
  const pathParts: string[] = [];

  for (let r = 0; r < matrix.size; r += 1) {
    let c = 0;
    while (c < matrix.size) {
      if (matrix.modules[r * matrix.size + c] === 1) {
        const start = c;
        while (c < matrix.size && matrix.modules[r * matrix.size + c] === 1) {
          c += 1;
        }
        const runLen = c - start;
        pathParts.push(`M${start + quiet},${r + quiet}h${runLen}v1h-${runLen}z`);
      } else {
        c += 1;
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${fullSize} ${fullSize}" role="img" aria-label="PromptPay QR Code" shape-rendering="crispEdges"><rect width="${fullSize}" height="${fullSize}" fill="#FFFFFF"/><path fill="#000000" d="${pathParts.join("")}"/></svg>`;
}

export interface GeneratedPromptPayQr {
  payload: string;
  amountSatang: number;
  amountBaht: string;
  currency: "THB";
  proxyType: PromptPayProxyType;
  maskedProxy: string;
  qrVersion: number;
  qrSize: number;
  eccLevel: "M";
  svg: string;
}

export function generatePromptPayQr(input: PromptPayPayloadInput): GeneratedPromptPayQr {
  const normalized = normalizePromptPayProxy(input.proxyType, input.proxyValue);
  const payload = buildPromptPayPayload(input);
  const matrix = encodeQrMatrix(payload);
  const svg = renderQrSvg(matrix);

  return {
    payload,
    amountSatang: input.amountSatang,
    amountBaht: formatSatangDecimal(input.amountSatang),
    currency: "THB",
    proxyType: input.proxyType,
    maskedProxy: maskPromptPayProxy(input.proxyType, normalized.canonicalValue),
    qrVersion: matrix.version,
    qrSize: matrix.size,
    eccLevel: matrix.eccLevel,
    svg,
  };
}
