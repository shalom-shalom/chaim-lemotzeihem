// חיים למוציאיהם - הלוגיקה של התוסף
(function () {
  'use strict';

  const M = window.LineMatch;
  const $ = (id) => document.getElementById(id);

  const DEFAULTS = {
    mode: 'speak',            // speak = הקראה · type = כתיבה · notes = הערות בלבד
    requireNote: false,
    minNoteWords: 3,
    hideWhileTyping: false,
    unit: 'sentence',         // sentence / words / section
    unitSize: 12,
    threshold: 70,
    showRead: false,
    allowSkip: false,
    comments: 'always',       // always (בצד, כמו בעיון) / click / off
    commentSource: 'reader',  // reader / all / chosen
    chosenCommentators: [],
    learn: true,
    saveSamples: false,
    engineUrl: 'http://127.0.0.1:36917',
    dailyGoal: 18,
    settingsVersion: 2,
  };
  const MODE_NAMES = { speak: 'הקראה', type: 'כתיבה', notes: 'הערות' };
  const VERSION = '1.3.0';

  let settings = { ...DEFAULTS };
  let exportOpts = { ...window.FocusDocx.DEFAULT_OPTIONS };
  let learnStats = { pairs: {}, lines: 0 };
  let equiv = new Set();
  let session = null;       // { book, section, unitIndex, entries[], startedAt, activeMs }

  // מצב השורה הנוכחית
  let units = [];
  let sectionRef = '';
  let target = [];
  let spans = [];
  let heardFinal = [];
  let heardPartial = [];
  let unitDone = false;
  let absorbNextFinal = false;
  let autoTimer = null;
  let unitStarted = 0;
  let shownComments = [];   // המפרשים שהוצגו לשורה הנוכחית (לייצוא)

  // מנוע הדיבור
  let engineState = 'unknown';
  let polling = false;
  let listening = false;
  let suspended = false;
  let lastEventId = 0;

  // ---------------------------------------------------------------- קריאות לאוצריא
  async function call(method, params) {
    const res = await Otzaria.call(method, params || {});
    if (!res || !res.success) {
      const err = new Error((res && res.error && res.error.message) || method);
      err.code = res && res.error && res.error.code;
      throw err;
    }
    return res.data;
  }
  async function load(key) {
    try { return await call('storage.get', { key }); } catch (e) { return null; }
  }
  async function save(key, value) {
    try {
      if (value == null) await call('storage.remove', { key });
      else await call('storage.set', { key, value });
    } catch (e) { /* לא קריטי */ }
  }

  // ---------------------------------------------------------------- ארכיון הלימודים
  // כל לימוד נשמר במפתח נפרד (learning:<id>), ואינדקס קל (index) לרשימה במסך הפתיחה.
  // כך כמה לשוניות יכולות לעבוד על לימודים שונים בלי לדרוס זו את זו.
  const genId = () => 'L' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

  async function loadIndex() {
    const idx = await load('index');
    return Array.isArray(idx) ? idx : [];
  }
  function indexEntry(sx) {
    const k = sx.entries.length;
    return { id: sx.id, title: sx.book.title, ref: k ? sx.entries[k - 1].ref : (sx.id === (session && session.id) ? sectionRef : ''),
      lines: k, notes: sx.entries.filter((e) => e.note).length, updatedAt: Date.now(), done: !!sx.done };
  }
  async function saveLearning(sx) {
    sx.updatedAt = Date.now();
    await save('learning:' + sx.id, sx);
    const idx = (await loadIndex()).filter((e) => e.id !== sx.id);
    idx.unshift(indexEntry(sx));
    await save('index', idx.slice(0, 100));
  }
  async function deleteLearning(id) {
    await save('learning:' + id, null);
    await save('index', (await loadIndex()).filter((e) => e.id !== id));
  }

  // ---------------------------------------------------------------- יעד יומי ורצף
  let daily = { days: {} };
  const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  async function recordDaily(hasNote, ms) {
    const k = dayKey(new Date());
    const d = daily.days[k] || { lines: 0, notes: 0, ms: 0 };
    d.lines++;
    if (hasNote) d.notes++;
    d.ms += ms || 0;
    daily.days[k] = d;
    const keys = Object.keys(daily.days).sort();
    if (keys.length > 160) keys.slice(0, keys.length - 160).forEach((x) => delete daily.days[x]);
    await save('daily', daily);
  }
  function streakDays() {
    const d = new Date();
    if (!daily.days[dayKey(d)]) d.setDate(d.getDate() - 1); // עוד לא למדו היום: הרצף נספר עד אתמול
    let count = 0;
    while ((daily.days[dayKey(d)] || {}).lines > 0) { count++; d.setDate(d.getDate() - 1); }
    return count;
  }

  // ---- לשוניות פנימיות: כמה לימודים פתוחים בבת אחת, סרגל לשוניות בתוך התוסף עצמו ----
  let openTabs = [];   // [{id,title}] הלימודים הפתוחים כעת כלשוניות
  let activeId = null; // מזהה הלימוד הפעיל, או null = מסך הפתיחה (לשונית "חדש")

  function renderTabs() {
    const strip = $('tabstrip');
    strip.hidden = openTabs.length === 0;
    strip.textContent = '';
    if (strip.hidden) return;
    openTabs.forEach((t) => {
      const el = document.createElement('div');
      el.className = 'tab' + (t.id === activeId ? ' active' : '');
      const lbl = document.createElement('button');
      lbl.className = 'tab-label';
      lbl.textContent = t.title;
      lbl.title = t.title;
      lbl.onclick = () => switchTab(t.id);
      const x = document.createElement('button');
      x.className = 'tab-close';
      x.setAttribute('aria-label', 'סגירת הלשונית');
      x.innerHTML = '<svg class="icon"><use href="#i-close"/></svg>';
      x.onclick = (ev) => { ev.stopPropagation(); closeTab(t.id); };
      el.append(lbl, x);
      strip.appendChild(el);
    });
    const add = document.createElement('button');
    add.className = 'tab-add' + (activeId === null ? ' active' : '');
    add.title = 'לימוד חדש';
    add.setAttribute('aria-label', 'לימוד חדש');
    add.innerHTML = '<svg class="icon"><use href="#i-plus"/></svg>';
    add.onclick = () => showStart();
    strip.appendChild(add);
  }
  async function addTab(id, title) {
    if (!openTabs.some((t) => t.id === id)) {
      openTabs.push({ id, title });
      await save('openTabs', openTabs);
    }
  }
  async function openLearning(id) {
    if (!openTabs.some((t) => t.id === id)) {
      const e = (await loadIndex()).find((x) => x.id === id);
      await addTab(id, e ? e.title : 'לימוד');
    }
    await switchTab(id, true);
  }
  async function switchTab(id, force) {
    if (id === activeId && !force) return;
    activeId = id;
    await save('activeId', id);
    await resumeLearning(id);
  }
  async function closeTab(id) {
    const i = openTabs.findIndex((t) => t.id === id);
    if (i < 0) return;
    openTabs.splice(i, 1);
    await save('openTabs', openTabs);
    if (activeId === id) {
      const nxt = openTabs[i] || openTabs[i - 1];
      if (nxt) switchTab(nxt.id, true); else showStart();
    } else renderTabs();
  }

  function toast(text, ms) {
    const t = $('toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => { t.hidden = true; }, ms || 3500);
  }

  const isReading = () => !!session && !$('view-read').hidden;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------------------------------------------------------------- מנוע הדיבור (שירות מקומי)
  async function local(path, opts) {
    const o = opts || {};
    const req = { url: settings.engineUrl.replace(/\/+$/, '') + path, method: o.method || 'GET', timeoutMs: o.timeoutMs || 8000 };
    if (o.body !== undefined) {
      req.body = JSON.stringify(o.body);
      req.headers = { 'Content-Type': 'application/json' };
    }
    let status = 0;
    let text = '';
    for await (const chunk of Otzaria.call('network.fetchStream', req)) {
      if (chunk.type === 'response') { status = chunk.status; continue; }
      text += chunk.body;
    }
    if (status >= 400) throw new Error('HTTP ' + status);
    return text ? JSON.parse(text) : null;
  }

  // מצבי המנוע: listen = מחובר ומקשיב (ירוק), ready = מחובר (ירוק), loading = נטען, off/error = לא מחובר (אדום)
  const ENGINE_LABEL = {
    listen: 'מחובר ומקשיב', ready: 'מחובר', loading: 'המנוע נטען…', off: 'המנוע לא מחובר', error: 'תקלה במנוע', unknown: 'בודק את המנוע…',
  };

  function setEngine(state, message) {
    engineState = state;
    const speak = settings.mode === 'speak';
    const tone = { listen: 'on', ready: 'on', loading: 'wait', off: 'off', error: 'off' }[state] || '';
    const btn = $('btn-engine');
    btn.className = 'topbar-chip' + (speak && tone ? ' is-' + tone : '');
    $('engine-dot').className = 'dot ' + (speak ? ({ listen: 'listen', ready: 'ok', loading: 'wait', off: 'bad', error: 'bad' }[state] || '') : 'off');
    $('engine-label').textContent = speak ? ENGINE_LABEL[state] || ENGINE_LABEL.unknown : 'מצב ' + MODE_NAMES[settings.mode];
    btn.title = speak ? (message ? `${ENGINE_LABEL[state] || ''}: ${message}` : 'מנוע הדיבור') : 'אופן הלימוד (בהגדרות)';
    const chip = $('engine-chip');
    chip.className = 'chip' + ({ on: ' chip-ok', wait: ' chip-wait', off: ' chip-error' }[tone] || '');
    chip.textContent = ENGINE_LABEL[state] || '';
    $('engine-help').hidden = !(state === 'off' || state === 'error');
    $('engine-text').textContent = {
      off: 'מנוע הדיבור לא פועל במחשב. אם עוד לא התקנתם אותו, מורידים כאן:',
      loading: message || 'המנוע מכין את מודל הזיהוי.',
      error: 'תקלה במנוע: ' + (message || ''),
      ready: 'המנוע מחובר. הוא יקשיב רק בזמן הלימוד במצב הקראה.',
      listen: 'המנוע מחובר ומקשיב' + (message ? ' (מיקרופון: ' + message + ')' : '') + '.',
    }[state] || 'בודק חיבור…';
    $('about-engine').textContent = speak || state !== 'unknown' ? ENGINE_LABEL[state] || '' : '';
  }

  async function checkEngine() {
    try {
      const s = await local('/status', { timeoutMs: 4000 });
      if (s.state === 'ready' || s.state === 'sleeping') {
        setEngine(listening && s.listening ? 'listen' : 'ready', s.mic);
        if (s.secondsPerPhrase > 3) $('engine-text').textContent += ` זיהוי משפט לוקח במחשב הזה כ-${s.secondsPerPhrase} שניות.`;
        syncSamples();
      } else if (s.state === 'loading') setEngine('loading', s.message);
      else setEngine('error', s.message);
      return s.state !== 'error';
    } catch (e) {
      const denied = e.code === 'error.permission_denied';
      setEngine(denied ? 'error' : 'off', denied ? 'לא אושרה לתוסף "גישה לשירותים מקומיים". אפשר לאשר בהגדרות התוספים של אוצריא.' : '');
      return false;
    }
  }

  // בדיקה תקופתית כשהתוסף פתוח ולא מקשיבים, כדי שהסימון יתעדכן כשהמנוע עולה או נופל
  let watchTimer = null;
  function watchEngine() {
    clearTimeout(watchTimer);
    if (settings.mode !== 'speak' || suspended) return;
    watchTimer = setTimeout(async () => {
      if (!listening) await checkEngine();
      watchEngine();
    }, engineState === 'off' ? 5000 : 15000);
  }

  async function syncSamples() {
    try {
      const info = await local('/samples', { method: 'POST', body: { save: !!settings.saveSamples } });
      if (info && info.count) $('samples-info').textContent = `נשמרו ${info.count} הקלטות (${info.mb}MB) בתיקייה samples שליד המנוע. רק במחשב שלך.`;
    } catch (e) { /* מנוע ישן או כבוי */ }
  }

  async function setListening(on) {
    listening = on;
    try {
      const r = await local('/listen', { method: 'POST', body: { on } });
      if (listening === on) setEngine(on && r.listening ? (r.state === 'loading' ? 'loading' : 'listen') : 'ready');
    } catch (e) {
      if (on) setEngine('off');
    }
    if (on) pollLoop();
  }

  async function sendContext(text) {
    try { await local('/context', { method: 'POST', body: { text } }); } catch (e) { /* לא חובה */ }
  }

  async function pollLoop() {
    if (polling) return;
    polling = true;
    let failures = 0;
    while (listening && !suspended) {
      try {
        const r = await local('/events?since=' + lastEventId + '&wait=20', { timeoutMs: 30000 });
        failures = 0;
        if (r.state === 'loading' || r.state === 'error') setEngine(r.state, r.message);
        else if (engineState !== 'listen') setEngine('listen');
        if (r.reset) lastEventId = 0; // המנוע הופעל מחדש
        if (r.listening === false && listening && !suspended) {
          await local('/listen', { method: 'POST', body: { on: true } });
          sendContext(units[session ? session.unitIndex : 0] || '');
          syncSamples();
        }
        lastEventId = r.last || lastEventId;
        (r.items || []).forEach(onSpeech);
      } catch (e) {
        failures++;
        setEngine('off');
        await sleep(Math.min(10000, 2000 * failures));
        await checkEngine();
      }
    }
    polling = false;
  }

  // מקשיבים רק כשהתוסף לפניכם: בלימוד, במצב הקראה, והחלון בפוקוס. יציאה מהתוסף סוגרת את המיקרופון.
  let focused = document.hasFocus();
  let blurTimer = null;
  function updateListening() {
    const want = isReading() && settings.mode === 'speak' && focused && !suspended && !document.hidden;
    if (want !== listening) setListening(want);
    setEngine(engineState === 'listen' && !want ? 'ready' : engineState);
  }
  function onFocusChange(isFocused) {
    clearTimeout(blurTimer);
    if (isFocused) {
      focused = true;
      updateListening();
    } else {
      // הקלקה קצרה מחוץ לתוסף (למשל לספר) לא מפסיקה מיד
      blurTimer = setTimeout(() => { focused = false; updateListening(); }, 2000);
    }
  }

  // ---------------------------------------------------------------- טעינת הטקסט
  // הקטעים של הספר (שורות אוצריא), עם מטמון: הדף מציג כמה קטעים סביב השורה הנוכחית
  const sectionCache = new Map();
  async function fetchSection(i) {
    const book = session.book;
    const key = (book.bookUid || book.bookId) + '|' + i;
    if (sectionCache.has(key)) return sectionCache.get(key);
    let data;
    try {
      data = await call('reader.getSectionTextMap', {
        bookId: book.bookId,
        ...(book.bookUid ? { bookUid: book.bookUid } : {}),
        sectionIndex: i,
        layer: 'rendered',
      });
    } catch (e) {
      if (e.code === 'error.not_found' || e.code === 'error.invalid_params') {
        sectionCache.set(key, null);
        return null;
      }
      throw e;
    }
    const sec = { text: (data.renderedText || data.sourceText || '').replace(/\u2060/g, ''), ref: data.currentRef || '' };
    sectionCache.set(key, sec);
    if (sectionCache.size > 400) sectionCache.delete(sectionCache.keys().next().value);
    return sec;
  }

  async function loadSection(index) {
    for (let i = index, tries = 0; tries < 80; i++, tries++) {
      let sec;
      try {
        sec = await fetchSection(i);
      } catch (e) {
        if (tries === 0) throw e;
        return false;
      }
      if (!sec) return false; // סוף הספר
      const u = M.splitUnits(sec.text, settings.unit, settings.unitSize);
      if (u.length) {
        session.section = i;
        units = u;
        sectionRef = sec.ref || sectionRef || session.book.title;
        return true;
      }
    }
    return false;
  }

  // ---------------------------------------------------------------- הדף
  const PAGE_BEFORE = 4;
  const PAGE_AFTER = 8;
  let pageKey = '';

  function headingLevel(html) {
    const m = /^\s*<h([1-6])\b/i.exec(html);
    return m ? Number(m[1]) : 0;
  }

  async function renderPage() {
    const cur = session.section;
    const idx = [];
    for (let i = Math.max(0, cur - PAGE_BEFORE); i <= cur + PAGE_AFTER; i++) idx.push(i);
    const secs = await Promise.all(idx.map((i) => fetchSection(i).catch(() => null)));
    const box = $('page-text');
    // שומרים את מיקום הקריאה: אותו קטע יישאר באותו גובה על המסך אחרי הבנייה מחדש
    const sc = $('page-scroll');
    const scTop = sc.getBoundingClientRect().top;
    const anchorEl = [...box.querySelectorAll('.sec')].find((e) => e.getBoundingClientRect().bottom > scTop);
    const anchor = anchorEl ? { i: anchorEl.dataset.i, y: anchorEl.getBoundingClientRect().top - scTop } : null;
    box.textContent = '';
    idx.forEach((i, k) => {
      const sec = secs[k];
      if (!sec) return;
      const plain = M.stripTags(sec.text).replace(/\s+/g, ' ').trim();
      if (!plain) return;
      const lvl = headingLevel(sec.text);
      const el = document.createElement(lvl ? 'div' : 'p');
      el.className = 'sec' + (lvl ? ` sec-heading h${lvl}` : '') + (i < cur ? ' past' : i > cur ? ' future' : '');
      el.dataset.i = String(i);
      if (i === cur) {
        units.forEach((u, n) => {
          const span = document.createElement('span');
          span.className = 'u';
          span.dataset.u = String(n);
          span.textContent = M.stripTags(u);
          el.appendChild(span);
          if (n < units.length - 1) el.appendChild(document.createTextNode(' '));
        });
      } else el.textContent = plain;
      box.appendChild(el);
    });
    pageKey = cur + '|' + units.length + '|' + settings.unit + settings.unitSize;
    const again = anchor && box.querySelector(`.sec[data-i="${anchor.i}"]`);
    if (again) {
      sc.style.scrollBehavior = 'auto';
      sc.scrollTop += again.getBoundingClientRect().top - scTop - anchor.y;
      sc.style.scrollBehavior = '';
      return true;
    }
    return false;
  }

  // מיקום כרטיס ההערה מתחת לשורה, וגלילה כך שהשורה בשליש העליון
  function positionFloat(scroll) {
    const unit = $('line');
    const card = $('line-card');
    const inner = $('page-inner');
    if (!unit || !card) return;
    const rects = unit.getClientRects();
    if (!rects.length) return;
    const base = inner.getBoundingClientRect();
    const first = rects[0];
    const last = rects[rects.length - 1];
    card.style.top = Math.round(last.bottom - base.top + 14) + 'px';
    const cardBox = card.getBoundingClientRect();
    const arrowX = Math.min(Math.max(last.left + 18, cardBox.left + 16), cardBox.right - 28) - cardBox.left;
    $('float-arrow').style.left = Math.round(arrowX) + 'px';
    if (scroll) {
      const sc = $('page-scroll');
      const y = first.top - sc.getBoundingClientRect().top + sc.scrollTop - sc.clientHeight * 0.22;
      sc.scrollTo({ top: Math.max(0, y), behavior: scroll === 'jump' ? 'auto' : 'smooth' });
    }
  }

  // ---------------------------------------------------------------- השורה שעל המסך
  function renderUnit(scrollMode) {
    const key = session.section + '|' + units.length + '|' + settings.unit + settings.unitSize;
    if (key !== pageKey) return renderPage().then((kept) => renderUnit(kept ? 'smooth' : 'jump'));
    const text = units[session.unitIndex] || '';
    target = M.tokenize(text);
    heardFinal = [];
    heardPartial = [];
    unitDone = settings.mode === 'notes';
    absorbNextFinal = false;
    unitStarted = Date.now();
    shownComments = [];
    clearTimeout(autoTimer);

    const old = $('line');
    if (old) old.removeAttribute('id');
    const curSec = document.querySelector(`#page-text .sec[data-i="${session.section}"]`);
    let line = null;
    if (curSec) {
      curSec.querySelectorAll('.u').forEach((u) => {
        const n = Number(u.dataset.u);
        u.className = 'u ' + (n < session.unitIndex ? 'past' : n > session.unitIndex ? 'future' : 'current');
        if (n !== session.unitIndex && u.querySelector('.w')) u.textContent = M.stripTags(units[n]);
        if (n === session.unitIndex) line = u;
      });
    }
    spans = [];
    if (line) {
      line.id = 'line';
      line.textContent = '';
      const raws = M.stripTags(text).split(/\s+/).filter(Boolean);
      raws.forEach((raw, i) => {
        const s = document.createElement('span');
        s.className = 'w';
        s.textContent = raw;
        line.appendChild(s);
        if (i < raws.length - 1) line.appendChild(document.createTextNode(' '));
        if (M.normWord(raw)) spans.push(s);
      });
    }
    $('page-text').classList.toggle('show-read', !!settings.showRead);

    $('page-inner').classList.toggle('done', unitDone);
    $('bar').style.width = unitDone ? '100%' : '0';
    $('note').value = '';
    $('typed').value = '';
    $('heard').textContent = '';
    $('ref').textContent = sectionRef;
    $('counter').textContent = units.length > 1 ? `חלק ${session.unitIndex + 1} מתוך ${units.length}` : '';
    $('subtitle').textContent = `${session.book.title} · ${sectionRef}`;
    $('skip').hidden = !settings.allowSkip || settings.mode === 'notes';
    $('type-wrap').hidden = settings.mode !== 'type';
    $('btn-comments').hidden = settings.comments === 'off';
    $('note').placeholder = needNote()
      ? `הערה על השורה (חובה, לפחות ${minWords()} ${minWords() === 1 ? 'מילה' : 'מילים'})…`
      : settings.mode === 'speak' ? 'הערה (לא חובה). אפשר גם לומר אותה בקול אחרי השורה…' : 'הערה על השורה (לא חובה)…';
    $('shortcut').textContent = settings.mode === 'speak'
      ? '"המשך" בקול · Ctrl+Enter'
      : settings.mode === 'type' ? 'Enter להמשך' : 'Ctrl+Enter להמשך';
    renderStats();
    setHint();
    updateNext();
    if (settings.mode === 'speak') sendContext(text);
    const commentsOpen = settings.comments === 'always' || (settings.comments === 'click' && $('btn-comments').getAttribute('aria-expanded') === 'true');
    showCommentsPanel(commentsOpen);
    requestAnimationFrame(() => {
      positionFloat(scrollMode || 'smooth');
      if (settings.mode === 'type') $('typed').focus({ preventScroll: true });
      if (settings.mode === 'notes') $('note').focus({ preventScroll: true });
    });
  }

  function setHint() {
    let h = '';
    if (settings.mode === 'speak') h = unitDone ? '' : 'קראו את השורה בקול';
    else if (settings.mode === 'type') h = unitDone ? '' : 'הקלידו את השורה';
    else h = 'כתבו הערה על השורה';
    if (unitDone && needNote()) {
      const left = minWords() - noteWords();
      h = left > 0 ? `יפה! עכשיו הערה על השורה (עוד ${left} ${left === 1 ? 'מילה' : 'מילים'})` : 'אפשר להמשיך';
      if (settings.mode === 'notes' && left > 0) h = `כתבו הערה על השורה (עוד ${left} ${left === 1 ? 'מילה' : 'מילים'})`;
    }
    if (h) $('hint').textContent = h;
  }

  function renderStats() {
    const box = $('stats');
    box.textContent = '';
    const notes = session.entries.filter((e) => e.note).length;
    const mins = Math.round((session.activeMs || 0) / 60000);
    [[session.entries.length ? `${session.entries.length} שורות` : ''], [notes ? `${notes} הערות` : ''], [mins ? `${mins} דק'` : '']].forEach(([t]) => {
      if (!t) return;
      const c = document.createElement('span');
      c.className = 'chip';
      c.textContent = t;
      box.appendChild(c);
    });
  }

  const noteWords = () => $('note').value.trim().split(/\s+/).filter(Boolean).length;
  const needNote = () => settings.mode === 'notes' || settings.requireNote;
  const minWords = () => Math.max(1, settings.minNoteWords || 1);

  function canContinue() {
    if (!unitDone) return false;
    return !needNote() || noteWords() >= minWords();
  }

  function updateNext() {
    $('next').disabled = !canContinue();
    const help = $('note-help');
    if (needNote()) {
      const n = noteWords();
      help.textContent = n ? `${n} ${n === 1 ? 'מילה' : 'מילים'}` : '';
    } else help.textContent = '';
    if (unitDone) setHint();
  }

  function evaluate(words, opts) {
    const r = M.progress(target, words, opts);
    spans.forEach((sp, i) => sp.classList.toggle('hit', r.matched.has(i)));
    $('bar').style.width = Math.round(Math.min(1, r.coverage / opts.threshold) * 100) + '%';
    return r;
  }

  function markDone() {
    unitDone = true;
    $('page-inner').classList.add('done');
    $('bar').style.width = '100%';
    spans.forEach((sp) => sp.classList.add('hit'));
    if ($('line')) $('line').classList.remove('memory');
    if (settings.mode === 'speak' && settings.learn) learnFromLine();
    updateNext();
    if (needNote()) {
      $('note').focus();
      return;
    }
    $('hint').textContent = 'מצוין!';
    // אם התחלתם לכתוב הערה, מחכים להמשך מפורש
    if (!$('note').value.trim() && document.activeElement !== $('note')) autoTimer = setTimeout(() => next(), settings.mode === 'type' ? 900 : 700);
    else $('hint').textContent = settings.mode === 'speak' ? 'כשתסיימו את ההערה: "המשך" או Ctrl+Enter' : 'כשתסיימו את ההערה: Ctrl+Enter';
  }

  // ---- הקראה
  function onSpeech(ev) {
    if (!isReading() || settings.mode !== 'speak') return;
    const text = (ev.text || '').trim();
    if (!text) return;
    $('heard').textContent = text;
    const words = M.heardWords(text);

    if (ev.kind === 'final' && M.isContinueCommand(text) && unitDone) {
      if (canContinue()) next();
      else updateNext();
      return;
    }
    if (!unitDone) {
      if (ev.kind === 'final') { heardFinal = heardFinal.concat(words); heardPartial = []; } else heardPartial = words;
      const r = evaluate(heardFinal.concat(heardPartial), { threshold: settings.threshold / 100, equiv: settings.learn ? equiv : null });
      if (r.done) {
        if (ev.kind !== 'final') absorbNextFinal = true; // סוף אותו משפט עוד יגיע כתוצאה סופית
        markDone();
      }
      return;
    }
    if (ev.kind !== 'final') return;
    if (absorbNextFinal) { absorbNextFinal = false; return; }
    // אחרי שהשורה נקראה: מה שנאמר הוא הערה
    const note = $('note');
    note.value = note.value ? note.value.replace(/\s*$/, '') + ' ' + text : text;
    clearTimeout(autoTimer);
    if (!needNote()) $('hint').textContent = 'נשמר כהערה. "המשך" כשתסיימו';
    updateNext();
  }

  function learnFromLine() {
    const pairs = M.learnPairs(target, heardFinal.concat(heardPartial));
    if (!pairs.length) return;
    pairs.forEach((p) => { learnStats.pairs[p] = (learnStats.pairs[p] || 0) + 1; });
    learnStats.lines++;
    equiv = M.equivFrom(learnStats.pairs);
    save('learn', learnStats);
  }

  // ---- כתיבה
  function onTyped() {
    if (!isReading() || settings.mode !== 'type' || unitDone) return;
    const text = $('typed').value;
    if (settings.hideWhileTyping && $('line')) $('line').classList.toggle('memory', !!text.trim());
    const r = evaluate(M.heardWords(text), { threshold: Math.max(settings.threshold, 90) / 100, strictEnd: true });
    if (r.done) markDone();
  }

  // ---------------------------------------------------------------- מעבר לשורה הבאה
  async function next(manual) {
    if (!session || (!unitDone && !manual)) return;
    clearTimeout(autoTimer);
    const skipped = manual && !unitDone;
    if (settings.mode === 'speak' && settings.saveSamples && !skipped) {
      try { await local('/sample', { method: 'POST', body: { text: units[session.unitIndex] || '' } }); } catch (e) { /* */ }
    }
    const ms = Math.min(10 * 60000, Date.now() - unitStarted);
    session.activeMs = (session.activeMs || 0) + ms;
    const note = $('note').value.trim();
    session.entries.push({
      section: session.section,
      unit: session.unitIndex,
      ref: sectionRef,
      text: M.stripTags(units[session.unitIndex] || '').replace(/\s+/g, ' ').trim(),
      note,
      at: Date.now(),
      ...(shownComments.length ? { comments: shownComments } : {}),
      ...(skipped ? { skipped: true } : {}),
    });
    if (!skipped) await recordDaily(!!note, ms);   // שורה שנלמדה נספרת ליעד היומי
    session.unitIndex++;
    if (session.unitIndex >= units.length) {
      const ok = await loadSection(session.section + 1);
      if (!ok) {
        session.done = true;
        await saveLearning(session);
        toast('הגעתם לסוף הספר. כל הכבוד!', 6000);
        showStart();
        return;
      }
      session.unitIndex = 0;
    }
    await saveLearning(session);
    renderUnit();
  }

  // חזרה לשורה הקודמת: היא יוצאת מרשימת מה שנלמד, וההערה שלה חוזרת לשדה
  async function goPrevious() {
    if (!session || !session.entries.length) return toast('זו השורה הראשונה בלימוד הזה');
    clearTimeout(autoTimer);
    const last = session.entries.pop();
    if (last.section !== session.section && !(await loadSection(last.section))) {
      session.entries.push(last);
      return toast('לא הצלחתי לחזור לשורה הקודמת');
    }
    session.unitIndex = Math.min(last.unit || 0, units.length - 1);
    await saveLearning(session);
    await renderUnit();
    if (last.note) {
      $('note').value = last.note;
      updateNext();
    }
  }

  // ---------------------------------------------------------------- מפרשים
  const linkCache = new Map();

  function showCommentsPanel(open) {
    const btn = $('btn-comments');
    const on = open && settings.comments !== 'off';
    btn.setAttribute('aria-expanded', on ? 'true' : 'false');
    $('comments').hidden = !on;
    if (on) loadComments();
    requestAnimationFrame(() => positionFloat(false));
  }

  async function lineLinks(section) {
    const key = session.book.bookId + '|' + section;
    if (linkCache.has(key)) return linkCache.get(key);
    const data = await call('library.getLinks', { bookId: session.book.bookId, startLine: section, endLine: section });
    const list = (data && data.links || []).filter((l) => l.isCommentary);
    linkCache.set(key, list);
    if (linkCache.size > 60) linkCache.delete(linkCache.keys().next().value);
    return list;
  }

  async function readerCommentators() {
    try {
      const st = await call('reader.getCurrentState');
      if (!st || st.currentBookId !== session.book.bookId) return null;
      const a = await call('reader.getActiveCommentators');
      return a && Array.isArray(a.active) ? a.active : null;
    } catch (e) { return null; }
  }

  function toText(html) {
    const doc = new DOMParser().parseFromString('<div>' + String(html || '').replace(/<br\s*\/?>/gi, '\n') + '</div>', 'text/html');
    return (doc.body.textContent || '').replace(/⁠/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  }

  async function loadComments() {
    const forUnit = session.section + ':' + session.unitIndex;
    const list = $('comment-list');
    const chips = $('comment-chips');
    const source = $('comments-source');
    list.textContent = '';
    chips.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'comment-empty';
    loading.textContent = 'טוען מפרשים…';
    list.appendChild(loading);
    let links;
    try {
      links = await lineLinks(session.section);
    } catch (e) {
      loading.textContent = e.code === 'error.permission_denied' ? 'לא אושרה לתוסף קריאת מפרשים. אפשר לאשר בהגדרות התוספים.' : 'לא הצלחתי לטעון מפרשים.';
      return;
    }
    if (forUnit !== session.section + ':' + session.unitIndex) return;
    const titles = [...new Set(links.map((l) => l.targetTitle))];
    if (!titles.length) {
      loading.textContent = 'אין מפרשים על השורה הזו.';
      source.textContent = '';
      return;
    }
    let chosen;
    if (settings.commentSource === 'chosen' && settings.chosenCommentators.length) {
      chosen = titles.filter((t) => settings.chosenCommentators.includes(t));
      source.textContent = 'שבחרתם';
    } else if (settings.commentSource === 'reader') {
      const active = await readerCommentators();
      if (active) {
        chosen = titles.filter((t) => active.includes(t));
        source.textContent = 'כמו בספר';
      } else {
        chosen = titles;
        source.textContent = 'כל המפרשים (הספר לא פתוח בקורא)';
      }
    } else {
      chosen = titles;
      source.textContent = 'כל המפרשים';
    }
    titles.forEach((t) => {
      const b = document.createElement('button');
      b.className = 'chip-filter';
      b.textContent = t;
      b.setAttribute('aria-pressed', chosen.includes(t) ? 'true' : 'false');
      b.onclick = () => {
        const set = new Set(chosen);
        if (set.has(t)) set.delete(t); else set.add(t);
        // בחירה ידנית נשמרת ומשמשת מעכשיו לכל השורות
        settings.chosenCommentators = [...new Set([...settings.chosenCommentators.filter((x) => !titles.includes(x)), ...set])];
        settings.commentSource = 'chosen';
        save('settings', settings);
        loadComments();
      };
      chips.appendChild(b);
    });
    const picked = links.filter((l) => chosen.includes(l.targetTitle)).slice(0, 25);
    if (!picked.length) {
      loading.textContent = 'לא נבחרו מפרשים. בוחרים למעלה.';
      return;
    }
    let items = [];
    try {
      const data = await call('library.getLinkContent', {
        links: picked.map((l) => ({
          targetTitle: l.targetTitle, targetLine: l.targetLine, targetLineEnd: l.targetLineEnd,
          targetCategoryId: l.targetCategoryId, targetIsUserBook: l.targetIsUserBook,
        })),
      });
      items = (data && data.items) || [];
    } catch (e) {
      loading.textContent = 'לא הצלחתי לקרוא את תוכן המפרשים.';
      return;
    }
    if (forUnit !== session.section + ':' + session.unitIndex) return;
    list.textContent = '';
    shownComments = [];
    const byTitle = new Map();
    picked.forEach((l, i) => {
      const text = toText(items[i] && items[i].content);
      if (!text) return;
      const prev = byTitle.get(l.targetTitle);
      if (prev) prev.text += '\n' + text;
      else byTitle.set(l.targetTitle, { title: l.targetTitle, text, categoryId: l.targetCategoryId });
    });
    byTitle.forEach((c) => {
      const box = document.createElement('div');
      box.className = 'comment';
      const h = document.createElement('div');
      h.className = 'comment-title';
      h.textContent = c.title;
      const body = document.createElement('div');
      body.className = 'comment-body selectable';
      body.textContent = c.text;
      box.append(h, body);
      list.appendChild(box);
      shownComments.push({ title: c.title, text: c.text.slice(0, 4000), categoryId: c.categoryId });
    });
    if (!byTitle.size) {
      const e = document.createElement('div');
      e.className = 'comment-empty';
      e.textContent = 'אין תוכן להצגה.';
      list.appendChild(e);
    }
  }

  // ---------------------------------------------------------------- התחלה וסיום
  async function startSession(book, sectionIndex) {
    session = { id: genId(), book, section: sectionIndex, unitIndex: 0, entries: [], startedAt: Date.now(), activeMs: 0, done: false };
    sectionRef = '';
    try {
      const ok = await loadSection(sectionIndex);
      if (!ok) { toast('לא נמצא טקסט במקום הזה בספר'); session = null; return; }
    } catch (e) {
      toast('לא הצלחתי לקרוא את הספר: ' + e.message, 6000);
      session = null;
      return;
    }
    await saveLearning(session);
    await addTab(session.id, session.book.title);
    activeId = session.id;
    await save('activeId', session.id);
    enterReading();
  }

  async function resumeLearning(id) {
    const sx = await load('learning:' + id);
    if (!sx || !sx.book || !Array.isArray(sx.entries)) return toast('הלימוד לא נמצא');
    session = sx;
    session.done = false;
    sectionRef = '';
    try {
      if (!(await loadSection(session.section))) throw new Error('המקום לא נמצא');
      session.unitIndex = Math.min(session.unitIndex || 0, units.length - 1);
    } catch (e) {
      return toast('לא הצלחתי לחזור למקום: ' + e.message, 6000);
    }
    enterReading();
  }

  function enterReading() {
    $('view-start').hidden = true;
    $('view-read').hidden = false;
    document.body.classList.add('reading');
    pageKey = '';
    $('btn-stop').hidden = false;
    $('btn-export').hidden = false;
    activeId = session.id;
    renderTabs();
    renderUnit();
    if (settings.mode === 'speak') {
      checkEngine().then((ok) => {
        if (!ok && settings.mode === 'speak') toast('מנוע הדיבור לא פועל. הפעילו אותו, או עברו למצב כתיבה בהגדרות.', 6000);
      });
    }
    updateListening();
  }

  function showStart() {
    clearTimeout(autoTimer);
    activeId = null;
    save('activeId', null);
    $('view-read').hidden = true;
    $('view-start').hidden = false;
    document.body.classList.remove('reading');
    $('btn-stop').hidden = true;
    $('subtitle').textContent = 'לימוד ממוקד, שורה אחרי שורה';
    updateListening();
    renderTabs();
    renderStart();
  }

  async function renderStart() {
    $('btn-export').hidden = true;
    // סרגל התקדמות
    const today = daily.days[dayKey(new Date())] || { lines: 0 };
    const goal = settings.dailyGoal || 0;
    $('stat-bar').hidden = false;
    const pct = goal ? Math.min(100, Math.round((today.lines / goal) * 100)) : 0;
    const ring = $('goal-ring');
    ring.style.setProperty('--pct', pct + '%');
    ring.classList.toggle('done', !!goal && today.lines >= goal);
    $('goal-num').textContent = today.lines;
    $('goal-title').textContent = goal ? 'יעד יומי' : 'היום';
    $('goal-sub').textContent = goal ? `${today.lines} מתוך ${goal} שורות היום` : `${today.lines} שורות נלמדו היום`;
    const st = streakDays();
    $('streak-num').textContent = st;
    $('streak-num').classList.toggle('hot', st >= 3);
    $('streak-sub').textContent = st === 1 ? 'יום לימוד' : 'ימי לימוד ברצף';
    // רשימת הלימודים
    const idx = await loadIndex();
    $('learnings-card').hidden = idx.length === 0;
    $('arch-search').hidden = idx.length <= 4;
    if (!$('arch-search').hidden) $('arch-q').value = '';
    await renderLearnings('');
  }

  function iconBtn(href, label, onclick) {
    const b = document.createElement('button');
    b.className = 'topbar-btn';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = `<svg class="icon"><use href="${href}"/></svg>`;
    b.onclick = onclick;
    return b;
  }
  function learnRow(e) {
    const li = document.createElement('li');
    li.className = 'learn-item' + (e.done ? '' : ' in-progress');
    const main = document.createElement('button');
    main.className = 'learn-main';
    main.title = e.done ? 'פתיחה והמשך' : 'המשך לימוד';
    const t = document.createElement('div');
    t.className = 'learn-title';
    t.textContent = e.title;
    const m = document.createElement('div');
    m.className = 'learn-meta';
    const when = new Date(e.updatedAt).toLocaleDateString('he-IL', { day: 'numeric', month: 'short' });
    m.textContent = [e.ref, e.lines ? `${e.lines} שורות` : 'עוד לא נלמדו שורות', e.done ? 'הושלם' : '', when].filter(Boolean).join(' · ');
    main.append(t, m);
    main.onclick = () => openLearning(e.id);
    const actions = document.createElement('div');
    actions.className = 'learn-actions';
    if (e.lines) actions.appendChild(iconBtn('#i-export', 'ייצוא', () => exportLearning(e.id)));
    actions.appendChild(iconBtn('#i-trash', 'מחיקה', () => removeLearning(e.id, e.title)));
    li.append(main, actions);
    return li;
  }
  async function renderLearnings(q) {
    const ul = $('learnings');
    const idx = await loadIndex();
    let items = idx.slice();
    const ql = (q || '').trim();
    if (ql) {
      const keep = new Set();
      for (const e of idx) {
        if ((e.title || '').includes(ql) || (e.ref || '').includes(ql)) { keep.add(e.id); continue; }
        const sx = await load('learning:' + e.id);   // חיפוש בהערות: טוען כל לימוד רק בחיפוש מפורש
        if (sx && (sx.entries || []).some((x) => (x.note || '').includes(ql))) keep.add(e.id);
      }
      items = idx.filter((e) => keep.has(e.id));
    }
    items.sort((a, b) => (a.done - b.done) || (b.updatedAt - a.updatedAt));
    ul.textContent = '';
    if (!items.length) {
      const li = document.createElement('li');
      li.className = 'learnings-empty';
      li.textContent = ql ? 'לא נמצאו לימודים' : 'עדיין אין לימודים שמורים';
      ul.appendChild(li);
      return;
    }
    items.forEach((e) => ul.appendChild(learnRow(e)));
  }
  async function exportLearning(id) {
    const sx = await load('learning:' + id);
    if (!sx || !(sx.entries || []).length) return toast('אין מה לייצא');
    session = sx;
    sectionRef = sx.entries[sx.entries.length - 1].ref || '';
    openPanel('export-panel');
  }
  async function removeLearning(id, title) {
    let ok = false;
    try {
      const r = await call('ui.showConfirm', { title: 'מחיקת לימוד', content: `למחוק את הלימוד "${title}"? לא ניתן לשחזר.` });
      ok = !!(r && r.confirmed);
    } catch (e) {
      ok = window.confirm(`למחוק את הלימוד "${title}"?`);
    }
    if (!ok) return;
    await deleteLearning(id);
    openTabs = openTabs.filter((t) => t.id !== id);
    await save('openTabs', openTabs);
    if (session && session.id === id) session = null;
    if (activeId === id) { activeId = null; await save('activeId', null); }
    renderTabs();
    renderStart();
  }

  async function startFromReader() {
    try {
      const st = await call('reader.getCurrentState');
      if (!st || !st.currentBookId) return toast('לא פתוח כרגע ספר בקורא. פתחו ספר, או בחרו ספר כאן.');
      if (st.currentType && st.currentType !== 'text') return toast('התוסף עובד עם ספרי טקסט של אוצריא (לא PDF).');
      await startSession({ bookId: st.currentBookId, bookUid: st.bookUid || null, title: st.currentBook || st.currentBookId },
        Math.max(0, st.currentIndex || 0));
    } catch (e) {
      toast('לא הצלחתי לקרוא את המקום בקורא: ' + e.message, 6000);
    }
  }

  async function openInBook() {
    try {
      await call('reader.openBook', {
        bookId: session.book.bookId, type: 'text', index: session.section, markSection: true, navigateToPositionIfReused: true,
      });
    } catch (e) { toast('לא הצלחתי לפתוח את הספר'); }
  }

  // ---------------------------------------------------------------- חיפוש ספר ותוכן עניינים
  let searchTimer = null;
  function onSearchInput() {
    clearTimeout(searchTimer);
    const q = $('book-q').value.trim();
    searchTimer = setTimeout(async () => {
      const list = $('book-results');
      list.textContent = '';
      $('toc-wrap').hidden = true;
      if (q.length < 2) return;
      const [refs, books] = await Promise.all([
        call('library.resolveRef', { ref: q, limit: 8 }).catch(() => []),
        call('library.findBooks', { query: q, limit: 30 }).catch(() => []),
      ]);
      if (q !== $('book-q').value.trim()) return;
      const group = (title) => {
        const li = document.createElement('li');
        li.className = 'group';
        li.textContent = title;
        list.appendChild(li);
      };
      const item = (label, path, onClick, primary) => {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        if (primary) btn.className = 'primary';
        btn.textContent = label;
        if (path) {
          const sp = document.createElement('span');
          sp.className = 'path';
          sp.textContent = path;
          btn.appendChild(sp);
        }
        btn.onclick = onClick;
        li.appendChild(btn);
        list.appendChild(li);
      };
      const hits = (refs || []).filter((h) => !h.isPdf && (!h.type || h.type === 'text'));
      const bookList = (books || []).filter((b) => !b.type || b.type === 'text').slice(0, 12);
      if (hits.length) {
        group('מקורות');
        hits.forEach((h, n) => item(h.reference || h.title, h.bookPath ? h.bookPath.replace(/^\/+/, '').replace(/\//g, ' / ') : '',
          () => startSession({ bookId: h.bookId, bookUid: h.bookUid || null, title: h.title || h.bookId }, Math.max(0, h.index || 0)), n === 0));
      }
      if (bookList.length) {
        group('ספרים (בחירה מתוכן העניינים)');
        bookList.forEach((b) => item(b.title || b.bookId, b.categoryPath || '',
          () => showToc({ bookId: b.bookId, bookUid: b.bookUid || null, title: b.title || b.bookId })));
      }
      if (!hits.length && !bookList.length) {
        const li = document.createElement('li');
        li.className = 'empty';
        li.textContent = 'לא נמצא מקור או ספר טקסט';
        list.appendChild(li);
      }
    }, 300);
  }

  async function showToc(book) {
    $('book-results').textContent = '';
    $('toc-wrap').hidden = false;
    $('toc-title').textContent = book.title;
    const list = $('toc-list');
    list.textContent = '';
    const add = (label, index, level) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.textContent = label;
      btn.style.setProperty('--lvl', String(Math.max(0, (level || 1) - 1)));
      btn.onclick = () => startSession(book, index);
      li.appendChild(btn);
      list.appendChild(li);
    };
    add('מתחילת הספר', 0, 1);
    try {
      const toc = await call('library.getBookToc', { bookId: book.bookId });
      (toc || []).forEach((t) => add(M.stripTags(t.text), t.index, t.level));
    } catch (e) { /* בלי תוכן עניינים אפשר עדיין מההתחלה */ }
  }

  // ---------------------------------------------------------------- ייצוא
  function exportDoc() {
    const entries = session.entries;
    const first = entries[0].ref;
    const last = entries[entries.length - 1].ref;
    const notes = entries.filter((e) => e.note).length;
    const mins = Math.round((session.activeMs || 0) / 60000);
    return {
      title: session.book.title,
      range: first === last ? first : `${first} – ${last}`,
      date: new Date().toLocaleDateString('he-IL', { day: 'numeric', month: 'long', year: 'numeric' }),
      stats: [`${entries.length} שורות`, notes ? `${notes} הערות` : '', mins ? `${mins} דקות לימוד` : ''].filter(Boolean).join(' · '),
      entries,
    };
  }

  // הגבלות המו"ל: ספר שאסור לייצא לקובץ עריכה, ומפרשים שאסור לכלול
  async function protections(entries) {
    const items = [session.book.bookUid ? { bookUid: session.book.bookUid } : { title: session.book.title }];
    const titles = [];
    entries.forEach((e) => (e.comments || []).forEach((c) => {
      if (!titles.some((t) => t.title === c.title)) titles.push(c);
    }));
    titles.slice(0, 499).forEach((c) => items.push({ title: c.title, ...(c.categoryId != null ? { categoryId: c.categoryId } : {}) }));
    try {
      const res = await call('library.getBookProtections', { items });
      const blocked = new Set();
      titles.forEach((c, i) => { if (res[i + 1] && res[i + 1].editableExport === false) blocked.add(c.title); });
      return { book: res[0] || null, blockedComments: blocked };
    } catch (e) {
      return { book: null, blockedComments: new Set() };
    }
  }

  async function exportDocx() {
    if (!session || !session.entries.length) return toast('עוד לא נלמדו שורות');
    const doc = exportDoc();
    const prot = await protections(doc.entries);
    if (prot.book && prot.book.editableExport === false) {
      return toast('המו"ל של הספר הזה לא מתיר ייצוא לקובץ Word. אפשר לשמור כ-PDF.', 6000);
    }
    if (prot.blockedComments.size) {
      doc.entries = doc.entries.map((e) => ({ ...e, comments: (e.comments || []).filter((c) => !prot.blockedComments.has(c.title)) }));
    }
    const bytes = window.FocusDocx.build(doc, exportOpts);
    const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    let token = null;
    try {
      const up = await call('fs.beginBinaryWrite', { purpose: 'user-file', expectedSize: blob.size });
      token = up.writeToken;
      const put = await fetch(up.uploadUrl, { method: 'PUT', headers: { 'Content-Type': blob.type }, body: blob });
      if (!put.ok) throw new Error('HTTP ' + put.status);
      const res = await call('fs.commitUserFileWrite', {
        writeToken: token, suggestedName: `${session.book.title} - לימוד`, extension: 'docx', title: 'שמירת הלימוד כקובץ Word',
      });
      if (!res.cancelled) {
        toast('נשמר: ' + (res.name || 'הקובץ'));
        closePanels();
      }
    } catch (e) {
      if (token) { try { await call('fs.abortBinaryWrite', { writeToken: token }); } catch (x) { /* */ } }
      toast('השמירה נכשלה: ' + e.message, 6000);
    }
  }

  function buildPrint(doc) {
    const root = $('print-root');
    root.textContent = '';
    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text != null) n.textContent = text;
      return n;
    };
    root.appendChild(el('h1', '', doc.title));
    root.appendChild(el('div', 'p-sub', [doc.range, doc.date, exportOpts.summary ? doc.stats : ''].filter(Boolean).join(' · ')));
    let lastRef = null;
    let n = 0;
    doc.entries.forEach((e) => {
      if (exportOpts.layout === 'notes' && !e.note) return;
      if (e.ref !== lastRef) { root.appendChild(el('h2', '', e.ref)); lastRef = e.ref; }
      n++;
      const box = el('div', 'p-entry');
      const t = el('div', 'p-text');
      if (exportOpts.numbering) t.appendChild(el('span', 'p-num', n + '.'));
      t.appendChild(document.createTextNode(e.text));
      box.appendChild(t);
      if (exportOpts.commentaries) {
        (e.comments || []).forEach((c) => {
          const d = el('div', 'p-comment');
          d.appendChild(el('b', '', c.title + ': '));
          d.appendChild(document.createTextNode(c.text));
          box.appendChild(d);
        });
      }
      if (e.note) box.appendChild(el('div', 'p-note', e.note));
      root.appendChild(box);
    });
  }

  async function exportPdf() {
    if (!session || !session.entries.length) return toast('עוד לא נלמדו שורות');
    const doc = exportDoc();
    const prot = await protections(doc.entries);
    if (prot.book && prot.book.pdfExport === false) return toast('המו"ל של הספר הזה לא מתיר שמירה כ-PDF.', 6000);
    if (prot.blockedComments.size) {
      doc.entries = doc.entries.map((e) => ({ ...e, comments: (e.comments || []).filter((c) => !prot.blockedComments.has(c.title)) }));
    }
    buildPrint(doc);
    document.body.classList.add('printing');
    const margin = { narrow: 12, normal: 20, wide: 28 }[exportOpts.margins] || 20;
    try {
      const res = await call('ui.exportPdf', {
        fileName: `${session.book.title} - לימוד`, title: 'שמירת הלימוד כ-PDF',
        pageSize: exportOpts.page || 'a4', orientation: 'portrait', marginMm: margin, printBackgrounds: true,
      });
      if (res && res.saved) { toast('נשמר: ' + (res.name || 'הקובץ')); closePanels(); }
    } catch (e) {
      toast('השמירה כ-PDF נכשלה: ' + e.message, 6000);
    } finally {
      document.body.classList.remove('printing');
      $('print-root').textContent = '';
    }
  }

  // ---------------------------------------------------------------- חלוניות והגדרות
  // ---------------------------------------------------------------- אודות, הורדות ופנייה
  const DOWNLOAD_URL = 'https://github.com/shalom-shalom/chaim-lemotzeihem/releases/latest/download/chaim-engine-setup.exe';
  const DEV_MAIL = ['cDM0NDkx', 'QGdtYWlsLmNvbQ=='];   // כתובת הפנייה לא מוצגת למשתמשים
  const FB_TYPES = { idea: 'בקשת תוספת', change: 'בקשת שינוי', bug: 'דיווח תקלה' };
  let fbType = 'idea';

  async function openDownload() {
    try {
      await call('app.openUrl', { url: DOWNLOAD_URL });
    } catch (e) {
      toast('לא הצלחתי לפתוח את הדפדפן. כתובת ההורדה: ' + DOWNLOAD_URL, 9000);
    }
  }

  function fillAbout() {
    $('about-version').textContent = 'גרסה ' + VERSION;
    const seg = $('fb-type');
    if (!seg.childElementCount) {
      seg.dataset.options.split(',').forEach((pair) => {
        const [val, label] = pair.split(':');
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.val = val;
        b.textContent = label;
        b.onclick = () => { fbType = val; fillAbout(); };
        seg.appendChild(b);
      });
    }
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.val === fbType));
  }

  async function sendFeedback() {
    const text = $('fb-text').value.trim();
    if (text.length < 5) return toast('כתבו כמה מילים על הבקשה או התקלה');
    const btn = $('fb-send');
    btn.disabled = true;
    $('fb-status').textContent = 'שולח…';
    const contact = $('fb-contact').value.trim();
    const lines = [FB_TYPES[fbType] + ' - חיים למוציאיהם ' + VERSION, '', text, '', 'פרטי קשר: ' + (contact || 'לא נמסרו')];
    if (fbType === 'bug' && session) lines.push('מקום בלימוד: ' + session.book.title + ' · ' + sectionRef, 'מצב: ' + MODE_NAMES[settings.mode] + ' · מנוע: ' + (ENGINE_LABEL[engineState] || engineState));
    try {
      await call('feedback.sendEmail', {
        to: DEV_MAIL.map(atob).join(''), subject: `[חיים למוציאיהם] ${FB_TYPES[fbType]}`, body: lines.join('\n'), includeSystemInfo: true,
      });
      $('fb-text').value = '';
      $('fb-status').textContent = 'נשלח. תודה!';
    } catch (e) {
      $('fb-status').textContent = e.code === 'error.permission_denied'
        ? 'לא אושרה לתוסף שליחת משוב. אפשר לאשר בהגדרות התוספים.' : 'השליחה נכשלה. נסו שוב מאוחר יותר.';
    } finally {
      btn.disabled = false;
    }
  }

  function openPanel(id) {
    closePanels();
    if (id === 'about-panel') fillAbout();
    if (id === 'settings-panel') fillForm('settings-panel', settings, 'key');
    if (id === 'export-panel') {
      fillForm('export-panel', exportOpts, 'xkey');
      const hasComments = session && session.entries.some((e) => e.comments && e.comments.length);
      $('export-note').textContent = session
        ? `${session.entries.length} שורות${hasComments ? ', כולל מפרשים שנפתחו' : ''}. הקובץ נשמר במקום שתבחרו.` : '';
    }
    $(id).classList.add('open');
    $(id).setAttribute('aria-hidden', 'false');
    $('scrim').classList.add('open');
  }
  function closePanels() {
    document.querySelectorAll('.overlay-panel.open').forEach((p) => { p.classList.remove('open'); p.setAttribute('aria-hidden', 'true'); });
    $('scrim').classList.remove('open');
  }

  // מילוי הפקדים לפי האובייקט. data-key להגדרות, data-xkey לייצוא.
  function fillForm(panelId, obj, attr) {
    const panel = $(panelId);
    panel.querySelectorAll(`.segmented[data-${attr}]`).forEach((seg) => {
      const key = seg.dataset[attr];
      if (!seg.childElementCount) {
        seg.dataset.options.split(',').forEach((pair) => {
          const [val, label] = pair.split(':');
          const b = document.createElement('button');
          b.type = 'button';
          b.dataset.val = val;
          b.textContent = label;
          b.onclick = () => change(panelId, obj, attr, key, val);
          seg.appendChild(b);
        });
      }
      seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', String(obj[key]) === b.dataset.val));
    });
    panel.querySelectorAll(`.switch[data-${attr}]`).forEach((sw) => {
      const key = sw.dataset[attr];
      sw.classList.toggle('on', !!obj[key]);
      sw.setAttribute('aria-checked', obj[key] ? 'true' : 'false');
      sw.onclick = () => change(panelId, obj, attr, key, !obj[key]);
    });
    panel.querySelectorAll(`input[data-${attr}]`).forEach((inp) => {
      const key = inp.dataset[attr];
      if (document.activeElement !== inp) inp.value = obj[key];
      inp.onchange = () => change(panelId, obj, attr, key, inp.type === 'text' ? inp.value.trim() : Number(inp.value));
      if (inp.type === 'range') inp.oninput = () => { panel.querySelector(`[data-out="${key}"]`).textContent = inp.value + '%'; };
    });
    panel.querySelectorAll('[data-out]').forEach((o) => { o.textContent = obj[o.dataset.out] + '%'; });
    panel.querySelectorAll('[data-show]').forEach((el) => { el.hidden = !shows(el.dataset.show, obj); });
    if (attr === 'key') {
      const learned = [...M.equivFrom(learnStats.pairs)];
      $('learn-pairs').textContent = learned.length
        ? 'נלמד: ' + learned.map((p) => `${p[0]} נשמעת ${p[1]}`).join(' · ')
        : `עוד לא נלמדו חילופים${learnStats.lines ? ` (נבדקו ${learnStats.lines} שורות)` : ''}`;
    }
  }

  function shows(expr, obj) {
    return expr.split('|').some((term) => {
      const ne = term.split('!=');
      if (ne.length === 2) return String(obj[ne[0]]) !== ne[1];
      const eq = term.split('=');
      if (eq.length === 2) return String(obj[eq[0]]) === eq[1];
      return !!obj[term];
    });
  }

  function clampSettings(s) {
    const n = (v, lo, hi, d) => Math.max(lo, Math.min(hi, Number.isFinite(+v) ? Math.round(+v) : d));
    s.minNoteWords = n(s.minNoteWords, 1, 60, 3);
    s.unitSize = n(s.unitSize, 4, 40, 12);
    s.threshold = n(s.threshold, 50, 100, 70);
    s.dailyGoal = n(s.dailyGoal, 0, 500, 18);
    if (!/^http:\/\/(127\.0\.0\.\d{1,3}|localhost)(:\d+)?$/.test(s.engineUrl || '')) s.engineUrl = DEFAULTS.engineUrl;
    if (!MODE_NAMES[s.mode]) s.mode = 'speak';
    if (!Array.isArray(s.chosenCommentators)) s.chosenCommentators = [];
    return s;
  }

  async function change(panelId, obj, attr, key, value) {
    if (attr === 'xkey') {
      exportOpts[key] = key === 'size' ? Math.max(9, Math.min(20, value || 13)) : value;
      save('exportOpts', exportOpts);
      fillForm(panelId, exportOpts, attr);
      return;
    }
    const prev = { ...settings };
    settings[key] = value;
    clampSettings(settings);
    if (key === 'mode') highlightMode();
    await save('settings', settings);
    fillForm(panelId, settings, attr);
    applySettingsChange(prev);
  }

  async function applySettingsChange(prev) {
    if (prev.saveSamples !== settings.saveSamples || prev.engineUrl !== settings.engineUrl) {
      if (settings.mode === 'speak') checkEngine();
    }
    if (prev.mode !== settings.mode) {
      $('engine-card').hidden = settings.mode !== 'speak';
      if (settings.mode === 'speak') checkEngine().then(watchEngine);
    }
    if (isReading()) {
      if (prev.unit !== settings.unit || prev.unitSize !== settings.unitSize) {
        await loadSection(session.section);
        session.unitIndex = 0;
      }
      if (prev.mode !== settings.mode || prev.unit !== settings.unit || prev.unitSize !== settings.unitSize
        || prev.requireNote !== settings.requireNote || prev.minNoteWords !== settings.minNoteWords
        || prev.allowSkip !== settings.allowSkip || prev.showRead !== settings.showRead || prev.comments !== settings.comments) {
        renderUnit();
      } else if (prev.commentSource !== settings.commentSource && !$('comments').hidden) loadComments();
    } else if (prev.dailyGoal !== settings.dailyGoal) {
      renderStart();
    }
    updateListening();
  }

  function highlightMode() {
    document.querySelectorAll('#mode-cards .mode').forEach((b) => b.setAttribute('aria-checked', b.dataset.mode === settings.mode ? 'true' : 'false'));
    $('engine-card').hidden = settings.mode !== 'speak';
    setEngine(engineState);
  }

  // ---------------------------------------------------------------- חיבור הכפתורים
  function wire() {
    $('start-current').onclick = startFromReader;
    $('book-q').addEventListener('input', onSearchInput);
    $('book-q').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const first = document.querySelector('#book-results button');
        if (first) first.click();
      }
    });
    window.addEventListener('resize', () => { if (isReading()) positionFloat(false); });
    $('note').addEventListener('input', () => positionFloat(false));
    $('toc-back').onclick = () => { $('toc-wrap').hidden = true; onSearchInput(); };
    $('engine-retry').onclick = checkEngine;
    $('btn-engine').onclick = async () => {
      if (settings.mode !== 'speak') return openPanel('settings-panel');
      const ok = await checkEngine();
      toast(ok ? 'מנוע הדיבור מחובר' : 'מנוע הדיבור לא זמין');
    };
    $('btn-settings').onclick = () => openPanel('settings-panel');
    $('btn-about').onclick = () => openPanel('about-panel');
    $('about-download').onclick = openDownload;
    $('engine-download').onclick = openDownload;
    $('fb-send').onclick = sendFeedback;
    $('prev').onclick = goPrevious;
    $('btn-export').onclick = () => openPanel('export-panel');
    $('do-export-docx').onclick = exportDocx;
    $('do-export-pdf').onclick = exportPdf;
    $('scrim').onclick = closePanels;
    document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = closePanels; });
    $('btn-stop').onclick = showStart;
    let archTimer = null;
    $('arch-q').addEventListener('input', () => { clearTimeout(archTimer); archTimer = setTimeout(() => renderLearnings($('arch-q').value), 250); });
    $('next').onclick = () => { if (canContinue()) next(); };
    $('skip').onclick = () => next(true);
    $('reread').onclick = () => renderUnit();
    $('open-book').onclick = openInBook;
    $('btn-comments').onclick = () => showCommentsPanel($('btn-comments').getAttribute('aria-expanded') !== 'true');
    $('note').addEventListener('input', () => { clearTimeout(autoTimer); updateNext(); });
    $('typed').addEventListener('input', onTyped);
    $('typed').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey) {
        e.preventDefault();
        if (canContinue()) next();
      }
    });
    $('learn-reset').onclick = () => {
      learnStats = { pairs: {}, lines: 0 };
      equiv = new Set();
      save('learn', learnStats);
      fillForm('settings-panel', settings, 'key');
    };
    document.querySelectorAll('#mode-cards .mode').forEach((b) => {
      b.onclick = async () => {
        const prev = { ...settings };
        settings.mode = b.dataset.mode;
        highlightMode();
        await save('settings', settings);
        applySettingsChange(prev);
      };
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closePanels();
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && isReading() && canContinue()) { e.preventDefault(); next(); }
    });
  }

  async function init(payload) {
    wire();
    const stored = (await load('settings')) || {};
    settings = clampSettings({ ...DEFAULTS, ...stored });
    if ((stored.settingsVersion || 1) < 2) { settings.comments = 'always'; settings.settingsVersion = 2; }
    // הגדרות מגרסה קודמת: mode=read/note
    if (settings.mode === 'read') settings.mode = 'speak';
    if (settings.mode === 'note') { settings.mode = 'speak'; settings.requireNote = true; }
    exportOpts = { ...window.FocusDocx.DEFAULT_OPTIONS, ...((await load('exportOpts')) || {}) };
    learnStats = (await load('learn')) || { pairs: {}, lines: 0 };
    equiv = M.equivFrom(learnStats.pairs);
    daily = (await load('daily')) || { days: {} };
    if (!daily.days) daily = { days: {} };
    // מעבר מגרסה ישנה: לימוד יחיד שנשמר במפתח session הופך ללימוד בארכיון
    const old = await load('session');
    if (old && old.book && Array.isArray(old.entries) && !(await loadIndex()).length) {
      old.id = genId();
      old.done = false;
      if (typeof old.startedAt === 'string') old.startedAt = Date.parse(old.startedAt) || Date.now();
      await saveLearning(old);
      await save('session', null);
    }
    session = null;
    openTabs = (await load('openTabs')) || [];
    if (!Array.isArray(openTabs)) openTabs = [];
    const liveIds = new Set((await loadIndex()).map((e) => e.id));
    openTabs = openTabs.filter((t) => t && liveIds.has(t.id));
    highlightMode();
    renderTabs();
    const last = await load('activeId');
    if (last && openTabs.some((t) => t.id === last)) await openLearning(last);
    else await renderStart();
    if (settings.mode === 'speak') checkEngine().then(watchEngine);
    else setEngine('unknown');
  }

  // ---------------------------------------------------------------- מחזור חיים
  if (!window.Otzaria) {
    document.body.textContent = 'התוסף הזה רץ בתוך אוצריא.';
    return;
  }
  Otzaria.on('plugin.boot', (p) => {
    if (window.applyTheme) window.applyTheme(p.theme);
    init(p);
  });
  Otzaria.on('theme.changed', (t) => window.applyTheme && window.applyTheme(t));
  Otzaria.on('plugin.suspended', () => {
    suspended = true;
    updateListening();
  });
  Otzaria.on('plugin.resumed', () => {
    suspended = false;
    updateListening();
    if (settings.mode === 'speak') checkEngine().then(watchEngine);
  });
  window.addEventListener('focus', () => onFocusChange(true));
  window.addEventListener('blur', () => onFocusChange(false));
  document.addEventListener('visibilitychange', () => onFocusChange(!document.hidden));
})();
