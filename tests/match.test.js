// בדיקות להשוואת דיבור לשורה ולייצוא Word. הרצה: node otzaria-focus/tests/match.test.js
const assert = require('assert');
const M = require('../plugin/js/match.js');
const D = require('../plugin/js/docx.js');
let n = 0;
const t = (name, fn) => { fn(); n++; console.log('✓', name); };

const line = 'אָמַר רַבִּי יוֹחָנָן: כָּל הַמְבָרֵךְ אֶת הַשֵּׁם בְּכָל לִבּוֹ, מַאֲרִיכִין לוֹ יָמָיו וּשְׁנוֹתָיו.';
const T = M.tokenize(line);

t('tokenize strips nikud and punctuation', () => {
  assert.deepStrictEqual(T.slice(0, 3).map((x) => x.norm), ['אמר', 'רבי', 'יוחננ']);
});
t('exact reading completes', () => {
  const r = M.progress(T, M.heardWords('אמר רבי יוחנן כל המברך את השם בכל לבו מאריכין לו ימיו ושנותיו'));
  assert.ok(r.done, JSON.stringify(r));
});
t('recognition errors still complete (ktiv, prefixes, one-letter typos)', () => {
  const r = M.progress(T, M.heardWords('אמר רבי יוחנן כל מברך את השם בכל ליבו מאריכים לו ימיו ושנותיו'));
  assert.ok(r.done, r.coverage);
});
t('half the line is not enough', () => {
  const r = M.progress(T, M.heardWords('אמר רבי יוחנן כל המברך'));
  assert.ok(!r.done && r.coverage < 0.6, r.coverage);
});
t('skipping the end is not enough even with high coverage', () => {
  const r = M.progress(T, M.heardWords('אמר רבי יוחנן כל המברך את השם בכל לבו מאריכין'), { threshold: 0.6 });
  assert.ok(!r.reachedEnd && !r.done);
});
t('unrelated speech does not complete', () => {
  const r = M.progress(T, M.heardWords('מה השעה עכשיו אני צריך ללכת לקנות לחם'));
  assert.ok(!r.done && r.coverage < 0.45, r.coverage);
});
t('progress accumulates over several utterances', () => {
  const a = M.heardWords('אמר רבי יוחנן כל המברך את השם');
  const b = M.heardWords('בכל לבו מאריכין לו ימיו ושנותיו');
  assert.ok(!M.progress(T, a).done && M.progress(T, a.concat(b)).done);
});
t('glued words and letter errors from the light model still complete', () => {
  // פלט אמיתי של מודל wav2vec2 על דובר עברית (FLEURS)
  const T5 = M.tokenize('יש הרבה השפעות חברתיות ופוליטיות, כמו השימוש בשיטה המטרית');
  assert.ok(M.progress(T5, M.heardWords('שהרבה השפועות חברתיות רופוליטיות כמו שמוש בשיטה מטרית')).done);
  assert.ok(M.progress(T5, M.heardWords('יש הרבה שקות חברתיות ופוליטית כמו שמובשטמטית')).coverage > 0.6);
});
t('divine name spellings are equivalent', () => {
  const T2 = M.tokenize("וַיֹּאמֶר אֱלֹקִים יְהִי אוֹר וַיְהִי אוֹר");
  assert.ok(M.progress(T2, M.heardWords('ויאמר אלוקים יהי אור ויהי אור')).done);
  const T3 = M.tokenize('ברוך יקוק לעולם אמן ואמן');
  assert.ok(M.progress(T3, M.heardWords('ברוך השם לעולם אמן ואמן')).done);
});
t('abbreviations are optional', () => {
  const T4 = M.tokenize('ת"ר שלשה דברים צריך אדם לומר בתוך ביתו');
  assert.ok(T4[0].optional);
  assert.ok(M.progress(T4, M.heardWords('תנו רבנן שלושה דברים צריך אדם לומר בתוך ביתו')).done);
});
t('continue command', () => {
  assert.ok(M.isContinueCommand('המשך'));
  assert.ok(M.isContinueCommand('הלאה בבקשה'));
  assert.ok(!M.isContinueCommand('אני רוצה להמשיך ללמוד את הסוגיה הזאת עכשיו'));
});
t('split into sentences', () => {
  const u = M.splitUnits('<b>משנה.</b> מאימתי קורין את שמע בערבין. משעה שהכהנים נכנסים לאכול בתרומתן: עד סוף האשמורה הראשונה דברי רבי אליעזר.', 'sentence', 12);
  assert.strictEqual(u.length, 3, JSON.stringify(u));
  assert.ok(u[0].startsWith('משנה. מאימתי'));
});
t('split into word chunks without tiny tail', () => {
  const words = Array.from({ length: 26 }, (_, i) => 'מילה' + i).join(' ');
  const u = M.splitUnits(words, 'words', 12);
  assert.deepStrictEqual(u.map((x) => x.split(' ').length), [12, 14]);
});
t('docx is a valid zip with Hebrew', () => {
  const bytes = D.build({ title: 'ברכות ב.', subtitle: 'נלמד', entries: [{ ref: 'דף ב', text: 'מאימתי', note: 'הערה <ראשונה> & שנייה' }] });
  require('fs').writeFileSync('/tmp/focus-test.docx', bytes);
  assert.strictEqual(bytes[0], 0x50);
});
t('docx: every layout and theme builds and contains the note', () => {
  const doc = { title: 'ברכות', range: 'דף ב – דף ג', date: 'היום', stats: '2 שורות',
    entries: [{ ref: 'דף ב', text: 'מאימתי קורין', note: 'הערה\nשורה שנייה', comments: [{ title: 'רש״י', text: 'פירוש' }] },
      { ref: 'דף ג', text: 'בלי הערה', note: '' }] };
  ['flow', 'table', 'notes'].forEach((layout) => ['classic', 'sepia', 'green', 'mono'].forEach((theme) => {
    const xml = new TextDecoder().decode(D.build(doc, { layout, theme, noteStyle: 'quote' }));
    assert.ok(xml.includes('שורה שנייה'), layout + theme);
    assert.strictEqual(xml.includes('בלי הערה'), layout !== 'notes', layout);
    assert.strictEqual(xml.includes('רש״י'), layout !== 'notes', 'comments ' + layout);
  }));
});
t('typing needs the very end of the line (strictEnd)', () => {
  const tg = M.tokenize('פרק ראשון');
  assert.ok(!M.progress(tg, M.heardWords('פרק ראש'), { threshold: 0.9, strictEnd: true }).done);
  assert.ok(M.progress(tg, M.heardWords('פרק ראשון'), { threshold: 0.9, strictEnd: true }).done);
});
t('pronunciation learning: ת heard as ס', () => {
  const tg = M.tokenize('ותאמר אסתר למלכה את כל הדברים האלה בתורה');
  const heard = M.heardWords('ותאמר אססר למלכה אס כל הדברים האלה בסורה');
  const pairs = M.learnPairs(tg, heard);
  assert.ok(pairs.length >= 2 && pairs.every((p) => p === 'תס'), JSON.stringify(pairs));
  const before = M.progress(tg, heard, { threshold: 0.95 });
  const after = M.progress(tg, heard, { threshold: 0.95, equiv: M.equivFrom({ 'תס': 5 }) });
  assert.ok(after.coverage > before.coverage && after.done);
  assert.strictEqual(M.equivFrom({ 'תס': 3 }).size, 0); // פחות מ-4 פעמים: עוד לא נלמד
});
t('learning ignores unrelated speech', () => {
  assert.deepStrictEqual(M.learnPairs(M.tokenize('מאימתי קורין את שמע בערבית'), M.heardWords('היום יום שלישי בשבוע')), []);
});
console.log(`\n${n} tests passed`);
