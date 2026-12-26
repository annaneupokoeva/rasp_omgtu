"use strict";

/* ============================================================
   РУЗ Парсер — фронтенд
   Общается только со своим бэкендом (/api/*), тот уже ходит
   на rasp.omgtu.ru. Никаких внешних ресурсов — всё локально.
   ============================================================ */

const $ = (sel) => document.querySelector(sel);

const els = {
  input: $("#lecturer-input"),
  suggestions: $("#suggestions"),
  dateFrom: $("#date-from"),
  dateTo: $("#date-to"),
  loadBtn: $("#load-btn"),
  hint: $("#search-hint"),
  card: $("#lecturer-card"),
  avatar: $("#lecturer-avatar"),
  name: $("#lecturer-name"),
  dept: $("#lecturer-dept"),
  meta: $("#lecturer-meta"),
  stats: $("#lecturer-stats"),
  filters: $("#filters"),
  kindFilters: $("#kind-filters"),
  groupChips: $("#group-chips"),
  mineOnly: $("#mine-only"),
  textFilter: $("#text-filter"),
  futureOnly: $("#future-only"),
  expandAll: $("#expand-all"),
  collapseAll: $("#collapse-all"),
  schedule: $("#schedule"),
  status: $("#status"),
  exportJson: $("#export-json"),
  exportCsv: $("#export-csv"),
  refreshBtn: $("#refresh-btn"),
  dataBar: $("#data-bar"),
  dataTime: $("#data-time"),
  dataWarn: $("#data-warn"),
};

/* ---------- Состояние ---------- */
let selectedLecturer = null;   // {id, label, description, type}
let scheduleData = null;       // ответ /api/schedule
let activeKinds = new Set();   // включённые типы занятий (пусто = все)
let activeIndex = -1;          // активный пункт в выпадашке
let currentSuggestions = [];
let collapsedWeeks = new Set();// ключи свёрнутых недель (пн, "2026.09.01")
let weeksInit = false;         // дефолтное сворачивание уже выставлено

/* ---------- Мои группы (localStorage) ---------- */
const LS_KEY = "ruz:myGroups";
let myGroups = new Set(JSON.parse(localStorage.getItem(LS_KEY) || "[]"));
function saveMyGroups() { localStorage.setItem(LS_KEY, JSON.stringify([...myGroups])); }

/* ---------- Даты по умолчанию: учебный год ---------- */
function academicYearDefaults() {
  const now = new Date();
  const year = now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1; // с сентября
  const fmt = (d) => d.toISOString().slice(0, 10);
  els.dateFrom.value = fmt(new Date(year, 8, 1));       // 1 сентября
  els.dateTo.value = fmt(new Date(year, 11, 31));       // 31 декабря
}
academicYearDefaults();

/* ---------- Утилиты ---------- */
const debounce = (fn, ms) => {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
};

function showStatus(text, { loading = false, error = false } = {}) {
  els.status.classList.remove("hidden");
  els.status.classList.toggle("error", error);
  els.status.innerHTML = (loading ? '<div class="spinner"></div>' : "") +
    `<span>${text}</span>`;
}
function hideStatus() { els.status.classList.add("hidden"); }

async function apiGet(path) {
  const resp = await fetch(path);
  if (!resp.ok) {
    let msg = `Ошибка ${resp.status}`;
    try { msg = (await resp.json()).detail || msg; } catch { /* не JSON */ }
    throw new Error(msg);
  }
  return resp.json();
}

/* Цветовой класс типа занятия */
function kindClass(kind) {
  if (kind === "Лекция") return "kind-lecture";
  if (kind === "Практические занятия") return "kind-practice";
  if (kind === "Экзамен") return "kind-exam";
  if (kind === "Консультации перед экзаменом") return "kind-consult";
  return "kind-other";
}

/* ---------- Даты ---------- */
const MONTHS = ["января","февраля","марта","апреля","мая","июня",
                "июля","августа","сентября","октября","ноября","декабря"];
