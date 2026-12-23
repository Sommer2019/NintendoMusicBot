const test = require("node:test");
const assert = require("node:assert/strict");
const { isTrash, findFolder, MailError } = require("../mail");

const box = (path, specialUse, delimiter = "/") => ({
  path,
  name: path.split(delimiter).pop(),
  delimiter,
  specialUse,
});

test("Papierkorb und Spam sind gesperrt, auch ohne SPECIAL-USE", () => {
  for (const b of [
    box("Irgendwas", "\\Trash"),
    box("Irgendwas", "\\Junk"),
    box("Papierkorb"),
    box("Gelöschte Elemente"),
    box("Deleted Items"),
    box("Spamverdacht"),
    box("INBOX.Trash", undefined, "."),
    box("Papierkorb/Alt"),
  ]) {
    assert.equal(isTrash(b), true, b.path);
  }
});

test("Normale Ordner bleiben erlaubt", () => {
  for (const p of ["INBOX", "Newsletter", "Spam-Verein", "Archiv/2026", "Gesendet"]) {
    assert.equal(isTrash(box(p)), false, p);
  }
});

test("Ordnersuche: exakter Pfad vor losem Namen, Mehrdeutiges ist ein Fehler", () => {
  const boxes = [box("INBOX"), box("A/Uni"), box("B/Uni"), box("Shopping")];
  assert.equal(findFolder(boxes, "shopping").path, "Shopping");
  assert.equal(findFolder(boxes, "A/Uni").path, "A/Uni");
  assert.equal(findFolder(boxes, "Fehlt"), null);
  assert.throws(() => findFolder(boxes, "Uni"), MailError);
});
