"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const {
  mapPortalError,
  dealsPath,
  accessVerdict,
  exchangePlacement,
  fetchDeals,
  dayAfter,
  periodFilter,
  aggregateDeals,
  reportTotals,
  server,
} = require("../server.js");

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

test("период включает последний день: верхняя граница — начало следующего", () => {
  assert.equal(dayAfter("2026-12-02"), "2026-12-03");
  assert.equal(dayAfter("2026-12-31"), "2027-01-01");
  assert.deepEqual(periodFilter("2026-12-01", "2026-12-02"), { $gte: "2026-12-01", $lt: "2026-12-03" });
  assert.deepEqual(periodFilter("", ""), {});
  assert.deepEqual(periodFilter("2026-02-30-x", "2026-12-02"), { $lt: "2026-12-03" });
});

test("итоги считаются агрегатами портала, а не перебором сделок", async () => {
  const bodies = [];
  const fake = await startFake((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      bodies.push({ url: req.url, body });
      const data =
        body.op === "count"
          ? { count: 3, groups: [{ stageId: "NEW", count: 2 }, { stageId: "WON", count: 1 }], meta: { truncated: false } }
          : { count: 3, groups: [{ stageId: "NEW", sum: 1500 }, { stageId: "WON", sum: 900 }], meta: { truncated: false } };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data }));
    });
  });
  try {
    const agg = await aggregateDeals({ apiBase: fake.base, apiKey: "key_1", token: "s1", filter: periodFilter("2026-12-01", "2026-12-02") });
    assert.equal(agg.ok, true);
    assert.equal(agg.total, 3);
    assert.equal(agg.stages.length, 2);
    assert.deepEqual(bodies[0].body.filter, { $gte: "2026-12-01", $lt: "2026-12-03" });
    assert.equal(bodies[0].url, "/deals/aggregate");

    const t = reportTotals(agg.stages, agg.total);
    assert.equal(t.count, 3);
    assert.equal(t.openSum, 1500);
    assert.equal(t.wonSum, 900);
    assert.equal(t.wonCount, 1);
    assert.equal(t.avgWon, 900);
  } finally {
    fake.server.close();
  }
});

test("усечённый агрегат не выдаётся за точные итоги", async () => {
  const fake = await startFake((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ success: true, data: { count: 5000, groups: [], meta: { truncated: true } } }));
    });
  });
  try {
    const agg = await aggregateDeals({ apiBase: fake.base, apiKey: "k", token: "s", filter: {} });
    assert.equal(agg.ok, false);
    assert.equal(agg.code, "aggregate_truncated");
  } finally {
    fake.server.close();
  }
});

test("вердикт проверки считается только по данным сессии сотрудника", () => {
  assert.equal(accessVerdict(10, 4), "others");
  assert.equal(accessVerdict(10, 10), "own_only");
  assert.equal(accessVerdict(0, 0), "none");
  assert.equal(accessVerdict(10, null), "unknown");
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
    assert.match(calls[0].url, /^\/deals\/search\?/);
    assert.equal(calls[0].headers["x-api-key"], "key_1");
    assert.equal(calls[0].headers["x-vibe-authorization"], "Bearer vibe_session_1");
  } finally {
    fake.server.close();
  }
});

test("без сессии сотрудника данные не отдаются и счётчики не раскрываются", async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const path of ["/api/report", "/api/whoami", "/api/check"]) {
      const r = await fetch(base + path);
      assert.equal(r.status, 401, path);
      const j = await r.json();
      assert.equal(j.code, "session_required", path);
      assert.equal("deals" in j, false, path);
      assert.equal("total" in j, false, path);
    }

    const h = await fetch(base + "/api/health");
    const health = await h.json();
    assert.equal(health.ok, true);
    assert.equal(health.sessionRequired, true);
    assert.equal(typeof health.keyLoaded, "boolean");
    assert.equal("ownerSnapshot" in health, false);
    assert.equal("totalVisible" in health, false);
    assert.equal("snapshots" in health, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (server.closeAllConnections) server.closeAllConnections();
  }
});
