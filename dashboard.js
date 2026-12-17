"use strict";

/* Дашборд продаж: страница приложения портала.
   Контекст встройки читается ОДИН раз при загрузке и дальше берётся из памяти. */

const params = new URLSearchParams(window.location.search);
const PLACEMENT = params.get("placement") || "";
const PLACEMENT_TOKEN =
  params.get("AUTH_ID") || params.get("auth_id") || params.get("access_token") || params.get("accessToken") || "";
const MEMBER_ID = params.get("member_id") || params.get("MEMBER_ID") || "";
const DOMAIN = params.get("DOMAIN") || params.get("domain") || "";

const STAGES = [
  ["NEW", "Новая", "proc"],
  ["PREPARATION", "Подготовка документов", "proc"],
  ["PREPAYMENT_INVOICE", "Счёт на предоплату", "proc"],
  ["EXECUTING", "В работе", "proc"],
  ["FINAL_INVOICE", "Финальный счёт", "proc"],
  ["WON", "Сделка успешна", "succ"],
  ["LOSE", "Сделка провалена", "fail"],
  ["APOLOGY", "Анализ причины провала", "fail"],
];
const SEM = { WON: "S", LOSE: "F", APOLOGY: "F" };

let DEALS = [];
let from = "";
let to = "";
let lastPull = 0;
let warming = false;
let pollTimer = null;

