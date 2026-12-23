const test = require("node:test");
const assert = require("node:assert/strict");
const { createHttpServer } = require("../server");

const TOKEN = "t".repeat(64);
const accounts = new Map([
  ["test", { name: "test", host: "127.0.0.1", port: 1, user: "u", password: "geheim" }],
]);

async function withServer(fn) {
  const server = createHttpServer({ accounts, token: TOKEN });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

const rpc = (base, body, token = TOKEN) =>
  fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });

test("Ohne ausreichend langen Token startet der Server nicht", () => {
  assert.throws(() => createHttpServer({ accounts, token: "" }), /MAIL_MCP_TOKEN/);
  assert.throws(() => createHttpServer({ accounts, token: "kurz" }), /MAIL_MCP_TOKEN/);
});

test("Falscher oder fehlender Token -> 401", async () => {
  await withServer(async (base) => {
    assert.equal((await rpc(base, { method: "tools/list" }, null)).status, 401);
    assert.equal((await rpc(base, { method: "tools/list" }, "x".repeat(64))).status, 401);
    assert.equal((await fetch(`${base}/mcp`)).status, 401);
    assert.equal((await fetch(`${base}/`)).status, 404);
  });
});

test("Es gibt kein Werkzeug zum Loeschen oder Senden", async () => {
  await withServer(async (base) => {
    const res = await rpc(base, { method: "tools/list" });
    assert.equal(res.status, 200);
    const names = (await res.json()).result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "create_folder",
      "list_accounts",
      "list_folders",
      "list_messages",
      "move_messages",
      "read_message",
      "set_flags",
    ]);
  });
});

test("Fehler verraten kein Passwort", async () => {
  await withServer(async (base) => {
    const res = await rpc(base, {
      method: "tools/call",
      params: { name: "list_folders", arguments: { account: "test" } },
    });
    const { result } = await res.json();
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /geheim/);
  });
});