function prettyDate(dateStr) {           // "2026.09.01" -> "1 сентября 2026"
  const [y, m, d] = dateStr.split(".").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}
function todayStr() {
  const n = new Date();
  const p = (x) => String(x).padStart(2, "0");
  return `${n.getFullYear()}.${p(n.getMonth() + 1)}.${p(n.getDate())}`;
}
function fmtDay(dt) {
  const p = (x) => String(x).padStart(2, "0");
  return `${dt.getFullYear()}.${p(dt.getMonth() + 1)}.${p(dt.getDate())}`;
}
function mondayOf(dateStr) {
  const [y, m, d] = dateStr.split(".").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() - ((dt.getDay() + 6) % 7)); // понедельник
  return dt;
}
function weekRangeLabel(mon, sun) {
  if (mon.getMonth() === sun.getMonth() && mon.getFullYear() === sun.getFullYear()) {
    return `${mon.getDate()}–${sun.getDate()} ${MONTHS[mon.getMonth()]} ${mon.getFullYear()}`;
  }
  return `${mon.getDate()} ${MONTHS[mon.getMonth()]} – ${sun.getDate()} ${MONTHS[sun.getMonth()]} ${sun.getFullYear()}`;
}

/* Группировка дней по неделям (пн–вс). Номер недели — по полному расписанию. */
function buildWeeks(days) {
  const weeks = [];
  const byKey = new Map();
  for (const day of days) {
    const mon = mondayOf(day.date);
    const key = fmtDay(mon);
    if (!byKey.has(key)) {
      const sun = new Date(mon); sun.setDate(sun.getDate() + 6);
      const w = { key, number: weeks.length + 1, mon, sun, days: [] };
      byKey.set(key, w); weeks.push(w);
    }
    byKey.get(key).days.push(day);
  }
  return weeks;
}

/* ============================================================
   1. Автокомплит преподавателей
   ============================================================ */

const doSearch = debounce(async (q) => {
  if (q.trim().length < 2) { hideSuggestions(); return; }
  try {
    const data = await apiGet(`/api/search?q=${encodeURIComponent(q)}&type=lecturer`);
    currentSuggestions = data;
    renderSuggestions(data);
  } catch (e) {
    showStatus(`Не удалось найти преподавателей: ${e.message}`, { error: true });
  }
}, 300);

els.input.addEventListener("input", () => {
  selectedLecturer = null;
  els.loadBtn.disabled = true;
  doSearch(els.input.value);
});

els.input.addEventListener("keydown", (e) => {
  if (els.suggestions.classList.contains("hidden")) return;
  if (e.key === "ArrowDown") { e.preventDefault(); moveActive(1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); moveActive(-1); }
  else if (e.key === "Enter" && activeIndex >= 0 && currentSuggestions[activeIndex]) {
    e.preventDefault(); pick(currentSuggestions[activeIndex]);
  } else if (e.key === "Escape") { hideSuggestions(); }
});

document.addEventListener("click", (e) => {
  if (!e.target.closest(".autocomplete")) hideSuggestions();
});

function renderSuggestions(list) {
  activeIndex = -1;
  if (!list.length) {
    els.suggestions.innerHTML = '<li class="s-empty">Ничего не найдено</li>';
  } else {
    els.suggestions.innerHTML = list.map((item, i) =>
      `<li data-i="${i}"><span class="s-label">${escapeHtml(item.label)}</span>` +
      `<span class="s-desc">${escapeHtml(item.description || "")}</span></li>`
    ).join("");
    els.suggestions.querySelectorAll("li").forEach((li) =>
      li.addEventListener("click", () => pick(list[Number(li.dataset.i)]))
    );
  }
  els.suggestions.classList.remove("hidden");
}

function moveActive(delta) {
  const items = els.suggestions.querySelectorAll("li[data-i]");
  if (!items.length) return;
  activeIndex = (activeIndex + delta + items.length) % items.length;
  items.forEach((li, i) => li.classList.toggle("active", i === activeIndex));
}

