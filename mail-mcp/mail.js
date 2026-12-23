// ---------------------------------------------------------------------------
//  mail.js – IMAP-Zugriff fuer den MCP-Server.
//
//  Bewusst NICHT enthalten: Loeschen und Senden. Verschieben in Papierkorb oder
//  Spam wird abgelehnt, weil Anbieter diese Ordner automatisch leeren.
//  Jeder Aufruf oeffnet eine eigene, verschluesselte Verbindung.
// ---------------------------------------------------------------------------
const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");

const MAX_UIDS = 200;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
// Uebergrosses HTML kann den Parser sekundenlang blockieren (auf dem Pi laenger).
const MAX_HTML_CHARS = 500_000;

// Fuer Server, die Papierkorb/Spam nicht per SPECIAL-USE kennzeichnen.
const TRASH_NAMES =
  /^(trash|bin|deleted|deleted (items|messages)|papierkorb|gel(ö|oe)scht|gel(ö|oe)schte (objekte|elemente)|spam|junk|junk[- ]?e?-?mail|spamverdacht|unerw(ü|ue)nscht)$/i;

/** Fehler, dessen Text Claude sehen darf. */
class MailError extends Error {}

function isTrash(box) {
  if (box.specialUse === "\\Trash" || box.specialUse === "\\Junk") return true;
  // Auch Unterordner wie "Papierkorb/Alt" zaehlen.
  const parts = box.delimiter ? box.path.split(box.delimiter) : [box.path];
  return parts.some((p) => TRASH_NAMES.test(p.trim()));
}

async function withClient(account, fn) {
  const client = new ImapFlow({
    host: account.host,
    port: account.port,
    secure: true,
    auth: { user: account.user, pass: account.password },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
  // Ohne Listener wuerde ein Verbindungsabbruch den ganzen Prozess beenden.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (err) {
    client.close();
    if (err.authenticationFailed) {
      throw new MailError(
        `Login bei "${account.name}" abgelehnt (Passwort/App-Passwort pruefen, IMAP beim Anbieter aktiviert?).`
      );
    }
    throw new MailError(`"${account.name}" nicht erreichbar: ${err.message}`);
  }
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => client.close());
  }
}

async function withFolder(account, folder, fn, { readOnly = true } = {}) {
  return withClient(account, async (client) => {
    const box = findFolder(await client.list(), folder);
    if (!box) throw new MailError(`Ordner "${folder}" gibt es nicht.`);
    const lock = await client.getMailboxLock(box.path, { readOnly });
    try {
      return await fn(client, box);
    } finally {
      lock.release();
    }
  });
}

/** Exakter Pfad gewinnt, sonst eindeutiger Ordnername ohne Gross/klein. */
function findFolder(boxes, wanted) {
  const exact = boxes.find((b) => b.path === wanted);
  if (exact) return exact;
  const w = wanted.toLowerCase();
  const loose = boxes.filter(
    (b) => b.path.toLowerCase() === w || b.name.toLowerCase() === w
  );
  if (loose.length > 1) {
    throw new MailError(
      `Ordner "${wanted}" ist nicht eindeutig: ${loose.map((b) => b.path).join(", ")}`
    );
  }
  return loose[0] ?? null;
}

const address = (list) =>
  (list ?? [])
    .map((a) => (a.name ? `${a.name} <${a.address}>` : a.address))
    .join(", ");

async function listFolders(account) {
  return withClient(account, async (client) => {
    const boxes = await client.list({
      statusQuery: { messages: true, unseen: true },
    });
    return boxes.map((b) => ({
      path: b.path,
      messages: b.status?.messages,
      unseen: b.status?.unseen,
      ...(b.specialUse ? { specialUse: b.specialUse } : {}),
      ...(isTrash(b) ? { moveTargetAllowed: false } : {}),
    }));
  });
}

async function listMessages(account, opts) {
  const { folder, limit, before_uid, unseen_only, since_days, from, subject } = opts;
  return withFolder(account, folder, async (client) => {
    const query = {};
    if (unseen_only) query.seen = false;
    if (since_days) query.since = new Date(Date.now() - since_days * 86_400_000);
    if (from) query.from = from;
    if (subject) query.subject = subject;
    if (Object.keys(query).length === 0) query.all = true;

    let uids = (await client.search(query, { uid: true })) || [];
    const total = uids.length;
    if (before_uid) uids = uids.filter((u) => u < before_uid);
    uids.sort((a, b) => b - a); // neueste zuerst
    const page = uids.slice(0, limit);

    const messages = [];
    if (page.length > 0) {
      for await (const m of client.fetch(
        page,
        { uid: true, envelope: true, flags: true, size: true },
        { uid: true }
      )) {
        messages.push({
          uid: m.uid,
          date: m.envelope?.date?.toISOString?.() ?? null,
          from: address(m.envelope?.from),
          to: address(m.envelope?.to),
          subject: m.envelope?.subject ?? "",
          seen: m.flags.has("\\Seen"),
          flagged: m.flags.has("\\Flagged"),
          answered: m.flags.has("\\Answered"),
        });
      }
    }
    messages.sort((a, b) => b.uid - a.uid);
    return {
      total,
      messages,
      next_before_uid: uids.length > page.length ? page[page.length - 1] : null,
    };
  });
}

