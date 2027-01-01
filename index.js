// ---------------------------------------------------------------------------
//  DCNintendoMusic
//  Discord-Bot, der das Audio deines virtuellen Audiokabels (= nur der
//  Browser-Ton von music.nintendo.com) live in einen Server-Voice-Channel
//  streamt. Optional startet er Nintendo Music selbst in einem versteckten
//  Browser (siehe browser.js) und steuert Wiedergabe/Suche per Slash-Commands.
//
//  Slash-Commands:
//    /join /leave /stay /unstay /status /ping
//    /play /pause /skip[anzahl] /back[anzahl] /loop[modus]
//    /volume up[anzahl] /volume down[anzahl] /volume set <prozent>
//    /track <name> /title <name> /queue add <name> | /queue clear
//    /animalcrossing [wetter]  (Stundenmusik passend zur Uhrzeit)
//    /youtube <suche|link>  (ohne Browser und ohne Werbung, siehe youtube.js)
//  Ein Link in /play, /track, /title, /playlist oder /queue add geht ebenfalls
//  an YouTube.
// ---------------------------------------------------------------------------

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// FFmpeg-Pfad: per config.ffmpegPath ueberschreibbar (gesetzt nach config-Load).
// Wichtig auf Linux/Pi, weil "ffmpeg-static" oft KEINEN PulseAudio-Input kann
// -> dort System-FFmpeg: "ffmpegPath": "ffmpeg" (vorher: sudo apt install ffmpeg).
let ffmpegPath = process.env.FFMPEG_PATH || require("ffmpeg-static");
const {
  Client,
  GatewayIntentBits,
  Events,
  SlashCommandBuilder,
  REST,
  Routes,
  MessageFlags,
  EmbedBuilder,
  ActivityType,
  StringSelectMenuBuilder,
  ActionRowBuilder,
} = require("discord.js");
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  NoSubscriberBehavior,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  getVoiceConnection,
  entersState,
} = require("@discordjs/voice");
const {
  resolveTracks,
  isLink,
  videoInPlaylist,
  YouTubeSession,
} = require("./youtube");

// --- Konfiguration laden ---------------------------------------------------
// DATA_DIR (Docker): Ordner fuer config.json, Login-Profil und autojoin.json.
const dataDir = process.env.DATA_DIR || __dirname;
const configPath = path.join(dataDir, "config.json");
if (!fs.existsSync(configPath)) {
  console.error(
    "config.json fehlt. Kopiere config.example.json -> config.json und trage\n" +
      "deinen Bot-Token sowie das Audio-Geraet ein."
  );
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));

if (!config.token || config.token.startsWith("HIER_")) {
  console.error("Bitte einen gueltigen Bot-Token in config.json eintragen.");
  process.exit(1);
}
// audioDevice ist nur unter Windows (DirectShow/VB-Cable) Pflicht. Auf Linux
// kommt der Ton ueber den PulseAudio-Monitor (siehe captureInputArgs()).
if (process.platform === "win32" && !config.audioDevice) {
  console.error(
    'Bitte "audioDevice" in config.json eintragen (siehe: npm run devices).'
  );
  process.exit(1);
}
// FFmpeg-Pfad ggf. aus config ueberschreiben (z. B. "ffmpeg" auf dem Pi).
if (config.ffmpegPath) ffmpegPath = config.ffmpegPath;

// Pro Server (Guild) merken wir uns den laufenden FFmpeg-Prozess.
/** @type {Map<string, import("node:child_process").ChildProcess>} */
const activeFfmpeg = new Map();

// --- Optionaler Hintergrund-Browser (Nintendo Music ohne sichtbares Fenster) -
// Per config.json: "browser": { "enabled": true, "visible": false, ... }
const browserCfg = config.browser ?? {};
const browserEnabled = browserCfg.enabled !== false;
// Default-Playlist, die beim 24/7-Auto-Join nach (Neu-)Start laeuft.
// Per config.browser.defaultPlaylist ueberschreibbar, sonst fester Standard.
const defaultPlaylist =
  browserCfg.defaultPlaylist || "Das Beste von Nintendo Music";
let browserHandle = null;
let browserStarting = null;

// Offene Such-Auswahlen (Mehrfachtreffer): selId -> { query }. Mit Ablauf.
const pendingSelections = new Map();

// Startet den Browser einmalig (Singleton) und gibt das Handle zurueck.
async function ensureBrowser() {
  if (!browserEnabled) return null;
  if (browserHandle) return browserHandle;
  if (browserStarting) return browserStarting;

  const { startNintendoMusic } = require("./browser");
  // browserCfg-Felder (executablePath, audioSink, visible, …) durchreichen;
  // nicht gesetzte Felder fallen auf die Defaults in browser.js zurueck.
  browserStarting = startNintendoMusic({
    ...browserCfg,
    visible: !!browserCfg.visible,
  })
    .then((h) => {
      browserHandle = h;
      browserStarting = null;
      console.log("[browser] Hintergrund-Browser laeuft.");
      return h;
    })
    .catch((err) => {
      browserStarting = null;
      throw err;
    });
  return browserStarting;
}

async function stopBrowser() {
  if (browserHandle) {
    const h = browserHandle;
    browserHandle = null;
    await h.stop();
  }
}

// Browser nur stoppen, wenn keine Guild mehr streamt (YouTube zaehlt mit, weil
// danach wieder Nintendo Music weiterlaufen kann).
function stopBrowserIfIdle() {
  if (activeFfmpeg.size === 0 && ytSessions.size === 0) {
    stopBrowser().catch(() => {});
  }
}

// --- "Now Playing": Presence-Text + Embed-Karte pro Channel ----------------
// Hinweis: Das Cover-BILD kann nur als Embed im Text-Channel gezeigt werden.
// Die Bot-Presence ("Hoert …") unterstuetzt nur Text, kein Bild.
/** @type {Map<string, import("discord.js").TextBasedChannel>} */
const npChannels = new Map(); // guildId -> Channel, in dem /join lief
/** @type {Map<string, import("discord.js").Message>} */
const npMessages = new Map(); // guildId -> aktuell gepostete Karte
/** @type {Map<string, NodeJS.Timeout>} */
const npRestickTimers = new Map();
let npTimer = null;
let npLastKey = null;
let npLast = null; // zuletzt erkanntes { title, game, image }

const NP_AUTHOR = "Spielt gerade";

function startNowPlaying() {
  if (npTimer || !browserEnabled) return;
  npTimer = setInterval(() => updateNowPlaying().catch(() => {}), 4000);
}

function stopNowPlaying() {
  if (npTimer) {
    clearInterval(npTimer);
    npTimer = null;
  }
  npLastKey = null;
  npLast = null;
  client.user?.setActivity();
}

function makeNpEmbed(np) {
  const embed = new EmbedBuilder()
    .setAuthor({ name: NP_AUTHOR })
    .setTitle(np.title)
    .setColor(0xe60012); // Nintendo-Rot
  if (np.url) embed.setURL(np.url); // YouTube: Titel fuehrt zum Video
  if (np.game) embed.setDescription(np.game);
  if (np.image) embed.setThumbnail(np.image);
  return embed;
}

