/**
 * Zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte Mode, Error Correction Level M).
 * Supports Versions 1–8 (up to 152 UTF-8 bytes — plenty for any LAN HTTP/HTTPS URL).
 */

interface VersionSpec {
  version: number;
  size: number;
  dataCodewords: number;
  eccPerBlock: number;
  blocks: number;
  alignCenters: number[];
}

// ISO/IEC 18004 Level M specs for Versions 1..8
const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, size: 21, dataCodewords: 16, eccPerBlock: 10, blocks: 1, alignCenters: [] },
  { version: 2, size: 25, dataCodewords: 28, eccPerBlock: 16, blocks: 1, alignCenters: [6, 18] },
  { version: 3, size: 29, dataCodewords: 44, eccPerBlock: 26, blocks: 1, alignCenters: [6, 22] },
  { version: 4, size: 33, dataCodewords: 64, eccPerBlock: 18, blocks: 2, alignCenters: [6, 26] },
  { version: 5, size: 37, dataCodewords: 86, eccPerBlock: 24, blocks: 2, alignCenters: [6, 30] },
  { version: 6, size: 41, dataCodewords: 108, eccPerBlock: 16, blocks: 4, alignCenters: [6, 34] },
  { version: 7, size: 45, dataCodewords: 124, eccPerBlock: 18, blocks: 4, alignCenters: [6, 22, 38] },
  { version: 8, size: 49, dataCodewords: 154, eccPerBlock: 22, blocks: 4, alignCenters: [6, 24, 42] },
];

// GF(256) with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, eccLen: number): Uint8Array {
  const gen = rsGeneratorPoly(eccLen);
  const rem = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < eccLen - 1; j++) {
      rem[j] = rem[j + 1];
    }
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

// BCH(15,5) format bits for Level M (00) + mask 0..7, XORed with 0x5412
const FORMAT_BITS_M: readonly number[] = [
  0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0,
];

// Version information bits for Version 7 and 8 (18-bit BCH)
const VERSION_INFO_BITS: Record<number, number> = {
  7: 0x07c94,
  8: 0x085bc,
};

function encodeMatrix(text: string): { size: number; modules: Uint8Array } {
  const bytes = new TextEncoder().encode(text);
  // Byte mode: 4-bit mode (0100) + 8-bit length + payload + up to 4-bit terminator
  const neededDataCodewords = Math.ceil((4 + 8 + bytes.length * 8) / 8);
  const spec = VERSION_SPECS.find((s) => s.dataCodewords >= neededDataCodewords);
  if (!spec) {
    throw new Error("URL 过长，超出内置二维码最大容量");
  }

  // Build bit buffer
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);

  const totalDataBits = spec.dataCodewords * 8;
  const term = Math.min(4, totalDataBits - bits.length);
  pushBits(0, term);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataWords = new Uint8Array(spec.dataCodewords);
  for (let i = 0; i < bits.length / 8; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i * 8 + j];
    dataWords[i] = v;
  }
  const padBytes = [0xec, 0x11];
  for (let i = bits.length / 8, p = 0; i < spec.dataCodewords; i++, p = (p + 1) & 1) {
    dataWords[i] = padBytes[p];
  }

  // Split into blocks and interleave data + ECC codewords
  const shortBlockLen = Math.floor(spec.dataCodewords / spec.blocks);
  const numLongBlocks = spec.dataCodewords % spec.blocks;
  const numShortBlocks = spec.blocks - numLongBlocks;
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let b = 0; b < spec.blocks; b++) {
    const len = shortBlockLen + (b >= numShortBlocks ? 1 : 0);
    const slice = dataWords.slice(offset, offset + len);
    offset += len;
    dataBlocks.push(slice);
    eccBlocks.push(rsComputeEcc(slice, spec.eccPerBlock));
  }

  const finalWords: number[] = [];
  const maxDataLen = shortBlockLen + (numLongBlocks > 0 ? 1 : 0);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) finalWords.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (const blk of eccBlocks) {
      finalWords.push(blk[i]);
    }
  }

  const size = spec.size;
  const base = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);

  const setFunc = (x: number, y: number, dark: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    base[y * size + x] = dark ? 1 : 0;
    isFunc[y * size + x] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const dark = dist !== 2 && dist !== 4;
        setFunc(cx + dx, cy + dy, dark);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Timing patterns
  for (let i = 0; i < size; i++) {
    if (!isFunc[6 * size + i]) setFunc(i, 6, i % 2 === 0);
    if (!isFunc[i * size + 6]) setFunc(6, i, i % 2 === 0);
  }

  // Alignment patterns
  const centers = spec.alignCenters;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const cx = centers[i];
      const cy = centers[j];
      const overlapsFinder =
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0);
      if (overlapsFinder) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(cx + dx, cy + dy, dist !== 1);
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  setFunc(8, size - 8, true); // Dark module

  // Version info blocks for version >= 7
  if (spec.version >= 7) {
    const vbits = VERSION_INFO_BITS[spec.version];
    for (let i = 0; i < 18; i++) {
      const bit = ((vbits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in upward/downward zigzag
  let bitIdx = 0;
  const totalStreamBits = finalWords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0;
      const y = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (isFunc[y * size + x]) continue;
        let bit = 0;
        if (bitIdx < totalStreamBits) {
          bit = (finalWords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        base[y * size + x] = bit;
      }
    }
  }

  // Evaluate all 8 masks and pick lowest penalty
  let bestModules = base;
  let bestPenalty = Infinity;

  for (let mask = 0; mask < 8; mask++) {
    const cand = new Uint8Array(base);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (isFunc[y * size + x]) continue;
        if (maskCondition(mask, x, y)) {
          cand[y * size + x] ^= 1;
        }
      }
    }
    writeFormatBits(cand, size, FORMAT_BITS_M[mask]);
    const pen = penaltyScore(cand, size);
    if (pen < bestPenalty) {
      bestPenalty = pen;
      bestModules = cand;
    }
  }

  return { size, modules: bestModules };
}

