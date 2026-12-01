// Assembles the recorded segments into one landscape 1280x720 H.264 mp4.
//
//   node assemble.mjs                                   silent cut -> out/basil-brass-demo.mp4
//   node assemble.mjs --inbox inbox.mp4                 replace the 30s slate with your capture
//   node assemble.mjs --inbox inbox.mp4 --audio vo.m4a  ...and lay your voiceover under it
//
// Every input is scaled to FIT 1280x720 and padded (never stretched, never rotated), so a
// portrait phone capture of your inbox becomes a pillarboxed landscape shot, not a rotation.
// Writes out/timeline.json (segment start/end) used for docs/NARRATION.md timestamps.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const FFMPEG = require("ffmpeg-static");
const FFPROBE = require("@ffprobe-installer/ffprobe").path;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "out");

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
};
const inbox = arg("--inbox");
const audio = arg("--audio");
const outFile = arg("--out") ?? path.join(OUT, audio ? "basil-brass-demo-voiced.mp4" : inbox ? "basil-brass-demo-with-inbox.mp4" : "basil-brass-demo.mp4");

const W = 1280;
const H = 720;
const FPS = 30;
const FIT = `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0xFAF8F4,setsar=1,fps=${FPS},format=yuv420p`;

function probeDuration(file) {
  const r = spawnSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" });
  return Number(r.stdout.trim());
}

const manifest = JSON.parse(readFileSync(path.join(OUT, "manifest.json"), "utf8"));
const order = manifest.order ?? Object.keys(manifest.segments).sort();
const inputs = [];
const filters = [];
const timeline = [];
let t = 0;

order.forEach((id) => {
  const seg = manifest.segments[id];
  if (!seg) throw new Error(`segment ${id} has not been recorded`);
  const file = path.join(OUT, seg.file);
  const full = probeDuration(file);
  const start = seg.trimStart ?? 0;
  let dur = Math.max(0.5, full - start - 0.15);
  const k = timeline.length; // one input file per segment, in order
  if (id === "08-inbox-slot" && inbox) {
    if (!existsSync(inbox)) throw new Error(`inbox clip not found: ${inbox}`);
    // Keep the slot's length so every later timestamp in NARRATION.md still holds.
    inputs.push("-i", inbox);
    filters.push(`[${k}:v]${FIT},trim=0:${dur.toFixed(3)},tpad=stop_mode=clone:stop_duration=${dur.toFixed(3)},trim=0:${dur.toFixed(3)},setpts=PTS-STARTPTS[v${k}]`);
  } else {
    inputs.push("-ss", start.toFixed(3), "-t", dur.toFixed(3), "-i", file);
    filters.push(`[${k}:v]${FIT},setpts=PTS-STARTPTS[v${k}]`);
  }
  timeline.push({ id, start: Number(t.toFixed(2)), end: Number((t + dur).toFixed(2)), duration: Number(dur.toFixed(2)) });
  t += dur;
});

const n = timeline.length;
const concat = `${timeline.map((_, i) => `[v${i}]`).join("")}concat=n=${n}:v=1:a=0[vout]`;
const args = ["-y", "-v", "error", ...inputs];
let maps = ["-map", "[vout]"];
if (audio) {
  if (!existsSync(audio)) throw new Error(`audio not found: ${audio}`);
  args.push("-i", audio);
  const a = n; // the audio is the input after the n video inputs
  // If the voiceover runs longer than the picture, hold the last frame rather than cut speech.
  const audioLen = probeDuration(audio);
  const extra = Math.max(0, audioLen - t + 0.5);
  filters.push(`${concat.replace("[vout]", "[vcat]")}`, `[vcat]tpad=stop_mode=clone:stop_duration=${extra.toFixed(2)}[vout]`);
  maps = ["-map", "[vout]", "-map", `${a}:a`, "-c:a", "aac", "-b:a", "160k", "-shortest"];
} else {
  filters.push(concat);
}
args.push("-filter_complex", filters.join(";"), ...maps, "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-r", String(FPS), outFile);

console.log(`assembling ${n} segments (${t.toFixed(1)}s)${inbox ? " + inbox clip" : ""}${audio ? " + audio" : ""} …`);
const r = spawnSync(FFMPEG, args, { stdio: "inherit" });
if (r.status !== 0) process.exit(r.status ?? 1);

writeFileSync(path.join(OUT, "timeline.json"), JSON.stringify({ total: Number(t.toFixed(2)), segments: timeline }, null, 2));
const probe = spawnSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,display_aspect_ratio:stream_side_data=rotation:format=duration", "-of", "default=nw=1", outFile], { encoding: "utf8" });
console.log(`\n${outFile}\n${probe.stdout.trim()}`);