function hideSuggestions() { els.suggestions.classList.add("hidden"); }

function pick(item) {
  selectedLecturer = item;
  els.input.value = item.label;
  hideSuggestions();
  els.loadBtn.disabled = false;
  els.hint.textContent = `Выбран: ${item.label}. Нажмите «Показать расписание».`;
  els.loadBtn.focus();
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ============================================================
   2. Загрузка расписания
   ============================================================ */

els.loadBtn.addEventListener("click", loadSchedule);

/* Через сколько минут данные считаются устаревшими (предупреждение) */
const STALE_MINUTES = 30;

async function loadSchedule(refresh = false) {
  if (!selectedLecturer) return;
  const from = els.dateFrom.value, to = els.dateTo.value;
  if (!from || !to) { showStatus("Укажите даты начала и окончания.", { error: true }); return; }

  els.loadBtn.disabled = true;
  els.refreshBtn.disabled = true;
  showStatus(refresh
    ? "Обновляю расписание с rasp.omgtu.ru…"
    : "Загружаю расписание с rasp.omgtu.ru… (первый раз может занять ~10 секунд)", { loading: true });

  try {
    scheduleData = await apiGet(
      `/api/schedule?type=${selectedLecturer.type}&id=${selectedLecturer.id}&from=${from}&to=${to}` +
      (refresh ? "&refresh=1" : "")
    );
    if (!refresh) weeksInit = false; // при обновлении сохраняем, какие недели свёрнуты
    hideStatus();
    renderLecturerCard();
    renderFilters();
    renderSchedule();
    renderDataBar();
  } catch (e) {
    showStatus(`Ошибка загрузки: ${e.message}`, { error: true });
  } finally {
    els.loadBtn.disabled = false;
    els.refreshBtn.disabled = false;
  }
}

els.refreshBtn.addEventListener("click", () => loadSchedule(true));

/* Строка «данные на HH:MM» и предупреждение, если данные старые */
function renderDataBar() {
  if (!scheduleData || !scheduleData.fetched_at) { els.dataBar.classList.add("hidden"); return; }
  els.dataBar.classList.remove("hidden");
  const loadedAt = new Date(scheduleData.fetched_at * 1000);
  const minutes = Math.floor((Date.now() - loadedAt.getTime()) / 60000);
  const hhmm = loadedAt.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const ago = minutes < 1 ? "только что" : `${minutes} мин назад`;
  els.dataTime.innerHTML = `Данные на <b>${hhmm}</b> (${ago})`;

  const stale = minutes >= STALE_MINUTES;
  els.dataWarn.classList.toggle("hidden", !stale);
  els.dataWarn.textContent = stale
    ? `⚠ Данным больше ${STALE_MINUTES} мин — в РУЗе могло что-то измениться. Нажмите «Обновить».`
    : "";
}

// Обновляем «N мин назад» и предупреждение без перезагрузки данных
setInterval(renderDataBar, 60 * 1000);

/* ---------- Карточка преподавателя ---------- */
function renderLecturerCard() {
  const { label, description } = selectedLecturer;
  const { person, stats, total, from, to } = scheduleData;

  els.avatar.textContent = label.split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase();
  els.name.textContent = label;
  els.dept.textContent = description || "—";

  const meta = [];
  if (person.rank) meta.push(`Должность: ${person.rank}`);
  if (person.email) meta.push(`Email: ${person.email}`);
  meta.push(`Период: ${prettyDate(from.replaceAll("-", "."))} — ${prettyDate(to.replaceAll("-", "."))}`);
  els.meta.textContent = meta.join(" · ");

  const byKind = stats.byKind;
  const stat = (num, label) => `<div class="stat"><div class="stat-num">${num}</div><div class="stat-label">${label}</div></div>`;
  els.stats.innerHTML =
    stat(total, "всего пар") +
    stat(byKind["Лекция"] || 0, "лекций") +
    stat(byKind["Практические занятия"] || 0, "практик") +
    stat(byKind["Экзамен"] || 0, "экзаменов") +
    stat(byKind["Консультации перед экзаменом"] || 0, "консультаций") +
    stat(stats.disciplines.length, "дисциплин") +
    stat(stats.groups.length, "групп / потоков") +
    stat(stats.auditoriums.length, "аудиторий");

  els.card.classList.remove("hidden");
}

/* ============================================================
   3. Фильтры: типы занятий + Мои группы
   ============================================================ */

function renderFilters() {
  if (!els.kindFilters || !els.groupChips) return; // страховка от рассинхрона HTML/JS
  const { byKind, groups } = scheduleData.stats;

  activeKinds = new Set(Object.keys(byKind));
  els.kindFilters.innerHTML = Object.entries(byKind).map(([kind, cnt]) =>
    `<button class="chip" data-kind="${escapeHtml(kind)}">
       <span class="dot" style="background:var(--${kindClass(kind).replace("kind-", "c-")})"></span>
       ${escapeHtml(kind)} <span class="cnt">${cnt}</span>
     </button>`
  ).join("");
  els.kindFilters.querySelectorAll(".chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      const kind = chip.dataset.kind;
      if (activeKinds.has(kind)) { activeKinds.delete(kind); chip.classList.add("off"); }
      else { activeKinds.add(kind); chip.classList.remove("off"); }
      renderSchedule();
    })
  );

  renderGroupChips(groups);
  els.filters.classList.remove("hidden");
}