function maskCondition(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (x + y) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (x + y) % 3 === 0;
    case 4:
      return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5:
      return ((x * y) % 2) + ((x * y) % 3) === 0;
    case 6:
      return (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
    default:
      return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
  }
}

function writeFormatBits(m: Uint8Array, size: number, bits: number): void {
  const getBit = (i: number) => (bits >>> i) & 1;
  for (let i = 0; i <= 5; i++) m[i * size + 8] = getBit(i);
  m[7 * size + 8] = getBit(6);
  m[8 * size + 8] = getBit(7);
  m[8 * size + 7] = getBit(8);
  for (let i = 9; i < 15; i++) m[8 * size + (14 - i)] = getBit(i);

  for (let i = 0; i < 8; i++) m[8 * size + (size - 1 - i)] = getBit(i);
  for (let i = 8; i < 15; i++) m[(size - 15 + i) * size + 8] = getBit(i);
  m[(size - 8) * size + 8] = 1;
}

function penaltyScore(m: Uint8Array, size: number): number {
  let score = 0;
  // Adjacent runs
  for (let y = 0; y < size; y++) {
    let runColor = m[y * size];
    let runLen = 1;
    for (let x = 1; x < size; x++) {
      const c = m[y * size + x];
      if (c === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let x = 0; x < size; x++) {
    let runColor = m[x];
    let runLen = 1;
    for (let y = 1; y < size; y++) {
      const c = m[y * size + x];
      if (c === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  // 2x2 blocks
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const c = m[y * size + x];
      if (
        c === m[y * size + x + 1] &&
        c === m[(y + 1) * size + x] &&
        c === m[(y + 1) * size + x + 1]
      ) {
        score += 3;
      }
    }
  }
  // Balance
  let dark = 0;
  for (let i = 0; i < m.length; i++) dark += m[i];
  const ratio = Math.abs((dark * 100) / m.length - 50);
  score += Math.floor(ratio / 5) * 10;
  return score;
}

/**
 * Render an inline SVG QR code element with a 4-module quiet zone.
 */
export function createQrSvgElement(text: string, displayPx = 176): SVGSVGElement {
  const { size, modules } = encodeMatrix(text);
  const quiet = 3;
  const total = size + quiet * 2;
  const ns = "http://www.w3.org/2000/svg";

  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${total} ${total}`);
  svg.setAttribute("width", String(displayPx));
  svg.setAttribute("height", String(displayPx));
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `QR code for ${text}`);

  const bg = document.createElementNS(ns, "rect");
  bg.setAttribute("width", String(total));
  bg.setAttribute("height", String(total));
  bg.setAttribute("fill", "#ffffff");
  svg.appendChild(bg);

  // Merge all dark cells into one compact SVG path
  let d = "";
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (modules[y * size + x]) {
        d += `M${x + quiet},${y + quiet}h1v1h-1z`;
      }
    }
  }

  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#0d1117");
  svg.appendChild(path);

  return svg;
}
