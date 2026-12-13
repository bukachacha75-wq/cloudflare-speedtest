'use strict';
/*
 * Замер скорости через Cloudflare — эталонная методика.
 *
 * Все измерения времени — только performance.now().
 * Date используется только для подписи времени в истории (не для замеров).
 * Сетевые обращения — только к speed.cloudflare.com, обычные HTTPS GET/POST
 * к стандартным эндпоинтам (__down, __up, cdn-cgi/trace), без кастомных
 * заголовков и маркеров. Никакого WebRTC, аналитики и телеметрии.
 *
 * Методика:
 *  - Скачивание: 6 параллельных потоков, ~10 с окно измерения + 2 с прогрев
 *    (отбрасывается, TCP slow start). Размер чанков адаптивный:
 *    0.5 → 1 → 5 → 10 → 25 МБ.
 *  - Загрузка: 4 параллельных потока, данные генерируются в памяти,
 *    та же методика (прогрев 2 с + окно 10 с).
 *  - Итог фазы — СРЕДНЯЯ скорость за окно (байты, попавшие в окно,
 *    делённые на 10 с), как у Ookla и у самого Cloudflare. Медиана
 *    секундных интервалов для итога НЕ годится: на рваном канале
 *    (LTE) данные идут пачками, и медиана занижает результат почти
 *    вдвое. Медиана используется только между прогонами (режим 3 прогона).
 *  - Жёсткий дедлайн фазы: AbortController прерывает зависшие
 *    fetch/read ровно в конце окна, иначе фаза висит далеко за 12 с.
 *  - Пинг: 15 замеров, отчёт — медиана, минимум, джиттер (среднее абсолютное
 *    отклонение между соседними замерами).
 *  - Живая скорость — по окну 2 с (сглаживание, чтобы цифры не скакали).
 *  - Анти-кэш: случайный параметр в URL + cache: 'no-store'.
 */

const BASE = 'https://speed.cloudflare.com';
const WARMUP_MS = 2000;      // прогрев (отбрасывается)
const WINDOW_SEC = 10;       // окно измерения, секунд
const DL_STREAMS = 6;        // параллельных потоков скачивания
const UL_STREAMS = 4;        // параллельных потоков загрузки
const PING_COUNT = 15;       // замеров пинга
const DL_SIZES = [512 * 1024, 1024 * 1024, 5 * 1024 * 1024, 10 * 1024 * 1024, 25 * 1024 * 1024];
const UL_SIZES = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 10 * 1024 * 1024];
const HISTORY_KEY = 'cfSpeedHistoryV1';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randParam = () => 'r=' + Math.random().toString(36).slice(2, 10);
const median = (arr) => {
  const a = [...arr].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const fmtMbps = (v) => (v == null || !isFinite(v) || v < 0 ? '—' : v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2));
const fmtMs = (v) => (v == null || !isFinite(v) ? '—' : v >= 100 ? v.toFixed(0) : v.toFixed(1));

/* ---------- интервалы ---------- */
// Сегменты {start, end, bytes} — времена в шкале performance.now().
// Для каждой секунды окна считаем Мбит/с по перекрытию сегментов,
// затем берём медиану интервалов.
function intervalMbps(segments, warmupMs, windowSec) {
  const out = [];
  for (let k = 0; k < windowSec; k++) {
    const b0 = warmupMs + k * 1000;
    const b1 = b0 + 1000;
    let bytes = 0;
    for (const s of segments) {
      if (s.end <= s.start) continue;
      const o0 = Math.max(s.start, b0);
      const o1 = Math.min(s.end, b1);
      if (o1 > o0) bytes += s.bytes * (o1 - o0) / (s.end - s.start);
    }
    out.push((bytes * 8) / 1e6);
  }
  return out;
}

function stepSize(sizes, cur, dir) {
  const i = sizes.indexOf(cur);
  const j = Math.min(sizes.length - 1, Math.max(0, i + dir));
  return sizes[j];
}

