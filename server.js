/*
 * Дашборд продаж — приложение портала Битрикс24.
 *
 * Показывает ВСЕ сделки, доступные вошедшему сотруднику. Данные берутся из
 * REST-прокси платформы: запрос делает только сервер, ключ в браузер не попадает.
 *
 * Личность посетителя:
 *   1) сессия встройки — токен из параметров iframe меняется на сессию Vibe
 *      (POST {API}/oauth/placement-session) и живёт в памяти под своей HttpOnly-кукой;
 *   2) заголовок X-Vibe-Authorization, который шлюз платформы добавляет каждому запросу;
 *   3) если ни того, ни другого нет (локальный запуск) — ключ приложения из окружения.
 *
 * Запуск: node server.js   ·   Порт: PORT (по умолчанию 3000)
 * Диагностика: /api/health, /api/whoami, /api/check
 */

"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const PAGE_LIMIT = 50;
const SNAPSHOT_TTL_MS = 60_000;
const IDENTITY_TTL_MS = 10 * 60_000;
const SESSION_TTL_MS = 8 * 60 * 60_000;
const PORTAL_TIMEOUT_MS = 180_000;
const COOKIE = "salesdash_sid";

/* ключи берём из окружения, при отсутствии — из .env рядом с server.js */
function loadEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return;
  const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv();

/* конфиг читается при каждом обращении: локальные тесты подменяют окружение */
function cfg() {
  return {
    apiBase: (process.env.BITRIX_API_BASE_URL || "https://vibecode.bitrix24.tech/v1").replace(/\/+$/, ""),
    apiKey: (process.env.BITRIX_API_KEY || "").trim(),
    /* app_key для обмена токена встройки: ключ приложения, а если платформа его не передала —
       ключ, которым опубликовано приложение (он и владеет записью приложения) */
    appKey: (process.env.VIBE_APP_KEY || process.env.BITRIX_APP_KEY || process.env.BITRIX_API_KEY || "").trim(),
    portal: (process.env.BITRIX_PORTAL_DOMAIN || "").trim(),
  };
}

const mask = (s) => String(s || "").replace(/(Bearer\s+)[\w.~-]+/gi, "$1***").replace(/\s+/g, " ").trim().slice(0, 300);

/* ---------- разбор отказов портала: по error.code, а не по HTTP-статусу ---------- */

function mapPortalError(status, body) {
  const err = (body && body.error) || {};
  const code = String(err.code || "");
  const userMessage = err.userMessage || err.user_message || "";
  let out;

  if (code === "SCOPE_DENIED") {
    out = ["scope_denied", "Ключу приложения не хватает права портала" + (err.message ? ` «${err.message}»` : "")];
  } else if (code === "WRITE_BLOCKED_READONLY_KEY") {
    out = ["read_only_key", "Ключ приложения открыт только на чтение"];
  } else if (code === "TOKEN_MISSING") {
    out = ["no_portal_access", "У ключа приложения нет подключения к Битрикс24"];
  } else if (code === "MISSING_API_KEY") {
    out = ["no_key", "Приложение не получило ключ портала"];
  } else if (["INVALID_API_KEY", "KEY_EXPIRED", "KEY_INACTIVE"].includes(code)) {
    out = ["denied", "Ключ приложения больше не действует"];
  } else if (code === "BITRIX_ACCESS_DENIED") {
    out = ["access_denied", "У сотрудника нет прав на эти данные в Битрикс24"];
  } else if (status === 429) {
    out = ["rate_limited", "Портал ограничил частоту запросов, попробуйте позже"];
  } else {
    out = ["portal_error", `Портал ответил ${status || "ошибкой"}`];
  }
  if (userMessage) out[1] = String(userMessage);
  return { code: out[0], message: out[1] };
}

/* ---------- выборка сделок ---------- */

const DEAL_SELECT = "id,title,stageId,amount,currency,assignedById,createdAt,closedAt";

