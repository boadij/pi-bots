// Checkout-only contact-sheet preview for the real avatar renderer.
// Usage: node scripts/preview-avatars.ts <output.jpg> [size] [environment|all] [seed]
//   size: 32 | 48 | 64 | 128 | 512 (default 128)
//   environment: windows | macos | linux | docker | default | all (default all)
//   seed: optional single seed (default: the nine synthetic matrix seeds)
// Default columns are windows, macos, linux, docker; rows are seeds in matrix order.
// The legacy default environment is selectable as a single column.
// Tiles are box-averaged downsamples with a circle mask on a white sheet.
// No uploads or profile writes. This script is not shipped in the package.
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { renderAvatar, type AvatarEnvironment } from "../extensions/core/avatar.ts";

const environments: AvatarEnvironment[] = ["windows", "macos", "linux", "docker", "default"];
const syntheticSeeds = [
  "pi_sample_647_bot", "pi_sample_761_bot", "pi_sample_609_bot", "pi_sample_296_bot",
  "example_bot", "pi_sample_504_bot", "pi_sample_46_bot", "pi_sample_258_bot", "pi_sample_126_bot",
];
const sizes = [32, 48, 64, 128, 512];

const [output, sizeArg, envArg, seedArg] = process.argv.slice(2);
const tile = sizeArg === undefined ? 128 : Number(sizeArg);
const validEnv = envArg === undefined || envArg === "all" || environments.includes(envArg as AvatarEnvironment);
const validSeed = seedArg === undefined || (seedArg.length > 0 && !/[\\/\s]/.test(seedArg));
if (!output || process.argv.length > 6 || !sizes.includes(tile) || !validEnv || !validSeed) {
  console.error("Usage: node scripts/preview-avatars.ts <output.jpg> [32|48|64|128|512] [windows|macos|linux|docker|default|all] [seed]");
  process.exit(1);
}

const columns = envArg === undefined || envArg === "all" ? environments.slice(0, 4) : [envArg as AvatarEnvironment];
const rows = seedArg === undefined ? syntheticSeeds : [seedArg];
const gutter = Math.max(2, Math.round(tile / 16));
const width = columns.length * tile + (columns.length + 1) * gutter;
const height = rows.length * tile + (rows.length + 1) * gutter;
const raw = Buffer.alloc(width * height * 4, 255);
const jpeg = createRequire(import.meta.url)("jpeg-js") as typeof import("jpeg-js");

for (let row = 0; row < rows.length; row++) {
  for (let column = 0; column < columns.length; column++) {
    const decoded = jpeg.decode(renderAvatar(rows[row], columns[column]), { useTArray: true });
    const tileX = gutter + column * (tile + gutter);
    const tileY = gutter + row * (tile + gutter);
    for (let y = 0; y < tile; y++) {
      const sy0 = Math.floor(y * decoded.height / tile);
      const sy1 = Math.max(sy0 + 1, Math.round((y + 1) * decoded.height / tile));
      for (let x = 0; x < tile; x++) {
        // Circle mask applies to the preview tile only, never the uploaded JPEG.
        if ((x + .5 - tile / 2) ** 2 + (y + .5 - tile / 2) ** 2 > (tile / 2) ** 2) continue;
        const sx0 = Math.floor(x * decoded.width / tile);
        const sx1 = Math.max(sx0 + 1, Math.round((x + 1) * decoded.width / tile));
        const sum = [0, 0, 0];
        let count = 0;
        for (let sy = sy0; sy < sy1; sy++) for (let sx = sx0; sx < sx1; sx++) {
          const i = (sy * decoded.width + sx) * 4;
          sum[0] += decoded.data[i]; sum[1] += decoded.data[i + 1]; sum[2] += decoded.data[i + 2];
          count++;
        }
        const at = ((tileY + y) * width + tileX + x) * 4;
        raw[at] = Math.round(sum[0] / count);
        raw[at + 1] = Math.round(sum[1] / count);
        raw[at + 2] = Math.round(sum[2] / count);
      }
    }
  }
}

writeFileSync(output, jpeg.encode({ data: raw, width, height }, 95).data);
console.error(`Wrote ${output}: ${columns.length} columns x ${rows.length} rows, ${tile}px tiles`);