const money = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });
const pct = (v) => (Math.round(v * 10) / 10).toFixed(1).replace(".", ",");
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const dayMsk = (iso) => {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  return d.toLocaleDateString("sv-SE", { timeZone: "Europe/Moscow" });
};
const normStage = (s) => String(s || "").replace(/^.*:/, "");
const elapsed = (iso) => {
  const t = Date.parse(iso);
  if (!t) return "—";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s} с назад`;
  if (s < 3600) return `${Math.floor(s / 60)} мин назад`;
  return `${Math.floor(s / 3600)} ч назад`;
};

/* ---------- уведомления об отказах: по коду, ключ не обвиняем ---------- */

const HINTS = {
  scope_denied: "Ключу приложения не хватает права crm — его добавляют у ключа в кабинете VibeCode.",
  access_denied: "Права на сделки задаются в Битрикс24: CRM → Настройки → Права доступа (роли).",
  no_key: "Приложение не получило ключ портала. Это настраивается при публикации приложения.",
  no_portal_access: "У ключа приложения нет подключения к Битрикс24 — причина видна на странице ключа.",
  denied: "Ключ приложения больше не действует.",
  read_only_key: "Ключ приложения открыт только на чтение.",
  rate_limited: "Портал ограничил частоту запросов — данные обновятся сами.",
  portal_error: "",
  portal_unavailable: "",
  internal: "",
};

function showNotice(code, message) {
  const box = document.getElementById("notice");
  if (!code && !message) {
    box.classList.remove("show");
    return;
  }
  document.getElementById("notice-title").textContent = "Данные портала недоступны";
  document.getElementById("notice-text").textContent = message || "Портал не ответил";
  document.getElementById("notice-hint").textContent = HINTS[code] || "";
  box.classList.add("show");
}

/* ---------- запросы к своему серверу ---------- */

async function getJson(url, options) {
  try {
    const r = await fetch(url, { cache: "no-store", credentials: "same-origin", ...(options || {}) });
    const j = await r.json().catch(() => null);
    return { status: r.status, json: j };
  } catch (e) {
    return { status: 0, json: null };
  }
}

/* ---------- расчёты и отрисовка ---------- */

function current() {
  return DEALS.filter((d) => {
    if (!from && !to) return true;
    const day = dayMsk(d.createdAt);
    if (!day) return false;
    if (from && day < from) return false;
    if (to && day > to) return false;
    return true;
  });
}

function render() {
  const rows = current();
  const sum = (a) => a.reduce((s, d) => s + (Number(d.opportunity) || 0), 0);

  const open = rows.filter((d) => !SEM[normStage(d.stageId)]);
  const won = rows.filter((d) => SEM[normStage(d.stageId)] === "S");
  const wonSum = sum(won);

  document.getElementById("cnt").textContent = rows.length;

  const kpi = [
    ["Сумма открытых сделок", sum(open)],
    ["Выигранных сделок за период", won.length],
    ["Средний чек", won.length ? wonSum / won.length : null],
  ];

  document.getElementById("kpi-body").innerHTML = kpi
    .map(([name, val]) => {
      let txt;
      let cls = "val";
      if (val === null) {
        txt = "—";
        cls += " muted";
      } else if (name === "Выигранных сделок за период") txt = String(val);
      else txt = money.format(Math.round(val));
      return `<tr><td class="name">${escapeHtml(name)}</td><td class="${cls}">${txt}</td></tr>`;
    })
    .join("");

  const stageName = new Map(STAGES.map(([id, title]) => [id, title]));
  const recent = rows.slice().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 10);

  document.getElementById("recent-body").innerHTML = recent.length
    ? recent
        .map(
          (d) => `<tr>
        <td class="name">${escapeHtml(d.title || "Без названия")}</td>
        <td class="num">${money.format(Number(d.opportunity) || 0)}</td>
        <td class="name">${escapeHtml(stageName.get(normStage(d.stageId)) || normStage(d.stageId) || "—")}</td>
        <td class="name">${escapeHtml(d.assigned || "—")}</td>
      </tr>`
        )
        .join("")
    : `<tr class="empty"><td class="name">—</td><td class="num">—</td><td class="name">—</td><td class="name">—</td></tr>`;

  const total = sum(rows);
  const known = new Set(STAGES.map(([id]) => id));
  const extra = [];
  for (const d of rows) {
    const id = normStage(d.stageId);
    if (id && !known.has(id) && !extra.includes(id)) extra.push(id);
  }
  const allStages = STAGES.concat(extra.map((id) => [id, id, "proc"]));

  let html = "";
  for (const [id, title, kind] of allStages) {
    const inStage = rows.filter((d) => normStage(d.stageId) === id);
    const s = sum(inStage);
    const share = total ? (s / total) * 100 : 0;
    html += `<tr>
      <td class="name"><span class="dot ${kind}"></span>${escapeHtml(id)}</td>
      <td class="name">${escapeHtml(title)}</td>
      <td class="num">${inStage.length}</td>
      <td class="num">${money.format(s)}</td>
      <td class="num">${pct(share)}</td>
    </tr>`;
  }
  html += `<tr class="total">
    <td>Итого</td><td>—</td>
    <td class="num">${rows.length}</td>
    <td class="num">${money.format(total)}</td>
    <td class="num">${pct(total ? 100 : 0)}</td>
  </tr>`;
  document.getElementById("stage-body").innerHTML = html;
}

/* ---------- проверка доступа ---------- */

function renderCheck(c) {
  const rows = [];
  const v = c.viewer;
  rows.push(["Кто смотрит", v ? `${v.name || "без имени"} (ID ${v.id || "—"})` : "не определён", v ? "" : "muted"]);
  rows.push([
    "Режим доступа",
    c.mode === "session" ? "личная сессия сотрудника" : "ключ приложения",
    c.mode === "session" ? "ok" : "muted",
  ]);
  rows.push(["Сделок видно в этой сессии", c.sessionTotal === null ? "—" : String(c.sessionTotal), c.sessionTotal === null ? "muted" : ""]);
  rows.push(["Всего сделок портала (по ключу приложения)", c.ownerTotal === null ? "—" : String(c.ownerTotal), c.ownerTotal === null ? "muted" : ""]);

  let verdict = "не удалось сравнить";
  let cls = "muted";
  if (c.verdict === "all") {
    verdict = "видит все сделки";
    cls = "ok";
  } else if (c.verdict === "limited") {
    verdict = `доступ ограничен правами CRM: ${c.sessionTotal} из ${c.ownerTotal}`;
    cls = "bad";
  }
  rows.push(["Вердикт", verdict, cls]);

  document.getElementById("check-body").innerHTML = rows
    .map(([k, val, kind]) => `<tr><td class="name">${escapeHtml(k)}</td><td class="val ${kind}">${escapeHtml(val)}</td></tr>`)
    .join("");

  if (c.stale || c.warming) {
    document.getElementById("foot").textContent = "проверка обновляется…";
  } else {
    document.getElementById("foot").textContent = "проверка выполнена в " + new Date(c.checkedAt || Date.now()).toLocaleTimeString("ru-RU");
  }
  const err = c.sessionError || c.ownerError;
  if (err) showNotice(err.code, err.message);
}

/* ---------- загрузка ---------- */

async function pull() {
  const { status, json } = await getJson("/api/deals");
  if (!json) {
    showNotice("portal_unavailable", "Сервер приложения не ответил");
    return;
  }
  if (status === 202 || json.code === "warming") {
    warming = true;
    showNotice("", "");
    document.getElementById("upd").textContent = "собираем…";
    if (!pollTimer) pollTimer = setTimeout(() => { pollTimer = null; pull(); }, 3000);
    return;
  }
  warming = false;
  if (json.ok) {
    DEALS = Array.isArray(json.deals) ? json.deals : [];
    lastPull = Date.now();
    document.getElementById("upd").textContent = elapsed(json.fetchedAt);
    showNotice("", "");
    render();
    return;
  }
  showNotice(json.code, json.message);
}

async function whoami() {
  const q = PLACEMENT ? "?placement=" + encodeURIComponent(PLACEMENT) : "";
  const { json } = await getJson("/api/whoami" + q);
  if (!json) return;
  const v = json.viewer;
  document.getElementById("who").textContent = v && (v.name || v.id) ? v.name || "ID " + v.id : "не определён";
  document.getElementById("mode").textContent =
    json.mode === "session" ? "сессия сотрудника" : json.mode === "key" ? "ключ приложения" : "нет доступа";
  if (json.identityError && json.mode === "session") showNotice(json.identityError.code, json.identityError.message);
}

async function check() {
  const { json } = await getJson("/api/check");
  if (!json) return;
  renderCheck(json);
}

async function boot() {
  if (PLACEMENT_TOKEN) {
    await getJson("/api/placement-session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessToken: PLACEMENT_TOKEN, memberId: MEMBER_ID, domain: DOMAIN }),
    });
  }
  await whoami();
  await pull();
  if (!warming) await check();
  setTimeout(check, 2500);
  setInterval(pull, 15000);
  setInterval(() => { if (!warming) check(); }, 60000);
  setInterval(() => {
    if (lastPull) document.getElementById("upd").textContent = elapsed(new Date(lastPull).toISOString());
  }, 10000);
}

/* ---------- фильтр ---------- */

function preset(days) {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - (days - 1));
  const iso = (d) => d.toLocaleDateString("sv-SE", { timeZone: "Europe/Moscow" });
  document.getElementById("from").value = days ? iso(start) : "";
  document.getElementById("to").value = days ? iso(end) : "";
  from = days ? iso(start) : "";
  to = days ? iso(end) : "";
  render();
}

document.querySelectorAll(".presets button").forEach((b) => {
  b.addEventListener("click", () => {
    document.querySelectorAll(".presets button").forEach((x) => x.classList.remove("on"));
    b.classList.add("on");
    const p = b.dataset.p;
    preset(p === "all" ? 0 : Number(p));
  });
});

for (const id of ["from", "to"]) {
  document.getElementById(id).addEventListener("change", (e) => {
    if (id === "from") from = e.target.value;
    else to = e.target.value;
    document.querySelectorAll(".presets button").forEach((x) => x.classList.remove("on"));
    render();
  });
}

document.getElementById("reload").addEventListener("click", () => {
  document.getElementById("upd").textContent = "обновляем…";
  pull();
  check();
});

/* ---------- автовысота iframe портала ---------- */

function reportHeight() {
  if (window.parent === window) return;
  const h = Math.ceil(document.getElementById("root").getBoundingClientRect().height + 40);
  window.parent.postMessage({ type: "vibe:resize", height: h }, "*");
}
new ResizeObserver(reportHeight).observe(document.getElementById("root"));
setTimeout(reportHeight, 400);

render();
boot();