/* Чипсы «Мои группы»: клик = подсветить пары этой группы (сохраняется) */
function renderGroupChips(groups = scheduleData?.stats.groups || []) {
  els.groupChips.innerHTML = groups.map((g) =>
    `<button class="chip ${myGroups.has(g) ? "mine" : ""}" data-group="${escapeHtml(g)}">${escapeHtml(g)}</button>`
  ).join("") || '<span class="hint">Групп в расписании нет</span>';

  els.groupChips.querySelectorAll(".chip").forEach((chip) =>
    chip.addEventListener("click", () => {
      const g = chip.dataset.group;
      if (myGroups.has(g)) myGroups.delete(g); else myGroups.add(g);
      saveMyGroups();
      renderGroupChips();
      renderSchedule();
    })
  );
}

els.mineOnly.addEventListener("change", renderSchedule);
els.textFilter.addEventListener("input", debounce(renderSchedule, 150));
els.futureOnly.addEventListener("change", renderSchedule);

/* ============================================================
   4. Отрисовка расписания: таблица по неделям
   (как на оригинале: строки = пары по времени, столбцы = дни пн–вс)
   ============================================================ */

const DOW_SHORT = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const MONTHS_SHORT = ["янв","фев","мар","апр","мая","июн","июл","авг","сен","окт","ноя","дек"];