// Embed fuer /track und /queue (mit Cover-Bild aus der Trefferkarte).
function trackEmbed(header, info) {
  const embed = new EmbedBuilder()
    .setAuthor({ name: header })
    .setTitle(info.title)
    .setColor(0xe60012);
  if (info.url) embed.setURL(info.url);
  if (info.game) embed.setDescription(info.game);
  if (info.image) embed.setThumbnail(info.image);
  return embed;
}

// Baut die Antwort mit Auswahlmenue (mehrere Treffer). mode: "play" | "queue".
function makeSelectionReply(query, results, mode) {
  const selId = `${Date.now().toString(36)}${Math.random()
    .toString(36)
    .slice(2, 7)}`;
  pendingSelections.set(selId, { query, mode });
  setTimeout(() => pendingSelections.delete(selId), 5 * 60_000);
  const verb = mode === "queue" ? "einreihen" : "abspielen";
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`sel:${selId}`)
    .setPlaceholder(`Welchen Titel ${verb}?`)
    .addOptions(
      results.slice(0, 5).map((r, i) => ({
        label: (r.title || `Treffer ${i + 1}`).slice(0, 100),
        description: (r.game || "").slice(0, 100) || undefined,
        value: String(i),
      }))
    );
  return {
    content: `🔎 Mehrere Treffer fuer **${query}** – waehle aus:`,
    components: [new ActionRowBuilder().addComponents(menu)],
  };
}

// Erkennt unsere eigene Karte (gegen Endlosschleife beim Neu-Posten).
function isNpCard(message) {
  return (
    message.author?.id === client.user?.id &&
    message.embeds?.[0]?.author?.name === NP_AUTHOR
  );
}

// Karte ganz unten NEU posten (alte loeschen) -> bleibt immer letzte Nachricht.
async function restickNowPlaying(guildId) {
  const channel = npChannels.get(guildId);
  const np = ytSessions.has(guildId) ? ytSessions.get(guildId).current : npLast;
  if (!channel || !np) return;
  try {
    const old = npMessages.get(guildId);
    if (old) await old.delete().catch(() => {});
    const msg = await channel.send({ embeds: [makeNpEmbed(np)] });
    npMessages.set(guildId, msg);
  } catch (err) {
    console.error("[nowplaying] Karte konnte nicht gepostet werden:", err.message);
  }
}

// Neu-Posten gebuendelt anstossen (falls mehrere Nachrichten schnell kommen).
function scheduleRestick(guildId) {
  clearTimeout(npRestickTimers.get(guildId));
  npRestickTimers.set(
    guildId,
    setTimeout(() => restickNowPlaying(guildId).catch(() => {}), 800)
  );
}

async function updateNowPlaying() {
  // Server, die gerade YouTube hoeren, haben ihre eigene Karte.
  const guildIds = [...npChannels.keys()].filter((id) => !ytSessions.has(id));
  if (!browserHandle || guildIds.length === 0) return;
  const np = await browserHandle.nowPlaying();
  if (!np) return;

  const key = `${np.title}|${np.game}`;
  if (key === npLastKey) return; // nichts Neues
  npLastKey = key;
  npLast = np;

  // 1) Presence-Text ("Hoert <Titel>").
  client.user?.setActivity({
    name: np.game ? `${np.title} – ${np.game}` : np.title,
    type: ActivityType.Listening,
  });

  // 2) Karte bei Track-Wechsel in jedem aktiven Channel unten neu posten.
  for (const guildId of guildIds) {
    await restickNowPlaying(guildId);
  }
}

// Tracking fuer eine Guild beenden (letzte Karte stehen lassen).
function clearNowPlayingFor(guildId) {
  clearTimeout(npRestickTimers.get(guildId));
  npRestickTimers.delete(guildId);
  npChannels.delete(guildId);
  npMessages.delete(guildId);
  if (npChannels.size === 0) stopNowPlaying();
}

// --- FFmpeg-Aufnahme -------------------------------------------------------
// Liefert die plattformabhaengigen FFmpeg-Eingabeargumente.
//   Windows -> DirectShow vom VB-Cable ("CABLE Output …")
//   Linux   -> PulseAudio-Monitor des null-sinks ("<sink>.monitor")
function captureInputArgs() {
  if (process.platform === "win32") {
    return ["-f", "dshow", "-i", `audio=${config.audioDevice}`];
  }
  const sink = config.browser?.audioSink || "ntmusic";
  const source = config.audioSource || `${sink}.monitor`;
  return ["-f", "pulse", "-i", source];
}

function createCaptureResource(guildId) {
  // Vorhandenen Prozess fuer diese Guild beenden, falls vorhanden.
  stopCapture(guildId);

  const ff = spawn(ffmpegPath, [
    "-hide_banner",
    "-loglevel", "error",
    // Live-Aufnahme vom virtuellen Audiogeraet (plattformabhaengig):
    ...captureInputArgs(),
    // In das von Discord erwartete Roh-PCM-Format wandeln:
    "-ac", "2",        // Stereo
    "-ar", "48000",    // 48 kHz
    "-f", "s16le",     // 16-Bit signed little-endian
    "pipe:1",
  ]);

  ff.stderr.on("data", (d) => {
    const msg = d.toString().trim();
    if (msg) console.error("[ffmpeg]", msg);
  });
  ff.on("error", (err) =>
    console.error("[ffmpeg] Prozessfehler:", err.message)
  );

  activeFfmpeg.set(guildId, ff);

  // StreamType.Raw = 48kHz, 16-Bit, Stereo PCM -> genau unser FFmpeg-Output.
  return createAudioResource(ff.stdout, { inputType: StreamType.Raw });
}

function stopCapture(guildId) {
  const ff = activeFfmpeg.get(guildId);
  if (ff) {
    ff.kill("SIGKILL");
    activeFfmpeg.delete(guildId);
  }
}

// --- YouTube (ohne Browser, ohne Werbung) ----------------------------------
/** @type {Map<string, import("@discordjs/voice").AudioPlayer>} */
const players = new Map(); // guildId -> Player der aktuellen Verbindung
/** @type {Map<string, YouTubeSession>} */
const ytSessions = new Map(); // guildId -> nur vorhanden, solange YouTube laeuft

function playYouTubeTrack(guildId, track) {
  const session = ytSessions.get(guildId);
  const player = players.get(guildId);
  if (!session || !player) return;

  const resource = createAudioResource(session.openStream(track), {
    inputType: StreamType.Raw,
    inlineVolume: true,
  });
  session.resource = resource;
  session.setVolume(session.volume);
  player.play(resource);
  stopCapture(guildId); // Browser-Ton hier nicht mehr mitschneiden

  client.user?.setActivity({ name: track.title, type: ActivityType.Listening });
  restickNowPlaying(guildId).catch(() => {});
}

// Weiter zum naechsten Titel; ist die Liste leer, zurueck zu Nintendo Music.
function advanceYouTube(guildId, opts) {
  const track = ytSessions.get(guildId)?.advance(opts);
  if (track) playYouTubeTrack(guildId, track);
  else endYouTube(guildId, { resumeBrowser: true });
}

