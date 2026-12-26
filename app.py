"""
Бэкенд для сайта-парсера расписания ОмГТУ (РУЗ).

Логика:
  1. Фронтенд обращается ТОЛЬКО к этому серверу (нет проблем с CORS).
  2. Сервер проксирует запросы к официальному API https://rasp.omgtu.ru/api/,
     нормализует ответ (выкидывает ~90 лишних полей) и группирует по дням.
  3. Большой диапазон дат режется на месяцы, месяцы грузятся ПАРАЛЛЕЛЬНО —
     это примерно в 2 раза быстрее, чем один запрос на весь семестр.
  4. Результаты кэшируются в памяти (TTL), чтобы не дёргать чужой сервер
     при каждом открытии страницы.

API этого сервера:
  GET /api/search?q=<текст>&type=lecturer
      -> [{"id": 6576, "label": "КАЛАШНИКОВА В.В.", "description": "Колледж ОмГТУ", "type": "lecturer"}]

  GET /api/schedule?type=lecturer&id=6576&from=2026-09-01&to=2026-12-31[&refresh=1]
      -> {"total": 178, "lecturer": {...}, "stats": {...}, "days": [{"date": ..., "lessons": [...]}]}

  GET /api/health -> {"ok": true}
"""

import asyncio
import calendar
import time
from datetime import date

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.staticfiles import StaticFiles

# ---------------------------------------------------------------------------
# Конфигурация
# ---------------------------------------------------------------------------

API_BASE = "https://rasp.omgtu.ru/api"
USER_AGENT = "rasp-parser/1.0 (educational project)"

SEARCH_TTL = 300          # кэш поиска, сек
SCHEDULE_TTL = 30 * 60    # кэш расписания, сек
MAX_RANGE_DAYS = 366      # защита от абьюза: не больше года за раз
UPSTREAM_TIMEOUT = 60     # сек на один запрос к источнику

# ---------------------------------------------------------------------------
# Простой TTL-кэш в памяти: {ключ: (timestamp, значение)}
# ---------------------------------------------------------------------------

_cache: dict[str, tuple[float, object]] = {}


def cache_get(key: str):
    item = _cache.get(key)
    if item is None:
        return None
    ts, value = item
    if time.time() - ts > value[1]:  # value = (ttl, payload)
        _cache.pop(key, None)
        return None
    return value[0]


def cache_set(key: str, payload, ttl: int) -> None:
    _cache[key] = (time.time(), (payload, ttl))


# ---------------------------------------------------------------------------
# Работа с upstream API
# ---------------------------------------------------------------------------

async def _fetch_json(client: httpx.AsyncClient, url: str, params: dict | None = None):
    """Один GET к источнику с понятной ошибкой при сбое."""
    try:
        resp = await client.get(url, params=params)
        resp.raise_for_status()
        return resp.json()
    except httpx.HTTPStatusError as e:
        raise HTTPException(502, f"Источник вернул {e.response.status_code}") from e
    except (httpx.TimeoutException, httpx.RequestError) as e:
        raise HTTPException(502, f"Не удалось связаться с источником: {e}") from e


def academic_year_start(d: date) -> date:
    """1 сентября учебного года, к которому относится дата d."""
    return date(d.year if d.month >= 9 else d.year - 1, 9, 1)


def academic_year_end(d: date) -> date:
    """31 августа — последний день учебного года, к которому относится дата d."""
    return date(d.year + 1 if d.month >= 9 else d.year, 8, 31)


def month_chunks(start: date, end: date) -> list[tuple[date, date]]:
    """Разрезать [start, end] на куски по календарным месяцам."""
    from datetime import timedelta
    chunks = []
    cur = start
    while cur <= end:
        last_day = calendar.monthrange(cur.year, cur.month)[1]
        chunk_end = min(date(cur.year, cur.month, last_day), end)
        chunks.append((cur, chunk_end))
        cur = chunk_end + timedelta(days=1)
    return chunks


# Аудитории, которые открываются ключ-картой; остальные — обычными ключами
KEYCARD_ROOMS_RAW = ["14-518", "14-206", "14-218", "14-216", "14-209", "14-114", "14-320",
                     "14-319", "14-310", "14-314", "13-401", "13-407", "13-402", "13-404",
                     "13-304", "13-205а", "13-205", "13-203"]