function dealsPath({ offset = 0, limit = PAGE_LIMIT, assignedTo = "" } = {}) {
  const n = Math.max(0, Number(offset) || 0);
  const l = Math.min(50, Math.max(1, Number(limit) || PAGE_LIMIT));
  let p = `/deals?limit=${l}&offset=${n}&select=${encodeURIComponent(DEAL_SELECT)}`;
  if (assignedTo) p += `&filter[assignedById]=${encodeURIComponent(String(assignedTo))}`;
  return p;
}

function normalizeDeal(d) {
  return {
    id: Number(d.id ?? d.ID) || 0,
    title: String(d.title ?? d.TITLE ?? ""),
    stageId: String(d.stageId ?? d.STAGE_ID ?? ""),
    opportunity: Number(d.amount ?? d.opportunity ?? d.OPPORTUNITY ?? 0) || 0,
    assignedById: Number(d.assignedById ?? d.ASSIGNED_BY_ID ?? 0) || 0,
    createdAt: d.createdAt ?? d.createdTime ?? d.DATE_CREATE ?? null,
  };
}

/* 10 из 10 — видит всё; меньше — доступ ограничен правами CRM портала */
function verdictFor(sessionTotal, ownerTotal) {
  if (!Number.isFinite(ownerTotal) || ownerTotal === null) return "unknown";
  if (!Number.isFinite(sessionTotal)) return "unknown";
  return sessionTotal >= ownerTotal ? "all" : "limited";
}

/* ---------- HTTP-клиент портала (только сервер) ---------- */