// YouTube beenden und wieder den Browser-Ton streamen.
function endYouTube(guildId, { resumeBrowser = false } = {}) {
  const session = ytSessions.get(guildId);
  if (!session) return;
  dropYouTube(guildId);
  npLastKey = null; // Nintendo-Karte wieder posten
  client.user?.setActivity();

  const player = players.get(guildId);
  // Browser nie gestartet (nur /youtube benutzt)? Dann gibt es nichts zu streamen.
  if (player && (browserHandle || !browserEnabled)) {
    player.play(createCaptureResource(guildId));
  } else {
    player?.stop(true);
  }
  if (resumeBrowser && session.resumeBrowser) {
    browserHandle?.play().catch(() => {});
  }
}

// Nur aufraeumen, ohne etwas anderes zu starten (Bot verlaesst den Channel).
function dropYouTube(guildId) {
  ytSessions.get(guildId)?.stopStream();
  ytSessions.delete(guildId);
}

// Laeuft, sobald eine Quelle zu Ende ist.
async function onPlayerIdle(guildId, playedMs) {
  if (!getVoiceConnection(guildId)) return;
  const session = ytSessions.get(guildId);
  if (!session) {
    if (browserHandle || !browserEnabled) {
      players.get(guildId)?.play(createCaptureResource(guildId));
    }
    return;
  }
  // Kam gar kein Ton, war der Titel nicht abspielbar (gesperrt, geloescht, …).
  const failed = playedMs < 500;
  const track = session.current;
  advanceYouTube(guildId, { failed });
  if (failed && track) {
    await npChannels
      .get(guildId)
      ?.send(`⚠️ **${track.title}** ließ sich nicht abspielen – übersprungen.`)
      .catch(() => {});
  }
}

// Nintendo Music anhalten, solange YouTube laeuft – ausser ein anderer Server
// hoert gerade zu (alle teilen sich denselben Browser).
async function pauseBrowserForYouTube(session) {
  const h = browserHandle;
  if (!h || activeFfmpeg.size > 0) return;
  try {
    session.resumeBrowser = await h.isPlaying();
    if (session.resumeBrowser) await h.pause();
  } catch (err) {
    console.warn("[youtube] Nintendo Music nicht pausiert:", err.message);
  }
}

async function handleYouTubeCommand(interaction) {
  const { options } = interaction;
  const query = options.getString("link") ?? options.getString("suche");
  if (!query) {
    return interaction.reply({
      content: "Gib einen `link` (Video oder Playlist) oder eine `suche` an.",
      flags: MessageFlags.Ephemeral,
    });
  }
  return startYouTube(interaction, {
    query,
    now: options.getBoolean("sofort") ?? false,
    playlist: options.getBoolean("playlist") ?? false,
  });
}

// Nintendo-Befehl mit Link oder "quelle: YouTube"? Dann die Angaben fuer
// startYouTube, sonst null.
function youTubeRequest({ commandName, options }) {
  const option = {
    play: "titel",
    track: "name",
    title: "name",
    playlist: "name",
    queue: "name",
  }[commandName];
  const query = option && options.getString(option);
  if (!query) return null;
  if (!isLink(query) && options.getString("quelle") !== "youtube") return null;
  if (commandName === "queue" && options.getString("aktion") !== "add") return null;
  return {
    query,
    now: commandName !== "queue",
    playlist: commandName === "playlist",
  };
}

async function startYouTube(interaction, { query, now, playlist }) {
  const guildId = interaction.guildId;
  const voiceChannel = interaction.member?.voice?.channel;
  if (!getVoiceConnection(guildId) && !voiceChannel) {
    return interaction.reply({
      content: `Geh erst in einen Voice-Channel, dann /${interaction.commandName}.`,
      flags: MessageFlags.Ephemeral,
    });
  }
  await interaction.deferReply();

  let tracks;
  try {
    tracks = await resolveTracks(query, { playlist });
  } catch (err) {
    console.error("[youtube] Suche fehlgeschlagen:", err.message);
    return interaction.editReply(
      /unsupported url/i.test(err.message)
        ? "Diese Seite wird nicht unterstützt."
        : "Konnte das nicht laden. Details stehen im Bot-Log."
    );
  }
  if (tracks.length === 0) {
    return interaction.editReply(`Nichts für **${query.slice(0, 200)}** gefunden.`);
  }

  try {
    if (!getVoiceConnection(guildId)) {
      await joinAndStream(interaction.guild, voiceChannel, interaction.channel, {
        withBrowser: false,
      });
    }
  } catch (err) {
    console.error("[youtube] Beitritt fehlgeschlagen:", err);
    getVoiceConnection(guildId)?.destroy();
    return interaction.editReply("Konnte dem Voice-Channel nicht beitreten.");
  }
  if (interaction.channel) npChannels.set(guildId, interaction.channel);

  let session = ytSessions.get(guildId);
  const isNew = !session;
  if (isNew) {
    session = new YouTubeSession({
      ffmpegPath,
      volume: browserHandle?.getVolume() ?? 100,
    });
    ytSessions.set(guildId, session);
  }
  if (now && !isNew) session.queue.unshift(...tracks);
  else session.add(tracks);

  const startNow = isNew || now;
  if (startNow) advanceYouTube(guildId, { skip: true });
  if (isNew) await pauseBrowserForYouTube(session);

  const more = tracks.length > 1 ? ` (+${tracks.length - 1} weitere)` : "";
  return interaction.editReply({
    content:
      !playlist && videoInPlaylist(query)
        ? "Das Video gehört zu einer Playlist. Für die ganze: `/youtube` mit `playlist:True`."
        : undefined,
    embeds: [
      trackEmbed(
        (startNow ? "▶️ Spielt jetzt" : "➕ Eingereiht") + more,
        tracks[0]
      ),
    ],
  });
}

// Diese Befehle steuern YouTube, solange dort etwas laeuft. Alles andere
// (/track, /title, /playlist, /play <titel>) wechselt zurueck zu Nintendo Music.
function isYouTubeControl(interaction) {
  if (!ytSessions.has(interaction.guildId)) return false;
  const name = interaction.commandName;
  if (name === "play") return !interaction.options.getString("titel");
  return ["pause", "skip", "back", "loop", "volume", "queue"].includes(name);
}