def normalize_room(name: str) -> str:
    """Нормализация номера аудитории: без пробелов, в нижнем регистре,
    латинская «a» заменяется на кириллическую «а» (в данных встречаются обе)."""
    return name.strip().lower().replace(" ", "").replace("a", "а")


KEYCARD_ROOMS = {normalize_room(r) for r in KEYCARD_ROOMS_RAW}


def room_access(auditorium: str | None) -> str | None:
    """'keycard' — ключ-карта, 'key' — обычный ключ, None — аудитория не указана."""
    if not auditorium:
        return None
    return "keycard" if normalize_room(auditorium) in KEYCARD_ROOMS else "key"


def normalize_lesson(raw: dict) -> dict:
    """Выкинуть лишнее, оставить только то, что нужно фронтенду."""
    groups = [g.get("group") for g in raw.get("listGroups") or [] if g.get("group")]
    group = raw.get("group") or (groups[0] if groups else None)
    return {
        "date": raw.get("date"),                      # "2026.09.01"
        "weekday": raw.get("dayOfWeekString"),        # "Вт"
        "start": raw.get("beginLesson"),              # "08:00"
        "end": raw.get("endLesson"),                  # "09:30"
        "pair": raw.get("lessonNumberStart"),         # номер пары
        "discipline": raw.get("discipline"),
        "kind": raw.get("kindOfWork"),                # Лекция / Практика / Экзамен / ...
        "auditorium": raw.get("auditorium"),
        "building": raw.get("building"),
        "group": group,
        "stream": raw.get("stream"),                  # "Поток ССАо-243, ССА-252" или null
        "note": raw.get("note") or None,
        "lecturer": raw.get("lecturer") or None,
        "access": room_access(raw.get("auditorium")),  # keycard / key / None
        "room_id": raw.get("auditoriumOid"),          # внутреннее поле, для «пары до этого»
        "group_oid": raw.get("groupOid") or next(
            (g.get("groupOid") for g in raw.get("listGroups") or [] if g.get("groupOid")), None),
    }


ROOM_CONCURRENCY = 10  # одновременных запросов к источнику по аудиториям


def build_group_sequence(raw: list[dict]) -> dict:
    """Расписание группы -> {(date, start, discipline): (номер, всего по дисциплине)}.

    Пара считается один раз на слот (дата+время+дисциплина), даже если её
    записей несколько (например, подгруппы).
    """
    seen, slots = set(), []
    for x in raw:
        k = (x.get("date"), x.get("beginLesson"), x.get("discipline"))
        if k in seen:
            continue
        seen.add(k)
        slots.append(k)
    slots.sort(key=lambda k: (k[0] or "", k[1] or ""))
    totals: dict = {}
    for k in slots:
        totals[k[2]] = totals.get(k[2], 0) + 1
    numbers, running = {}, {}
    for k in slots:
        running[k[2]] = running.get(k[2], 0) + 1
        numbers[k] = (running[k[2]], totals[k[2]])
    return numbers


async def load_group_sequences(group_oids: set[int], start: date, end: date,
                               refresh: bool = False) -> dict:
    """Расписание каждой группы за период -> нумерация пар по дисциплине."""
    if not group_oids:
        return {}
    sem = asyncio.Semaphore(ROOM_CONCURRENCY)
    oids = list(group_oids)
    async with httpx.AsyncClient(headers={"User-Agent": USER_AGENT},
                                 timeout=UPSTREAM_TIMEOUT) as client:
        async def load(oid: int):
            key = f"group:{oid}:{start}:{end}"
            hit = None if refresh else cache_get(key)
            if hit is None:
                async with sem:
                    raw = await _fetch_json(
                        client, f"{API_BASE}/schedule/group/{oid}",
                        params={"start": start.strftime("%Y-%m-%d"),
                                "finish": end.strftime("%Y-%m-%d"), "lng": 1})
                hit = build_group_sequence(raw)
                cache_set(key, hit, SCHEDULE_TTL)
            return hit

        outcomes = await asyncio.gather(*[load(o) for o in oids], return_exceptions=True)
    return {o: r for o, r in zip(oids, outcomes) if not isinstance(r, Exception)}


