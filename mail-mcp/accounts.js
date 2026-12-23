// Konten aus accounts.json laden und pruefen.
const fs = require("node:fs");

const ACCOUNTS_FILE = process.env.ACCOUNTS_FILE || "/config/accounts.json";

function loadAccounts(file = ACCOUNTS_FILE) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} nicht lesbar: ${err.message}`);
  }
  if (!Array.isArray(raw.accounts) || raw.accounts.length === 0) {
    throw new Error(`${file}: "accounts" fehlt oder ist leer.`);
  }
  const accounts = new Map();
  for (const a of raw.accounts) {
    for (const key of ["name", "host", "user", "password"]) {
      if (typeof a[key] !== "string" || !a[key]) {
        throw new Error(`${file}: Konto "${a.name ?? "?"}": "${key}" fehlt.`);
      }
    }
    if (accounts.has(a.name)) {
      throw new Error(`${file}: Kontoname "${a.name}" kommt doppelt vor.`);
    }
    accounts.set(a.name, { port: 993, ...a });
  }
  return accounts;
}

module.exports = { loadAccounts };
