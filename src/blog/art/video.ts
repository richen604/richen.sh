import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import sharp from "sharp";
import { validatePreset } from "../artifact.ts";
import { convert, type PaletteLock } from "./converter.ts";
import { createVideoRenderer } from "./video-renderer.ts";

export const VIDEO_HELP = `Usage: tsx scripts/generate-art-video.ts <source-video> <output.mp4> [options]
  --fps <number>       Output frame rate, 1–120 (default 60; duplicates, not optical flow)
  --duration <seconds> Clip length, >0 and at most 60 (default 5)
  --start <seconds>    Clip start, >=0 (default 0)
  --preset <file>      Image converter preset (default default-preset.json)
  --help              Show this help
Writes H.264 MP4 (no audio), same-stem JPEG poster and JSON manifest.
Requires ffmpeg and ffprobe; override paths with FFMPEG and FFPROBE.
Uses exact ArtGrid dot outlines at 6 pixels/cell (default 1800×900).
Frames use the picture converter with colour clustering and shadow recovery
locked to the midpoint frame. Unchanged pixels retain identical glyphs and colours.
Only dot glyphs are supported.`;

export function parseVideoArgs(args: string[]) {
  const positional: string[] = [];
  const options: Record<string, string> = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    if (!["--fps", "--duration", "--start", "--preset"].includes(arg) || options[arg] !== undefined || !args[index + 1] || args[index + 1].startsWith("--")) throw new Error(`Invalid or repeated option ${arg}; see --help`);
    options[arg] = args[++index];
  }
  if (positional.length !== 2) throw new Error("Expected source video and output.mp4; see --help");
  const fps = Number(options["--fps"] ?? 60), duration = Number(options["--duration"] ?? 5), start = Number(options["--start"] ?? 0);
  if (!Number.isFinite(fps) || fps < 1 || fps > 120) throw new Error("FPS must be between 1 and 120");
  if (!Number.isFinite(duration) || duration <= 0 || duration > 60) throw new Error("Duration must be >0 and at most 60 seconds");
  if (!Number.isFinite(start) || start < 0) throw new Error("Start must be >=0 seconds");
  const source = resolve(positional[0]), output = resolve(positional[1]);
  if (extname(output).toLowerCase() !== ".mp4") throw new Error("Output must have an .mp4 extension");
  const preset = resolve(options["--preset"] ?? fileURLToPath(new URL("./default-preset.json", import.meta.url)));
  return { source, output, preset, fps, duration, start };
}

function command(binary: string, args: string[], input = false) {
  const child = spawn(binary, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.on("data", (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-1_000_000); });
  child.stderr!.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-16_000); });
  // Attach rejection handling immediately, including while frames are generated.
  const done = new Promise<string>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(stdout) : reject(new Error(`${binary} failed (${code}): ${stderr}`)));
  });
  void done.catch(() => { /* Caller awaits done; prevent early unhandled rejections. */ });
  return { child, done };
}

async function checkTarget(path: string, inputs: Stats[]) {
  const target = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!target) return false;
  if (!target.isFile()) throw new Error(`Cannot overwrite ${path}: expected a regular file`);
  if (inputs.some(input => input.dev === target.dev && input.ino === target.ino)) {
    throw new Error("Output must not overwrite source or preset");
  }
  return true;
}

// Own the staging directory from here on. Keep backups if recovery itself fails.
export async function publishVideo(staging: string, targets: [string, string, string], inputs: Stats[]) {
  const files = ["video.mp4", "poster.jpg", "manifest.json"];
  const backups: (string | undefined)[] = [];
  let published = 0;
  let cleanup = true;
  try {
    for (const target of targets) {
      const backup = join(staging, `previous-${backups.length}`);
      if (await checkTarget(target, inputs)) {
        await link(target, backup);
        backups.push(backup);
      } else {
        backups.push(undefined);
      }
    }
    for (; published < targets.length; published++) {
      await rename(join(staging, files[published]), targets[published]);
    }
  } catch (error) {
    const failures = [];
    while (published > 0) {
      const index = --published;
      const backup = backups[index];
      try {
        if (backup) await rename(backup, targets[index]);
        else await rm(targets[index], { force: true });
      } catch (failure) { failures.push(failure); }
    }
    if (failures.length) {
      cleanup = false;
      throw new AggregateError(failures, `Could not restore all outputs; recovery files kept in ${staging}`, { cause: error });
    }
    throw error;
  } finally {
    if (cleanup) await rm(staging, { recursive: true, force: true });
  }
}

