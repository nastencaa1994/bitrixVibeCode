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

/* ---------- период: последний день включается полностью ---------- */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function dayAfter(iso) {
  if (!DATE_RE.test(String(iso || ""))) return "";
  const d = new Date(`${iso}T00:00:00Z`);
  if (isNaN(d)) return "";
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/* дата без времени в фильтре — начало дня, поэтому верхняя граница строгая и на день вперёд */
function periodFilter(from, to) {
  const f = {};
  if (DATE_RE.test(String(from || ""))) f.$gte = from;
  const after = dayAfter(to);
  if (after) f.$lt = after;
  return f;
}

/* стадия может прийти как "C1:WON" — сравниваем по коду стадии */
function baseStage(stageId) {
  return String(stageId || "").replace(/^.*:/, "");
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

/* Итог проверки считается только по данным сессии сотрудника:
   видно больше, чем назначено на него, — значит права CRM открывают и чужие сделки */
function accessVerdict(totalVisible, ownVisible) {
  if (!Number.isFinite(totalVisible) || !Number.isFinite(ownVisible)) return "unknown";
  if (totalVisible === 0) return "none";
  return ownVisible < totalVisible ? "others" : "own_only";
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

/* серверная выборка — только резерв, когда агрегаты недоступны; в браузер массив не уходит */
async function fetchDeals({ apiBase, apiKey, token, filter = {}, limit = PAGE_LIMIT }) {
  const deals = [];
  let offset = 0;
  let total = null;
  for (let guard = 0; guard < 400; guard++) {
    const r = await portalRequest({
      base: apiBase,
      pathname: `/deals/search?limit=${limit}&offset=${offset}`,
      apiKey,
      token,
      method: "POST",
      body: { filter, select: DEAL_SELECT.split(","), limit, offset },
    });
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

const values = new Map(); // key -> { at, value, inflight }  (общий кэш отчётов и подсчётов)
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

const cacheKey = (token) =>
  token ? crypto.createHash("sha256").update(token).digest("hex").slice(0, 16) : "none";

/* свежее значение отдаём сразу, устаревшее — сразу и обновляем в фоне, пустое — «собираем» */
function cached(key, ttl, loader) {
  const now = Date.now();
  let e = values.get(key);
  if (!e) {
    e = { at: 0, value: null, inflight: null };
    values.set(key, e);
    if (values.size > 400) values.delete(values.keys().next().value);
  }
  if (e.value && now - e.at < ttl) return { state: "ready", value: e.value };
  if (!e.inflight) {
    e.inflight = Promise.resolve()
      .then(loader)
      .then((v) => {
        e.value = v;
        e.at = Date.now();
        return v;
      })
      .catch((err) => {
        e.value = { ok: false, code: "internal", message: mask(err && err.message) || "Сбой сбора данных" };
        e.at = Date.now();
        return e.value;
      })
      .finally(() => {
        e.inflight = null;
      });
  }
  if (e.value) return { state: "ready", value: e.value, stale: true };
  return { state: "warming" };
}

/* ---------- агрегаты: количество и суммы считает портал ---------- */

function unwrapAggregate(json) {
  const d =
    (json && json.data && typeof json.data === "object" && !Array.isArray(json.data) ? json.data : json) || {};
  return { d, groups: Array.isArray(d.groups) ? d.groups : [], truncated: Boolean(d.meta && d.meta.truncated) };
}

const groupKey = (g) => String(g.stageId ?? g.stage ?? g.status ?? g.group ?? g.value ?? "");

function groupNum(g, names) {
  for (const n of names) {
    if (g[n] !== undefined && Number.isFinite(Number(g[n]))) return Number(g[n]);
  }
  return 0;
}

async function aggregateDeals({ apiBase, apiKey, token, filter }) {
  const countRes = await portalRequest({
    base: apiBase,
    pathname: "/deals/aggregate",
    apiKey,
    token,
    method: "POST",
    body: { op: "count", groupBy: ["stageId"], filter },
  });
  if (!countRes.ok) return { ok: false, code: countRes.code || "aggregate_unavailable", message: countRes.message || "" };

  const sumRes = await portalRequest({
    base: apiBase,
    pathname: "/deals/aggregate",
    apiKey,
    token,
    method: "POST",
    body: { op: "sum", field: "amount", groupBy: ["stageId"], filter },
  });
  if (!sumRes.ok) return { ok: false, code: sumRes.code || "aggregate_unavailable", message: sumRes.message || "" };

  const countAgg = unwrapAggregate(countRes.json);
  const sumAgg = unwrapAggregate(sumRes.json);
  if (countAgg.truncated || sumAgg.truncated) {
    return { ok: false, code: "aggregate_truncated", message: "Период слишком широк для точного подсчёта" };
  }

  const map = new Map();
  for (const g of countAgg.groups) {
    const k = groupKey(g);
    if (!k) return { ok: false, code: "aggregate_unavailable", message: "" };
    map.set(k, { stageId: k, count: groupNum(g, ["count", "value", "total"]), sum: 0 });
  }
  for (const g of sumAgg.groups) {
    const k = groupKey(g);
    if (!k) continue;
    const e = map.get(k) || { stageId: k, count: 0, sum: 0 };
    e.sum = groupNum(g, ["sum", "amount", "total", "value"]);
    map.set(k, e);
  }
  if (!map.size) return { ok: false, code: "aggregate_unavailable", message: "" };

  const stages = [...map.values()].sort((a, b) => a.stageId.localeCompare(b.stageId));
  const total = groupNum(countAgg.d, ["count", "total"]) || stages.reduce((s, e) => s + e.count, 0);
  return { ok: true, total, stages };
}

async function aggregateCount({ apiBase, apiKey, token, filter }) {
  const r = await portalRequest({
    base: apiBase,
    pathname: "/deals/aggregate",
    apiKey,
    token,
    method: "POST",
    body: { op: "count", filter },
  });
  if (!r.ok) return r;
  const agg = unwrapAggregate(r.json);
  if (agg.truncated) return { ok: false, code: "aggregate_truncated", message: "Период слишком широк для точного подсчёта" };
  const n = groupNum(agg.d, ["count", "total"]);
  return { ok: true, count: Number.isFinite(n) ? n : null };
}

/* ---------- короткий список последних сделок ---------- */

async function fetchRecent({ apiBase, apiKey, token, filter, limit = 10 }) {
  const r = await portalRequest({
    base: apiBase,
    pathname: `/deals/search?limit=${limit}`,
    apiKey,
    token,
    method: "POST",
    body: {
      filter,
      select: ["id", "title", "stageId", "amount", "assignedById", "createdAt"],
      order: { createdAt: "desc" },
      limit,
    },
  });
  if (!r.ok) return r;
  const json = r.json || {};
  const inner = json.data && !Array.isArray(json.data) && json.data.data !== undefined ? json.data : json;
  const rows = Array.isArray(inner.data) ? inner.data : [];
  return { ok: true, deals: rows.map(normalizeDeal).slice(0, limit) };
}

/* ---------- итоги и отчёт периода ---------- */

const STAGE_WON = new Set(["WON"]);
const STAGE_LOST = new Set(["LOSE", "APOLOGY"]);

function reportTotals(stages, total) {
  const sum = (a) => a.reduce((s, e) => s + (Number(e.sum) || 0), 0);
  const open = stages.filter((e) => !STAGE_WON.has(baseStage(e.stageId)) && !STAGE_LOST.has(baseStage(e.stageId)));
  const won = stages.filter((e) => STAGE_WON.has(baseStage(e.stageId)));
  const wonCount = won.reduce((s, e) => s + e.count, 0);
  const wonSum = sum(won);
  const stageSum = sum(stages);
  const count = Number.isFinite(Number(total)) && total !== null ? Number(total) : stages.reduce((s, e) => s + e.count, 0);
  return {
    count,
    stageSum,
    openCount: open.reduce((s, e) => s + e.count, 0),
    openSum: sum(open),
    wonCount,
    wonSum,
    avgWon: wonCount ? Math.round(wonSum / wonCount) : null,
    stages: stages.map((e) => ({
      stageId: e.stageId,
      count: e.count,
      sum: e.sum,
      share: stageSum ? Math.round((e.sum / stageSum) * 1000) / 10 : 0,
    })),
  };
}

async function buildReport({ token, from, to }) {
  const c = cfg();
  const ctx = { apiBase: c.apiBase, apiKey: c.apiKey, token };
  const filter = periodFilter(from, to);

  const agg = await aggregateDeals({ ...ctx, filter });
  let stages;
  let total;
  let source = "aggregate";
  let note = null;
  if (agg.ok) {
    stages = agg.stages;
    total = agg.total;
  } else {
    source = "scan";
    note = agg.code === "aggregate_truncated" ? agg.message : null;
    const scan = await fetchDeals({ ...ctx, filter });
    if (!scan.ok) return { ok: false, code: scan.code, message: scan.message };
    const map = new Map();
    for (const d of scan.deals) {
      const k = baseStage(d.stageId) || "UNKNOWN";
      const e = map.get(k) || { stageId: k, count: 0, sum: 0 };
      e.count += 1;
      e.sum += Number(d.opportunity) || 0;
      map.set(k, e);
    }
    stages = [...map.values()];
    total = scan.deals.length;
  }

  const names = await userNames(c);
  const recentRes = await fetchRecent({ ...ctx, filter, limit: 10 });
  const recent = recentRes.ok
    ? recentRes.deals.map((d) => ({ ...d, assigned: names.get(d.assignedById) || "" }))
    : [];

  const t = reportTotals(stages, total);
  return {
    ok: true,
    source,
    note,
    count: t.count,
    totals: {
      count: t.count,
      stageSum: t.stageSum,
      openCount: t.openCount,
      openSum: t.openSum,
      wonCount: t.wonCount,
      wonSum: t.wonSum,
      avgWon: t.avgWon,
    },
    stages: t.stages,
    recent,
    fetchedAt: new Date().toISOString(),
  };
}

const EMPTY = "";

function getReport(token, from, to) {
  const key = `r|${cacheKey(token)}|${from || EMPTY}|${to || EMPTY}`;
  return cached(key, SNAPSHOT_TTL_MS, () => buildReport({ token, from, to }));
}

async function identify(token) {
  if (!token) return { viewer: null, error: null };
  const key = cacheKey(token);
  const hit = identities.get(key);
  if (hit && Date.now() - hit.at < IDENTITY_TTL_MS) return hit;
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
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");

  let url;
  let pathname;
  try {
    url = new URL(req.url || "/", "http://localhost");
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("400");
    return;
  }

  try {
    await handle(req, res, url, pathname);
  } catch (e) {
    console.error("request failed:", mask(e && e.message) || "internal");
    if (!res.headersSent) sendJson(res, 500, { ok: false, code: "internal", message: "Сбой обработки запроса" });
    else res.end();
  }
});

async function handle(req, res, url, pathname) {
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

  if (pathname === "/api/report") {
    const token = visitorToken(req);
    if (!token) {
      sendJson(res, 401, {
        ok: false,
        code: "session_required",
        message: "Нужен вход из Битрикс24: откройте приложение заново из меню портала",
      });
      return;
    }
    const from = String(url.searchParams.get("from") || "").slice(0, 10);
    const to = String(url.searchParams.get("to") || "").slice(0, 10);
    if ((from && !DATE_RE.test(from)) || (to && !DATE_RE.test(to))) {
      sendJson(res, 400, { ok: false, code: "bad_period", message: "Дата должна быть в формате ГГГГ-ММ-ДД" });
      return;
    }
    const rep = getReport(token, from, to);
    if (rep.state === "warming") {
      sendJson(res, 202, { ok: false, code: "warming", message: "Считаем итоги по порталу" });
      return;
    }
    sendJson(res, 200, { ...rep.value, stale: Boolean(rep.stale) });
    return;
  }

  if (pathname === "/api/whoami") {
    const token = visitorToken(req);
    if (!token) {
      sendJson(res, 401, {
        ok: false,
        code: "session_required",
        message: "Нужен вход из Битрикс24: откройте приложение заново из меню портала",
      });
      return;
    }
    const id = await identify(token);
    sendJson(res, 200, {
      ok: true,
      mode: "session",
      viewer: id.viewer,
      identityError: id.error || null,
      placement: String(url.searchParams.get("placement") || "").slice(0, 80),
      portal: c.portal || "",
    });
    return;
  }

  if (pathname === "/api/check") {
    const token = visitorToken(req);
    if (!token) {
      sendJson(res, 401, {
        ok: false,
        code: "session_required",
        message: "Нужен вход из Битрикс24: откройте приложение заново из меню портала",
      });
      return;
    }
    const id = await identify(token);
    const ctx = { apiBase: c.apiBase, apiKey: c.apiKey, token };
    const allHit = cached(`c|${cacheKey(token)}|all`, SNAPSHOT_TTL_MS, () => aggregateCount({ ...ctx, filter: {} }));
    const ownHit =
      id.viewer && id.viewer.id
        ? cached(`c|${cacheKey(token)}|own|${id.viewer.id}`, SNAPSHOT_TTL_MS, () =>
            aggregateCount({ ...ctx, filter: { assignedById: id.viewer.id } })
          )
        : null;

    const totalVisible = allHit.state === "ready" && allHit.value.ok ? allHit.value.count : null;
    const ownVisible = ownHit && ownHit.state === "ready" && ownHit.value.ok ? ownHit.value.count : null;
    const checkError =
      allHit.state === "ready" && allHit.value.ok === false
        ? { code: allHit.value.code, message: allHit.value.message }
        : ownHit && ownHit.state === "ready" && ownHit.value.ok === false
          ? { code: ownHit.value.code, message: ownHit.value.message }
          : null;

    sendJson(res, 200, {
      ok: true,
      mode: "session",
      viewer: id.viewer,
      totalVisible,
      ownVisible,
      verdict: accessVerdict(totalVisible, ownVisible),
      error: checkError,
      warming: allHit.state === "warming" || Boolean(ownHit && ownHit.state === "warming"),
      checkedAt: new Date().toISOString(),
    });
    return;
  }

  if (pathname === "/api/health") {
    sendJson(res, 200, {
      ok: true,
      sessionRequired: true,
      apiBase: c.apiBase,
      keyLoaded: Boolean(c.apiKey),
      appKeyLoaded: Boolean(c.appKey),
      portal: c.portal || null,
      sessions: sessions.size,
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
}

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
  accessVerdict,
  exchangePlacement,
  fetchDeals,
  fetchCurrentUser,
  normalizeDeal,
  dayAfter,
  periodFilter,
  aggregateDeals,
  reportTotals,
  server,
};