async function portalRequest({ base, pathname, apiKey, token, method = "GET", body = null, timeoutMs = PORTAL_TIMEOUT_MS }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const headers = { Accept: "application/json" };
  if (apiKey) headers["X-Api-Key"] = apiKey;
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers["X-Vibe-Authorization"] = `Bearer ${token}`;
  }
  if (body) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(base + pathname, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (e) {
    return { ok: false, code: "portal_unavailable", message: "Портал не ответил вовремя" };
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (!res.ok) return { ok: false, ...mapPortalError(res.status, json), status: res.status };
  if (json && json.error) return { ok: false, ...mapPortalError(res.status, json), status: res.status };
  return { ok: true, json };
}

/* ---------- обмен токена встройки на сессию Vibe ---------- */

async function exchangePlacement({ apiBase, appKey, accessToken, memberId, domain }) {
  if (!appKey) {
    return {
      ok: false,
      code: "session_exchange_unavailable",
      message: "Обмен токена встройки на сессию не настроен — приложение работает через шлюз платформы",
    };
  }
  if (!accessToken) return { ok: false, code: "no_placement_token", message: "В адресе встройки нет токена" };

  const r = await portalRequest({
    base: apiBase,
    pathname: "/oauth/placement-session",
    method: "POST",
    body: { app_key: appKey, access_token: accessToken, member_id: memberId || "", domain: domain || "" },
    timeoutMs: 60_000,
  });
  if (!r.ok) return r;
  const d = r.json || {};
  const token =
    (d.data && d.data.session && d.data.session.token) ||
    (d.data && d.data.token) ||
    (d.session && d.session.token) ||
    d.token ||
    (d.data && d.data.accessToken) ||
    "";
  if (!token) return { ok: false, code: "session_exchange_failed", message: "Платформа не вернула сессию" };
  return { ok: true, token: String(token) };
}

/* ---------- чтение сделок и текущего сотрудника ---------- */

async function fetchDeals({ apiBase, apiKey, token, limit = PAGE_LIMIT }) {
  const deals = [];
  let offset = 0;
  let total = null;
  for (let guard = 0; guard < 400; guard++) {
    const r = await portalRequest({ base: apiBase, pathname: dealsPath({ offset, limit }), apiKey, token });
    if (!r.ok) return r;
    const json = r.json || {};
    const inner = json.data && !Array.isArray(json.data) && json.data.data !== undefined ? json.data : json;
    const rows = Array.isArray(inner.data) ? inner.data : [];
    const meta = inner.meta || json.meta || {};
    if (Number.isFinite(Number(meta.total))) total = Number(meta.total);
    for (const row of rows) deals.push(normalizeDeal(row));
    if (!rows.length || !meta.hasMore) break;
    offset += rows.length;
  }
  return { ok: true, deals, total: total === null ? deals.length : total };
}

async function fetchCurrentUser({ apiBase, apiKey, token }) {
  const r = await portalRequest({ base: apiBase, pathname: "/me", apiKey, token, timeoutMs: 180_000 });
  if (!r.ok) return r;
  const d = (r.json && (r.json.data || r.json)) || {};
  const user = d.currentUser || d.user || null;
  if (!user) return { ok: true, user: null };
  const rawId = user.bitrixUserId ?? user.id ?? user.ID ?? "";
  const id = String(rawId);
  return {
    ok: true,
    user: {
      id: /^\d+$/.test(id) ? id : "",
      name: [user.name, user.lastName].filter(Boolean).join(" ").trim() || user.email || "",
    },
  };
}

/* ---------- сессии встройки (только сервер, в памяти) ---------- */

const sessions = new Map(); // sid -> { token, at }

function issueSession(token) {
  if (sessions.size > 1000) {
    for (const [k, v] of sessions) {
      if (Date.now() - v.at > SESSION_TTL_MS) sessions.delete(k);
    }
    // всё ещё много — вытесняем самые старые
    while (sessions.size > 1000) sessions.delete(sessions.keys().next().value);
  }
  const sid = crypto.randomBytes(24).toString("hex");
  sessions.set(sid, { token, at: Date.now() });
  return sid;
}

function sessionBySid(sid) {
  const s = sid ? sessions.get(sid) : null;
  if (!s) return null;
  if (Date.now() - s.at > SESSION_TTL_MS) {
    sessions.delete(sid);
    return null;
  }
  return s.token;
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

/* токен посетителя: кука встройки → заголовок шлюза → нет (тогда работает ключ приложения) */
function visitorToken(req) {
  const sid = parseCookies(req.headers.cookie)[COOKIE];
  const fromCookie = sessionBySid(sid);
  if (fromCookie) return fromCookie;
  const header = String(req.headers["x-vibe-authorization"] || "");
  const m = header.match(/^Bearer\s+(.+)$/i) || String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i);
  if (m && m[1]) return m[1].trim();
  return "";
}

/* ---------- снимки данных: портал вызывается в фоне, не в запросе посетителя ---------- */

const snapshots = new Map(); // key -> { at, payload, inflight }
const identities = new Map(); // key -> { at, viewer, error }
const users = { at: 0, map: new Map() };

/* имена ответственных — справочник сотрудников, обновляется раз в 10 минут */
async function userNames(c) {
  if (users.map.size && Date.now() - users.at < IDENTITY_TTL_MS) return users.map;
  const r = await portalRequest({ base: c.apiBase, pathname: "/users?limit=200", apiKey: c.apiKey });
  if (!r.ok) return users.map;
  const json = r.json || {};
  const inner = json.data && !Array.isArray(json.data) && json.data.data !== undefined ? json.data : json;
  const rows = Array.isArray(inner.data) ? inner.data : [];
  const map = new Map();
  for (const u of rows) {
    const id = Number(u.id ?? u.ID);
    const name = [u.name ?? u.NAME, u.lastName ?? u.LAST_NAME].filter(Boolean).join(" ").trim() || u.email || u.EMAIL || "";
    if (id && name) map.set(id, name);
  }
  if (map.size) {
    users.map = map;
    users.at = Date.now();
  }
  return users.map;
}

const snapshotKey = (token) =>
  token ? "s:" + crypto.createHash("sha256").update(token).digest("hex").slice(0, 16) : "key";

async function refreshSnapshot(token, entry) {
  const c = cfg();
  const r = await fetchDeals({ apiBase: c.apiBase, apiKey: c.apiKey, token, limit: PAGE_LIMIT });
  entry.at = Date.now();
  if (r.ok) {
    const names = await userNames(c);
    r.deals = r.deals.map((d) => ({ ...d, assigned: names.get(d.assignedById) || "" }));
  }
  entry.payload = r.ok
    ? { ok: true, mode: token ? "session" : "key", deals: r.deals, total: r.total, fetchedAt: new Date(entry.at).toISOString() }
    : { ok: false, mode: token ? "session" : "key", code: r.code, message: r.message, fetchedAt: new Date(entry.at).toISOString() };
  return entry.payload;
}

function getSnapshot(token) {
  const key = snapshotKey(token);
  let entry = snapshots.get(key);
  if (!entry) {
    entry = { at: 0, payload: null, inflight: null };
    snapshots.set(key, entry);
    if (snapshots.size > 300) snapshots.delete(snapshots.keys().next().value);
  }
  if (entry.payload && Date.now() - entry.at < SNAPSHOT_TTL_MS) return { state: "ready", payload: entry.payload };
  if (!entry.inflight) {
    entry.inflight = refreshSnapshot(token, entry)
      .catch((e) => {
        entry.at = Date.now();
        entry.payload = { ok: false, code: "internal", message: mask(e && e.message) || "Сбой сбора данных" };
        return entry.payload;
      })
      .finally(() => {
        entry.inflight = null;
      });
  }
  if (entry.payload) return { state: "ready", payload: entry.payload, stale: true };
  return { state: "warming" };
}

async function identify(token) {
  if (!token) return { viewer: null, error: null };
  const key = snapshotKey(token);
  const cached = identities.get(key);
  if (cached && Date.now() - cached.at < IDENTITY_TTL_MS) return cached;
  const c = cfg();
  const r = await fetchCurrentUser({ apiBase: c.apiBase, apiKey: c.apiKey, token });
  const entry = r.ok
    ? { at: Date.now(), viewer: r.user, error: null }
    : { at: Date.now(), viewer: null, error: { code: r.code, message: r.message } };
  identities.set(key, entry);
  return entry;
}

/* ---------- http ---------- */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const DENY_NAMES = new Set(["server.js", "package.json", "package-lock.json", "vibecode.json"]);

function isPublic(file) {
  const base = path.basename(file);
  if (base.startsWith(".")) return false;
  if (DENY_NAMES.has(base)) return false;
  return Object.prototype.hasOwnProperty.call(MIME, path.extname(base).toLowerCase());
}

function sendJson(res, status, body, extraHeaders) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...(extraHeaders || {}),
  });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 8192) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > limit) data = data.slice(0, limit);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
  });
}

