// השוואה בין מה שנאמר בקול לבין השורה שעל המסך.
// עובד גם בדפדפן (window.LineMatch) וגם ב-Node (לבדיקות).
(function (root) {
  'use strict';

  const NIKUD = /[֑-ֽֿ-ׇ]/g; // ניקוד וטעמים (בלי מקף)
  const FINALS = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
  // שמות הקודש: כל צורות הכתיבה וההגייה נחשבות אותה מילה
  const DIVINE = [
    ['יהוה', 'יקוק', 'ידוד', 'הויה', 'השם', 'אדני', 'אדוני', 'אדושם', 'הוי'],
    ['אלהים', 'אלקים', 'אלוקים', 'אלוהים', 'אלקים'],
    ['אלהינו', 'אלקינו', 'אלוקינו', 'אלוהינו'],
    ['אלהיכם', 'אלקיכם', 'אלוקיכם'],
    ['אל', 'קל'],
  ];
  const DIVINE_KEY = {};
  DIVINE.forEach((group, i) => group.forEach((w) => { DIVINE_KEY[w] = '§' + i; }));

  const CONTINUE_WORDS = ['המשך', 'הלאה', 'הבא', 'המשכ', 'תמשיך'];

  function stripTags(text) {
    return String(text || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/&#\d+;/g, ' ');
  }

  // מילה אחת: בלי ניקוד, בלי סימני פיסוק, אותיות סופיות רגילות
  function normWord(w) {
    let s = String(w || '').replace(NIKUD, '');
    s = s.replace(/[׳״'"`׳״]/g, '');
    s = s.replace(/[^א-ת0-9a-zA-Z]/g, '');
    s = s.replace(/[ךםןףץ]/g, (c) => FINALS[c]);
    return s;
  }

  // טקסט מוצג -> מילים. מסמן מילים שהן ראשי תיבות או אות בודדת (לא חובה להגות בדיוק)
  function tokenize(text) {
    const clean = stripTags(text).replace(NIKUD, '').replace(/־/g, ' ');
    const out = [];
    clean.split(/\s+/).forEach((raw) => {
      if (!raw) return;
      const display = raw;
      const n = normWord(raw);
      if (!n) return;
      const abbr = /["״״]/.test(raw) && n.length <= 5 || /[׳'׳]$/.test(raw.replace(/[.,:;!?)\]]+$/, ''));
      out.push({ display, norm: n, key: DIVINE_KEY[n] || n, optional: abbr || n.length === 1 });
    });
    return out;
  }

  function heardWords(text) {
    return stripTags(text).replace(NIKUD, '').replace(/־/g, ' ')
      .split(/\s+/).map(normWord).filter(Boolean)
      .map((n) => DIVINE_KEY[n] || n);
  }

  // ---------------------------------------------------------------- השוואה ברמת האותיות
  // מודל הזיהוי מדביק לפעמים מילים ("מעברמהבסולוטיזם") ומחליף אות פה ושם. לכן משווים את רצף
  // האותיות של השורה לרצף האותיות שנשמע, בלי רווחים ובלי ו' וי' (כתיב מלא/חסר), בסדר הקריאה.
  const letters = (key) => {
    const s = key[0] === '§' ? DIVINE[+key.slice(1)][0] : key;
    return s.replace(/[^א-ת]/g, '').replace(/[וי]/g, '');
  };

  function refLetters(target) {
    const ref = [];
    const owner = [];
    target.forEach((t, i) => {
      if (t.optional) return;
      for (const c of letters(t.key)) { ref.push(c); owner.push(i); }
    });
    if (!ref.length) target.forEach((t, i) => { for (const c of letters(t.key)) { ref.push(c); owner.push(i); } });
    return { ref, owner };
  }

  // LCS עם שחזור: אילו אותיות של השורה נמצאו בסדר הנכון. equiv: חילופי אותיות שנלמדו מההגייה של המשתמש
  function align(ref, hyp, equiv) {
    const n = ref.length;
    const m = hyp.length;
    const same = equiv && equiv.size ? (a, b) => a === b || equiv.has(a + b) : (a, b) => a === b;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = 1; i <= n; i++) {
      const row = dp[i];
      const up = dp[i - 1];
      for (let j = 1; j <= m; j++) row[j] = same(ref[i - 1], hyp[j - 1]) ? up[j - 1] + 1 : Math.max(up[j], row[j - 1]);
    }
    const pairs = [];
    for (let i = n, j = m; i > 0 && j > 0;) {
      if (same(ref[i - 1], hyp[j - 1]) && dp[i][j] === dp[i - 1][j - 1] + 1) { pairs.push([i - 1, j - 1]); i--; j--; } else if (dp[i - 1][j] >= dp[i][j - 1]) i--; else j--;
    }
    return pairs.reverse();
  }

  function progress(target, heard, opts) {
    const threshold = (opts && opts.threshold) || 0.7;
    const { ref, owner } = refLetters(target);
    let hyp = heard.map(letters).join('');
    hyp = hyp.slice(-Math.max(200, ref.length * 3));
    const n = ref.length;
    const hitChar = new Uint8Array(n);
    align(ref, hyp, opts && opts.equiv).forEach(([i]) => { hitChar[i] = 1; });
    const got = hitChar.reduce((a, b) => a + b, 0);
    const coverage = n ? got / n : 1;
    // מילה מסומנת כשנשמעו לפחות חצי מהאותיות שלה
    const per = {};
    owner.forEach((w, k) => { per[w] = per[w] || [0, 0]; per[w][0] += hitChar[k]; per[w][1]++; });
    const matched = new Set(Object.keys(per).filter((w) => per[w][0] * 2 >= per[w][1]).map(Number));
    // צריך להגיע לסוף השורה: לפחות חצי מהאותיות בסוף שלה נשמעו
    // בהקלדה (strictEnd) צריך שגם האותיות האחרונות ממש יופיעו
    const tailLen = opts && opts.strictEnd ? Math.min(2, n) : Math.max(4, Math.ceil(n * 0.15));
    const tail = hitChar.slice(Math.max(0, n - tailLen));
    const tailHits = tail.reduce((a, b) => a + b, 0);
    const reachedEnd = n === 0 || (opts && opts.strictEnd ? tailHits === tail.length : tailHits * 2 >= tail.length);
    return { matched, coverage, reachedEnd, done: coverage >= threshold && reachedEnd };
  }

  // למידה מההגייה: בשורה שנקראה, אות של השורה שבמקומה נשמעה תמיד אות אחרת (למשל ת' שנשמעת ס')
  // נספרת. חילוף שחוזר מספיק פעמים נחשב מאז כהתאמה. רק פערים של אות מול אות, בין שתי התאמות ודאיות.
  function learnPairs(target, heard) {
    const { ref } = refLetters(target);
    const hyp = heard.map(letters).join('').slice(-Math.max(200, ref.length * 3));
    const al = align(ref, hyp);
    if (ref.length < 8 || al.length < ref.length * 0.6) return [];
    const out = [];
    for (let k = 1; k < al.length; k++) {
      const [i0, j0] = al[k - 1];
      const [i1, j1] = al[k];
      const gr = i1 - i0 - 1;
      const gh = j1 - j0 - 1;
      if (gr >= 1 && gr <= 2 && gr === gh) {
        for (let d = 1; d <= gr; d++) {
          const a = ref[i0 + d];
          const b = hyp[j0 + d];
          if (a !== b) out.push(a + b);
        }
      }
    }
    return out;
  }

  // מהספירה לקבוצת חילופים פעילה
  function equivFrom(counts, minCount) {
    const min = minCount || 4;
    return new Set(Object.keys(counts || {}).filter((k) => counts[k] >= min));
  }

  function isContinueCommand(text) {
    const w = heardWords(text);
    return w.length > 0 && w.length <= 3 && w.some((x) => CONTINUE_WORDS.includes(x));
  }

  // חלוקת קטע ליחידות קריאה
  function splitUnits(text, mode, size) {
    const clean = stripTags(text).replace(/\s+/g, ' ').trim();
    if (!clean) return [];
    const words = (s) => s.split(' ').filter(Boolean);
    const n = Math.max(4, size || 12);
    const byWords = (s) => {
      const w = words(s);
      const out = [];
      for (let i = 0; i < w.length; i += n) out.push(w.slice(i, i + n));
      if (out.length > 1 && out[out.length - 1].length < Math.ceil(n / 3)) {
        const last = out.pop();
        out[out.length - 1] = out[out.length - 1].concat(last);
      }
      return out.map((x) => x.join(' '));
    };
    if (mode === 'section') return [clean];
    if (mode === 'words') return byWords(clean);
    // משפטים: חיתוך אחרי . : ? ! ; ואיחוד קטעים קצרים מדי
    const parts = clean.split(/(?<=[.:?!;])\s+/).filter(Boolean);
    const merged = [];
    parts.forEach((p) => {
      if (merged.length && words(merged[merged.length - 1]).length < 4) merged[merged.length - 1] += ' ' + p;
      else merged.push(p);
    });
    if (merged.length > 1 && words(merged[merged.length - 1]).length < 3) {
      const last = merged.pop();
      merged[merged.length - 1] += ' ' + last;
    }
    const out = [];
    merged.forEach((p) => {
      if (words(p).length <= Math.max(n * 2, 24)) { out.push(p); return; }
      // משפט ארוך מאוד: חותכים בפסיקים, ואם אין - לפי מספר מילים
      const commas = p.split(/(?<=,)\s+/);
      let cur = '';
      commas.forEach((c) => {
        if (cur && words(cur + ' ' + c).length > n * 1.5) { out.push(cur); cur = c; } else cur = cur ? cur + ' ' + c : c;
      });
      if (cur) out.push(cur);
    });
    return out.flatMap((p) => (words(p).length > n * 2.5 ? byWords(p) : [p]));
  }

  const api = { normWord, tokenize, heardWords, progress, learnPairs, equivFrom, isContinueCommand, splitUnits, stripTags };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LineMatch = api;
})(typeof window !== 'undefined' ? window : globalThis);
