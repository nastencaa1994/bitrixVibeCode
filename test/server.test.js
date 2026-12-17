"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { mapPortalError, dealsPath, verdictFor, exchangePlacement, fetchDeals } = require("../server.js");

function startFake(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test("отказ SCOPE_DENIED называет право, а не ключ", () => {
  const r = mapPortalError(403, { error: { code: "SCOPE_DENIED", message: "crm" } });
  assert.equal(r.code, "scope_denied");
  assert.match(r.message, /crm/);
});

test("отказы разбираются по error.code, а не по статусу", () => {
  assert.equal(mapPortalError(403, { error: { code: "BITRIX_ACCESS_DENIED" } }).code, "access_denied");
  assert.equal(mapPortalError(403, { error: { code: "WRITE_BLOCKED_READONLY_KEY" } }).code, "read_only_key");
  assert.equal(mapPortalError(401, { error: { code: "TOKEN_MISSING" } }).code, "no_portal_access");
  assert.equal(mapPortalError(401, { error: { code: "MISSING_API_KEY" } }).code, "no_key");
  assert.equal(mapPortalError(401, { error: { code: "INVALID_API_KEY" } }).code, "denied");
  assert.equal(mapPortalError(429, {}).code, "rate_limited");
  assert.equal(mapPortalError(502, {}).code, "portal_error");
});

test("текст портала для человека показывается как есть", () => {
  const r = mapPortalError(403, { error: { code: "BITRIX_ACCESS_DENIED", userMessage: "Нет доступа к сделкам" } });
  assert.equal(r.message, "Нет доступа к сделкам");
});

test("выборка сделок не фильтруется по ответственному", () => {
  const path = dealsPath({ offset: 50, limit: 50 });
  assert.match(path, /limit=50/);
  assert.match(path, /offset=50/);
  assert.match(path, /select=/);
  assert.doesNotMatch(path, /assignedById=/);
});

test("вердикт проверки: все сделки видны или доступ ограничен правами", () => {
  assert.equal(verdictFor(10, 10), "all");
  assert.equal(verdictFor(12, 10), "all");
  assert.equal(verdictFor(3, 10), "limited");
  assert.equal(verdictFor(10, null), "unknown");
});

test("токен встройки меняется на сессию Vibe", async () => {
  let seen = null;
  const fake = await startFake((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen = { url: req.url, body: JSON.parse(body || "{}") };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { session: { token: "vibe_session_1" } } }));
    });
  });
  try {
    const r = await exchangePlacement({
      apiBase: fake.base,
      appKey: "vibe_app_key",
      accessToken: "auth_id_1",
      memberId: "member_1",
      domain: "b24-3lzpq7.bitrix24.ru",
    });
    assert.equal(r.ok, true);
    assert.equal(r.token, "vibe_session_1");
    assert.equal(seen.url, "/oauth/placement-session");
    assert.deepEqual(seen.body, {
      app_key: "vibe_app_key",
      access_token: "auth_id_1",
      member_id: "member_1",
      domain: "b24-3lzpq7.bitrix24.ru",
    });
  } finally {
    fake.server.close();
  }
});

test("без app_key обмен не выдаёт ложную сессию", async () => {
  const r = await exchangePlacement({ apiBase: "http://127.0.0.1:1", appKey: "", accessToken: "a", memberId: "m", domain: "d" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "session_exchange_unavailable");
});

test("сделки читаются от лица сессии сотрудника и листаются до конца", async () => {
  const calls = [];
  const fake = await startFake((req, res) => {
    calls.push({ url: req.url, headers: req.headers });
    const offset = Number(new URL(req.url, "http://x").searchParams.get("offset") || 0);
    const page = offset === 0
      ? { data: [{ id: 1, title: "A", stageId: "NEW", amount: 10 }, { id: 2, title: "B", stageId: "WON", amount: 20 }], meta: { hasMore: true } }
      : { data: [{ id: 3, title: "C", stageId: "WON", amount: 30 }], meta: { hasMore: false } };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(page));
  });
  try {
    const r = await fetchDeals({ apiBase: fake.base, apiKey: "key_1", token: "vibe_session_1", limit: 2 });
    assert.equal(r.ok, true);
    assert.equal(r.deals.length, 3);
    assert.equal(r.deals[2].id, 3);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers["x-api-key"], "key_1");
    assert.equal(calls[0].headers["x-vibe-authorization"], "Bearer vibe_session_1");
  } finally {
    fake.server.close();
  }
});