/* в журнал попадает контекст встройки, но не токены */
function redactOptions(raw) {
  try {
    const o = JSON.parse(raw || "{}") || {};
    const out = {};
    for (const [k, v] of Object.entries(o)) {
      out[k] = /auth|token|secret|session|sign/i.test(k) ? "***" : v;
    }
    return JSON.stringify(out).slice(0, 800);
  } catch {
    return "{}";
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  const pathname = decodeURIComponent(url.pathname);
  const c = cfg();

  if (pathname === "/api/placement-session" && req.method === "POST") {
    const body = await readBody(req);
    const accessToken = String(body.accessToken || body.access_token || body.AUTH_ID || "").slice(0, 4000);
    const memberId = String(body.memberId || body.member_id || body.MEMBER_ID || "").slice(0, 200);
    const domain = String(body.domain || body.DOMAIN || "").slice(0, 200);
    if (!accessToken) {
      sendJson(res, 400, { ok: false, code: "no_placement_token", message: "В адресе встройки нет токена" });
      return;
    }
    const r = await exchangePlacement({ apiBase: c.apiBase, appKey: c.appKey, accessToken, memberId, domain });
    if (!r.ok) {
      sendJson(res, 200, { ok: false, code: r.code, message: r.message });
      return;
    }
    const sid = issueSession(r.token);
    sendJson(res, 200, { ok: true }, {
      "Set-Cookie": `${COOKIE}=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800`,
    });
    return;
  }

  if (pathname === "/api/deals") {
    const token = visitorToken(req);
    const snap = getSnapshot(token);
    if (snap.state === "warming") {
      sendJson(res, 202, { ok: false, code: "warming", message: "Собираем данные портала" });
      return;
    }
    sendJson(res, 200, { ...snap.payload, stale: Boolean(snap.stale) });
    return;
  }

  if (pathname === "/api/whoami") {
    const token = visitorToken(req);
    const id = token ? await identify(token) : { viewer: null, error: null };
    sendJson(res, 200, {
      ok: true,
      mode: token ? "session" : c.apiKey ? "key" : "none",
      viewer: id.viewer,
      identityError: id.error || null,
      placement: String(url.searchParams.get("placement") || "").slice(0, 80),
      portal: c.portal || "",
    });
    return;
  }

  if (pathname === "/api/check") {
    const token = visitorToken(req);
    const mine = getSnapshot(token);
    const owner = getSnapshot("");
    const sessionTotal = mine.payload && mine.payload.ok ? mine.payload.total : null;
    const ownerTotal = owner.payload && owner.payload.ok ? owner.payload.total : null;
    sendJson(res, 200, {
      ok: true,
      mode: token ? "session" : "key",
      sessionTotal,
      ownerTotal,
      verdict: verdictFor(sessionTotal, ownerTotal),
      sessionError: mine.payload && mine.payload.ok === false ? { code: mine.payload.code, message: mine.payload.message } : null,
      ownerError: owner.payload && owner.payload.ok === false ? { code: owner.payload.code, message: owner.payload.message } : null,
      warming: mine.state === "warming" || owner.state === "warming",
      checkedAt: new Date().toISOString(),
    });
    return;
  }

  if (pathname === "/api/health") {
    const owner = getSnapshot("");
    sendJson(res, 200, {
      ok: true,
      apiBase: c.apiBase,
      keyLoaded: Boolean(c.apiKey),
      appKeyLoaded: Boolean(c.appKey),
      portal: c.portal || null,
      ownerSnapshot: owner.payload
        ? { ok: owner.payload.ok, total: owner.payload.ok ? owner.payload.total : null, fetchedAt: owner.payload.fetchedAt, code: owner.payload.code || null }
        : { ok: false, code: "warming" },
      sessions: sessions.size,
      snapshots: snapshots.size,
    });
    return;
  }

  const file = pathname === "/" ? "sales-dashboard.html" : pathname.replace(/^\/+/, "");
  const full = path.join(ROOT, file);
  const inside = path.relative(ROOT, full);
  if (
    !inside ||
    inside.startsWith("..") ||
    path.isAbsolute(inside) ||
    !isPublic(full) ||
    !fs.existsSync(full) ||
    !fs.statSync(full).isFile()
  ) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("404");
    return;
  }
  if (pathname === "/") {
    console.log(
      `[placement] ${String(url.searchParams.get("placement") || "нет")} ${redactOptions(url.searchParams.get("placement_options"))}`
    );
  }
  res.writeHead(200, {
    "Content-Type": MIME[path.extname(full).toLowerCase()] || "application/octet-stream",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(full).pipe(res);
});

if (require.main === module) {
  const c = cfg();
  server.listen(PORT, () => {
    console.log(`Дашборд продаж: http://127.0.0.1:${PORT}`);
    console.log(`Ключ портала: ${c.apiKey ? "загружен из окружения" : "НЕТ — /api/* ответят понятной ошибкой"}`);
    console.log(`Ключ приложения для сессии встройки: ${c.appKey ? "есть" : "нет (работаем через шлюз платформы)"}`);
    console.log(`API: ${c.apiBase}  ·  портал: ${c.portal || "не задан"}`);
  });
}

module.exports = {
  mapPortalError,
  dealsPath,
  verdictFor,
  exchangePlacement,
  fetchDeals,
  fetchCurrentUser,
  normalizeDeal,
  server,
};
