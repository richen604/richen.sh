import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { promisify } from "node:util";
import sharp from "sharp";
import { convert } from "./converter.ts";
import { createVideoRenderer } from "./video-renderer.ts";
import { generateVideo, parseVideoArgs, publishVideo } from "./video.ts";
import defaultPreset from "./default-preset.json";

await test("video CLI defaults and explicit options", () => {
  const defaults = parseVideoArgs(["source.mp4", "output.mp4"]);
  assert.equal(defaults.fps, 60);
  assert.equal(defaults.duration, 5);
  assert.equal(defaults.start, 0);
  assert.ok(defaults.preset.endsWith("default-preset.json"));
  const explicit = parseVideoArgs(["--fps", "59.94", "source.mp4", "output.mp4", "--duration", "4.5", "--start", "1", "--preset", "custom.json"]);
  assert.equal(explicit.fps, 59.94);
  assert.equal(explicit.duration, 4.5);
  assert.equal(explicit.start, 1);
  assert.ok(explicit.preset.endsWith("custom.json"));
});

await test("video CLI rejects invalid and repeated options", () => {
  for (const args of [[], ["in.mp4"], ["in.mp4", "out.gif"],
    ["in.mp4", "out.mp4", "--fps", "0"], ["in.mp4", "out.mp4", "--fps", "Infinity"],
    ["in.mp4", "out.mp4", "--duration", "NaN"], ["in.mp4", "out.mp4", "--duration", "61"],
    ["in.mp4", "out.mp4", "--start", "-1"], ["in.mp4", "out.mp4", "--unknown"],
    ["in.mp4", "out.mp4", "--fps"], ["in.mp4", "out.mp4", "--fps", "30", "--fps", "60"]]) {
    assert.throws(() => parseVideoArgs(args));
  }
});

await test("ArtGrid raster tiles preserve dot hierarchy, background and geometry", async () => {
  const source = await sharp({ create: { width: 4, height: 1, channels: 3, background: "white" } }).png().toBuffer();
  const artifact = await convert(source, { ...defaultPreset, width: 4, height: 1, palette: ["#ffffff"] });
  artifact.rows = [" ·•●"];
  artifact.colors = [0, 0, 0, 0];
  const renderer = await createVideoRenderer(artifact, 16);
  assert.equal(renderer.width, 64);
  assert.equal(renderer.height, 16);
  const pixels = renderer.render(artifact);
  const totals = [0, 0, 0, 0];
  for (let y = 0; y < 16; y++) for (let x = 0; x < 64; x++) totals[Math.floor(x / 16)] += pixels[(y * 64 + x) * 3] - 16;
  assert.equal(totals[0], 0);
  assert.ok(totals[1] > 0 && totals[1] < totals[2] && totals[2] < totals[3]);
  assert.equal(pixels.length, 64 * 16 * 3);
  assert.throws(() => renderer.render({ ...artifact, width: 5 }), /differs/);
  await assert.rejects(createVideoRenderer(artifact, 3), /Cell size/);
});

await test("locked video colours do not change when only distant pixels change", async () => {
  const width = 48, height = 24;
  const first = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    first[i * 3] = (i * 17) % 256;
    first[i * 3 + 1] = (i * 29) % 256;
    first[i * 3 + 2] = (i * 43) % 256;
  }
  const second = Buffer.from(first);
  // Only change the lower half. The upper half must retain exactly the same ink.
  second.fill(90, width * height * 3 / 2);
  const encode = (data: Buffer) => sharp(data, { raw: { width, height, channels: 3 } }).png().toBuffer();
  const preset = { ...defaultPreset, width, height };
  const lock = {};
  const a = await convert(await encode(first), preset, lock);
  const b = await convert(await encode(second), preset, lock);
  assert.deepEqual(a.palette, b.palette);
  assert.deepEqual(a.colors.slice(0, width * height / 2), b.colors.slice(0, width * height / 2));
  assert.deepEqual(a.rows.slice(0, height / 2), b.rows.slice(0, height / 2));
  // Locking must not change the reference frame's existing picture treatment.
  assert.deepEqual(a, await convert(await encode(first), preset));
  await assert.rejects(convert(await encode(first), { ...preset, ditherStrength: 0.5 }, lock), /same preset/);
});

