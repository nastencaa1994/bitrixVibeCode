"use strict";

/* Дашборд продаж: страница приложения портала.
   Итоги считает портал агрегатами, сервер отдаёт готовые числа и короткий список
   последних сделок — в браузере ничего не суммируется по полному массиву.
   Без действующей сессии сотрудника данные не показываются. */

const params = new URLSearchParams(window.location.search);
const PLACEMENT = params.get("placement") || "";
const PLACEMENT_TOKEN =
  params.get("AUTH_ID") || params.get("auth_id") || params.get("access_token") || params.get("accessToken") || "";
const MEMBER_ID = params.get("member_id") || params.get("MEMBER_ID") || "";
const DOMAIN = params.get("DOMAIN") || params.get("domain") || "";

const STAGES = [
  ["NEW", "Новая"],
  ["PREPARATION", "Подготовка документов"],
  ["PREPAYMENT_INVOICE", "Счёт на предоплату"],
  ["EXECUTING", "В работе"],
  ["FINAL_INVOICE", "Финальный счёт"],
  ["WON", "Сделка успешна"],
  ["LOSE", "Сделка провалена"],
  ["APOLOGY", "Анализ причины провала"],
];
const STAGE_TITLE = new Map(STAGES);
const STAGE_KIND = (id) => (id === "WON" ? "succ" : id === "LOSE" || id === "APOLOGY" ? "fail" : "proc");

let REPORT = null;
let from = "";
let to = "";
let lastPull = 0;
let warming = false;
let pollTimer = null;
let loginRequired = false;

