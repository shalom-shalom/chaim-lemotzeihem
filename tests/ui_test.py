"""
בדיקת מסך התוסף בדפדפן, עם אוצריא מדומה ומנוע הדיבור (מדומה או אמיתי).
    python3 tests/ui_test.py [--theme light-default] [--real-wav f.wav]
בודק: שלושת מצבי הלימוד, מפרשים, ייצוא Word ו-PDF, חלוניות, חלון צר, ערכות נושא.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time
import zipfile

import numpy as np
import requests
import wave
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.join(HERE, '..', 'plugin', 'index.html')
ENGINE = os.path.join(HERE, '..', 'engine', 'speech_engine.py')
CH = os.environ.get('CHROMIUM', '/opt/pw-browsers/chromium')
OUT = os.environ.get('FOCUS_TEST_OUT', '/tmp/focus-ui')
THEMES = json.load(open(os.path.join(HERE, 'themes.json'), encoding='utf-8'))
os.makedirs(OUT, exist_ok=True)

BOOK = [
    '<h2>פֶּרֶק רִאשׁוֹן</h2>',
    'מֵאֵימָתַי קוֹרִין אֶת שְׁמַע בְּעַרְבִית. מִשָּׁעָה שֶׁהַכֹּהֲנִים נִכְנָסִים לֶאֱכוֹל בִּתְרוּמָתָן.',
    '',
    'עַד סוֹף הָאַשְׁמוּרָה הָרִאשׁוֹנָה, דִּבְרֵי רַבִּי אֱלִיעֶזֶר.',
]
LINKS = {
    1: [{'targetTitle': 'רש״י על ברכות', 'targetLine': 3, 'isCommentary': True, 'targetCategoryId': 5, 'targetHeRef': 'רש״י ב.'},
        {'targetTitle': 'תוספות על ברכות', 'targetLine': 1, 'isCommentary': True, 'targetCategoryId': 5, 'targetHeRef': 'תוס׳ ב.'},
        {'targetTitle': 'מסורת הש״ס', 'targetLine': 1, 'isCommentary': False}],
    3: [{'targetTitle': 'רש״י על ברכות', 'targetLine': 7, 'isCommentary': True, 'targetCategoryId': 5}],
}
CONTENT = {('רש״י על ברכות', 3): '<b>מאימתי</b> - תנא היכא קאי דקתני מאימתי',
           ('תוספות על ברכות', 1): 'מאימתי קורין את שמע בערבית - פירש רש"י ואנן היכי קרינן מבעוד יום',
           ('רש״י על ברכות', 7): 'עד סוף האשמורה - שליש הלילה'}

MOCK = r"""
(() => {
  const handlers = {}, store = {};
  window.__calls = [];
  const BOOK = %BOOK%, LINKS = %LINKS%, CONTENT = %CONTENT%;
  const ok = (data) => ({ success: true, data, error: null });
  const fail = (code) => ({ success: false, data: null, error: { code, message: code } });
  const api = {
    'storage.get': (p) => ok(store[p.key] ?? null),
    'storage.set': (p) => { store[p.key] = JSON.parse(JSON.stringify(p.value)); return ok(true); },
    'storage.remove': (p) => { delete store[p.key]; return ok(true); },
    'reader.getCurrentState': () => ok({ currentBook: 'ברכות', currentBookId: 'ברכות', bookUid: 'id:7', currentType: 'text', currentIndex: 0 }),
    'reader.getActiveCommentators': () => ok({ available: ['רש״י על ברכות', 'תוספות על ברכות'], active: ['רש״י על ברכות'], rare: [], groups: [] }),
    'reader.openBook': (p) => { window.__opened = p; return ok(true); },
    'reader.getSectionTextMap': (p) => p.sectionIndex < BOOK.length
      ? ok({ schemaVersion: 1, bookId: p.bookId, sectionIndex: p.sectionIndex, currentRef: 'ברכות פרק א', renderedText: BOOK[p.sectionIndex], hasMore: false })
      : fail('error.not_found'),
    'library.findBooks': () => ok([{ bookId: 'ברכות', bookUid: 'id:7', title: 'ברכות', type: 'text', categoryPath: 'תלמוד בבלי / סדר זרעים' },
                                   { bookId: 'ברכות pdf', title: 'ברכות (PDF)', type: 'pdf' }]),
    'library.resolveRef': (p) => ok(p.ref.includes('ברכות') ? [
      { id: 7, bookId: 'ברכות', bookUid: 'id:7', type: 'text', title: 'ברכות', reference: 'ברכות פרק א', index: 0, isPdf: false, isSourceLine: false, bookPath: 'ש"ס/בבלי' },
      { id: 7, bookId: 'ברכות', bookUid: 'id:7', type: 'text', title: 'ברכות', reference: 'ברכות פרק א משנה א', index: 1, isPdf: false, isSourceLine: true, bookPath: 'ש"ס/בבלי' }] : []),
    'library.getBookToc': () => ok([{ text: 'פרק א', index: 0, level: 1 }, { text: 'משנה', index: 1, level: 2 }]),
    'library.getLinks': (p) => ok({ truncated: false, links: (LINKS[p.startLine] || []).map((l) => ({ sourceLine: p.startLine, ...l })) }),
    'library.getLinkContent': (p) => ok({ items: p.links.map((l) => ({ content: CONTENT[l.targetTitle + '|' + l.targetLine] || null })) }),
    'library.getBookProtections': (p) => ok(p.items.map(() => ({ level: 0, textAvailable: true, editableExport: true, pdfExport: true }))),
    'ui.exportPdf': (p) => { window.__pdf = p; window.__printVisible = getComputedStyle(document.getElementById('print-root')).display; return ok({ saved: true, name: p.fileName + '.pdf' }); },
    'fs.beginBinaryWrite': () => ok({ writeToken: 'w1', uploadUrl: 'http://upload.test/put/w1', expiresAt: 0, maxBytes: 1e8 }),
    'fs.commitUserFileWrite': (p) => { window.__saved = p; return ok({ cancelled: false, token: 't', name: p.suggestedName + '.docx', size: 1 }); },
    'fs.abortBinaryWrite': () => ok(true),
    'feedback.sendEmail': (p) => { window.__mail = p; return ok(true); },
    'app.openUrl': (p) => { window.__opened_url = p.url; return ok(true); },
    'plugin.openSelf': (p) => { window.__openself = (window.__openself || 0) + 1; return ok(true); },
    'plugin.setRestoreState': (p) => { window.__restore = p && p.state; return ok(true); },
    'ui.setTabInfo': () => ok(true),
    'ui.showConfirm': (p) => ok({ confirmed: window.__confirm !== false }),
  };
  window.Otzaria = {
    call(method, params) {
      window.__calls.push(method);
      if (method === 'network.fetchStream') {
        return (async function* () {
          const r = await window.engineFetch(params.url, params.method || 'GET', params.body || '');
          if (r.status === 0) throw Object.assign(new Error('connection refused'), { code: 'error.network' });
          yield { type: 'response', sequence: 0, status: r.status, ok: r.status < 400, headers: {} };
          if (r.body) yield { type: 'data', sequence: 1, body: r.body };
        })();
      }
      const h = api[method];
      return Promise.resolve(h ? h(params || {}) : fail('error.unknown_method'));
    },
    on(ev, cb) { (handlers[ev] = handlers[ev] || []).push(cb); },
    off() {},
    __fire(ev, payload) { (handlers[ev] || []).forEach((cb) => cb(payload)); },
  };
})();
""".replace('%BOOK%', json.dumps(BOOK, ensure_ascii=False)) \
   .replace('%LINKS%', json.dumps(LINKS, ensure_ascii=False)) \
   .replace('%CONTENT%', json.dumps({f'{k[0]}|{k[1]}': v for k, v in CONTENT.items()}, ensure_ascii=False))


def make_wav(path, bursts, gap=1.6):
    sr = 16000
    tone = lambda s: (0.2 * np.sin(2 * np.pi * 180 * np.arange(int(sr * s)) / sr)).astype('float32')
    sil = lambda s: (np.random.randn(int(sr * s)) * 0.001).astype('float32')
    parts = [sil(1.0)]
    for b in bursts:
        parts += [tone(b), sil(gap)]
    a = np.concatenate(parts)
    with wave.open(path, 'w') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
        w.writeframes((a * 32767).astype(np.int16).tobytes())


def check(name, cond, info=''):
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{info}]' if info else ''))
    if not cond:
        check.failed += 1
check.failed = 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--theme', default='light-default')
    ap.add_argument('--real-wav', default=None)
    ap.add_argument('--shots-only', action='store_true')
    args = ap.parse_args()

    wav = args.real_wav or os.path.join(OUT, 'bursts.wav')
    if not args.real_wav:
        make_wav(wav, [1.2, 2.4, 2.4, 2.8])
    cmd = [sys.executable, ENGINE, '--console', '--wav', wav] + ([] if args.real_wav else ['--fake'])
    eng = subprocess.Popen(cmd, stdout=open(os.path.join(OUT, 'engine.log'), 'w'), stderr=subprocess.STDOUT)
    errs, uploads = [], []
    theme = THEMES[args.theme]
    try:
        for _ in range(600):
            try:
                if requests.get('http://127.0.0.1:36917/status', timeout=1).json()['state'] == 'ready':
                    break
            except Exception:
                pass
            time.sleep(1)
        with sync_playwright() as pw:
            b = pw.chromium.launch(executable_path=CH)
            pg = b.new_page(viewport={'width': 1100, 'height': 900})
            pg.on('pageerror', lambda e: errs.append(str(e)))
            pg.on('console', lambda m: m.type == 'error' and errs.append(m.text))

            def engine_fetch(url, method, body):
                try:
                    r = requests.request(method, url, data=body.encode() if body else None, timeout=35,
                                         headers={'Content-Type': 'application/json'} if body else {})
                    return {'status': r.status_code, 'body': r.text}
                except Exception:
                    return {'status': 0, 'body': ''}
            pg.expose_function('engineFetch', engine_fetch)

            def on_upload(route):
                uploads.append(route.request.post_data_buffer)
                route.fulfill(status=204, body='')
            pg.route('http://upload.test/**', on_upload)
            pg.add_init_script(MOCK)

            def current_learning():
                return pg.evaluate("""async () => {
                  const idx = ((await Otzaria.call('storage.get', {key: 'index'})).data) || [];
                  if (!idx.length) return null;
                  return (await Otzaria.call('storage.get', {key: 'learning:' + idx[0].id})).data;
                }""")
            pg.goto('file://' + os.path.abspath(PLUGIN))
            pg.evaluate('(t) => Otzaria.__fire("plugin.boot", { theme: t, app: { version: "0.9.98.1" }, permissions: [] })', theme)
            pg.wait_for_timeout(800)
            shot = lambda name, **kw: pg.screenshot(path=os.path.join(OUT, f'{args.theme}-{name}.png'), **kw)
            shot('1-start', full_page=True)
            check('engine shows connected (green)', 'is-on' in pg.get_attribute('#btn-engine', 'class'), pg.inner_text('#engine-label'))

            # ---- אודות ופנייה
            pg.click('#btn-about'); pg.wait_for_timeout(400)
            shot('1b-about')
            check('developer name shown, mail hidden', 'שלום' in pg.inner_text('#about-panel') and '@' not in pg.inner_text('#about-panel'))
            pg.click('#about-download'); pg.wait_for_timeout(200)
            check('download opens engine installer', (pg.evaluate('() => window.__opened_url') or '').endswith('chaim-engine-setup.exe'))
            pg.click('#fb-type button[data-val=bug]')
            pg.fill('#fb-text', 'המנוע לא מתחבר אחרי הפעלה מחדש'); pg.fill('#fb-contact', '050-0000000')
            pg.click('#fb-send'); pg.wait_for_timeout(300)
            mail = pg.evaluate('() => window.__mail')
            check('feedback mail sent to developer', bool(mail) and mail['to'] == 'p34491@gmail.com' and 'דיווח תקלה' in mail['subject'], mail and mail['subject'])
            pg.keyboard.press('Escape'); pg.wait_for_timeout(300)

            # ---- 1. הקראה, עם מפרשים פתוחים תמיד
            pg.click('#btn-settings'); pg.wait_for_timeout(350)
            shot('2-settings')
            pg.keyboard.press('Escape'); pg.wait_for_timeout(300)
            pg.fill('#book-q', 'ברכות פרק א'); pg.wait_for_timeout(700)
            shot('3-search', full_page=True)
            check('source search: 2 sources + 1 text book', pg.locator('#book-results button').count() == 3,
                  str(pg.locator('#book-results button').count()))
            pg.click('#book-results button >> nth=2'); pg.wait_for_timeout(300)
            check('book opens table of contents', pg.locator('#toc-list button').count() == 3)
            pg.click('#toc-back'); pg.wait_for_timeout(700)
            pg.press('#book-q', 'Enter'); pg.wait_for_timeout(1200)
            shot('4-speak-line', full_page=True)
            comments_text = pg.inner_text('#comment-list')
            check('commentaries pane open beside the page by default', pg.is_visible('#comments'))
            seen = []
            t0 = time.time()
            while time.time() - t0 < 40 and pg.is_visible('#view-read'):
                line = pg.inner_text('#line') if pg.locator('#line').count() else ''
                if not seen or seen[-1] != line:
                    seen.append(line)
                    if len(seen) == 2:
                        check('green "connected and listening" while reading', 'is-on' in pg.get_attribute('#btn-engine', 'class')
                              and 'מקשיב' in pg.inner_text('#engine-label'), pg.inner_text('#engine-label'))
                        pg.wait_for_timeout(500)
                        shot('5-speak-comments', full_page=True)
                        c = pg.inner_text('#comment-list')
                        check('comments "as in reader" = only Rashi', 'רש״י' in c and 'תוספות' not in c, pg.inner_text('#comments-source'))
                pg.wait_for_timeout(200)
            cur = current_learning()
            check('speak mode: all 4 lines read in order', [e['section'] for e in cur['entries']] == [0, 1, 1, 3],
                  str([e['section'] for e in cur['entries']]))
            check('entry kept the shown commentary', any(e.get('comments') for e in cur['entries']))
            check('learning saved to the archive', pg.locator('#learnings .learn-item').count() >= 1)
            check('stat bar shows progress on the start screen', pg.is_visible('#stat-bar'))
            shot('6-start-archive', full_page=True)

            # ---- לשוניות פנימיות
            check('tab strip shows the open learning', pg.is_visible('#tabstrip') and pg.locator('#tabstrip .tab').count() == 1,
                  str(pg.locator('#tabstrip .tab').count()))
            pg.click('#start-current'); pg.wait_for_timeout(1200)
            check('second learning opens as a new tab', pg.locator('#tabstrip .tab').count() == 2,
                  str(pg.locator('#tabstrip .tab').count()))
            pg.click('#tabstrip .tab >> nth=0 >> .tab-label'); pg.wait_for_timeout(1000)
            check('switching tab loads a learning', pg.is_visible('#view-read'))
            pg.click('#tabstrip .tab-add'); pg.wait_for_timeout(400)
            check('the + tab shows the start screen', pg.is_visible('#view-start'))
            before = pg.locator('#tabstrip .tab').count()
            pg.click('#tabstrip .tab >> nth=0 >> .tab-close'); pg.wait_for_timeout(600)
            check('closing a tab removes it', pg.locator('#tabstrip .tab').count() == before - 1,
                  str(pg.locator('#tabstrip .tab').count()))
            # back to a clean start screen for the rest of the flow
            while pg.locator('#tabstrip .tab').count():
                pg.click('#tabstrip .tab >> nth=0 >> .tab-close'); pg.wait_for_timeout(400)

            # ---- יציאה מהפוקוס סוגרת את המיקרופון, וחזרה פותחת
            pg.click('#start-current'); pg.wait_for_timeout(1500)
            listening = lambda: requests.get('http://127.0.0.1:36917/status').json()['listening']
            check('listening while the plugin has focus', listening())
            pg.evaluate("() => window.dispatchEvent(new Event('blur'))"); pg.wait_for_timeout(2800)
            check('mic closed after leaving the plugin', not listening())
            check('chip no longer says listening', 'מקשיב' not in pg.inner_text('#engine-label'), pg.inner_text('#engine-label'))
            pg.evaluate("() => window.dispatchEvent(new Event('focus'))"); pg.wait_for_timeout(1200)
            check('mic reopened on return', listening())
            pg.click('#prev'); pg.wait_for_timeout(300)
            pg.click('#btn-stop'); pg.wait_for_timeout(300)

            # ---- 2. כתיבה, עם הערה חובה ובלי מנוע
            pg.click('#mode-cards .mode[data-mode=type]'); pg.wait_for_timeout(200)
            check('engine chip shows typing mode', 'כתיבה' in pg.inner_text('#engine-label'))
            check('engine card hidden in typing mode', not pg.is_visible('#engine-card'))
            pg.click('#btn-settings'); pg.wait_for_timeout(300)
            pg.click('#settings-panel .switch[data-key=requireNote]')
            pg.fill('#settings-panel input[data-key=minNoteWords]', '2'); pg.press('#settings-panel input[data-key=minNoteWords]', 'Tab')
            pg.click('#settings-panel .switch[data-key=hideWhileTyping]')
            pg.fill('#settings-panel input[data-key=dailyGoal]', '5'); pg.press('#settings-panel input[data-key=dailyGoal]', 'Tab')
            pg.wait_for_timeout(200)
            shot('7-settings-type')
            pg.keyboard.press('Escape'); pg.wait_for_timeout(300)
            pg.click('#start-current'); pg.wait_for_timeout(700)
            pg.type('#typed', 'פרק', delay=20)
            check('line blurred while typing (memory mode)', 'memory' in pg.get_attribute('#line', 'class'))
            pg.type('#typed', ' ראשון', delay=20); pg.wait_for_timeout(200)
            check('typed line marked done', 'done' in pg.get_attribute('#page-inner', 'class'))
            check('other text is blurred', pg.evaluate("() => getComputedStyle(document.querySelector('.sec.future, .u.future')).filter").startswith('blur'))
            box = pg.evaluate("() => { const l = document.getElementById('line').getBoundingClientRect(), c = document.getElementById('line-card').getBoundingClientRect(); return [l.bottom, c.top]; }")
            check('note card floats just under the line', 0 < box[1] - box[0] < 40, str(box))
            check('next disabled until note', pg.is_disabled('#next'))
            pg.fill('#note', 'הערה אחת'); pg.wait_for_timeout(100)
            check('next enabled after 2-word note', not pg.is_disabled('#next'))
            pg.keyboard.press('Control+Enter'); pg.wait_for_timeout(400)
            check('typing advanced to line 2', 'מאימתי' in pg.inner_text('#line') or 'מֵאֵימָתַי' in pg.inner_text('#line'))
            pg.click('#prev'); pg.wait_for_timeout(500)
            plain = re.sub('[\u0591-\u05C7]', '', pg.inner_text('#line'))
            check('previous line restores its note', pg.input_value('#note') == 'הערה אחת' and 'פרק' in plain, plain)
            pg.fill('#typed', 'פרק ראשון'); pg.wait_for_timeout(200); pg.keyboard.press('Control+Enter'); pg.wait_for_timeout(500)
            pg.fill('#typed', 'מאימתי קורין את שמע בערבית'); pg.wait_for_timeout(200)
            pg.fill('#note', 'זמן קריאת שמע של ערבית'); pg.wait_for_timeout(100)
            if pg.get_attribute('#btn-comments', 'aria-expanded') != 'true':
                pg.click('#btn-comments')
            pg.wait_for_timeout(500)
            check('chips list both commentators', pg.locator('#comment-chips .chip-filter').count() == 2)
            pg.click('#comment-chips .chip-filter >> nth=1'); pg.wait_for_timeout(500)
            c = pg.inner_text('#comment-list')
            check('chip click adds Tosafot', 'תוספות' in c, pg.inner_text('#comments-source'))
            shot('8-type-comments', full_page=True)
            pg.click('#next'); pg.wait_for_timeout(400)
            pg.click('#btn-stop'); pg.wait_for_timeout(300)

            # ---- 3. הערות בלבד
            pg.click('#btn-settings'); pg.wait_for_timeout(300)
            pg.click('#settings-panel .segmented[data-key=mode] button[data-val=notes]'); pg.wait_for_timeout(300)
            pg.keyboard.press('Escape'); pg.wait_for_timeout(300)
            pg.click('#start-current'); pg.wait_for_timeout(700)
            check('notes mode: no typing box', not pg.is_visible('#type-wrap'))
            check('notes mode: next disabled without note', pg.is_disabled('#next'))
            pg.fill('#note', 'הכהנים אוכלים בתרומה מצאת הכוכבים'); pg.wait_for_timeout(120)
            shot('9-notes', full_page=True)
            pg.click('#next'); pg.wait_for_timeout(500)
            for i in range(8):
                if not pg.is_visible('#view-read'):
                    break
                pg.fill('#note', f'הערה {i + 2} על השורה'); pg.wait_for_timeout(120)
                pg.click('#next'); pg.wait_for_timeout(500)
            check('notes mode reached end', pg.is_visible('#view-start'))
            notes_cur = current_learning()
            check('every notes entry has a note', len(notes_cur['entries']) >= 3 and all(e['note'] for e in notes_cur['entries']),
                  str(len(notes_cur['entries'])))
            check('daily goal reached shows a full ring', 'done' in pg.get_attribute('#goal-ring', 'class'), pg.inner_text('#goal-sub'))

            # ---- search the archive by note text
            if pg.is_visible('#arch-search'):
                pg.fill('#arch-q', 'הכהנים'); pg.wait_for_timeout(600)
                check('archive note search filters the list', pg.locator('#learnings .learn-item').count() == 1,
                      str(pg.locator('#learnings .learn-item').count()))
                pg.fill('#arch-q', ''); pg.wait_for_timeout(500)

            # ---- ייצוא מתוך רשימת הלימודים
            total = pg.locator('#learnings .learn-item').count()
            pg.click('#learnings .learn-item >> nth=0 >> .learn-actions button[aria-label="ייצוא"]'); pg.wait_for_timeout(400)
            pg.click('#export-panel .segmented[data-xkey=layout] button[data-val=table]')
            pg.click('#export-panel .segmented[data-xkey=theme] button[data-val=sepia]')
            pg.wait_for_timeout(200)
            shot('10-export-panel')
            pg.click('#do-export-docx'); pg.wait_for_timeout(800)
            saved = pg.evaluate('() => window.__saved')
            check('docx saved', bool(saved and uploads), saved and saved.get('suggestedName'))
            if uploads:
                fp = os.path.join(OUT, f'{args.theme}-export.docx')
                open(fp, 'wb').write(uploads[-1])
                names = zipfile.ZipFile(fp).namelist()
                check('docx has header/footer', 'word/header1.xml' in names and 'word/footer1.xml' in names)

            # ---- מחיקת לימוד מהרשימה
            pg.click('#learnings .learn-item >> nth=0 >> .learn-actions button[aria-label="מחיקה"]'); pg.wait_for_timeout(500)
            check('delete removes a learning', pg.locator('#learnings .learn-item').count() == total - 1,
                  str(pg.locator('#learnings .learn-item').count()))

            # ---- חלון צר + המשך לימוד מהרשימה
            pg.set_viewport_size({'width': 400, 'height': 820})
            pg.click('#learnings .learn-main >> nth=0'); pg.wait_for_timeout(700)
            shot('11-narrow', full_page=True)
            ov = pg.evaluate('[document.documentElement.scrollWidth, innerWidth]')
            check('no horizontal overflow at 400px', ov[0] <= ov[1], str(ov))
            b.close()
    finally:
        eng.terminate()
    check('no page errors', not errs, '; '.join(errs)[:300])
    print('FAILED' if check.failed else 'ALL PASSED', check.failed)
    return 1 if check.failed else 0


if __name__ == '__main__':
    sys.exit(main())
