// ---------------------------------------------------------------------------
//  youtube.js
//  Spielt YouTube (und andere von yt-dlp unterstuetzte Seiten wie SoundCloud
//  oder Bandcamp) OHNE Browser: yt-dlp holt nur die Tonspur, FFmpeg wandelt sie
//  in Discord-PCM. Werbung wird dabei gar nicht erst geladen.
//
//  Enthaelt nur Suche, Warteschlange und Prozesse – die Discord-Seite
//  (Player, Befehle) liegt in index.js.
//
//  Benoetigt yt-dlp >= 2025.11 samt yt-dlp-ejs ("pip install yt-dlp[default]")
//  und Node als JavaScript-Runtime.
// ---------------------------------------------------------------------------

const { spawn } = require("node:child_process");

const YTDLP_PATH = process.env.YTDLP_PATH || "yt-dlp";
const MAX_PLAYLIST_ITEMS = 50;
const RESOLVE_TIMEOUT_MS = 60_000;

const COMMON_ARGS = [
  "--ignore-config",
  "--no-warnings",
  "--no-playlist", // watch?v=…&list=… -> nur das Video (siehe resolveTracks)
  // Alle unterstuetzten Seiten, aber NICHT der "generic"-Extractor. Der wuerde
  // jede beliebige Adresse abrufen, also auch Geraete im Heimnetz.
  "--ies", "all,-generic",
  "--js-runtimes", "node",
];

function isLink(text) {
  return /^https?:\/\//i.test(text.trim());
}

/** Suchbegriff oder Link -> Argument fuer yt-dlp. */
function toTarget(query) {
  const q = query.trim();
  return isLink(q) ? q : `ytsearch1:${q}`;
}

/**
 * YouTube-Link zu einem Video, das aus einer Playlist heraus geteilt wurde
 * (watch?v=…&list=…) -> Video-ID. Alles andere -> null.
 */
function videoInPlaylist(link) {
  if (!isLink(link)) return null;
  let url;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  if (!url.searchParams.get("list")) return null;
  if (/^(www\.)?youtu\.be$/i.test(url.hostname)) return url.pathname.slice(1) || null;
  if (/(^|\.)youtube\.com$/i.test(url.hostname)) return url.searchParams.get("v");
  return null;
}

/** Playlist beim verlinkten Video beginnen lassen, der Anfang kommt danach. */
function startAtVideo(tracks, videoId) {
  const i = tracks.findIndex((t) => t.url.includes(`v=${videoId}`));
  return i > 0 ? [...tracks.slice(i), ...tracks.slice(0, i)] : tracks;
}

function toTrack(entry) {
  const url = entry?.webpage_url || entry?.url;
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const image =
    entry.thumbnail || entry.thumbnails?.[entry.thumbnails.length - 1]?.url;
  return {
    url,
    title: (entry.title || url).slice(0, 256),
    // Heisst "game", damit die vorhandenen Embeds unveraendert passen.
    game: entry.channel || entry.uploader || "",
    image: /^https?:\/\//i.test(image || "") ? image : null,
  };
}

/** yt-dlp-JSON (Einzelvideo, Suche oder Playlist) -> Liste von Tracks. */
function parseTracks(json) {
  const entries = json?._type === "playlist" ? json.entries || [] : [json];
  return entries.map(toTrack).filter(Boolean);
}

/**
 * Sucht bzw. loest einen Link auf. Gibt [] zurueck, wenn nichts gefunden wurde.
 *   playlist: bei watch?v=…&list=… die ganze Playlist statt nur das Video
 */
function resolveTracks(query, { playlist = false } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      YTDLP_PATH,
      [
        ...COMMON_ARGS,
        ...(playlist ? ["--yes-playlist"] : []),
        "--flat-playlist",
        "--playlist-end", String(MAX_PLAYLIST_ITEMS),
        "--dump-single-json",
        "--", toTarget(query),
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    let out = "";
    let err = "";
    const timer = setTimeout(() => proc.kill("SIGKILL"), RESOLVE_TIMEOUT_MS);
    proc.stdout.on("data", (d) => (out += d));
    proc.stderr.on("data", (d) => (err += d));
    proc.on("error", (e) => {
      clearTimeout(timer);
      reject(new Error(`yt-dlp konnte nicht gestartet werden: ${e.message}`));
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      let tracks = [];
      try {
        tracks = parseTracks(JSON.parse(out));
      } catch {
        // leere/kaputte Ausgabe -> unten als Fehler behandeln
      }
      if (tracks.length === 0 && code !== 0) {
        return reject(new Error(err.trim() || `yt-dlp beendet (Code ${code})`));
      }
      const videoId = playlist && videoInPlaylist(query);
      resolve(videoId ? startAtVideo(tracks, videoId) : tracks);
    });
  });
}