async function handleYouTubeControl(interaction) {
  const guildId = interaction.guildId;
  const session = ytSessions.get(guildId);
  const player = players.get(guildId);

  switch (interaction.commandName) {
    case "play":
      player?.unpause();
      return interaction.reply("▶️ Weiter geht's.");
    case "pause":
      player?.pause();
      return interaction.reply("⏸️ Pausiert.");
    case "skip": {
      const count = interaction.options.getInteger("anzahl") ?? 1;
      for (let i = 1; i < count && session.queue.length > 0; i++) {
        session.advance({ skip: true });
      }
      advanceYouTube(guildId, { skip: true });
      const next = ytSessions.get(guildId)?.current;
      return interaction.reply(
        next ? `⏭️ Weiter mit **${next.title}**.` : "⏭️ YouTube-Liste ist zu Ende."
      );
    }
    case "back": {
      const count = interaction.options.getInteger("anzahl") ?? 1;
      for (let i = 0; i < count; i++) session.back();
      playYouTubeTrack(guildId, session.current);
      return interaction.reply(`⏮️ **${session.current.title}**`);
    }
    case "loop": {
      const order = ["stop", "all", "one"];
      session.loop =
        interaction.options.getString("modus") ??
        order[(order.indexOf(session.loop) + 1) % order.length];
      return interaction.reply(
        {
          one: "🔂 Wiederhole **einen Titel**.",
          all: "🔁 Wiederhole **alle**.",
          stop: "➡️ Wiederholung **aus**.",
        }[session.loop]
      );
    }
    case "volume": {
      const sub = interaction.options.getSubcommand();
      const delta = (interaction.options.getInteger("anzahl") ?? 1) * 10;
      const target =
        sub === "set"
          ? interaction.options.getInteger("prozent", true)
          : session.volume + (sub === "up" ? delta : -delta);
      const v = session.setVolume(target);
      // Gleiche Lautstaerke behalten, wenn danach Nintendo Music weiterlaeuft.
      browserHandle?.setVolume(v).catch(() => {});
      return interaction.reply(`🎚️ Lautstärke: ${v}%`);
    }
    case "queue": {
      if (interaction.options.getString("aktion", true) === "clear") {
        session.queue.length = 0;
        return interaction.reply("🧹 YouTube-Warteschlange geleert.");
      }
      const q = interaction.options.getString("name");
      if (!q) {
        return interaction.reply({
          content: "Zum **Einreihen** brauche ich einen Titel (Option `name`).",
          flags: MessageFlags.Ephemeral,
        });
      }
      await interaction.deferReply();
      const tracks = await resolveTracks(q).catch((err) => {
        console.error("[youtube] Suche fehlgeschlagen:", err.message);
        return [];
      });
      if (tracks.length === 0) {
        return interaction.editReply(`Nichts für **${q.slice(0, 200)}** gefunden.`);
      }
      session.add(tracks);
      // Waehrend der Suche kann der letzte Titel geendet haben.
      if (ytSessions.get(guildId) !== session) {
        return interaction.editReply(
          "Die YouTube-Liste war gerade zu Ende. Starte neu mit `/youtube`."
        );
      }
      return interaction.editReply({
        embeds: [trackEmbed("➕ Eingereiht", tracks[0])],
      });
    }
  }
}

// --- 24/7-Dauerbetrieb -----------------------------------------------------
// Persistenter Channel: per /stay gesetzt, beim Start automatisch betreten,
// bei Trennung automatisch wieder verbunden. Gespeichert in autojoin.json.
const autojoinPath = path.join(dataDir, "autojoin.json");
const persistentGuilds = new Set(); // guildIds, die 24/7 bleiben sollen
const stayAutoPaused = new Set(); // guildIds, deren Wiedergabe wegen leerem Talk pausiert wurde

function loadAutojoin() {
  try {
    return JSON.parse(fs.readFileSync(autojoinPath, "utf8"));
  } catch {
    return null;
  }
}
function saveAutojoin(data) {
  try {
    fs.writeFileSync(autojoinPath, JSON.stringify(data, null, 2));
  } catch (err) {
    console.error("[autojoin] Speichern fehlgeschlagen:", err.message);
  }
}
function clearAutojoin(guildId) {
  persistentGuilds.delete(guildId);
  stayAutoPaused.delete(guildId);
  const aj = loadAutojoin();
  if (aj && aj.guildId === guildId) {
    try {
      fs.unlinkSync(autojoinPath);
    } catch {
      /* egal */
    }
  }
}

function getCurrentVoiceChannelId(guild) {
  const connection = getVoiceConnection(guild.id);
  return connection?.joinConfig?.channelId ?? guild.members.me?.voice?.channelId ?? null;
}

function countHumanMembersInVoiceChannel(guild, channelId) {
  if (!channelId) return 0;
  return guild.voiceStates.cache.filter(
    (vs) => vs.channelId === channelId && !vs.member?.user.bot
  ).size;
}

async function syncStayAudioState(guildId) {
  if (!persistentGuilds.has(guildId)) return;
  // Laeuft YouTube, wird der Player angehalten, sonst der Browser.
  const player = ytSessions.has(guildId) ? players.get(guildId) : null;
  const h = player
    ? { pause: () => player.pause(), play: () => player.unpause() }
    : browserHandle;
  if (!h) return;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) return;

  const channelId = getCurrentVoiceChannelId(guild);
  const humanCount = countHumanMembersInVoiceChannel(guild, channelId);
  const autoPaused = stayAutoPaused.has(guildId);

  try {
    if (humanCount === 0 && !autoPaused) {
      await h.pause();
      stayAutoPaused.add(guildId);
      console.log(`[stay] Pausiert: kein Mensch mehr in ${channelId ?? "Voice"}.`);
    } else if (humanCount > 0 && autoPaused) {
      await h.play();
      stayAutoPaused.delete(guildId);
      console.log(`[stay] Fortgesetzt: wieder ${humanCount} Mensch(en) im Voice.`);
    }
  } catch (err) {
    console.error(`[stay] Auto-Pause/Resume fehlgeschlagen (${guildId}):`, err.message);
  }
}

// Gemeinsame Join-/Stream-Logik fuer /join, /stay und Auto-Join.
// Wirft bei Fehler (z. B. Browser-Start) -> Aufrufer faengt.
// withBrowser=false (nur /youtube): beitreten, ohne den Browser zu starten.
const wiredConnections = new WeakSet(); // Verbindungen mit Disconnect-Handler
async function joinAndStream(
  guild,
  voiceChannel,
  textChannel,
  { withBrowser = true } = {}
) {
  const guildId = guild.id;
  if (browserEnabled && withBrowser) await ensureBrowser();

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId,
    adapterCreator: guild.voiceAdapterCreator,
    selfDeaf: false,
  });
  await entersState(connection, VoiceConnectionStatus.Ready, 20_000);

  // Zweites /join im selben Server: alten Player stilllegen, sonst nehmen sich
  // beide gegenseitig die Aufnahme weg.
  const oldPlayer = players.get(guildId);
  if (oldPlayer) {
    oldPlayer.removeAllListeners(AudioPlayerStatus.Idle);
    oldPlayer.stop(true);
  }

  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Play },
  });
  player.on(AudioPlayerStatus.Idle, (oldState) =>
    onPlayerIdle(guildId, oldState.playbackDuration ?? 0)
  );
  player.on("error", (err) => console.error("[player]", err.message));
  players.set(guildId, player);
  connection.subscribe(player);

  const ytTrack = ytSessions.get(guildId)?.current;
  if (ytTrack) playYouTubeTrack(guildId, ytTrack); // z. B. nach Reconnect
  else if (withBrowser) player.play(createCaptureResource(guildId));

  // Channel fuer die "Spielt gerade"-Karte merken – aber NICHT starten.
  // Das Tracking beginnt erst, wenn wirklich etwas abgespielt wird (/play, /track).
  if (browserEnabled && textChannel) npChannels.set(guildId, textChannel);

  if (wiredConnections.has(connection)) return voiceChannel.name;
  wiredConnections.add(connection);
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    if (persistentGuilds.has(guildId)) {
      // 24/7: erst auf automatischen Reconnect warten, sonst neu beitreten.
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
        // verbindet sich selbst neu -> nichts tun
      } catch {
        try {
          connection.destroy();
        } catch {
          /* egal */
        }
        stopCapture(guildId);
        setTimeout(() => rejoinPersistent(guildId), 5_000);
      }
    } else {
      dropYouTube(guildId);
      stopCapture(guildId);
      clearNowPlayingFor(guildId);
      stopBrowserIfIdle();
    }
  });

  if (persistentGuilds.has(guildId)) {
    setTimeout(() => syncStayAudioState(guildId), 1000);
  }

  return voiceChannel.name;
}

