// The ~2-minute cut: the best moments of the full recording, waiting removed, each clip timed
// to its voiceover line. Builds two files from out/basil-brass-demo.mp4:
//   out/basil-brass-2min-voiced.mp4   with a Gemini TTS voiceover
//   out/basil-brass-2min-silent.mp4   same picture, no audio (record your own over it)
// and writes docs/NARRATION-2MIN.md with the lines and their timestamps.
//   node --env-file=../.env.local short.mjs [--voice Charon]
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tts } from "./tts.mjs";

const require = createRequire(import.meta.url);
const FFMPEG = require("ffmpeg-static");
const FFPROBE = require("@ffprobe-installer/ffprobe").path;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "out");
const MASTER = path.join(OUT, "basil-brass-demo.mp4");
const voiceArg = process.argv.indexOf("--voice");
const VOICE = voiceArg > 0 ? process.argv[voiceArg + 1] : "Charon";
const inboxArg = process.argv.indexOf("--inbox");
const INBOX = inboxArg > 0 ? path.resolve(process.argv[inboxArg + 1]) : null;

// [segment id, start s, end s (both relative to that segment), speed, voiceover line, opts?]
//   Times are relative to the recorded segment (out/timeline.json gives each segment's place in
//   the master), so re-recording one segment never shifts the clips taken from the others.
//   opts.inbox    picture comes from --inbox <file> (the host's real inbox capture) instead of
//                 the master; it is scaled to fit 1280x720 and padded, never cropped or
//                 stretched, and sped up (at most 2x) only as much as the line needs.
//   opts.caption  a lower-third caption burned into the picture.
const CLIPS = [
  ["01-title", 0.5, 4.0, 1, "This is Basil and Brass: an RSVP agent that turns one guest list into an exact headcount, without anyone chasing a single guest."],
  ["02-tests-and-eval", 1.5, 7.5, 1, "Two hundred and thirty tests pass. But tests only check that the code does what I wrote."],
  ["02-tests-and-eval", 12.0, 27.0, 1, "So I built an eval: sixty-two real replies, Gemini against plain keywords. Gemini scores ninety-six point eight percent; keywords, eighty-eight point seven. And the eval caught one reply in four silently skipping Gemini, which I fixed."],
  ["03-upload-and-live", 1.4, 9.9, 1, "The host drops in one spreadsheet: the guests, the venue's capacity, and the RSVP window."],
  ["03-upload-and-live", 12.0, 29.0, 1, "Every guest is invited at once, and anyone who stays quiet gets at most two reminders. This demo run uses placeholder addresses, so no real mail goes out. The real-mail runs are named on screen, and my own inbox is coming up.", { caption: "Demo run: placeholder addresses, no real mail sent  ·  Real-mail evidence: runs tw5bna484j and kbvpp7p6wd + inbox clip" }],
  ["03-upload-and-live", 32.9, 56.9, 3, "Guests answer in their own words. Two of us, both veg. Even Hinglish."],
  ["03-upload-and-live", 72.0, 84.0, 1, "Gemini reads each reply, with a keyword classifier behind it. VIPs are seated first, parties are never split, and Kabir's party of two goes to the waitlist."],
  ["04-killswitch", 4.0, 16.0, 1.5, "One switch pauses all outgoing email. Replies are still read, and nothing is lost."],
  ["05-invalid", 2.8, 17.8, 2, "A broken file is rejected with every problem listed at once, and no guest is ever emailed."],
  ["06-fallback-trail", 6.0, 24.0, 1.4, "Every decision has a trail. Unclear replies get one clarifying question. And here, on real mail, Gemini timed out; the keyword fallback answered instead, and the trail says exactly why."],
  ["07b-top-run", 0.5, 28.5, 1.2, "This run went to real Gmail inboxes. Each quiet guest got exactly two reminders. At close, the host gets one exact headcount. The third field is total seats per party, so Yash and his two guests count as three. The VIP who never replied is escalated separately, and the caterer is never emailed."],
  ["08-inbox-slot", 0.5, 29.5, 1, "And this is my real inbox. The invitation. My reply, in my own words. The clarifying question it sent back. And at close, the final headcount in total seats, and the VIP escalation.", { inbox: true }],
  ["07-real-run", 24.8, 31.6, 1, "In another real run, this VIP replied last, and was still seated first."],
  ["09-health", 3.1, 11.1, 1, "Every part of the system reports its own health, so nothing ever fails silently."],
  ["10-end", 0.4, 4.8, 1, "It's live, and the code is public. Thank you."],
];
const SEG_START = Object.fromEntries(JSON.parse(readFileSync(path.join(OUT, "timeline.json"), "utf8")).segments.map((x) => [x.id, x.start]));

