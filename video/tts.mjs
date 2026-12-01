// Gemini text-to-speech -> WAV. Usage: node --env-file=../.env.local tts.mjs <out.wav> <voice> "<text>"
import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const FFMPEG = require("ffmpeg-static");

export async function tts(text, outWav, voice = "Charon", style = "") {
  const model = process.env.TTS_MODEL || "gemini-3.8-flash-tts";
  const prompt = style ? `${style}\n\n${text}` : text;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
      }),
    });
    const j = await res.json().catch(() => ({}));
    const part = j.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
    if (res.ok && part) {
      const bytes = Buffer.from(part.inlineData.data, "base64");
      const src = outWav.replace(/\.wav$/, ".pcm");
      writeFileSync(src, bytes);
      // The model may return a complete WAV file (RIFF header + trailing XMP metadata) rather
      // than raw PCM. Decoding a WAV as raw PCM plays the header as a click and the metadata
      // as a noise burst at the end of every line — let ffmpeg parse the container instead.
      const isWav = bytes.subarray(0, 4).toString("latin1") === "RIFF";
      const rate = Number(/rate=(\d+)/.exec(part.inlineData.mimeType ?? "")?.[1] ?? 24000);
      const input = isWav ? ["-f", "wav", "-i", src] : ["-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", src];
      const r = spawnSync(FFMPEG, ["-y", "-v", "error", ...input, outWav]);
      if (r.status !== 0) throw new Error("ffmpeg pcm->wav failed");
      return outWav;
    }
    const msg = JSON.stringify(j).slice(0, 300);
    if (attempt === 4) throw new Error(`TTS failed (${res.status}): ${msg}`);
    await new Promise((r) => setTimeout(r, 3000 * attempt));
  }
}

if (process.argv[1]?.endsWith("tts.mjs") && process.argv[2]) {
  await tts(process.argv[4], process.argv[2], process.argv[3]);
  console.log("wrote", process.argv[2]);
}