await test("outputs cannot overwrite the input, preset or symlink aliases", async () => {
  const temporary = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "art-video-test-"));
  try {
    const source = join(temporary, "source.mp4"), preset = join(temporary, "preset.json");
    await writeFile(source, "source bytes");
    await writeFile(preset, JSON.stringify(defaultPreset));
    await assert.rejects(generateVideo(parseVideoArgs([source, source, "--preset", preset])), /overwrite/);
    const alias = join(temporary, "alias.mp4");
    await symlink(source, alias);
    await assert.rejects(generateVideo(parseVideoArgs([source, alias, "--preset", preset])), /overwrite/);
    // The poster/manifest sidecars must also be protected, not just the MP4.
    const sidecarSource = join(temporary, "result.jpg");
    await writeFile(sidecarSource, "source bytes");
    await assert.rejects(generateVideo(parseVideoArgs([sidecarSource, join(temporary, "result.mp4"), "--preset", preset])), /overwrite/);
    assert.equal(await readFile(source, "utf8"), "source bytes");
    assert.equal(await readFile(sidecarSource, "utf8"), "source bytes");
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

await test("an invalid sidecar destination leaves existing outputs intact", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "art-video-test-"));
  try {
    const source = join(temporary, "source.mp4"), output = join(temporary, "demo.mp4");
    await writeFile(source, "unused: validation runs before decoding");
    await writeFile(output, "previous video");
    await mkdir(join(temporary, "demo.jpg"));
    const options = parseVideoArgs([source, output]);
    await assert.rejects(generateVideo(options), /regular file/);
    assert.equal(await readFile(output, "utf8"), "previous video");
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

await test("a late publish failure restores existing files and removes new ones", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "art-video-test-"));
  try {
    const staging = await mkdtemp(join(temporary, ".art-video-"));
    const output = join(temporary, "demo.mp4"), poster = join(temporary, "demo.jpg"), manifest = join(temporary, "demo.json");
    await writeFile(output, "previous video");
    await writeFile(manifest, "previous metadata");
    await writeFile(join(staging, "video.mp4"), "new video");
    await writeFile(join(staging, "poster.jpg"), "new poster");
    // Missing staged manifest forces the final rename to fail.
    await assert.rejects(publishVideo(staging, [output, poster, manifest], []), /ENOENT.*manifest.json/);
    assert.equal(await readFile(output, "utf8"), "previous video");
    assert.equal(await readFile(manifest, "utf8"), "previous metadata");
    assert.deepEqual((await readdir(temporary)).sort(), ["demo.json", "demo.mp4"]);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

const ffmpeg = process.env.FFMPEG ?? "ffmpeg";

await test("a longer audio track does not add missing frames to the video", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "art-video-test-"));
  try {
    const source = join(temporary, "source.mp4"), output = join(temporary, "output.mp4");
    await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x32:rate=10:duration=0.5",
      "-f", "lavfi", "-i", "anullsrc=d=1", "-c:v", "libx264", "-c:a", "aac", source]);
    const metadata = await generateVideo(parseVideoArgs([source, output, "--fps", "10"]));
    assert.equal(metadata.frames, 5);
    assert.equal(metadata.duration, 0.5);
    assert.equal(metadata.paletteFrame, 2);
    assert.ok(metadata.converter.includes(`sharp-${sharp.versions.sharp}/`));
    await assert.rejects(generateVideo(parseVideoArgs([source, output, "--start", "0.8"])), /no video frames/i);
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

await test("FFmpeg end-to-end: playable H.264, poster, manifest and cleanup", async () => {
  const temporary = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "art-video-test-"));
  try {
    const source = join(temporary, "source.mp4"), output = join(temporary, "output.mp4"), preset = join(temporary, "preset.json");
    await promisify(execFile)(ffmpeg, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x32:rate=12", "-t", "0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
    await writeFile(preset, JSON.stringify({ ...defaultPreset, width: 16, height: 8 }));
    const metadata = await generateVideo(parseVideoArgs([source, output, "--preset", preset, "--fps", "24", "--duration", "0.5"]));
    assert.equal(metadata.frames, 12);
    assert.equal(metadata.width, 96);
    assert.equal(metadata.height, 48);
    const poster = await sharp(join(temporary, "output.jpg")).metadata();
    assert.equal(poster.width, 96);
    assert.equal(poster.height, 48);
    const saved = JSON.parse(await readFile(join(temporary, "output.json"), "utf8")) as { frames: number; palette: string[] };
    assert.equal(saved.frames, 12);
    assert.equal(saved.palette.length, 32);
    await promisify(execFile)(ffmpeg, ["-v", "error", "-i", output, "-f", "null", "-"]);
    assert.ok(!(await readdir(temporary)).some(name => name.startsWith(".art-video-")));
  } finally { await rm(temporary, { recursive: true, force: true }); }
});