async def attach_prev_room(lessons: list[dict], start: date, end: date,
                           refresh: bool = False) -> None:
    """Для каждой пары: была ли её аудитория занята раньше в тот же день и кем.

    «Предыдущая» — ближайшая по времени пара в той же аудитории, которая
    закончилась до начала текущей. Если такой пары в этот день нет — аудитория
    свободна до этой пары. Если данных по аудитории нет — состояние unknown.
    """
    room_ids = {l["room_id"] for l in lessons if l.get("room_id")}
    occupancy: dict[int, list[dict]] = {}

    if room_ids:
        sem = asyncio.Semaphore(ROOM_CONCURRENCY)
        async with httpx.AsyncClient(headers={"User-Agent": USER_AGENT},
                                     timeout=UPSTREAM_TIMEOUT) as client:
            async def load_room(oid: int):
                key = f"room:{oid}:{start}:{end}"
                hit = None if refresh else cache_get(key)
                if hit is None:
                    async with sem:  # аудитория за период — один запрос (быстрее, чем по месяцам)
                        raw = await _fetch_json(
                            client, f"{API_BASE}/schedule/auditorium/{oid}",
                            params={"start": start.strftime("%Y-%m-%d"),
                                    "finish": end.strftime("%Y-%m-%d"), "lng": 1})
                    hit = [normalize_lesson(x) for x in raw]
                    cache_set(key, hit, SCHEDULE_TTL)
                return hit

            outcomes = await asyncio.gather(*[load_room(o) for o in room_ids],
                                            return_exceptions=True)
        for oid, res in zip(room_ids, outcomes):
            if not isinstance(res, Exception):  # сбой одной аудитории не ломает расписание
                occupancy[oid] = res

    for l in lessons:
        oid = l.pop("room_id", None)
        l["prev_room"] = None
        if not oid or oid not in occupancy:
            l["prev_room_state"] = "unknown"
            continue
        before = [o for o in occupancy[oid]
                  if o["date"] == l["date"] and o["end"] and l["start"]
                  and o["end"] <= l["start"]]
        if not before:
            l["prev_room_state"] = "free"
            continue
        p = max(before, key=lambda o: o["end"])
        l["prev_room_state"] = "busy"
        l["prev_room"] = {
            "start": p["start"], "end": p["end"], "pair": p["pair"],
            "lecturer": p["lecturer"], "group": p["group"] or p["stream"],
            "discipline": p["discipline"], "kind": p["kind"],
        }


# ---------------------------------------------------------------------------
# FastAPI
# ---------------------------------------------------------------------------

app = FastAPI(title="РУЗ Парсер — ОмГТУ", version="1.0.0")


@app.middleware("http")
async def no_cache_static(request: Request, call_next):
    """Главная и статика — без кэша, чтобы браузер не показывал устаревшие файлы
    (иначе новый app.js может запуститься на старом index.html и упасть)."""
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
    return response


@app.get("/api/health")
async def health():
    return {"ok": True, "source": API_BASE}


@app.get("/api/search")
async def search(q: str = Query(..., min_length=1, max_length=100),
                 type: str = Query("lecturer", max_length=20)):
    """Автокомплит: поиск преподавателя (или группы/аудитории) по имени."""
    key = f"search:{type}:{q.strip().lower()}"
    cached = cache_get(key)
    if cached is not None:
        return cached

    url = f"{API_BASE}/search"
    async with httpx.AsyncClient(headers={"User-Agent": USER_AGENT},
                                 timeout=UPSTREAM_TIMEOUT) as client:
        data = await _fetch_json(client, url, params={"term": q, "type": type})

    result = [
        {"id": item.get("id"), "label": item.get("label"),
         "description": item.get("description"), "type": item.get("type")}
        for item in data
    ]
    cache_set(key, result, SEARCH_TTL)
    return result


