import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";

// Google Fonts (Instrument Serif, Inter Tight, JetBrains Mono — SIL OFL), self-hosted through
// next/font/local. next/font/google fetches from Google at build time, and that fetch broke
// the Vercel build (font URLs came back without a file extension), so the build no longer
// depends on Google's servers. Files: src/app/fonts (from Fontsource 5.3.0).
const serif = localFont({
  variable: "--nf-serif",
  display: "swap",
  src: [
    { path: "./fonts/instrument-serif-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/instrument-serif-latin-400-italic.woff2", weight: "400", style: "italic" },
  ],
});
const sans = localFont({
  variable: "--nf-sans",
  display: "swap",
  src: [
    { path: "./fonts/inter-tight-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/inter-tight-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/inter-tight-latin-600-normal.woff2", weight: "600", style: "normal" },
  ],
});
const mono = localFont({
  variable: "--nf-mono",
  display: "swap",
  src: [
    { path: "./fonts/jetbrains-mono-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/jetbrains-mono-latin-500-normal.woff2", weight: "500", style: "normal" },
  ],
});

export const metadata: Metadata = {
  title: "Basil & Brass — RSVP",
  description: "Upload a guest list; get a reliable headcount and dietary summary back.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={`${serif.variable} ${sans.variable} ${mono.variable}`}>
      <body className="bg-bone text-ink font-sans antialiased">{children}</body>
    </html>
  );
}