// Persistenten Channel (erneut) betreten – fuer Auto-Join beim Start und Rejoin.
// playDefault=true (nur beim Start): danach die Default-Playlist anspielen.
async function rejoinPersistent(guildId, playDefault = false) {
  const aj = loadAutojoin();
  if (!aj || aj.guildId !== guildId) return;
  try {
    const guild = await client.guilds.fetch(aj.guildId);
    const voiceChannel = await guild.channels.fetch(aj.channelId);
    const textChannel = aj.textChannelId
      ? await guild.channels.fetch(aj.textChannelId).catch(() => null)
      : null;
    await joinAndStream(guild, voiceChannel, textChannel);
    console.log(`[autojoin] Verbunden mit "${voiceChannel.name}".`);

    // Nach dem Start (nicht bei Reconnects) die Default-Playlist anspielen,
    // damit nach einem Neustart sofort Musik laeuft.
    if (playDefault && browserEnabled && browserHandle) {
      if (!defaultPlaylist) {
        console.log(
          "[autojoin] Keine browser.defaultPlaylist gesetzt – kein Auto-Play."
        );
      } else {
        startNowPlaying();
        // Direkt nach dem Start ist die Seite oft noch nicht bereit
        // (Login/Onboarding lädt) -> warten und mehrfach versuchen.
        for (let attempt = 1; attempt <= 3; attempt++) {
          await new Promise((r) => setTimeout(r, 3000));
          try {
            const title = await browserHandle.playPlaylist(defaultPlaylist);
            if (title) {
              console.log(`[autojoin] Default-Playlist gestartet: "${title}".`);
              break;
            }
            console.warn(
              `[autojoin] Default-Playlist Versuch ${attempt}/3 ohne Treffer…`
            );
          } catch (err) {
            console.warn(
              `[autojoin] Default-Playlist Versuch ${attempt}/3: ${err.message}`
            );
          }
        }
      }
    }
  } catch (err) {
    console.error(
      "[autojoin] Rejoin fehlgeschlagen, neuer Versuch in 30s:",
      err.message
    );
    setTimeout(() => rejoinPersistent(guildId, playDefault), 30_000);
  }
}

// Beim Start den gespeicherten 24/7-Channel automatisch betreten + Default-Playlist.
async function autojoinOnStart() {
  const aj = loadAutojoin();
  if (!aj) return;
  persistentGuilds.add(aj.guildId);
  await rejoinPersistent(aj.guildId, true);
}

// --- Discord-Client --------------------------------------------------------
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
  ],
});

// Fuer /track und /title: wo gesucht wird.
const sourceOption = (o) =>
  o
    .setName("quelle")
    .setDescription("Wo suchen? (Standard: Nintendo Music)")
    .setRequired(false)
    .addChoices(
      { name: "Nintendo Music", value: "nintendo" },
      { name: "YouTube", value: "youtube" }
    );

