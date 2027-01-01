const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Stellvertreter fuer yt-dlp: protokolliert die Argumente und gibt festes JSON aus.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ytdlp-"));
const argsFile = path.join(dir, "args.json");
const fake = path.join(dir, "yt-dlp");
fs.writeFileSync(
  fake,
  `#!${process.execPath}
const args = process.argv.slice(2);
require("fs").writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(args));
const target = args.at(-1);
if (target.includes("kaputt")) { console.error("ERROR: Unsupported URL"); process.exit(1); }
if (target.includes("leer")) { console.log(JSON.stringify({ _type: "playlist", entries: [] })); process.exit(0); }
if (args.includes("--yes-playlist")) {
  console.log(JSON.stringify({ _type: "playlist", entries: ["a", "b", "c"].map((v) => (
    { url: "https://www.youtube.com/watch?v=" + v, title: v }
  )) }));
  process.exit(0);
}
console.log(JSON.stringify({ _type: "playlist", entries: [
  { url: "https://www.youtube.com/watch?v=1", title: "Eins", channel: "Kanal", thumbnails: [{ url: "https://i/1" }] },
  null,
] }));
`,
  { mode: 0o755 }
);
process.env.YTDLP_PATH = fake;
const {
  resolveTracks,
  parseTracks,
  toTarget,
  isLink,
  videoInPlaylist,
  YouTubeSession,
} = require("../youtube");
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const track = (title) => ({ url: `https://x/${title}`, title });
const session = (...titles) => {
  const s = new YouTubeSession({ ffmpegPath: "ffmpeg" });
  s.add(titles.map(track));
  s.advance();
  return s;
};

test("Suchbegriff wird zur Suche, Link bleibt Link", () => {
  assert.equal(toTarget(" zelda "), "ytsearch1:zelda");
  assert.equal(toTarget("https://youtu.be/abc"), "https://youtu.be/abc");
  assert.equal(toTarget("file:///etc/passwd"), "ytsearch1:file:///etc/passwd");
});

test("resolveTracks: Treffer, leere Suche und Fehler", async () => {
  assert.deepEqual(await resolveTracks("--exec boese"), [
    { url: "https://www.youtube.com/watch?v=1", title: "Eins", game: "Kanal", image: "https://i/1" },
  ]);
  const args = JSON.parse(fs.readFileSync(argsFile, "utf8"));
  // Nutzereingabe steht hinter "--" und kann keine Option werden.
  assert.deepEqual(args.slice(-2), ["--", "ytsearch1:--exec boese"]);
  assert.equal(args[args.indexOf("--ies") + 1], "all,-generic");

  assert.deepEqual(await resolveTracks("leer"), []);
  await assert.rejects(resolveTracks("kaputt"), /Unsupported URL/);
});

test("Video-Link aus einer Playlist wird erkannt", () => {
  assert.equal(videoInPlaylist("https://www.youtube.com/watch?v=abc&list=PL1&index=3"), "abc");
  assert.equal(videoInPlaylist("https://music.youtube.com/watch?v=abc&list=PL1"), "abc");
  assert.equal(videoInPlaylist(" https://youtu.be/abc?list=PL1 "), "abc");
  for (const andere of [
    "https://www.youtube.com/watch?v=abc",
    "https://www.youtube.com/playlist?list=PL1",
    "https://youtube.com.boese.de/watch?v=abc&list=PL1",
    "https://",
    "zelda list=PL1",
  ]) {
    assert.equal(videoInPlaylist(andere), null, andere);
  }
  assert.equal(isLink(" HTTPS://youtu.be/abc"), true);
  assert.equal(isLink("ftp://youtu.be/abc"), false);
});

test("Ganze Playlist nur auf Wunsch, beginnend beim verlinkten Video", async () => {
  const titles = async (...a) => (await resolveTracks(...a)).map((t) => t.title);
  const link = "https://www.youtube.com/watch?v=b&list=PL1";
  assert.deepEqual(await titles(link), ["Eins"]);
  assert.deepEqual(await titles(link, { playlist: true }), ["b", "c", "a"]);
  assert.deepEqual(
    await titles("https://www.youtube.com/playlist?list=PL1", { playlist: true }),
    ["a", "b", "c"]
  );
});

test("Einzelvideo ohne Playlist-Huelle", () => {
  const [t] = parseTracks({ webpage_url: "https://y/1", title: "Solo", uploader: "U" });
  assert.equal(t.title, "Solo");
  assert.equal(t.game, "U");
});

test("Warteschlange laeuft durch und endet mit null", () => {
  const s = session("a", "b");
  assert.equal(s.current.title, "a");
  assert.equal(s.advance().title, "b");
  assert.equal(s.advance(), null);
});

test("Ein Titel wiederholen: Skip kommt trotzdem weiter", () => {
  const s = session("a", "b");
  s.loop = "one";
  assert.equal(s.advance().title, "a");
  assert.equal(s.advance({ skip: true }).title, "b");
});

test("Alle wiederholen", () => {
  const s = session("a", "b");
  s.loop = "all";
  assert.deepEqual([s.advance().title, s.advance().title], ["b", "a"]);
});

test("Nicht abspielbarer Titel fliegt raus, auch bei Wiederholung", () => {
  for (const loop of ["one", "all"]) {
    const s = session("a");
    s.loop = loop;
    assert.equal(s.advance({ failed: true }), null, loop);
  }
});

test("Zurueck: vorheriger Titel, danach wieder der aktuelle", () => {
  const s = session("a", "b");
  s.advance();
  assert.equal(s.back().title, "a");
  assert.equal(s.advance().title, "b");
  assert.equal(session("a").back().title, "a");
});

test("Lautstaerke bleibt zwischen 0 und 100", () => {
  const s = session("a");
  assert.equal(s.setVolume(130), 100);
  assert.equal(s.setVolume(-5), 0);
});
