// CSP-safe, zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte Mode, Versions 1–6)
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j += 1) {
      rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return Array.from(rem);
}

// ISO/IEC 18004 Table 9 specs (Versions 1–6, EC-M and V6-L fallback for longer URLs)
const VERSION_SPECS = [
  { version: 1, size: 21, ecBits: 0, blocks: 1, dataPerBlock: 16, ecPerBlock: 10, align: [] },
  { version: 2, size: 25, ecBits: 0, blocks: 1, dataPerBlock: 28, ecPerBlock: 16, align: [6, 18] },
  { version: 3, size: 29, ecBits: 0, blocks: 1, dataPerBlock: 44, ecPerBlock: 26, align: [6, 22] },
  { version: 4, size: 33, ecBits: 0, blocks: 2, dataPerBlock: 32, ecPerBlock: 18, align: [6, 26] },
  { version: 5, size: 37, ecBits: 0, blocks: 2, dataPerBlock: 43, ecPerBlock: 24, align: [6, 30] },
  { version: 6, size: 41, ecBits: 0, blocks: 4, dataPerBlock: 27, ecPerBlock: 16, align: [6, 34] },
  { version: 6, size: 41, ecBits: 1, blocks: 2, dataPerBlock: 68, ecPerBlock: 18, align: [6, 34] }
];

function bitLength(n) {
  let len = 0;
  while (n > 0) {
    len += 1;
    n >>= 1;
  }
  return len;
}

function encodeFormatInfo(ecBits, mask) {
  const data = (ecBits << 3) | mask;
  let rem = data << 10;
  while (bitLength(rem) >= 11) {
    rem ^= 0x537 << (bitLength(rem) - 11);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function buildCodewords(bytes, spec) {
  const totalData = spec.blocks * spec.dataPerBlock;
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i -= 1) bits.push((val >> i) & 1);
  };

  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, 8); // Versions 1–9 use 8-bit length
  for (const b of bytes) pushBits(b, 8);

  const maxBits = totalData * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) val = (val << 1) | bits[i + j];
    dataBytes.push(val);
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (dataBytes.length < totalData) {
    dataBytes.push(padBytes[padIdx % 2]);
    padIdx += 1;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.blocks; b += 1) {
    const start = b * spec.dataPerBlock;
    const slice = dataBytes.slice(start, start + spec.dataPerBlock);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeEc(slice, spec.ecPerBlock));
  }

  const result = [];
  for (let i = 0; i < spec.dataPerBlock; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) result.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (let b = 0; b < spec.blocks; b += 1) result.push(ecBlocks[b][i]);
  }
  return result;
}

function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  if (bytes.length === 0) throw new Error('QR-Text darf nicht leer sein');

  const spec = VERSION_SPECS.find(s => bytes.length + 2 <= s.blocks * s.dataPerBlock);
  if (!spec) throw new Error('QR-Text zu lang (maximal 134 Bytes)');

  const size = spec.size;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));

  const setModule = (r, c, dark) => {
    modules[r][c] = Boolean(dark);
    reserved[r][c] = true;
  };

  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const isBorder = dr === -1 || dr === 7 || dc === -1 || dc === 7;
        const isOuter = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const isInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setModule(r, c, !isBorder && (isOuter || isInner));
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setModule(6, i, dark);
    setModule(i, 6, dark);
  }

  // Alignment patterns
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (reserved[r][c]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setModule(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Reserve format info + dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      reserved[8][i] = true;
      reserved[i][8] = true;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }
  setModule(size - 8, 8, true);

  // Place codewords (zigzag upward/downward, skipping column 6)
  const codewords = buildCodewords(bytes, spec);
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? (size - 1 - step) : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = col - dx;
        if (reserved[r][c]) continue;
        let dark = false;
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        // Apply mask 0: (r + c) % 2 === 0
        modules[r][c] = ((r + c) % 2 === 0) ? !dark : dark;
      }
    }
    upward = !upward;
  }

  // Write format info for mask 0
  const fmt = encodeFormatInfo(spec.ecBits, 0);
  const coords1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ];
  for (let i = 0; i < 15; i += 1) {
    const [r, c] = coords1[i];
    modules[r][c] = ((fmt >> (14 - i)) & 1) === 1;
  }
  for (let i = 0; i < 7; i += 1) {
    modules[size - 1 - i][8] = ((fmt >> (14 - i)) & 1) === 1;
  }
  for (let i = 0; i < 8; i += 1) {
    modules[8][size - 8 + i] = ((fmt >> (7 - i)) & 1) === 1;
  }

  return { size, version: spec.version, modules };
}

function generateQrSvg(text, { margin = 4, moduleSize = 6, darkColor = '#1d1d1f', lightColor = '#ffffff' } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const dim = (size + margin * 2) * moduleSize;
  const parts = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) {
        parts.push(`M${(c + margin) * moduleSize},${(r + margin) * moduleSize}h${moduleSize}v${moduleSize}h-${moduleSize}z`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="${lightColor}"/><path d="${parts.join('')}" fill="${darkColor}"/></svg>`;
}

function generateQrDataUrl(text, opts) {
  const svg = generateQrSvg(text, opts);
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

module.exports = {
  encodeQrMatrix,
  generateQrSvg,
  generateQrDataUrl,
  encodeFormatInfo
};