@app.get("/api/schedule")
async def schedule(type: str = Query("lecturer", max_length=20),
                   id: int = Query(..., gt=0),
                   from_: date = Query(..., alias="from"),
                   to: date = Query(...),
                   refresh: bool = False):
    """Расписание за диапазон дат: все пары, сгруппированные по дням."""
    if from_ > to:
        raise HTTPException(400, "Дата начала позже даты окончания")
    if (to - from_).days > MAX_RANGE_DAYS:
        raise HTTPException(400, f"Диапазон не больше {MAX_RANGE_DAYS} дней")

    # Нумерация пар для технической карты считается с 1 сентября учебного года,
    # поэтому данные тянем с начала учебного года, а отдаём запрошенный диапазон.
    # Общее число пар («из скольки») считаем до конца учебного года,
    # поэтому грузим с 1 сентября по 31 августа (включая запланированные пары).
    fetch_from = min(from_, academic_year_start(from_))
    fetch_to = max(to, academic_year_end(from_))

    key = f"schedule.v5:{type}:{id}:{fetch_from}:{fetch_to}:{from_}:{to}"
    if not refresh:
        cached = cache_get(key)
        if cached is not None:
            return cached

    chunks = month_chunks(fetch_from, fetch_to)

    async def load_chunk(client, chunk_start, chunk_end):
        url = f"{API_BASE}/schedule/{type}/{id}"
        params = {
            "start": chunk_start.strftime("%Y-%m-%d"),
            "finish": chunk_end.strftime("%Y-%m-%d"),
            "lng": 1,
        }
        return await _fetch_json(client, url, params=params)

    async with httpx.AsyncClient(headers={"User-Agent": USER_AGENT},
                                 timeout=UPSTREAM_TIMEOUT) as client:
        results = await asyncio.gather(
            *[load_chunk(client, s, e) for s, e in chunks]
        )

    raw_lessons = [lesson for chunk in results for lesson in chunk]
    lessons = [normalize_lesson(x) for x in raw_lessons]
    lessons.sort(key=lambda x: (x["date"] or "", x["start"] or ""))

    # Порядковый номер пары «для группы по дисциплине» и общее число таких пар.
    # Берём расписание каждой группы за учебный год и находим в нём эту пару.
    group_seqs = await load_group_sequences(
        {l["group_oid"] for l in lessons if l.get("group_oid")}, fetch_from, fetch_to, refresh)

    # Запасной вариант (если группы нет в расписании): счёт по парам преподавателя
    counters: dict[tuple[str, str], int] = {}
    for lesson in lessons:
        k = (lesson["group"] or lesson["stream"] or "—", lesson["discipline"] or "—")
        counters[k] = counters.get(k, 0) + 1
        lesson["number"] = counters[k]
    for lesson in lessons:
        k = (lesson["group"] or lesson["stream"] or "—", lesson["discipline"] or "—")
        lesson["total"] = counters[k]
        match = group_seqs.get(lesson.pop("group_oid", None), {}).get(
            (lesson["date"], lesson["start"], lesson["discipline"]))
        if match:
            lesson["number"], lesson["total"] = match

    # Отдаём только запрошенный диапазон (нумерация уже посчитана с сентября)
    lo, hi = from_.strftime("%Y.%m.%d"), to.strftime("%Y.%m.%d")
    lessons = [l for l in lessons if lo <= (l["date"] or "") <= hi]

    # Пара «до этого» в той же аудитории (загружаем расписание аудиторий за диапазон)
    await attach_prev_room(lessons, from_, to, refresh)

    # Группировка по дням
    days = []
    for lesson in lessons:
        if not days or days[-1]["date"] != lesson["date"]:
            days.append({"date": lesson["date"], "weekday": lesson["weekday"],
                         "lessons": []})
        days[-1]["lessons"].append(lesson)

    # Статистика — по показанному диапазону
    by_kind: dict[str, int] = {}
    disciplines, groups, auditoriums = set(), set(), set()
    for lesson in lessons:
        by_kind[lesson["kind"] or "—"] = by_kind.get(lesson["kind"] or "—", 0) + 1
        if lesson["discipline"]:
            disciplines.add(lesson["discipline"])
        if lesson["group"]:
            groups.add(lesson["group"])
        if lesson["stream"]:
            groups.add(lesson["stream"])
        if lesson["auditorium"]:
            auditoriums.add(lesson["auditorium"])

    rank = next((x.get("lecturer_rank") for x in raw_lessons if x.get("lecturer_rank")), None)
    email = next((x.get("lecturerEmail") for x in raw_lessons if x.get("lecturerEmail")), None)

    payload = {
        "type": type,
        "id": id,
        "from": from_.isoformat(),
        "to": to.isoformat(),
        "total": len(lessons),
        "person": {"rank": rank, "email": email},
        "stats": {
            "byKind": by_kind,
            "disciplines": sorted(disciplines),
            "groups": sorted(groups),
            "auditoriums": sorted(auditoriums),
        },
        "days": days,
        "fetched_at": time.time(),  # когда данные загружены из РУЗа (сек, UTC)
    }
    cache_set(key, payload, SCHEDULE_TTL)
    return payload


# Статика фронтенда (index.html отдаётся на /)
app.mount("/", StaticFiles(directory="static", html=True), name="static")


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