const money = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 });
const pct = (v) => (Number(v) || 0).toFixed(1).replace(".", ",");
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const baseStage = (s) => String(s || "").replace(/^.*:/, "");
const elapsed = (iso) => {
  const t = Date.parse(iso);
  if (!t) return "—";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s} с назад`;
  if (s < 3600) return `${Math.floor(s / 60)} мин назад`;
  return `${Math.floor(s / 3600)} ч назад`;
};

const HINTS = {
  scope_denied: "Ключу приложения не хватает права crm — его добавляют у ключа в кабинете VibeCode.",
  access_denied: "Права на сделки задаются в Битрикс24: CRM → Настройки → Права доступа (роли).",
  no_key: "Приложение не получило ключ портала. Это настраивается при публикации приложения.",
  no_portal_access: "У ключа приложения нет подключения к Битрикс24 — причина видна на странице ключа.",
  denied: "Ключ приложения больше не действует.",
  read_only_key: "Ключ приложения открыт только на чтение.",
  rate_limited: "Портал ограничил частоту запросов — данные обновятся сами.",
  aggregate_truncated: "Период слишком широк: выберите более короткий, чтобы числа были точными.",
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

/* без действующей сессии сотрудника данные не показываются */
function requireLogin() {
  if (loginRequired) return;
  loginRequired = true;
  REPORT = null;
  document.body.classList.add("no-session");
  showNotice("", "");
  render();
}

async function getJson(url, options) {
  try {
    const r = await fetch(url, { cache: "no-store", credentials: "same-origin", ...(options || {}) });
    const j = await r.json().catch(() => null);
    return { status: r.status, json: j };
  } catch (e) {
    return { status: 0, json: null };
  }
}

/* ---------- отрисовка готовых итогов ---------- */

function renderEmpty() {
  document.getElementById("cnt").textContent = "0";
  document.getElementById("kpi-body").innerHTML = [
    "Сумма открытых сделок",
    "Выигранных сделок за период",
    "Средний чек",
  ]
    .map((n) => `<tr><td class="name">${escapeHtml(n)}</td><td class="val muted">—</td></tr>`)
    .join("");
  document.getElementById("recent-body").innerHTML =
    `<tr class="empty"><td class="name">—</td><td class="num">—</td><td class="name">—</td><td class="name">—</td></tr>`;
  document.getElementById("stage-body").innerHTML =
    `<tr class="empty"><td class="name">—</td><td class="name">—</td><td class="num">—</td><td class="num">—</td><td class="num">—</td></tr>`;
}

function render() {
  if (!REPORT) {
    renderEmpty();
    return;
  }
  const t = REPORT.totals || {};
  document.getElementById("cnt").textContent = String(t.count ?? 0);

  const kpi = [
    ["Сумма открытых сделок", t.openSum === null || t.openSum === undefined ? null : money.format(Math.round(t.openSum))],
    ["Выигранных сделок за период", t.wonCount === null || t.wonCount === undefined ? null : String(t.wonCount)],
    [
      "Средний чек",
      t.avgWon === null || t.avgWon === undefined ? null : money.format(Math.round(t.avgWon)),
    ],
  ];
  document.getElementById("kpi-body").innerHTML = kpi
    .map(([name, val]) =>
      val === null
        ? `<tr><td class="name">${escapeHtml(name)}</td><td class="val muted">—</td></tr>`
        : `<tr><td class="name">${escapeHtml(name)}</td><td class="val">${escapeHtml(val)}</td></tr>`
    )
    .join("");

  const recent = Array.isArray(REPORT.recent) ? REPORT.recent : [];
  document.getElementById("recent-body").innerHTML = recent.length
    ? recent
        .map((d) => {
          const id = baseStage(d.stageId);
          return `<tr>
        <td class="name">${escapeHtml(d.title || "Без названия")}</td>
        <td class="num">${money.format(Number(d.opportunity) || 0)}</td>
        <td class="name">${escapeHtml(STAGE_TITLE.get(id) || id || "—")}</td>
        <td class="name">${escapeHtml(d.assigned || "—")}</td>
      </tr>`;
        })
        .join("")
    : `<tr class="empty"><td class="name">—</td><td class="num">—</td><td class="name">—</td><td class="name">—</td></tr>`;

  const stages = Array.isArray(REPORT.stages) ? REPORT.stages : [];
  let html = stages
    .map((s) => {
      const id = baseStage(s.stageId);
      return `<tr>
      <td class="name"><span class="dot ${STAGE_KIND(id)}"></span>${escapeHtml(id || "—")}</td>
      <td class="name">${escapeHtml(STAGE_TITLE.get(id) || id || "—")}</td>
      <td class="num">${Number(s.count) || 0}</td>
      <td class="num">${money.format(Number(s.sum) || 0)}</td>
      <td class="num">${pct(s.share)}</td>
    </tr>`;
    })
    .join("");
  html += `<tr class="total">
    <td>Итого</td><td>—</td>
    <td class="num">${Number(t.count) || 0}</td>
    <td class="num">${money.format(Number(t.stageSum || stages.reduce((x, s) => x + (Number(s.sum) || 0), 0)))}</td>
    <td class="num">${pct(stages.length ? 100 : 0)}</td>
  </tr>`;
  document.getElementById("stage-body").innerHTML = html;
}

/* ---------- проверка доступа (только по данным сессии сотрудника) ---------- */

function renderCheck(c) {
  const rows = [];
  const v = c.viewer;
  rows.push(["Кто смотрит", v ? `${v.name || "без имени"} (ID ${v.id || "—"})` : "не определён", v ? "" : "muted"]);
  rows.push([
    "Сделок видно в этой сессии",
    c.totalVisible === null ? "—" : String(c.totalVisible),
    c.totalVisible === null ? "muted" : "",
  ]);
  rows.push([
    "Из них назначено на вас",
    c.ownVisible === null ? "—" : String(c.ownVisible),
    c.ownVisible === null ? "muted" : "",
  ]);

  let verdict = "не удалось определить";
  let cls = "muted";
  if (c.verdict === "others") {
    verdict = "видит сделки других сотрудников — доступ не ограничен своими";
    cls = "ok";
  } else if (c.verdict === "own_only") {
    verdict = "видит только свои сделки";
    cls = "bad";
  } else if (c.verdict === "none") {
    verdict = "сделок не видно";
  }
  rows.push(["Вердикт", verdict, cls]);

  document.getElementById("check-body").innerHTML = rows
    .map(([k, val, kind]) => `<tr><td class="name">${escapeHtml(k)}</td><td class="val ${kind}">${escapeHtml(val)}</td></tr>`)
    .join("");

  if (c.error) showNotice(c.error.code, c.error.message);
}

/* ---------- загрузка итогов ---------- */

async function loadReport() {
  if (loginRequired) return;
  const qs = new URLSearchParams();
  if (from) qs.set("from", from);
  if (to) qs.set("to", to);
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const { status, json } = await getJson("/api/report" + suffix);

  if (status === 401 || (json && json.code === "session_required")) {
    requireLogin();
    return;
  }
  if (!json) {
    showNotice("portal_unavailable", "Сервер приложения не ответил");
    return;
  }
  if (status === 202 || json.code === "warming") {
    warming = true;
    showNotice("", "");
    document.getElementById("upd").textContent = "считаем…";
    if (!pollTimer) {
      pollTimer = setTimeout(() => {
        pollTimer = null;
        loadReport();
      }, 3000);
    }
    return;
  }
  warming = false;
  if (json.ok) {
    REPORT = json;
    lastPull = Date.now();
    document.getElementById("upd").textContent = elapsed(json.fetchedAt);
    showNotice("", "");
    document.getElementById("foot").textContent = json.note
      ? json.note
      : "дашборд продаж · данные из Битрикс24";
    render();
    return;
  }
  showNotice(json.code, json.message);
}

async function whoami() {
  if (loginRequired) return;
  const q = PLACEMENT ? "?placement=" + encodeURIComponent(PLACEMENT) : "";
  const { status, json } = await getJson("/api/whoami" + q);
  if (status === 401 || (json && json.code === "session_required")) {
    requireLogin();
    return;
  }
  if (!json) return;
  const v = json.viewer;
  document.getElementById("who").textContent = v && (v.name || v.id) ? v.name || "ID " + v.id : "не определён";
  document.getElementById("mode").textContent = "сессия сотрудника";
  if (json.identityError) showNotice(json.identityError.code, json.identityError.message);
}

async function check() {
  if (loginRequired) return;
  const { status, json } = await getJson("/api/check");
  if (status === 401 || (json && json.code === "session_required")) {
    requireLogin();
    return;
  }
  if (!json || json.code === "warming" || json.warming) return;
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
  if (loginRequired) return;
  await loadReport();
  if (loginRequired) return;
  setTimeout(() => { if (!loginRequired) check(); }, 2500);
  setInterval(() => { if (!loginRequired && !warming) loadReport(); }, 60000);
  setInterval(() => { if (!loginRequired) check(); }, 60000);
  setInterval(() => {
    if (lastPull) document.getElementById("upd").textContent = elapsed(new Date(lastPull).toISOString());
  }, 10000);
}

/* ---------- фильтр периода ---------- */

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
  loadReport();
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
    loadReport();
  });
}

document.getElementById("reload").addEventListener("click", () => {
  if (loginRequired) {
    window.location.reload();
    return;
  }
  document.getElementById("upd").textContent = "обновляем…";
  loadReport();
  check();
});

document.getElementById("login-retry").addEventListener("click", () => window.location.reload());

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