const commands = [
  new SlashCommandBuilder()
    .setName("join")
    .setDescription("Bot betritt deinen Voice-Channel und streamt das Browser-Audio"),
  new SlashCommandBuilder()
    .setName("leave")
    .setDescription("Bot verlaesst den Voice-Channel und stoppt den Stream"),
  new SlashCommandBuilder()
    .setName("stay")
    .setDescription("Bot bleibt dauerhaft (24/7) in deinem Voice-Channel"),
  new SlashCommandBuilder()
    .setName("unstay")
    .setDescription("Beendet den 24/7-Modus, ohne den Bot direkt zu trennen"),
  new SlashCommandBuilder()
    .setName("status")
    .setDescription("Zeigt, ob gerade gestreamt wird"),
  new SlashCommandBuilder()
    .setName("ping")
    .setDescription("Mini-Test: antwortet mit Pong"),
  new SlashCommandBuilder()
    .setName("play")
    .setDescription("Wiedergabe fortsetzen – oder mit Titel: suchen und abspielen")
    .addStringOption((o) =>
      o
        .setName("titel")
        .setDescription("Optional: Titel suchen und abspielen")
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("pause")
    .setDescription("Wiedergabe pausieren"),
  new SlashCommandBuilder()
    .setName("skip")
    .setDescription("Naechster Track (optional mit Anzahl)")
    .addIntegerOption((o) =>
      o
        .setName("anzahl")
        .setDescription("Wie viele Titel ueberspringen?")
        .setRequired(false)
        .setMinValue(1)
        .setMaxValue(50)
    ),
  new SlashCommandBuilder()
    .setName("back")
    .setDescription("Vorheriger Track (optional mit Anzahl)")
    .addIntegerOption((o) =>
      o
        .setName("anzahl")
        .setDescription("Wie viele Titel zurueck?")
        .setRequired(false)
        .setMinValue(1)
        .setMaxValue(50)
    ),
  new SlashCommandBuilder()
    .setName("loop")
    .setDescription("Wiederholung: ein Titel / alle / aus (ohne Auswahl: durchschalten)")
    .addStringOption((o) =>
      o
        .setName("modus")
        .setDescription("Wiederhol-Modus")
        .addChoices(
          { name: "Ein Titel", value: "one" },
          { name: "Alle", value: "all" },
          { name: "Aus", value: "stop" }
        )
    ),
  new SlashCommandBuilder()
    .setName("volume")
    .setDescription("Lautstaerke aendern")
    .addSubcommand((s) =>
      s
        .setName("up")
        .setDescription("Lauter")
        .addIntegerOption((o) =>
          o
            .setName("anzahl")
            .setDescription("Wie viele 10%-Schritte lauter?")
            .setRequired(false)
            .setMinValue(1)
            .setMaxValue(10)
        )
    )
    .addSubcommand((s) =>
      s
        .setName("down")
        .setDescription("Leiser")
        .addIntegerOption((o) =>
          o
            .setName("anzahl")
            .setDescription("Wie viele 10%-Schritte leiser?")
            .setRequired(false)
            .setMinValue(1)
            .setMaxValue(10)
        )
    )
    .addSubcommand((s) =>
      s
        .setName("set")
        .setDescription("Lautstaerke direkt setzen")
        .addIntegerOption((o) =>
          o
            .setName("prozent")
            .setDescription("Ziel-Lautstaerke in Prozent")
            .setRequired(true)
            .setMinValue(0)
            .setMaxValue(100)
        )
    ),
  new SlashCommandBuilder()
    .setName("track")
    .setDescription("Titel suchen und abspielen")
    .addStringOption((o) =>
      o.setName("name").setDescription("Titel oder Suchbegriff").setRequired(true)
    )
    .addStringOption(sourceOption),
  new SlashCommandBuilder()
    .setName("title")
    .setDescription("Titel suchen und abspielen (Alias zu /track)")
    .addStringOption((o) =>
      o.setName("name").setDescription("Titel oder Suchbegriff").setRequired(true)
    )
    .addStringOption(sourceOption),
  new SlashCommandBuilder()
    .setName("queue")
    .setDescription("Warteschlange verwalten: einreihen oder leeren")
    .addStringOption((o) =>
      o
        .setName("aktion")
        .setDescription("Was tun?")
        .setRequired(true)
        .addChoices(
          { name: "Einreihen", value: "add" },
          { name: "Leeren", value: "clear" }
        )
    )
    .addStringOption((o) =>
      o
        .setName("name")
        .setDescription("Titel/Suchbegriff (nur bei Einreihen)")
        .setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName("playlist")
    .setDescription("Playlist suchen und abspielen")
    .addStringOption((o) =>
      o.setName("name").setDescription("Playlist-Name").setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName("animalcrossing")
    .setDescription("Animal Crossing: New Horizons passend zur aktuellen Uhrzeit")
    .addStringOption((o) =>
      o
        .setName("wetter")
        .setDescription("Welche Fassung? (Standard: Sonne)")
        .setRequired(false)
        .addChoices(
          { name: "Sonne", value: "sonne" },
          { name: "Regen", value: "regen" },
          { name: "Schnee", value: "schnee" }
        )
    ),
  new SlashCommandBuilder()
    .setName("youtube")
    .setDescription("YouTube ohne Werbung abspielen (auch SoundCloud-/Bandcamp-Links u. a.)")
    .addStringOption((o) =>
      o
        .setName("link")
        .setDescription("Link zu einem Video oder einer Playlist")
        .setRequired(false)
    )
    .addStringOption((o) =>
      o
        .setName("suche")
        .setDescription("Oder: Titel suchen")
        .setRequired(false)
    )
    .addBooleanOption((o) =>
      o
        .setName("playlist")
        .setDescription("Video-Link aus einer Playlist: ganze Playlist spielen")
        .setRequired(false)
    )
    .addBooleanOption((o) =>
      o
        .setName("sofort")
        .setDescription("Sofort abspielen statt hinten einreihen")
        .setRequired(false)
    ),
].map((c) => c.toJSON());

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(config.token);
  const appId = client.application.id;

  if (config.guildId && !config.guildId.startsWith("OPTIONAL")) {
    // Fester Test-Server: Guild-Commands, sofort verfuegbar.
    await rest.put(Routes.applicationGuildCommands(appId, config.guildId), {
      body: commands,
    });
    console.log("Slash-Commands fuer Guild", config.guildId, "registriert.");
    return;
  }

  // Kein fester guildId -> in JEDEN aktuellen Server direkt registrieren.
  // Guild-Commands erscheinen SOFORT (globale braeuchten bis zu ~1 h).
  // Alte globale Commands entfernen, damit keine Duplikate entstehen.
  await rest.put(Routes.applicationCommands(appId), { body: [] }).catch(() => {});

  const guilds = await client.guilds.fetch();
  let ok = 0;
  for (const [gid] of guilds) {
    try {
      await rest.put(Routes.applicationGuildCommands(appId, gid), {
        body: commands,
      });
      ok++;
    } catch (err) {
      console.error(`Command-Registrierung fuer Guild ${gid}:`, err.message);
    }
  }
  console.log(`Slash-Commands fuer ${ok} Server registriert (sofort verfuegbar).`);
}

// Tritt der Bot einem neuen Server bei, dort die Commands sofort registrieren.
client.on(Events.GuildCreate, async (guild) => {
  if (config.guildId && !config.guildId.startsWith("OPTIONAL")) return;
  try {
    const rest = new REST({ version: "10" }).setToken(config.token);
    await rest.put(
      Routes.applicationGuildCommands(client.application.id, guild.id),
      { body: commands }
    );
    console.log(`Slash-Commands fuer neuen Server "${guild.name}" registriert.`);
  } catch (err) {
    console.error("Command-Registrierung (GuildCreate):", err.message);
  }
});

// Auf Linux/Pi den PulseAudio null-sink anlegen, falls noch nicht vorhanden.
function ensureLinuxSink() {
  if (process.platform === "win32" || !browserEnabled) return;
  const sink = browserCfg.audioSink || "ntmusic";
  try {
    const { execSync } = require("node:child_process");
    const sinks = execSync("pactl list short sinks", { encoding: "utf8" });
    if (!sinks.split(/\s+/).includes(sink)) {
      execSync(
        `pactl load-module module-null-sink sink_name=${sink} ` +
          `sink_properties=device.description=${sink}`
      );
      console.log(`[audio] PulseAudio null-sink "${sink}" angelegt.`);
    } else {
      console.log(`[audio] PulseAudio null-sink "${sink}" vorhanden.`);
    }
  } catch (err) {
    console.warn(
      "[audio] Konnte null-sink nicht anlegen (laeuft PulseAudio/pactl?):",
      err.message
    );
  }
}

client.once(Events.ClientReady, async (c) => {
  console.log(`Eingeloggt als ${c.user.tag}`);
  ensureLinuxSink();
  try {
    await registerCommands();
  } catch (err) {
    console.error("Konnte Slash-Commands nicht registrieren:", err);
  }
  // Falls ein 24/7-Channel gesetzt ist (/stay), automatisch betreten.
  autojoinOnStart().catch((err) =>
    console.error("[autojoin] Start-Join fehlgeschlagen:", err.message)
  );
  console.log("Bereit. Tipp: /join in einem Voice-Channel ausfuehren.");
});

client.on(Events.InteractionCreate, async (interaction) => {
  // Auswahlmenue bei Mehrfachtreffern (aus /track, /title bzw. /queue add).
  if (
    interaction.isStringSelectMenu() &&
    interaction.customId.startsWith("sel:")
  ) {
    await interaction.deferUpdate();
    const selId = interaction.customId.slice("sel:".length);
    const pending = pendingSelections.get(selId);
    const h = browserHandle;
    if (!pending || !h) {
      return interaction.editReply({
        content: "Auswahl abgelaufen – bitte neu suchen.",
        components: [],
      });
    }
    pendingSelections.delete(selId);
    const index = parseInt(interaction.values[0], 10) || 0;
    try {
      startNowPlaying();
      if (pending.mode === "queue") {
        const res = await h.queueResultIndex(pending.query, index);
        return interaction.editReply({
          content: res?.loopSwitched
            ? "🔁 Wiederholung von *ein Titel* auf *alle* umgestellt."
            : null,
          embeds: res ? [trackEmbed("➕ Als Nächstes", res)] : [],
          components: [],
        });
      }
      endYouTube(interaction.guildId);
      const info = await h.playResultIndex(pending.query, index);
      return interaction.editReply({
        content: null,
        embeds: info ? [trackEmbed("🔎 Spielt jetzt", info)] : [],
        components: [],
      });
    } catch (err) {
      console.error("[select] fehlgeschlagen:", err);
      return interaction.editReply({
        content: "Aktion fehlgeschlagen.",
        components: [],
      });
    }
  }

  if (!interaction.isChatInputCommand()) return;
  if (!interaction.inGuild()) {
    return interaction.reply({
      content: "Das geht nur auf einem Server, nicht in DMs.",
      flags: MessageFlags.Ephemeral,
    });
  }

  const guildId = interaction.guildId;

  if (interaction.commandName === "status") {
    const playing = activeFfmpeg.has(guildId);
    const yt = ytSessions.get(guildId);
    return interaction.reply({
      content: yt?.current
        ? `YouTube: **${yt.current.title}** (${yt.queue.length} in der Warteschlange). 🎵`
        : playing
          ? "Streame gerade. 🎵"
          : "Streame gerade nichts.",
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.commandName === "ping") {
    return interaction.reply({
      content: "Pong! 🏓",
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.commandName === "youtube") {
    return handleYouTubeCommand(interaction).catch((err) =>
      console.error("[youtube] Befehl fehlgeschlagen:", err)
    );
  }
  const ytRequest = youTubeRequest(interaction);
  if (ytRequest) {
    return startYouTube(interaction, ytRequest).catch((err) =>
      console.error("[youtube] Start fehlgeschlagen:", err)
    );
  }
  if (isYouTubeControl(interaction)) {
    return handleYouTubeControl(interaction).catch((err) =>
      console.error("[youtube] Steuerung fehlgeschlagen:", err)
    );
  }

  // --- Player-Steuerung (benoetigt den laufenden Hintergrund-Browser) ------
  const playerCommands = new Set([
    "play",
    "pause",
    "skip",
    "back",
    "loop",
    "volume",
    "track",
    "title",
    "queue",
    "playlist",
    "animalcrossing",
  ]);
  if (playerCommands.has(interaction.commandName)) {
    if (!browserEnabled) {
      return interaction.reply({
        content: "Browser-Steuerung ist aus (config.browser.enabled = false).",
        flags: MessageFlags.Ephemeral,
      });
    }
    const h = browserHandle;
    if (!h) {
      return interaction.reply({
        content: "Es laeuft nichts. Fuehr erst /join aus.",
        flags: MessageFlags.Ephemeral,
      });
    }
    // Sofort deferren: auf dem Pi koennen die page.evaluate-Aufrufe laenger als
    // die 3-Sekunden-Frist von Discord dauern ("Anwendung reagiert nicht").
    await interaction.deferReply();
    // "Spielt gerade"-Tracking erst hier starten (nicht schon bei /join). Die
    // Karte erscheint ohnehin nur, sobald wirklich ein Track laeuft.
    startNowPlaying();
    // Diagnose: kurz nach einem Play-Befehl den Media-Status loggen.
    if (["play", "track", "playlist", "animalcrossing"].includes(interaction.commandName)) {
      setTimeout(() => h.diag().catch(() => {}), 6000);
    }
    try {
      switch (interaction.commandName) {
        case "play": {
          const titel = interaction.options.getString("titel");
          if (titel) {
            // Mit Titel: suchen und abspielen (wie /track).
            endYouTube(guildId);
            const res = await h.search(titel);
            if (!res) {
              return interaction.editReply(
                `Nichts Abspielbares fuer **${titel}** gefunden.`
              );
            }
            return interaction.editReply({
              embeds: [trackEmbed("🔎 Spielt jetzt", res)],
            });
          }
          // Ohne Titel: nur fortsetzen.
          await h.play();
          return interaction.editReply("▶️ Weiter geht's.");
        }
        case "pause":
          await h.pause();
          return interaction.editReply("⏸️ Pausiert.");
        case "skip":
        case "back": {
          const count = interaction.options.getInteger("anzahl") ?? 1;
          const step = interaction.commandName === "skip" ? "next" : "prev";
          const label = interaction.commandName === "skip" ? "⏭️" : "⏮️";
          let ok = false;
          for (let i = 0; i < count; i++) {
            ok = await h[step]();
            if (!ok) break;
            if (i < count - 1) await new Promise((r) => setTimeout(r, 300));
          }
          if (!ok) {
            return interaction.editReply(
              interaction.commandName === "skip"
                ? "Skip-Button nicht gefunden."
                : "Zurueck-Button nicht gefunden."
            );
          }
          return interaction.editReply(
            count === 1
              ? `${label} ${interaction.commandName === "skip" ? "Naechster" : "Vorheriger"} Track.`
              : `${label} ${count} Tracks ${interaction.commandName === "skip" ? "uebersprungen" : "zurueckgesprungen"}.`
          );
        }
        case "loop": {
          const mode = interaction.options.getString("modus");
          if (mode) {
            const ok = await h.setLoop(mode);
            const label = {
              one: "🔂 Wiederhole **einen Titel**.",
              all: "🔁 Wiederhole **alle**.",
              stop: "➡️ Wiederholung **aus**.",
            }[mode];
            return interaction.editReply(
              ok
                ? label
                : "Konnte den Modus nicht setzen (Repeat-Button/Label pruefen, Log)."
            );
          }
          const ok = await h.cycleLoop();
          return interaction.editReply(
            ok ? "🔁 Wiederholung umgeschaltet." : "Loop-Button nicht gefunden."
          );
        }
        case "volume": {
          const sub = interaction.options.getSubcommand();
          if (sub === "set") {
            const pct = interaction.options.getInteger("prozent", true);
            const v = await h.setVolume(pct);
            return interaction.editReply(`🎚️ Lautstaerke: ${v}%`);
          }
          const steps = interaction.options.getInteger("anzahl") ?? 1;
          const delta = sub === "up" ? steps * 10 : -steps * 10;
          const v = await h.nudgeVolume(delta);
          return interaction.editReply(
            sub === "up"
              ? `🔊 Lautstaerke: ${v}% (+${steps * 10}%)`
              : `🔉 Lautstaerke: ${v}% (-${steps * 10}%)`
          );
        }
        case "track":
        case "title": {
          const q = interaction.options.getString("name", true);
          const results = await h.searchResults(q, 5);
          if (!results || results.length === 0) {
            return interaction.editReply(
              `Kein abspielbarer Titel fuer **${q}** gefunden.`
            );
          }
          // Genau ein Treffer -> direkt abspielen.
          if (results.length === 1) {
            endYouTube(guildId);
            const info = await h.playResultIndex(q, 0);
            return interaction.editReply({
              embeds: [trackEmbed("🔎 Spielt jetzt", info || results[0])],
            });
          }
          // Mehrere Treffer -> Auswahlmenue (Modus: abspielen).
          return interaction.editReply(makeSelectionReply(q, results, "play"));
        }
        case "queue": {
          const aktion = interaction.options.getString("aktion", true);
          if (aktion === "clear") {
            const ok = await h.clearQueue();
            return interaction.editReply(
              ok
                ? "🧹 Warteschlange geleert."
                : "Warteschlange konnte nicht geleert werden (Button/Menü nicht gefunden)."
            );
          }
          // aktion === "add"
          const q = interaction.options.getString("name");
          if (!q) {
            return interaction.editReply(
              "Fuer **Einreihen** brauche ich einen Titel/Suchbegriff (Option `name`)."
            );
          }
          const results = await h.searchResults(q, 5);
          if (!results || results.length === 0) {
            return interaction.editReply(
              `Kein einreihbarer Titel fuer **${q}** gefunden.`
            );
          }
          // Genau ein Treffer -> direkt einreihen.
          if (results.length === 1) {
            const res = await h.queueResultIndex(q, 0);
            if (!res) {
              return interaction.editReply(
                `Kein einreihbarer Titel fuer **${q}** gefunden.`
              );
            }
            const content = res.loopSwitched
              ? "🔁 Wiederholung von *ein Titel* auf *alle* umgestellt."
              : undefined;
            return interaction.editReply({
              content,
              embeds: [trackEmbed("➕ Als Nächstes", res)],
            });
          }
          // Mehrere Treffer -> Auswahlmenue (Modus: einreihen).
          return interaction.editReply(makeSelectionReply(q, results, "queue"));
        }
        case "playlist": {
          const q = interaction.options.getString("name", true);
          endYouTube(guildId);
          const title = await h.playPlaylist(q);
          return interaction.editReply(
            title
              ? `📃 Spiele Playlist **${title}**.`
              : `Playlist **${q}** nicht gefunden oder nicht abspielbar.`
          );
        }
        case "animalcrossing": {
          const weather = interaction.options.getString("wetter") ?? "sonne";
          endYouTube(guildId);
          const info = await h.playHourly(weather);
          if (!info) {
            return interaction.editReply(
              "Die Stundenmusik ließ sich nicht starten. Details stehen im Bot-Log."
            );
          }
          const icon = { sonne: "☀️", regen: "🌧️", schnee: "❄️" }[weather];
          return interaction.editReply({
            embeds: [trackEmbed(`${icon} Animal Crossing nach Uhrzeit`, info)],
          });
        }
      }
    } catch (err) {
      console.error("[player] Befehl fehlgeschlagen:", err);
      const msg = "Fehler bei der Steuerung. Details im Bot-Log.";
      return interaction.deferred
        ? interaction.editReply(msg)
        : interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
    }
  }

  if (interaction.commandName === "leave") {
    const connection = getVoiceConnection(guildId);
    clearAutojoin(guildId); // 24/7-Modus beenden, sonst Auto-Rejoin
    dropYouTube(guildId);
    stopCapture(guildId);
    clearNowPlayingFor(guildId);
    stopBrowserIfIdle();
    if (connection) {
      connection.destroy();
      return interaction.reply("Channel verlassen, Stream gestoppt. 👋");
    }
    return interaction.reply({
      content: "Ich bin in keinem Voice-Channel.",
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.commandName === "unstay") {
    const hadStay = persistentGuilds.has(guildId) || loadAutojoin()?.guildId === guildId;
    const connection = getVoiceConnection(guildId);
    clearAutojoin(guildId);
    dropYouTube(guildId);
    stopCapture(guildId);
    clearNowPlayingFor(guildId);
    stopBrowserIfIdle();

    if (connection) {
      connection.destroy();
      return interaction.reply(
        hadStay
          ? "24/7-Modus beendet, Bot getrennt. 👋"
          : "Bot getrennt. 👋"
      );
    }

    return interaction.reply({
      content: hadStay
        ? "24/7-Modus beendet, aber ich war gerade in keinem Voice-Channel."
        : "24/7-Modus ist hier gerade nicht aktiv.",
      flags: MessageFlags.Ephemeral,
    });
  }

  if (interaction.commandName === "join" || interaction.commandName === "stay") {
    const stay = interaction.commandName === "stay";
    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) {
      return interaction.reply({
        content: `Geh erst in einen Voice-Channel, dann /${interaction.commandName}.`,
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply();

    try {
      if (stay) {
        // 24/7 merken (auch fuer Auto-Join nach Neustart) BEVOR wir joinen,
        // damit der Disconnect-Handler den Rejoin uebernimmt.
        persistentGuilds.add(guildId);
        saveAutojoin({
          guildId,
          channelId: voiceChannel.id,
          textChannelId: interaction.channel?.id ?? null,
        });
      }

      await joinAndStream(interaction.guild, voiceChannel, interaction.channel);

      if (stay) {
        await syncStayAudioState(guildId);
      }

      await interaction.editReply(
        stay
          ? `📌 Bleibe jetzt **24/7** in **${voiceChannel.name}** (auch nach Neustart). 🎶`
          : `**${voiceChannel.name}** wurde beigetreten. 🎶`
      );
    } catch (err) {
      console.error(`${interaction.commandName} fehlgeschlagen:`, err);
      if (stay) clearAutojoin(guildId);
      stopCapture(guildId);
      getVoiceConnection(guildId)?.destroy();
      // Browser-Start-Fehler gesondert melden (haeufigste Ursache: kein Login).
      const browserIssue = /playwright|chromium|widevine|executablePath/i.test(
        err?.message || ""
      );
      await interaction.editReply(
        browserIssue
          ? "Konnte den Hintergrund-Browser nicht starten. Eingeloggt? " +
              "Einmal `npm run browser:login`. Details im Bot-Log."
          : "Konnte nicht beitreten / streamen. Details stehen im Bot-Log."
      );
    }
  }
});

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guildId = newState.guild.id;
  if (!persistentGuilds.has(guildId)) return;

  const connection = getVoiceConnection(guildId);
  const channelId = connection?.joinConfig?.channelId;
  if (!channelId) return;

  const oldChannelId = oldState.channelId;
  const newChannelId = newState.channelId;
  const affected = oldChannelId === channelId || newChannelId === channelId;
  if (!affected) return;

  setTimeout(() => syncStayAudioState(guildId), 750);
});

// Sobald eine neue Nachricht im Now-Playing-Channel auftaucht, die Karte
// wieder nach ganz unten holen (ausser es ist die Karte selbst).
client.on(Events.MessageCreate, (message) => {
  const gid = message.guildId;
  if (!gid || !npChannels.has(gid)) return;
  if (message.channelId !== npChannels.get(gid).id) return;
  if (isNpCard(message)) return;
  scheduleRestick(gid);
});

// --- Sauberes Beenden ------------------------------------------------------
async function shutdown() {
  stopNowPlaying();
  for (const id of [...ytSessions.keys()]) dropYouTube(id);
  for (const id of activeFfmpeg.keys()) stopCapture(id);
  await stopBrowser().catch(() => {});
  client.destroy();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

client.login(config.token);