const W = 1280;
const H = 720;
const FPS = 30;
const LEAD = 0.25; // silence before each line
const TAIL = 0.35; // breath after each line

const dur = (f) => Number(spawnSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", f], { encoding: "utf8" }).stdout.trim());
const run = (args) => {
  const r = spawnSync(FFMPEG, ["-y", "-v", "error", ...args], { stdio: "inherit", cwd: HERE });
  if (r.status !== 0) throw new Error("ffmpeg failed");
};

if (!existsSync(MASTER)) throw new Error("build the full cut first: npm run assemble");
if (INBOX && !existsSync(INBOX)) throw new Error(`inbox clip not found: ${INBOX}`);
// Without --inbox the master's 30 s inbox slate stands in, so the timing can be checked.

// 1. Voiceover lines (cached per voice).
const voDir = path.join(OUT, "vo", VOICE);
spawnSync("node", ["-e", `require("fs").mkdirSync(${JSON.stringify(voDir)},{recursive:true})`]);
const lines = [];
for (let i = 0; i < CLIPS.length; i++) {
  // Cached by the line's text, so adding or reordering lines never reuses the wrong audio.
  const key = createHash("sha1").update(`${VOICE}
${CLIPS[i][4]}`).digest("hex").slice(0, 12);
  const wav = path.join(voDir, `${key}.wav`);
  if (!existsSync(wav)) {
    process.stdout.write(`voice ${i + 1}/${CLIPS.length} … `);
    await tts(CLIPS[i][4], wav, VOICE); // no style prompt: the TTS model reads it aloud
    console.log("ok");
  }
  // Clean each line: trim the model's leading/trailing silence, then short fades so no line
  // starts or stops on a non-zero sample (that is what clicks).
  const clean = wav.replace(/\.wav$/, ".clean.wav");
  run([
    "-i", wav,
    "-af",
    "aformat=sample_rates=48000:channel_layouts=mono," +
      "silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.02," +
      "areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.08,areverse," +
      "afade=t=in:st=0:d=0.015",
    clean,
  ]);
  const len = dur(clean);
  run(["-i", clean, "-af", `afade=t=out:st=${Math.max(0, len - 0.06).toFixed(3)}:d=0.06`, `${clean}.tmp.wav`]);
  renameSync(`${clean}.tmp.wav`, clean);
  lines.push({ wav: clean, len });
}

// 2. Each clip lasts as long as its line needs (rounded to whole frames so picture and sound
//    can never drift); the picture is trimmed, or held on its last frame, to match.
const frames = (sec) => Math.ceil(sec * FPS) / FPS;
const inputs = [];
const vf = [];
const timeline = [];
let t = 0;
CLIPS.forEach(([seg, a0, b0, speed0, text, opts = {}], i) => {
  const need = LEAD + lines[i].len + TAIL;
  if (!(seg in SEG_START)) throw new Error(`segment ${seg} is not in out/timeline.json`);
  let [a, b, speed, src] = [SEG_START[seg] + a0, SEG_START[seg] + b0, speed0, MASTER];
  if (opts.inbox && INBOX) {
    // The whole capture, sped up only as much as the line needs (never past 2x).
    [a, b, src] = [0, dur(INBOX), INBOX];
    speed = Math.min(2, Math.max(1, (b - a) / (need + 1.0)));
  }
  const visual = (b - a) / speed;
  const d = frames(Math.max(Math.min(visual, need + 1.2), need));
  inputs.push("-ss", a.toFixed(3), "-t", (b - a).toFixed(3), "-i", src);
  let caption = "";
  if (opts.caption) {
    const f = path.join(OUT, `caption-${i}.txt`);
    writeFileSync(f, opts.caption);
    caption =
      `,drawbox=x=0:y=ih-58:w=iw:h=58:color=0x1A1D1A@0.82:t=fill,` +
      `drawtext=fontfile=out/caption.ttf:textfile=out/caption-${i}.txt:fontcolor=0xFAF8F4:fontsize=21:x=(w-text_w)/2:y=h-40`;
  }
  vf.push(
    `[${i}:v]setpts=(PTS-STARTPTS)/${speed},fps=${FPS},scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0xFAF8F4,setsar=1${caption},` +
      `tpad=stop_mode=clone:stop_duration=${Math.max(0, d - visual + 0.2).toFixed(3)},trim=end_frame=${Math.round(d * FPS)},setpts=PTS-STARTPTS,format=yuv420p[v${i}]`,
  );
  timeline.push({ i, start: t, end: t + d, text });
  t += d;
});
const total = t;
writeFileSync(path.join(OUT, "timeline-2min.json"), JSON.stringify(timeline.map((x) => ({ start: x.start, end: x.end, text: x.text })), null, 2));

// 3. One continuous voice track: every line placed at its absolute start on a silent bed
//    (no per-clip cutting, so no seams), then two-pass linear loudness normalisation (no
//    gain pumping after the pauses).
const n = CLIPS.length;
lines.forEach((l) => inputs.push("-i", l.wav));
const af = lines.map((_, i) => {
  const ms = Math.round((timeline[i].start + LEAD) * 1000);
  return `[${n + i}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay=${ms}|${ms}[a${i}]`;
});
const mix = `${lines.map((_, i) => `[a${i}]`).join("")}amix=inputs=${n}:normalize=0:duration=longest,apad,atrim=0:${total.toFixed(3)}`;
const vcat = CLIPS.map((_, i) => `[v${i}]`).join("") + `concat=n=${n}:v=1:a=0[vout]`;

// Pass 1: measure loudness of the mixed voice track.
const voiceRaw = path.join(OUT, "vo", `${VOICE}-track.wav`);
run([...lines.flatMap((l) => ["-i", l.wav]), "-filter_complex", [...lines.map((_, i) => af[i].replace(`[${n + i}:a]`, `[${i}:a]`)), `${mix}[m]`].join(";"), "-map", "[m]", voiceRaw]);
const meas = spawnSync(FFMPEG, ["-hide_banner", "-i", voiceRaw, "-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-"], { encoding: "utf8" });
const m = JSON.parse(meas.stderr.slice(meas.stderr.lastIndexOf("{"), meas.stderr.lastIndexOf("}") + 1));
const loud = `loudnorm=I=-16:TP=-1.5:LRA=11:linear=true:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}`;

const voiced = path.join(OUT, INBOX ? "basil-brass-2min-voiced.mp4" : "basil-brass-2min-voiced-slate.mp4");
const silent = path.join(OUT, INBOX ? "basil-brass-2min-silent.mp4" : "basil-brass-2min-silent-slate.mp4");
console.log(`building ${total.toFixed(2)}s cut …`);
run([
  ...inputs.slice(0, n * 6), // the n video inputs (6 args each), not the voice lines
  "-i", voiceRaw,
  "-filter_complex", [...vf, vcat, `[${n}:a]${loud},aresample=48000[aout]`].join(";"),
  "-map", "[vout]", "-map", "[aout]",
  "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-pix_fmt", "yuv420p", "-r", String(FPS),
  "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", voiced,
]);
run(["-i", voiced, "-map", "0:v", "-c", "copy", "-movflags", "+faststart", silent]);

// 3. Narration for the silent cut (same lines, real timestamps).
const ts = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const md = [
  "# Narration — 2-minute cut",
  "",
  `Read over \`video/out/basil-brass-2min-silent.mp4\` (${ts(total)}). The voiced version uses exactly these lines (Gemini TTS, voice “${VOICE}”).`,
  "",
  ...timeline.map((x) => `**${ts(x.start)} – ${ts(x.end)}**  \n${x.text}\n`),
].join("\n");
writeFileSync(path.join(HERE, "..", "docs", "NARRATION-2MIN.md"), md + "\n");
console.log(`\n${voiced}\n${silent}\nnarration: docs/NARRATION-2MIN.md`);