export async function generateVideo(options: ReturnType<typeof parseVideoArgs>) {
  const { source, output, preset: presetPath, fps, duration, start } = options;
  const poster = output.slice(0, -4) + ".jpg", manifest = output.slice(0, -4) + ".json";
  await mkdir(dirname(output), { recursive: true });
  const protectedStats = await Promise.all([stat(source), stat(presetPath)]);
  const targets: [string, string, string] = [output, poster, manifest];
  for (const target of targets) await checkTarget(target, protectedStats);
  const preset: unknown = JSON.parse(await readFile(presetPath, "utf8"));
  validatePreset(preset);
  if (Array.from(preset.glyphs).some(glyph => !" ·•●".includes(glyph))) throw new Error("Video supports only the default dot glyphs");
  if (preset.width * preset.height > 160_000) throw new Error("Video grid is limited to 160000 cells");
  const ffmpeg = process.env.FFMPEG ?? "ffmpeg";
  const ffprobe = process.env.FFPROBE ?? (process.env.FFMPEG ? join(dirname(ffmpeg), "ffprobe") : "ffprobe");
  const probe = JSON.parse(await command(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_type,width,height:format=duration", "-of", "json", source]).done) as { streams: { width: number; height: number }[]; format: { duration?: string } };
  if (!probe.streams?.length) throw new Error("Source has no video stream");
  const sourceDuration = Number(probe.format.duration);
  if (!Number.isFinite(sourceDuration) || start >= sourceDuration) throw new Error("Source must have a finite duration greater than --start");
  const frameLimit = Math.max(1, Math.floor(duration * fps + 1e-6));
  const temporary = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "art-video-"));
  let staging: string | undefined;
  let encoder: ReturnType<typeof command> | undefined;
  try {
    staging = await mkdtemp(join(dirname(output), ".art-video-"));
    // Downsample during decoding: temporary disk and memory scale with the grid,
    // not with the source resolution. Only one frame is converted at a time.
    await command(ffmpeg, ["-v", "error", "-nostdin", "-ss", String(start), "-i", source, "-map", "0:v:0", "-an", "-vf", `fps=${fps},scale=${preset.width}:${preset.height}:force_original_aspect_ratio=decrease`, "-frames:v", String(frameLimit), join(temporary, "%06d.png")]).done;
    // Container duration may include audio beyond the last video frame.
    const frameCount = (await readdir(temporary)).length;
    if (!frameCount) throw new Error("No video frames decoded for the requested start and frame rate");
    const midpoint = Math.floor(frameCount / 2) + 1;
    const framePath = (index: number) => join(temporary, `${String(index).padStart(6, "0")}.png`);
    const paletteLock: PaletteLock = {};
    const reference = await convert(await readFile(framePath(midpoint)), preset, paletteLock);
    const renderer = await createVideoRenderer(reference);
    encoder = command(ffmpeg, ["-v", "error", "-nostdin", "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", `${renderer.width}x${renderer.height}`, "-framerate", String(fps), "-i", "pipe:0", "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", join(staging, "video.mp4")], true);
    encoder.child.stdin!.on("error", () => { /* Report encoder stderr via done. */ });
    for (let index = 1; index <= frameCount; index++) {
      const artifact = index === midpoint ? reference : await convert(await readFile(framePath(index)), preset, paletteLock);
      const pixels = renderer.render(artifact);
      if (index === midpoint) await sharp(pixels, { raw: { width: renderer.width, height: renderer.height, channels: 3 } }).jpeg({ quality: 95, chromaSubsampling: "4:4:4" }).toFile(join(staging, "poster.jpg"));
      if (!encoder.child.stdin!.write(pixels)) await Promise.race([once(encoder.child.stdin!, "drain"), encoder.done.then(() => { throw new Error("Encoder ended before all frames were written"); })]);
    }
    encoder.child.stdin!.end();
    await encoder.done;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(source)) hash.update(chunk as Buffer);
    const metadata = {
      version: 1, video: basename(output), poster: basename(poster),
      source: { file: basename(source), sha256: hash.digest("hex"), width: probe.streams[0].width, height: probe.streams[0].height, duration: sourceDuration },
      fps, frames: frameCount, duration: frameCount / fps, start,
      width: renderer.width, height: renderer.height, columns: preset.width, rows: preset.height,
      cellSize: 6, font: "docs/fonts/art-grid.woff2", palette: reference.palette, background: reference.background,
      paletteStrategy: "midpoint-frame locked colour clustering and shadow recovery", paletteFrame: midpoint - 1,
      converter: reference.converter, preset,
      encoding: { codec: "h264", pixelFormat: "yuv420p", crf: 18, faststart: true, audio: false },
    };
    await writeFile(join(staging, "manifest.json"), `${JSON.stringify(metadata, null, 2)}\n`);
    const ready = staging;
    staging = undefined;
    await publishVideo(ready, targets, protectedStats);
    return metadata;
  } finally {
    if (encoder && encoder.child.exitCode === null) { encoder.child.kill("SIGKILL"); await encoder.done.catch(() => { /* Preserve original conversion error. */ }); }
    await rm(temporary, { recursive: true, force: true });
    if (staging) await rm(staging, { recursive: true, force: true });
  }
}

export async function runVideoCLI(args = process.argv.slice(2)) {
  if (args.includes("--help")) { console.log(VIDEO_HELP); return; }
  const options = parseVideoArgs(args);
  const metadata = await generateVideo(options);
  console.log(`Generated ${options.output}: ${metadata.frames} frames, ${metadata.fps} fps, ${metadata.width}×${metadata.height}`);
}