function lessonVisible(l) {
  if (activeKinds.size && !activeKinds.has(l.kind)) return false;
  if (els.mineOnly.checked && !myGroups.has(l.group || l.stream)) return false;
  if (els.futureOnly.checked && l.date < todayStr()) return false;
  const q = els.textFilter.value.trim().toLowerCase();
  if (q) {
    const hay = `${l.discipline} ${l.auditorium} ${l.building} ${l.group || ""} ${l.stream || ""}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function renderSchedule() {
  if (!scheduleData) return;
  const weeks = buildWeeks(scheduleData.days);
  const today = todayStr();

  // По умолчанию прошедшие недели свёрнуты, текущая и будущие — развёрнуты
  if (!weeksInit) {
    collapsedWeeks = new Set(weeks.filter((w) => fmtDay(w.sun) < today).map((w) => w.key));
    weeksInit = true;
  }

  const html = weeks.map((w) => {
    // 7 колонок: понедельник..воскресенье (даже если в какой-то день пар нет)
    const columns = [];
    for (let i = 0; i < 7; i++) {
      const dt = new Date(w.mon); dt.setDate(dt.getDate() + i);
      const dateStr = fmtDay(dt);
      const day = w.days.find((d) => d.date === dateStr);
      columns.push({
        dt, dateStr, dow: DOW_SHORT[i],
        lessons: day ? day.lessons.filter(lessonVisible) : [],
      });
    }
    const total = columns.reduce((s, c) => s + c.lessons.length, 0);
    if (!total) return "";

    const isCurrent = fmtDay(w.mon) <= today && today <= fmtDay(w.sun);
    const collapsed = collapsedWeeks.has(w.key);

    return `
      <section class="week ${collapsed ? "collapsed" : ""} ${isCurrent ? "today-week" : ""}">
        <div class="week-head" data-week="${w.key}" title="Нажмите, чтобы свернуть/развернуть">
          <span class="week-chevron">▾</span>
          <span class="week-title">Неделя ${w.number}</span>
          <span class="week-range">${weekRangeLabel(w.mon, w.sun)}</span>
          ${isCurrent ? '<span class="today-badge">текущая</span>' : ""}
          <span class="week-count">${total} пар</span>
        </div>
        <div class="week-body"><div class="week-table-wrap">${renderWeekTable(columns, today)}</div></div>
      </section>`;
  }).join("");

  els.schedule.innerHTML = html ||
    `<div class="day"><div class="empty-day">По выбранным фильтрам пар нет.</div></div>`;
}

/* Таблица одной недели: строки — временные слоты, столбцы — дни */
function renderWeekTable(columns, today) {
  const slots = new Map(); // "08:00|09:30" -> {start, end, pair}
  for (const c of columns) {
    for (const l of c.lessons) {
      const k = `${l.start}|${l.end}`;
      if (!slots.has(k)) slots.set(k, { start: l.start, end: l.end, pair: l.pair });
    }
  }
  const slotList = [...slots.values()].sort((a, b) => a.start.localeCompare(b.start));

  const head = `<tr><th class="corner"></th>` + columns.map((c) =>
    `<th class="day-col ${c.dateStr === today ? "today-col" : ""}">
       <span class="dc-dow">${c.dow}</span>
       <span class="dc-date">${c.dt.getDate()} ${MONTHS_SHORT[c.dt.getMonth()]}</span>
     </th>`).join("") + `</tr>`;

  const rows = slotList.map((s) => {
    const cells = columns.map((c) => {
      const ls = c.lessons.filter((l) => l.start === s.start && l.end === s.end);
      return `<td class="${c.dateStr === today ? "today-col" : ""}">${ls.map(renderCellLesson).join("")}</td>`;
    }).join("");
    return `<tr><th class="slot-cell">${s.start}–${s.end}${s.pair ? `<small>${s.pair}-я пара</small>` : ""}</th>${cells}</tr>`;
  }).join("");

  return `<table class="week-table"><thead>${head}</thead><tbody>${rows}</tbody></table>`;
}

/* Одна пара внутри ячейки таблицы */
function renderCellLesson(l) {
  const gkey = l.group || l.stream;
  const mine = gkey && myGroups.has(gkey);
  const numTitle = l.number
    ? `Занятие ${l.number} из ${l.total || "?"} у группы ${gkey} по дисциплине «${l.discipline}» (с 1 сентября по 31 августа)`
    : "";
  return `
    <div class="cell-lesson ${kindClass(l.kind)} ${mine ? "mine" : ""}">
      <div class="cell-disc">${escapeHtml(l.discipline)}</div>
      ${l.number ? `<div class="cell-num" title="${escapeHtml(numTitle)}">Занятие ${l.number} из ${l.total || "?"}</div>` : ""}
      <div class="cell-meta"><span class="kind-badge ${kindClass(l.kind)}">${escapeHtml(l.kind)}</span></div>
      <div class="cell-sub">ауд. ${escapeHtml(l.auditorium || "—")}${l.building ? ` (${escapeHtml(l.building)})` : ""}${renderAccess(l)}</div>
      ${renderPrevRoom(l)}
      <div class="cell-grp">${mine ? "★ " : ""}${escapeHtml(gkey || "—")}</div>
      ${l.note ? `<div class="cell-sub">⚠ ${escapeHtml(l.note)}</div>` : ""}
    </div>`;
}

/* Тип доступа в аудиторию: ключ-карта или обычный ключ */
function renderAccess(l) {
  if (l.access === "keycard") {
    return ` <span class="access keycard" title="Аудитория открывается ключ-картой">ключ-карта</span>`;
  }
  if (l.access === "key") {
    return ` <span class="access key" title="Аудитория открывается обычным ключом">ключ</span>`;
  }
  return "";
}

/* Строка «до этого в аудитории»: была ли аудитория занята на предыдущей паре и кем */
function renderPrevRoom(l) {
  if (l.prev_room_state === "free") {
    return `<div class="cell-prev prev-free">◀ до этого в ауд. — свободна</div>`;
  }
  if (l.prev_room_state === "busy" && l.prev_room) {
    const p = l.prev_room;
    const title = `${p.discipline || ""} · ${p.kind || ""} · ${p.start}–${p.end}`;
    return `<div class="cell-prev prev-busy" title="${escapeHtml(title)}">
        ◀ до этого в ауд. — занята: <b>${escapeHtml(p.lecturer || "—")}</b>
        ${p.group ? `, ${escapeHtml(p.group)}` : ""}${p.pair ? `, ${p.pair}-я пара` : ""}
      </div>`;
  }
  return `<div class="cell-prev prev-unknown">◀ до этого в ауд. — нет данных</div>`;
}

/* Сворачивание недель по клику на заголовок (без полной перерисовки) */
els.schedule.addEventListener("click", (e) => {
  const head = e.target.closest(".week-head");
  if (!head) return;
  const key = head.dataset.week;
  head.closest(".week").classList.toggle("collapsed");
  if (collapsedWeeks.has(key)) collapsedWeeks.delete(key);
  else collapsedWeeks.add(key);
});

els.expandAll.addEventListener("click", () => { collapsedWeeks.clear(); renderSchedule(); });
els.collapseAll.addEventListener("click", () => {
  if (!scheduleData) return;
  collapsedWeeks = new Set(buildWeeks(scheduleData.days).map((w) => w.key));
  renderSchedule();
});

/* ============================================================
   5. Экспорт
   ============================================================ */

function download(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

els.exportJson.addEventListener("click", () => {
  if (!scheduleData) return;
  download(`schedule_${selectedLecturer.id}.json`,
           JSON.stringify(scheduleData, null, 2), "application/json");
});

els.exportCsv.addEventListener("click", () => {
  if (!scheduleData) return;
  const rows = [["Дата", "День", "Начало", "Конец", "Пара (слот)", "№ пары по дисциплине",
                 "Дисциплина", "Тип", "Аудитория", "Корпус", "Группа/Поток"]];
  for (const day of scheduleData.days) {
    for (const l of day.lessons) {
      rows.push([day.date, day.weekday, l.start, l.end, l.pair ?? "", l.number ?? "",
                 l.discipline, l.kind, l.auditorium || "", l.building || "",
                 l.stream || l.group || ""]);
    }
  }
  const csv = rows.map((r) => r.map((c) => `"${String(c).replaceAll('"', '""')}"`).join(";")).join("\n");
  download(`schedule_${selectedLecturer.id}.csv`, "\ufeff" + csv, "text/csv;charset=utf-8");
});

/* ============================================================
   6. Тема (светлая / тёмная)
   ============================================================ */
(function initTheme() {
  const btn = document.getElementById("theme-toggle");
  const apply = (theme) => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("theme", theme);
    btn.textContent = theme === "light" ? "☀️ Светлая" : "🌙 Тёмная";
  };
  apply(document.documentElement.getAttribute("data-theme") || "dark");
  btn.addEventListener("click", () => {
    apply(document.documentElement.getAttribute("data-theme") === "light" ? "dark" : "light");
  });
})();