/** Warteschlange + laufende Prozesse fuer EINEN Discord-Server. */
class YouTubeSession {
  constructor({ ffmpegPath, volume = 100 }) {
    this.ffmpegPath = ffmpegPath;
    this.volume = volume;
    this.queue = [];
    this.history = [];
    this.current = null;
    this.loop = "stop"; // "stop" | "one" | "all"
    this.resource = null; // laufende AudioResource (fuer die Lautstaerke)
    this.resumeBrowser = false; // Nintendo Music danach fortsetzen?
    this.procs = [];
  }

  add(tracks) {
    this.queue.push(...tracks);
  }

  /**
   * Schaltet zum naechsten Titel weiter und gibt ihn zurueck (null = fertig).
   *   skip:   vom Nutzer ausgeloest -> "ein Titel wiederholen" ignorieren
   *   failed: Titel war nicht abspielbar -> nicht erneut einreihen
   */
  advance({ skip = false, failed = false } = {}) {
    const prev = this.current;
    if (prev && !failed) {
      if (this.loop === "one" && !skip) return prev;
      if (this.loop === "all") this.queue.push(prev);
      else this.history.push(prev);
    }
    this.current = this.queue.shift() ?? null;
    return this.current;
  }

  /** Einen Titel zurueck. Ohne Vorgaenger beginnt der aktuelle von vorn. */
  back() {
    const prev =
      this.loop === "all" ? this.queue.pop() : this.history.pop();
    if (!prev) return this.current;
    if (this.current) this.queue.unshift(this.current);
    this.current = prev;
    return prev;
  }

  setVolume(pct) {
    this.volume = Math.max(0, Math.min(100, Math.round(pct)));
    this.resource?.volume?.setVolume(this.volume / 100);
    return this.volume;
  }

  /** Startet yt-dlp | ffmpeg und liefert 48-kHz-Stereo-PCM. */
  openStream(track) {
    this.stopStream();
    const ytdlp = spawn(
      YTDLP_PATH,
      [
        ...COMMON_ARGS,
        "--quiet",
        "--format", "bestaudio/best",
        "--output", "-",
        "--", track.url,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    const ffmpeg = spawn(
      this.ffmpegPath,
      [
        "-hide_banner",
        "-loglevel", "error",
        "-i", "pipe:0",
        "-vn",
        "-ac", "2",
        "-ar", "48000",
        "-f", "s16le",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
    const procs = [ytdlp, ffmpeg];
    this.procs = procs;

    for (const [name, proc] of [["yt-dlp", ytdlp], ["ffmpeg", ffmpeg]]) {
      proc.on("error", (err) => {
        console.error(`[youtube] ${name}:`, err.message);
        // Fehlt ein Programm, das andere nicht ewig warten lassen.
        for (const p of procs) p.kill("SIGKILL");
      });
      proc.stderr.on("data", (d) => {
        // Nach einem Skip melden beide nur noch "Broken pipe" -> ignorieren.
        const msg = d.toString().trim();
        if (msg && this.procs === procs) console.error(`[youtube] ${name}:`, msg);
      });
    }
    // EPIPE beim Ueberspringen ist normal und darf den Bot nicht beenden.
    ffmpeg.stdin.on("error", () => {});
    ytdlp.stdout.on("error", () => {});
    ytdlp.stdout.pipe(ffmpeg.stdin);
    return ffmpeg.stdout;
  }

  stopStream() {
    const procs = this.procs;
    this.procs = [];
    this.resource = null;
    for (const p of procs) p.kill("SIGKILL");
  }
}

module.exports = {
  resolveTracks,
  parseTracks,
  toTarget,
  isLink,
  videoInPlaylist,
  YouTubeSession,
};
