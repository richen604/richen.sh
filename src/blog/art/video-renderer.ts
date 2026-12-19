import sharp from "sharp";
import type { ArtArtifact } from "../artifact.ts";
import { fromHex } from "./color.ts";

// Exact outlines from docs/fonts/art-grid.woff2, extracted with fontTools
// pens.svgPathPen. Keep the 1233-unit advance and 1149-unit baseline used by
// canvas.ts. In particular, the middle dot is a rectangle, NOT a tiny circle.
// DejaVu font license: docs/fonts/DejaVu-LICENSE.txt.
// Font SHA-256: 961e8d3c92781430af01e819dfe1d781336f069e741f68f2387a6a9584ce9bbc.
const outlines: Record<string, string> = {
  "·": "M489 864H741V559H489Z",
  "•": "M319 762Q319 886 405 971.5Q491 1057 616 1057Q740 1057 826.5 971Q913 885 913 762Q913 638 826 551.5Q739 465 614 465Q490 465 404.5 550.5Q319 636 319 762Z",
  "●": "M311 1060Q463 1148 616 1148Q768 1148 921 1060Q1227 884 1227 532Q1227 180 921 4Q768 -84 616 -84Q463 -84 311 4Q6 180 6 532Q6 884 311 1060Z",
};

/** Build once, then reuse tiny RGB glyph tiles for every frame. */
export async function createVideoRenderer(reference: ArtArtifact, cellSize = 6) {
  if (!Number.isInteger(cellSize) || cellSize < 4 || cellSize > 32) throw new Error("Cell size must be an integer from 4 to 32");
  const masks = new Map<string, Buffer>();
  for (const glyph of new Set(Array.from(reference.preset.glyphs))) {
    if (glyph === " ") { masks.set(glyph, Buffer.alloc(cellSize * cellSize)); continue; }
    if (!outlines[glyph]) throw new Error(`Unsupported video glyph ${JSON.stringify(glyph)}; use the default dot glyphs`);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 1233 1233"><path fill="white" transform="translate(0 1149) scale(1 -1)" d="${outlines[glyph]}"/></svg>`;
    const rgba = await sharp(Buffer.from(svg)).resize(cellSize, cellSize).ensureAlpha().raw().toBuffer();
    masks.set(glyph, Buffer.from(Array.from({ length: cellSize * cellSize }, (_, index) => rgba[index * 4 + 3])));
  }
  const background = fromHex(reference.background).map(value => Math.round(value * 255));
  const tiles = new Map<string, Buffer>();
  for (const [glyph, mask] of masks) {
    for (let color = 0; color < reference.palette.length; color++) {
      const foreground = fromHex(reference.palette[color]).map(value => Math.round(value * 255));
      const tile = Buffer.alloc(cellSize * cellSize * 3);
      for (let pixel = 0; pixel < mask.length; pixel++) {
        for (let channel = 0; channel < 3; channel++) {
          tile[pixel * 3 + channel] = Math.round(background[channel] + (foreground[channel] - background[channel]) * mask[pixel] / 255);
        }
      }
      tiles.set(`${glyph}:${color}`, tile);
    }
  }
  const width = reference.width * cellSize, height = reference.height * cellSize;
  return {
    width, height,
    render(artifact: ArtArtifact): Buffer {
      if (artifact.width !== reference.width || artifact.height !== reference.height || artifact.background !== reference.background || JSON.stringify(artifact.palette) !== JSON.stringify(reference.palette)) {
        throw new Error("Frame geometry/background/palette differs from reference");
      }
      const output = Buffer.alloc(width * height * 3);
      for (let y = 0; y < artifact.height; y++) {
        const row = Array.from(artifact.rows[y]);
        for (let x = 0; x < artifact.width; x++) {
          const tile = tiles.get(`${row[x]}:${artifact.colors[y * artifact.width + x]}`);
          if (!tile) throw new Error("Unknown frame glyph or palette index");
          for (let line = 0; line < cellSize; line++) {
            tile.copy(output, ((y * cellSize + line) * width + x * cellSize) * 3, line * cellSize * 3, (line + 1) * cellSize * 3);
          }
        }
      }
      return output;
    },
  };
}
