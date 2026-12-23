// Prueft alle Konten: docker compose exec mail-mcp node check.js
const { loadAccounts } = require("./accounts");
const mail = require("./mail");

(async () => {
  let failed = false;
  for (const account of loadAccounts().values()) {
    try {
      const folders = await mail.listFolders(account);
      const inbox = folders.find((f) => f.path.toUpperCase() === "INBOX");
      console.log(
        `OK      ${account.name}: ${folders.length} Ordner, ${inbox?.messages ?? "?"} Mails im Posteingang`
      );
    } catch (err) {
      failed = true;
      console.log(`FEHLER  ${account.name}: ${err.message}`);
    }
  }
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