// Средняя скорость за окно (Мбит/с): сумма секундных интервалов / число секунд.
// Это и есть итог фазы — байты, попавшие в окно, делённые на время окна.
function windowAvgMbps(segments, warmupMs, windowSec) {
  const bins = intervalMbps(segments, warmupMs, windowSec);
  return bins.reduce((a, b) => a + b, 0) / windowSec;
}

/* ---------- trace ---------- */
async function getTrace() {
  const res = await fetch(`${BASE}/cdn-cgi/trace?${randParam()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const out = {};
  for (const line of (await res.text()).split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

/* ---------- город по коду точки Cloudflare (colo) ---------- */
// Коды colo — это IATA-коды аэропортов ближайшего города.
// Расшифровка локальная, без лишних запросов. Неизвестный код
// показывается как есть, ничего не падает.
const COLO_CITIES = {
  AKL: 'Окленд', AMS: 'Амстердам', ANC: 'Анкоридж', ARN: 'Стокгольм',
  ATL: 'Атланта', ATH: 'Афины', AUS: 'Остин', BLR: 'Бангалор',
  BNE: 'Брисбен', BOG: 'Богота', BOM: 'Мумбаи', BOS: 'Бостон',
  BRU: 'Брюссель', BUD: 'Будапешт', CAI: 'Каир', CDG: 'Париж',
  CGK: 'Джакарта', CLT: 'Шарлотт', CPH: 'Копенгаген', DEL: 'Дели',
  DEN: 'Денвер', DFW: 'Даллас', DME: 'Москва', DTW: 'Детройт',
  DUB: 'Дублин', DUS: 'Дюссельдорф', EWR: 'Ньюарк', EZE: 'Буэнос-Айрес',
  FRA: 'Франкфурт', GIG: 'Рио-де-Жанейро', GRU: 'Сан-Паулу', HAM: 'Гамбург',
  HEL: 'Хельсинки', HKG: 'Гонконг', HND: 'Токио', HNL: 'Гонолулу',
  IAD: 'Вашингтон', IAH: 'Хьюстон', ICN: 'Сеул', IST: 'Стамбул',
  JFK: 'Нью-Йорк', JNB: 'Йоханнесбург', KBP: 'Киев', KUL: 'Куала-Лумпур',
  LAS: 'Лас-Вегас', LAX: 'Лос-Анджелес', LED: 'Санкт-Петербург',
  LHR: 'Лондон', LIM: 'Лима', LIS: 'Лиссабон', MAA: 'Ченнаи',
  MAD: 'Мадрид', MCI: 'Канзас-Сити', MEL: 'Мельбурн', MEX: 'Мехико',
  MIA: 'Майами', MIL: 'Милан', MNL: 'Манила', MSP: 'Миннеаполис',
  MUC: 'Мюнхен', NRT: 'Токио', ORD: 'Чикаго', OSL: 'Осло',
  OTP: 'Бухарест', PDX: 'Портленд', PER: 'Перт', PHL: 'Филадельфия',
  PHX: 'Финикс', PIT: 'Питтсбург', PRG: 'Прага', RIX: 'Рига',
  SAN: 'Сан-Диего', SCL: 'Сантьяго', SEA: 'Сиэтл', SFO: 'Сан-Франциско',
  SIN: 'Сингапур', SJC: 'Сан-Хосе', SLC: 'Солт-Лейк-Сити', SOF: 'София',
  STL: 'Сент-Луис', SYD: 'Сидней', TLL: 'Таллин', TLV: 'Тель-Авив',
  TPE: 'Тайбэй', VIE: 'Вена', VNO: 'Вильнюс', WAW: 'Варшава',
  YOW: 'Оттава', YUL: 'Монреаль', YVR: 'Ванкувер', YYC: 'Калгари',
  YYZ: 'Торонто', ZRH: 'Цюрих',
};
function fmtColo(code) {
  if (!code || code === '—') return '—';
  const city = COLO_CITIES[code];
  return city ? `${city} (${code})` : code;
}

/* ---------- пинг ---------- */
async function measurePing(count, onPing) {
  const samples = [];
  for (let i = 0; i < count; i++) {
    const t0 = performance.now();
    const res = await fetch(`${BASE}/__down?bytes=0&${randParam()}`, { cache: 'no-store' });
    await res.arrayBuffer();
    const dt = performance.now() - t0;
    samples.push(dt);
    if (onPing) onPing(dt, i + 1, count);
    if (i < count - 1) await sleep(60);
  }
  let jitter = 0;
  for (let i = 1; i < samples.length; i++) jitter += Math.abs(samples[i] - samples[i - 1]);
  jitter = samples.length > 1 ? jitter / (samples.length - 1) : 0;
  return {
    samples,
    median: median(samples),
    min: Math.min(...samples),
    max: Math.max(...samples),
    jitter,
  };
}

/* ---------- скачивание ---------- */
async function downloadWorker(state, deadline, startIdx) {
  let size = DL_SIZES[startIdx];
  while (performance.now() < deadline && !state.aborted) {
    const t0 = performance.now();
    try {
      const res = await fetch(`${BASE}/__down?bytes=${size}&${randParam()}`, {
        cache: 'no-store',
        signal: state.signal,
      });
      if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
      const reader = res.body.getReader();
      // Сегменты — во времени ОТНОСИТЕЛЬНО начала фазы (state.t0),
      // как в intervalMbps и как в загрузке. Абсолютный performance.now()
      // здесь был багом: интервалы 2000..12000 мс не пересекались с
      // сегментами, и медиана скачивания выходила 0.
      let segStart = performance.now() - state.t0;
      for (;;) {
        const { done, value } = await reader.read();
        const nowAbs = performance.now();
        const now = nowAbs - state.t0;
        if (value && value.length) {
          state.segments.push({ start: segStart, end: now, bytes: value.length });
          state.bytes += value.length;
          segStart = now;
        }
        if (done) break;
        if (nowAbs >= deadline || state.aborted) {
          try { await reader.cancel(); } catch (e) { /* ignore */ }
          break;
        }
      }
      const dt = performance.now() - t0;
      if (dt < 500) size = stepSize(DL_SIZES, size, +1);
      else if (dt > 2500) size = stepSize(DL_SIZES, size, -1);
    } catch (e) {
      if (e && e.name === 'AbortError') break;
      throw e;
    }
  }
}

async function measureDownload(onTick) {
  const t0 = performance.now();
  const state = { bytes: 0, segments: [], aborted: false, t0 };
  state.controller = new AbortController();
  state.signal = state.controller.signal;
  const deadline = t0 + WARMUP_MS + WINDOW_SEC * 1000;
  const samples = [{ t: 0, bytes: 0 }];
  const sampler = setInterval(() => {
    samples.push({ t: performance.now() - t0, bytes: state.bytes });
    if (onTick) onTick(liveMbps(samples), (performance.now() - t0) / (WARMUP_MS + WINDOW_SEC * 1000));
  }, 200);
  // Жёсткий дедлайн: прерываем зависшие fetch/read ровно в конце окна,
  // иначе фаза может висеть далеко за 12 секунд.
  const abortTimer = setTimeout(() => state.controller.abort(), WARMUP_MS + WINDOW_SEC * 1000);
  try {
    const workers = [];
    for (let i = 0; i < DL_STREAMS; i++) workers.push(downloadWorker(state, deadline, 1));
    await Promise.all(workers);
  } finally {
    clearTimeout(abortTimer);
    clearInterval(sampler);
  }
  const intervals = intervalMbps(state.segments, WARMUP_MS, WINDOW_SEC);
  return { avg: windowAvgMbps(state.segments, WARMUP_MS, WINDOW_SEC), intervals, bytes: state.bytes };
}

/* ---------- загрузка ---------- */
function makePayload(bytes) {
  const buf = new Uint8Array(bytes);
  const chunk = new Uint8Array(65536);
  for (let off = 0; off < bytes; off += 65536) {
    crypto.getRandomValues(chunk);
    buf.set(chunk.subarray(0, Math.min(65536, bytes - off)), off);
  }
  return buf;
}

async function uploadWorker(state, deadline, payload) {
  let size = UL_SIZES[1];
  while (performance.now() < deadline && !state.aborted) {
    const body = new Blob([payload.subarray(0, size)]);
    const t0 = performance.now();
    try {
      const res = await fetch(`${BASE}/__up?${randParam()}`, {
        method: 'POST',
        body,
        cache: 'no-store',
        signal: state.signal,
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      await res.arrayBuffer().catch(() => {});
      const t1 = performance.now();
      state.segments.push({ start: t0 - state.t0, end: t1 - state.t0, bytes: size });
      state.bytes += size;
      const dt = t1 - t0;
      if (dt < 400) size = stepSize(UL_SIZES, size, +1);
      else if (dt > 2500) size = stepSize(UL_SIZES, size, -1);
    } catch (e) {
      if (e && e.name === 'AbortError') break;
      throw e;
    }
  }
}

async function measureUpload(onTick) {
  const payload = makePayload(10 * 1024 * 1024);
  const state = { bytes: 0, segments: [], aborted: false, t0: performance.now() };
  state.controller = new AbortController();
  state.signal = state.controller.signal;
  const t0 = state.t0;
  const deadline = t0 + WARMUP_MS + WINDOW_SEC * 1000;
  const samples = [{ t: 0, bytes: 0 }];
  const sampler = setInterval(() => {
    samples.push({ t: performance.now() - t0, bytes: state.bytes });
    if (onTick) onTick(liveMbps(samples), (performance.now() - t0) / (WARMUP_MS + WINDOW_SEC * 1000));
  }, 200);
  // Жёсткий дедлайн: прерываем зависшие fetch ровно в конце окна.
  const abortTimer = setTimeout(() => state.controller.abort(), WARMUP_MS + WINDOW_SEC * 1000);
  try {
    const workers = [];
    for (let i = 0; i < UL_STREAMS; i++) workers.push(uploadWorker(state, deadline, payload));
    await Promise.all(workers);
  } finally {
    clearTimeout(abortTimer);
    clearInterval(sampler);
  }
  const intervals = intervalMbps(state.segments, WARMUP_MS, WINDOW_SEC);
  return { avg: windowAvgMbps(state.segments, WARMUP_MS, WINDOW_SEC), intervals, bytes: state.bytes };
}

// Текущая скорость по сэмплам {t, bytes}: байты за последние 2 секунды
// (окно 2 с вместо 1 с — сглаживание, чтобы живая цифра не скакала).
function liveMbps(samples) {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  const target = last.t - 2000;
  let prev = samples[0];
  for (let i = samples.length - 1; i >= 0; i--) {
    if (samples[i].t <= target) { prev = samples[i]; break; }
  }
  const dt = last.t - prev.t;
  if (dt <= 0) return 0;
  return ((last.bytes - prev.bytes) * 8) / (dt / 1000) / 1e6;
}

/* ---------- один прогон ---------- */
async function runOnce(mode, runIdx, runTotal, ui) {
  const tag = runTotal > 1 ? `Прогон ${runIdx + 1} из ${runTotal} · ` : '';

  ui.phase(tag + 'Определение маршрута…', 0.02, '');
  let trace = null;
  try {
    trace = await getTrace();
  } catch (e) {
    trace = null; // продолжим без IP/colo, скорость всё равно замерим
  }

  ui.phase(tag + 'Пинг…', 0.08, '');
  const ping = await measurePing(PING_COUNT, (v, i, n) => {
    ui.phase(tag + 'Пинг…', 0.08 + (0.07 * i) / n, `замер ${i} из ${n}: ${fmtMs(v)} мс`);
  });

  ui.phase(tag + 'Скачивание…', 0.15, 'прогрев…');
  const down = await measureDownload((live, frac) => {
    ui.phase(tag + 'Скачивание…', 0.15 + 0.42 * frac, frac < WARMUP_MS / (WARMUP_MS + WINDOW_SEC * 1000) ? 'прогрев…' : `сейчас: ${fmtMbps(live)} Мбит/с`);
    ui.live(fmtMbps(live));
  });

  ui.phase(tag + 'Загрузка…', 0.57, 'прогрев…');
  const up = await measureUpload((live, frac) => {
    ui.phase(tag + 'Загрузка…', 0.57 + 0.42 * frac, frac < WARMUP_MS / (WARMUP_MS + WINDOW_SEC * 1000) ? 'прогрев…' : `сейчас: ${fmtMbps(live)} Мбит/с`);
    ui.live(fmtMbps(live));
  });

  ui.phase(tag + 'Готово', 1, '');
  return {
    ping,
    down: down.avg,
    up: up.avg,
    downIntervals: down.intervals,
    upIntervals: up.intervals,
    ip: trace ? trace.ip || '—' : '—',
    loc: trace ? trace.loc || '—' : '—',
    colo: trace ? trace.colo || '—' : '—',
  };
}

/* ---------- UI ---------- */
let mode = 'direct';
let running = false;

const modeHints = {
  direct: 'Выключите VPN и нажмите «Начать замер».',
  vpn: 'Включите VPN и нажмите «Начать замер».',
};

document.querySelectorAll('.mode').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (running) return;
    mode = btn.dataset.mode;
    document.querySelectorAll('.mode').forEach((b) => b.classList.toggle('active', b === btn));
    $('modeHint').textContent = modeHints[mode];
  });
});

function showError(msg) {
  const box = $('errorBox');
  box.textContent = msg;
  box.hidden = false;
}

function setRunning(v) {
  running = v;
  $('startBtn').disabled = v;
  $('startBtn').textContent = v ? 'Идёт замер…' : 'Начать замер';
  document.querySelectorAll('.mode').forEach((b) => (b.disabled = v));
  $('tripleMode').disabled = v;
}

const ui = {
  phase(label, frac, detail) {
    $('phaseLabel').textContent = label;
    $('barFill').style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + '%';
    $('phaseDetail').textContent = detail || '';
  },
  live(text) {
    $('liveSpeed').textContent = text;
  },
};

function showResult(r, runs) {
  $('resultCard').hidden = false;
  $('rPing').textContent = fmtMs(r.ping.median) + ' мс';
  $('rPingMinMax').textContent = `${fmtMs(r.ping.min)} / ${fmtMs(r.ping.max)} мс`;
  $('rJitter').textContent = fmtMs(r.ping.jitter) + ' мс';
  $('rDown').textContent = fmtMbps(r.down) + ' Мбит/с';
  $('rUp').textContent = fmtMbps(r.up) + ' Мбит/с';
  $('rIp').textContent = r.ip;
  $('rLoc').textContent = r.loc;
  $('rColo').textContent = fmtColo(r.colo);
  const note = [];
  note.push(`Маршрут: IP ${r.ip} · страна ${r.loc} · точка Cloudflare ${fmtColo(r.colo)}.`);
  if (runs > 1) note.push(`Результат — медиана ${runs} прогонов.`);
  const prev = lastOppositeModeEntry(mode);
  if (prev) {
    const dDown = prev.down ? ((r.down - prev.down) / prev.down) * 100 : null;
    const dUp = prev.up ? ((r.up - prev.up) / prev.up) * 100 : null;
    const other = mode === 'direct' ? 'через VPN' : 'напрямую';
    const parts = [];
    if (dDown != null) parts.push(`скачивание ${dDown >= 0 ? '+' : ''}${dDown.toFixed(0)}% к замеру ${other} (${fmtMbps(prev.down)} Мбит/с)`);
    if (dUp != null) parts.push(`загрузка ${dUp >= 0 ? '+' : ''}${dUp.toFixed(0)}% (${fmtMbps(prev.up)} Мбит/с)`);
    if (parts.length) note.push('Сравнение с последним замером ' + other + ': ' + parts.join(', ') + '.');
  }
  $('routeNote').textContent = note.join(' ');
}

/* ---------- история ---------- */
function loadHistory() {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY)) || [];
  } catch (e) {
    return [];
  }
}
function saveHistory(list) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 50)));
  } catch (e) { /* ignore */ }
}
function lastOppositeModeEntry(curMode) {
  const list = loadHistory();
  const other = curMode === 'direct' ? 'vpn' : 'direct';
  return list.find((e) => e.mode === other) || null;
}
function renderHistory() {
  const list = loadHistory();
  const body = $('historyBody');
  body.innerHTML = '';
  if (!list.length) {
    body.innerHTML = '<tr class="empty-row"><td colspan="7">Замеров пока нет</td></tr>';
    return;
  }
  for (const e of list) {
    const tr = document.createElement('tr');
    const d = new Date(e.ts);
    const when = d.toLocaleDateString('ru-RU') + ' ' + d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    tr.innerHTML =
      `<td>${when}</td>` +
      `<td><span class="badge ${e.mode === 'vpn' ? 'vpn' : 'direct'}">${e.mode === 'vpn' ? 'VPN' : 'Прямое'}${e.runs > 1 ? ' ×' + e.runs : ''}</span></td>` +
      `<td class="mono">${e.ip || '—'}</td>` +
      `<td>${fmtColo(e.colo)}</td>` +
      `<td>${fmtMs(e.ping)} мс</td>` +
      `<td><b>${fmtMbps(e.down)}</b></td>` +
      `<td><b>${fmtMbps(e.up)}</b></td>`;
    body.appendChild(tr);
  }
}
function addHistoryEntry(r, runs) {
  const list = loadHistory();
  list.unshift({
    ts: new Date().toISOString(),
    mode,
    runs,
    ip: r.ip,
    loc: r.loc,
    colo: r.colo,
    ping: r.ping.median,
    down: r.down,
    up: r.up,
  });
  saveHistory(list);
  renderHistory();
}

$('clearBtn').addEventListener('click', () => {
  if (confirm('Очистить историю замеров на этом устройстве?')) {
    saveHistory([]);
    renderHistory();
  }
});

/* ---------- старт ---------- */
$('startBtn').addEventListener('click', async () => {
  if (running) return;
  $('errorBox').hidden = true;
  $('resultCard').hidden = true;
  $('progressCard').hidden = false;
  setRunning(true);
  const runs = $('tripleMode').checked ? 3 : 1;
  try {
    const results = [];
    for (let i = 0; i < runs; i++) {
      results.push(await runOnce(mode, i, runs, ui));
    }
    const combined = {
      ping: {
        median: median(results.map((r) => r.ping.median)),
        min: Math.min(...results.map((r) => r.ping.min)),
        max: Math.max(...results.map((r) => r.ping.max)),
        jitter: median(results.map((r) => r.ping.jitter)),
      },
      down: median(results.map((r) => r.down)),
      up: median(results.map((r) => r.up)),
      ip: results[results.length - 1].ip,
      loc: results[results.length - 1].loc,
      colo: results[results.length - 1].colo,
    };
    showResult(combined, runs);
    addHistoryEntry(combined, runs);
  } catch (e) {
    console.error(e);
    showError('Не удалось связаться с speed.cloudflare.com. Проверьте подключение к интернету, отключите блокировщики и попробуйте снова.');
    $('progressCard').hidden = true;
  } finally {
    setRunning(false);
    ui.live('—');
  }
});

renderHistory();