async function readMessage(account, { folder, uid, max_chars }) {
  return withFolder(account, folder, async (client) => {
    // imapflow liest per BODY.PEEK -> die Mail bleibt ungelesen.
    const m = await client.fetchOne(
      uid,
      { uid: true, flags: true, source: { maxLength: MAX_SOURCE_BYTES } },
      { uid: true }
    );
    if (!m) throw new MailError(`Mail ${uid} gibt es in "${folder}" nicht (mehr).`);
    const mail = await simpleParser(m.source, {
      skipImageLinks: true,
      maxHtmlLengthToParse: MAX_HTML_CHARS,
    });
    const text = (mail.text || "").replace(/\n{3,}/g, "\n\n").trim();
    return {
      uid,
      date: mail.date?.toISOString() ?? null,
      from: mail.from?.text ?? "",
      to: [mail.to].flat().map((t) => t?.text).filter(Boolean).join(", "),
      reply_to: mail.replyTo?.text,
      subject: mail.subject ?? "",
      seen: m.flags.has("\\Seen"),
      flagged: m.flags.has("\\Flagged"),
      attachments: mail.attachments
        .filter((a) => !a.related)
        .map((a) => ({ name: a.filename ?? "", type: a.contentType, bytes: a.size })),
      text: text.slice(0, max_chars),
      truncated: text.length > max_chars,
    };
  });
}

async function moveMessages(account, { folder, uids, target, create_target }) {
  return withFolder(
    account,
    folder,
    async (client, source) => {
      // Ohne MOVE/UIDPLUS muesste per EXPUNGE aufgeraeumt werden. Das wuerde auch
      // fremde, als geloescht markierte Mails endgueltig entfernen.
      if (!client.capabilities.has("MOVE") && !client.capabilities.has("UIDPLUS")) {
        throw new MailError("Dieser Mailserver kann nicht sicher verschieben (kein MOVE/UIDPLUS).");
      }
      let box = findFolder(await client.list(), target);
      if (!box) {
        if (!create_target) {
          throw new MailError(`Zielordner "${target}" gibt es nicht (create_target=true legt ihn an).`);
        }
        box = await createIn(client, target);
      }
      assertAllowedTarget(box);
      if (box.path === source.path) {
        throw new MailError("Quell- und Zielordner sind gleich.");
      }
      const found = (await client.search({ uid: uids.join(",") }, { uid: true })) || [];
      if (found.length > 0) {
        const res = await client.messageMove(found, box.path, { uid: true });
        if (!res) throw new MailError("Der Mailserver hat das Verschieben abgelehnt.");
      }
      return {
        moved: found,
        not_found: uids.filter((u) => !found.includes(u)),
        target: box.path,
      };
    },
    { readOnly: false }
  );
}

async function setFlags(account, { folder, uids, seen, flagged }) {
  return withFolder(
    account,
    folder,
    async (client) => {
      for (const [value, flag] of [[seen, "\\Seen"], [flagged, "\\Flagged"]]) {
        if (value === undefined) continue;
        const fn = value ? "messageFlagsAdd" : "messageFlagsRemove";
        const ok = await client[fn](uids, [flag], { uid: true });
        if (!ok) throw new MailError("Der Mailserver hat die Markierung abgelehnt.");
      }
      return { updated: uids };
    },
    { readOnly: false }
  );
}

async function createFolder(account, { path }) {
  return withClient(account, async (client) => {
    const existing = findFolder(await client.list(), path);
    if (existing) return { path: existing.path, created: false };
    return { path: (await createIn(client, path)).path, created: true };
  });
}

async function createIn(client, path) {
  // "A/B" -> Unterordner, unabhaengig vom Trennzeichen des Servers.
  const parts = path.split("/").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new MailError("Leerer Ordnername.");
  assertAllowedTarget({ path: parts.join("/"), delimiter: "/" });
  const { path: created } = await client.mailboxCreate(parts);
  await client.mailboxSubscribe(created).catch(() => {});
  return findFolder(await client.list(), created) ?? { path: created, delimiter: "" };
}

function assertAllowedTarget(box) {
  if (isTrash(box)) {
    throw new MailError(
      `Verschieben nach "${box.path}" ist gesperrt (Papierkorb/Spam wird vom Anbieter geleert).`
    );
  }
}

module.exports = {
  MAX_UIDS,
  MailError,
  isTrash,
  findFolder,
  listFolders,
  listMessages,
  readMessage,
  moveMessages,
  setFlags,
  createFolder,
};
