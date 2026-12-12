"""
מנוע הדיבור של "חיים למוציאיהם"
================================
תוכנה קטנה שרצה במחשב, שומעת את המיקרופון ומזהה עברית בלי אינטרנט (GigaAM-He ב-ONNX Runtime).
התוסף באוצריא מקבל ממנה את המילים בכתובת http://127.0.0.1:36917 בלבד - אי אפשר להתחבר אליה מבחוץ.

    chaim-engine.exe                פתיחה רגילה, עם חלון
    chaim-engine.exe --background   ברקע, בלי חלון (כך הוא עולה עם הפעלת המחשב)
    chaim-engine.exe --console      בלי חלון, עם יומן במסוף

המנוע חוסך במשאבים: המודל נטען כשהתוסף נפתח ומשתחרר מהזיכרון אחרי רבע שעה בלי שימוש,
המיקרופון פתוח רק כשהתוסף מבקש, והוא נסגר מעצמו כשהתוסף מפסיק לשאול (יצאתם ממנו או סגרתם את אוצריא).

ממשק השירות (JSON):
    GET  /status                  מצב המנוע
    POST /listen   {"on": true}   להתחיל/להפסיק להקשיב
    POST /context  {"text": ""}   השורה שעל המסך
    GET  /events?since=N&wait=S   מה שזוהה מאז N (מחכה עד S שניות)
    GET  /devices                 רשימת מיקרופונים
    POST /device   {"index": n}   בחירת מיקרופון
    POST /samples  {"save": bool} שמירת הקלטות לשיפור המודל (כבוי כברירת מחדל)
    POST /sample   {"text": ""}   השורה נקראה: שומרים את ההקלטה שלה עם הטקסט
    POST /show                    הצגת החלון (פתיחה שנייה של התוכנה)
"""
import argparse
import hashlib
import json
import os
import queue
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

APP_NAME = 'חיים למוציאיהם'
VERSION = '1.0.0'
PORT = 36917
SAMPLE_RATE = 16000
BLOCK = 480                       # 30ms
POLL_TIMEOUT = 45                 # בלי פנייה מהתוסף כל כך הרבה שניות: המיקרופון נסגר
IDLE_UNLOAD = 15 * 60             # המודל משתחרר מהזיכרון אחרי רבע שעה בלי האזנה
NIKUD = re.compile('[֑-ׇ]')
RUN_KEY = r'Software\Microsoft\Windows\CurrentVersion\Run'
RUN_NAME = 'ChaimLemotzeihemEngine'

# GigaAM-He (MIT), כפי שפרויקט otzaria-voice כוונן אותו גם לקריאת גמרא והמיר ל-ONNX int8 (חבילת הקול 4).
MODEL_DIR = 'gigaam-he-v4'
MODEL_URLS = [
    'https://github.com/shalom-shalom/chaim-lemotzeihem/releases/download/model-gigaam-he-v4/',
]
PACK_URL = 'https://github.com/yakov100/otzaria-voice/releases/download/voice-pack-v4/otzaria-voice-he-v4.zip'
PACK_HEAD = ('pack-v4-head.bin', 287680874, '365b19a45f3b9b2b166d5effeee979f6eabffe6743153f21ebe9d92f4746d263')
MODEL_FILES = [  # (file, offset in the pack zip, compressed size, size, sha256)
    ('model.int8.onnx', 49, 287680377, 320385343, '4daa59e58c8a13fc6373ef2264c650d6aef246862a9eb4fd0c137ed7c1b14dba'),
    ('vocab.json', 287680470, 137, 362, '07acb4a43069bcaba4b49b317ccbbc9020d364401b6ff5021c78411dce15a380'),
    ('preprocessor.json', 287680658, 216, 381, 'd4071030565d7fa1507be011c0bbdc5ab51354cac78166480c78d63d7d53e7cd'),
]


def app_dir():
    if getattr(sys, 'frozen', False):
        return os.path.dirname(sys.executable)
    return os.path.dirname(os.path.abspath(__file__))


def log(*a):
    try:
        print(time.strftime('%H:%M:%S'), *a, flush=True)
    except Exception:
        pass


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(8 * 1048576), b''):
            h.update(block)
    return h.hexdigest()


# ------------------------------------------------------------------ downloads
def _http(url, headers=None, timeout=60):
    import ssl
    import urllib.request
    ctx = ssl.create_default_context()     # בווינדוס כולל את תעודות המערכת (גם של הסינון)
    try:
        import certifi
        ctx.load_verify_locations(certifi.where())
    except Exception:
        pass
    req = urllib.request.Request(url, headers={'User-Agent': 'chaim-engine/' + VERSION, **(headers or {})})
    return urllib.request.urlopen(req, timeout=timeout, context=ctx)


def download(url, path, size, digest, report, chunk_mb=16, parallel=8):
    """הורדה במנות במקביל, עם המשך מאותה נקודה (קובץ ‎.json‎ זוכר מה הגיע) ובדיקת SHA-256.
    סינון כמו נטפרי עוצר לפעמים הורדה גדולה אחת באמצע; מנות קטנות עוברות."""
    from concurrent.futures import ThreadPoolExecutor
    if os.path.isfile(path) and os.path.getsize(path) == size:
        return
    if size < 1048576:
        with _http(url) as r:
            data = r.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise RuntimeError('קובץ שהורד פגום')
        with open(path, 'wb') as f:
            f.write(data)
        return
    chunk = chunk_mb * 1048576
    part, state_path = path + '.download', path + '.download.json'
    n_chunks = (size + chunk - 1) // chunk
    try:
        st = json.load(open(state_path, encoding='utf-8'))
        done = set(st['done']) if st.get('chunk') == chunk and st.get('size') == size else set()
    except (OSError, ValueError, KeyError):
        done = set()
    with open(part, 'ab') as f:
        if os.path.getsize(part) != size:
            f.truncate(size)
    lock = threading.Lock()
    stop = threading.Event()
    started, start_count = time.time(), len(done)
    url_box = {'url': None}

    def save_state():
        with open(state_path + '.tmp', 'w', encoding='utf-8') as f:
            json.dump({'size': size, 'chunk': chunk, 'done': sorted(done)}, f)
        os.replace(state_path + '.tmp', state_path)

    def progress():
        got = min(size, len(done) * chunk)
        rate = (len(done) - start_count) * chunk / max(1.0, time.time() - started)
        left = (size - got) / rate / 60 if rate > 0 else 0
        report(f'מוריד את מודל הזיהוי: {got * 100 // size}% ({got // 1048576} מתוך {size // 1048576}MB)'
               + (f', עוד כ-{left:.0f} דקות' if left >= 1 else ''))

    def resolve():
        with lock:
            if url_box['url']:
                return url_box['url']
        with _http(url, {'Range': 'bytes=0-0'}) as r:
            real = r.geturl()
        with lock:
            url_box['url'] = real
        return real

    fh = open(part, 'r+b')

    def fetch(i):
        begin, end = i * chunk, min(size, (i + 1) * chunk) - 1
        fails = 0
        while not stop.is_set():
            try:
                with _http(resolve(), {'Range': f'bytes={begin}-{end}'}, timeout=180) as r:
                    if r.status != 206:
                        raise RuntimeError(f'השרת לא תומך בהורדה בחלקים ({r.status})')
                    data = r.read()
                if len(data) != end - begin + 1:
                    raise RuntimeError('מנה לא שלמה')
                with lock:
                    fh.seek(begin)
                    fh.write(data)
                    fh.flush()
                    done.add(i)
                    save_state()
                progress()
                return
            except Exception as e:
                fails += 1
                with lock:
                    url_box['url'] = None     # הכתובת החתומה אולי פגה
                if fails >= 10:
                    stop.set()
                    raise RuntimeError(f'ההורדה נעצרה ב-{len(done) * chunk * 100 // size}%: {e}. '
                                       'אפשר לסגור ולפתוח את המנוע שוב - הוא ימשיך מאותה נקודה.')
                time.sleep(min(60, (20 if '429' in str(e) else 3) * fails))

    progress()
    try:
        with ThreadPoolExecutor(max_workers=parallel) as pool:
            for fut in [pool.submit(fetch, i) for i in range(n_chunks) if i not in done]:
                fut.result()
    finally:
        fh.close()
    report('בודק שהקובץ שלם...')
    if sha256(part) != digest:
        os.remove(part)
        os.remove(state_path)
        raise RuntimeError('הקובץ שהורד פגום ונמחק. פתחו את המנוע שוב כדי להוריד מחדש.')
    os.replace(part, path)
    os.remove(state_path)


def installed_pack(dest, report):
    """המודל של התוסף "חיפוש בדיבור", אם חבילת הקול 4 שלו מותקנת: אותם קבצים בדיוק (נבדק ב-SHA-256),
    בלי הורדה. בחבילות 5 ו-6 הרישיון מוגבל, ובהן לא משתמשים."""
    folder = os.path.join(os.environ.get('APPDATA', ''), 'otzaria', 'stt', 'pack', 'ctc')
    files = [os.path.join(folder, f[0]) for f in MODEL_FILES]
    if not all(os.path.isfile(p) and os.path.getsize(p) == f[3] for p, f in zip(files, MODEL_FILES)):
        return None
    marker = os.path.join(dest, 'installed-pack.json')
    stamp = [folder] + [os.path.getmtime(p) for p in files]
    try:
        if json.load(open(marker, encoding='utf-8')) == stamp:
            return folder
    except (OSError, ValueError):
        pass
    report('בודק את המודל שכבר מותקן במחשב...')
    if any(sha256(p) != f[4] for p, f in zip(files, MODEL_FILES)):
        return None
    os.makedirs(dest, exist_ok=True)
    with open(marker, 'w', encoding='utf-8') as f:
        json.dump(stamp, f)
    return folder


def prepare_model(report):
    """מחזיר תיקייה עם שלושת קבצי המודל: מותקנת, שהורדה בעבר, או מורידים עכשיו."""
    import zlib
    dest = os.path.join(app_dir(), 'models', MODEL_DIR)
    if all(os.path.isfile(os.path.join(dest, f[0])) and os.path.getsize(os.path.join(dest, f[0])) == f[3]
           for f in MODEL_FILES):
        return dest
    found = installed_pack(dest, report)
    if found:
        return found
    os.makedirs(dest, exist_ok=True)
    for base in MODEL_URLS:
        try:
            with _http(base + 'vocab.json', timeout=15):
                pass
        except Exception:
            continue
        for name, _, _, size, digest in MODEL_FILES:
            download(base + name, os.path.join(dest, name), size, digest, report)
        return dest
    # גיבוי: תחילת חבילת הקול של otzaria-voice, שבה שלושת הקבצים (בלי מודל השפה שאחריהם)
    name, size, digest = PACK_HEAD
    head = os.path.join(dest, name)
    download(PACK_URL, head, size, digest, report)
    report('פותח את קבצי המודל...')
    with open(head, 'rb') as src:
        for n, offset, csize, _, digest in MODEL_FILES:
            src.seek(offset)
            z, h, left = zlib.decompressobj(-15), hashlib.sha256(), csize
            with open(os.path.join(dest, n) + '.tmp', 'wb') as out:
                while left:
                    data = z.decompress(src.read(min(left, 8 * 1048576)))
                    left = max(0, left - 8 * 1048576)
                    h.update(data)
                    out.write(data)
                data = z.flush()
                h.update(data)
                out.write(data)
            if h.hexdigest() != digest:
                raise RuntimeError('קובץ המודל לא נפתח כראוי. פתחו את המנוע שוב.')
            os.replace(os.path.join(dest, n) + '.tmp', os.path.join(dest, n))
    os.remove(head)
    return dest


# ------------------------------------------------------------------ recognition
class Model:
    """GigaAM-He (CTC) ב-ONNX Runtime, עם מאפייני mel כמו בשירות otzaria-voice."""

    def __init__(self, folder, threads):
        import numpy as np
        import onnxruntime as ort
        self.np = np
        pre = json.load(open(os.path.join(folder, 'preprocessor.json'), encoding='utf-8'))
        self.vocab = json.load(open(os.path.join(folder, 'vocab.json'), encoding='utf-8'))
        self.blank = int(pre['blank_id'])
        self.nfft, self.hop, n_mels = int(pre['n_fft']), int(pre['hop_length']), int(pre['n_mels'])
        sr = int(pre['sample_rate'])
        self.window = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(self.nfft) / self.nfft)
        h2m = lambda f: 2595.0 * np.log10(1.0 + f / 700.0)
        m2h = lambda m: 700.0 * (10 ** (m / 2595.0) - 1.0)
        pts = m2h(np.linspace(h2m(pre['f_min']), h2m(pre.get('f_max') or sr / 2), n_mels + 2))
        freq = np.arange(self.nfft // 2 + 1) * (sr / 2.0) / (self.nfft // 2)
        up = (freq[:, None] - pts[None, :-2]) / (pts[1:-1] - pts[:-2])
        down = (pts[None, 2:] - freq[:, None]) / (pts[2:] - pts[1:-1])
        self.fb = np.maximum(0, np.minimum(up, down))
        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.add_session_config_entry('session.intra_op.allow_spinning', '0')   # בלי לבזבז מעבד בהמתנה
        self.sess = ort.InferenceSession(os.path.join(folder, 'model.int8.onnx'), so, providers=['CPUExecutionProvider'])

    def transcribe(self, audio):
        np = self.np
        a = np.asarray(audio, dtype='float32')
        if len(a) < self.nfft + 4 * self.hop:
            return ''
        t = 1 + (len(a) - self.nfft) // self.hop
        idx = np.arange(self.nfft)[None, :] + self.hop * np.arange(t)[:, None]
        power = np.abs(np.fft.rfft(a[idx] * self.window, axis=1)) ** 2
        feats = np.log(np.clip(power @ self.fb, 1e-9, 1e9)).T.astype('float32')[None]
        lp = self.sess.run(['log_probs'], {'features': feats, 'feature_lengths': np.array([t], dtype='int64')})[0][0]
        out, prev = [], -1
        for i in lp.argmax(-1):
            i = int(i)
            if i != prev and i != self.blank and i < len(self.vocab):
                out.append(self.vocab[i])
            prev = i
        return re.sub(r'\s+', ' ', ''.join(out)).strip()


class FakeModel:
    """לבדיקות בלי מודל: "מזהה" את השורה שעל המסך, מילה לכל 0.4 שניות דיבור; דיבור קצר = "המשך"."""

    def __init__(self, engine):
        self.engine = engine

    def transcribe(self, audio):
        if len(audio) / SAMPLE_RATE < 1.6:
            return 'המשך'
        words = NIKUD.sub('', self.engine.context).split()
        return ' '.join(words[:max(1, int(len(audio) / SAMPLE_RATE / 0.4))])


class Engine:
    def __init__(self, args):
        self.args = args
        self.state = 'sleeping'              # sleeping / loading / ready / error
        self.message = 'ממתין לתוסף'
        self.model = None
        self.load_lock = threading.Lock()
        self.listening = False
        self.last_poll = 0.0
        self.last_used = time.time()
        self.context = ''
        self.mic_name = ''
        self.device = None
        self.level = 0.0
        self.events = []
        self.next_id = 1
        self.cond = threading.Condition()
        self.jobs = queue.Queue()
        self.partial_job = None
        self.partial_lock = threading.Lock()
        self.stream = None
        self.audio_q = queue.Queue()
        self.speed = None                    # ממוצע שניות לזיהוי משפט במחשב הזה
        self.save_samples = False
        self.line_audio = []                 # ההקלטות מאז שהשורה הנוכחית הוצגה
        self.line_heard = []
        self.on_change = None
        self.show_window = None

    # ---------------------------------------------------------- state and events
    def changed(self):
        if self.on_change:
            try:
                self.on_change()
            except Exception:
                pass

    def set_state(self, state, message):
        repeat = message.startswith('מוריד') and message.split('%')[0] == self.message.split('%')[0]
        self.state, self.message = state, message
        if not repeat:
            log(message)
        with self.cond:
            self.cond.notify_all()
        self.changed()

    def emit(self, kind, text):
        with self.cond:
            self.events.append({'id': self.next_id, 'kind': kind, 'text': text})
            self.next_id += 1
            del self.events[:-500]
            self.cond.notify_all()
        self.changed()

    def wait_events(self, since, wait):
        self.last_poll = time.time()
        deadline = time.time() + wait
        with self.cond:
            reset = since >= self.next_id
            if reset:
                since = 0
            while True:
                items = [e for e in self.events if e['id'] > since]
                left = deadline - time.time()
                if items or left <= 0:
                    return {'state': self.state, 'message': self.message, 'listening': self.listening,
                            'last': self.next_id - 1, 'reset': reset, 'items': items}
                self.cond.wait(left)

    # ---------------------------------------------------------- model
    def ensure_model(self):
        """טוען את המודל ברקע אם הוא לא בזיכרון. בטוח לקרוא כמה פעמים."""
        if self.model or self.state in ('loading',):
            return
        threading.Thread(target=self.load_model, daemon=True).start()

    def load_model(self):
        if not self.load_lock.acquire(blocking=False):
            return
        try:
            self.set_state('loading', 'טוען את מודל הזיהוי...')
            if self.args.fake:
                self.model = FakeModel(self)
            else:
                folder = prepare_model(lambda text: self.set_state('loading', text))
                self.set_state('loading', 'טוען את מודל הזיהוי לזיכרון...')
                self.model = Model(folder, max(1, min(4, (os.cpu_count() or 2) - 1)))
            self.last_used = time.time()
            self.set_state('ready', 'מוכן')
        except Exception as e:
            self.set_state('error', f'טעינת המודל נכשלה: {e}')
        finally:
            self.load_lock.release()

    def housekeeping(self):
        """סוגר את המיקרופון כשהתוסף הפסיק לשאול, ומשחרר את המודל אחרי זמן בלי שימוש."""
        while True:
            time.sleep(5)
            now = time.time()
            if self.listening and now - self.last_poll > POLL_TIMEOUT:
                log('התוסף לא פונה, המיקרופון נסגר')
                self.set_listening(False)
            if self.listening:
                self.last_used = now
            elif self.model and not self.args.fake and now - self.last_used > IDLE_UNLOAD:
                self.model = None
                self.set_state('sleeping', 'ממתין לתוסף (המודל שוחרר מהזיכרון)')

    # ---------------------------------------------------------- recognition worker
    def worker(self):
        while True:
            job = self.jobs.get()
            if job is None:
                with self.partial_lock:
                    job, self.partial_job = self.partial_job, None
                if job is None:
                    continue
            kind, audio = job
            model = self.model
            if model is None or self.state != 'ready':
                continue
            try:
                t0 = time.time()
                text = NIKUD.sub('', model.transcribe(audio) or '').strip()
                took = time.time() - t0
                self.speed = took if self.speed is None else self.speed * 0.7 + took * 0.3
            except Exception as e:
                log('שגיאת זיהוי:', e)
                continue
            if len(text.replace(' ', '')) < 2:
                continue
            self.emit(kind, text)
            if kind == 'final' and self.save_samples:
                self.line_audio.append(audio)
                self.line_heard.append(text)
                del self.line_audio[:-12], self.line_heard[:-12]

    def submit_final(self, audio):
        with self.partial_lock:
            self.partial_job = None
        self.jobs.put(('final', audio))

    def submit_partial(self, audio):
        # רק הגרסה האחרונה של המשפט, ורק כשאין זיהוי סופי בתור; במחשב איטי מוותרים על זיהוי באמצע המשפט
        if not self.jobs.empty() or (self.speed is not None and self.speed > 0.8):
            return
        with self.partial_lock:
            self.partial_job = ('partial', audio)
        self.jobs.put(None)

    # ---------------------------------------------------------- training samples
    def samples_dir(self):
        return os.path.join(app_dir(), 'samples')

    def samples_info(self):
        d = self.samples_dir()
        try:
            names = [n for n in os.listdir(d) if n.endswith('.wav')]
            size = sum(os.path.getsize(os.path.join(d, n)) for n in names)
        except OSError:
            names, size = [], 0
        return {'save': self.save_samples, 'count': len(names), 'mb': round(size / 1048576, 1)}

    def save_sample(self, text):
        """שומר את ההקלטה של שורה שנקראה עם הטקסט שלה, רק בתיקייה samples שליד התוכנה."""
        import wave
        import numpy as np
        audio, heard = self.line_audio, self.line_heard
        self.line_audio, self.line_heard = [], []
        text = NIKUD.sub('', text or '').strip()
        if not (self.save_samples and audio and text) or self.samples_info()['mb'] > 2048:
            return False
        gap = np.zeros(SAMPLE_RATE // 4, dtype='float32')
        pcm = np.concatenate([x for a in audio for x in (a, gap)])
        os.makedirs(self.samples_dir(), exist_ok=True)
        base = os.path.join(self.samples_dir(), time.strftime('%Y%m%d-%H%M%S-') + f'{int(time.time() * 1000) % 1000:03d}')
        with wave.open(base + '.wav', 'wb') as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(SAMPLE_RATE)
            w.writeframes((np.clip(pcm, -1, 1) * 32767).astype('<i2').tobytes())
        with open(base + '.json', 'w', encoding='utf-8') as f:
            json.dump({'text': text, 'heard': ' '.join(heard)}, f, ensure_ascii=False)
        return True

    # ---------------------------------------------------------- microphone
    def set_listening(self, on):
        on = bool(on)
        if on:
            self.last_poll = time.time()
            self.ensure_model()
        if on == self.listening:
            return
        self.listening = on
        if on:
            self.open_mic()
        else:
            self.close_mic()
        log('מקשיב' if self.listening else 'הפסיק להקשיב')
        self.changed()

    def open_mic(self):
        if self.args.wav:
            threading.Thread(target=self.feed_wav, daemon=True).start()
            self.mic_name = os.path.basename(self.args.wav)
            return
        try:
            import sounddevice as sd
            self.stream = sd.InputStream(samplerate=SAMPLE_RATE, channels=1, dtype='float32', blocksize=BLOCK,
                                         device=self.device, callback=lambda d, f, t, s: self.audio_q.put(d[:, 0].copy()))
            self.stream.start()
            self.mic_name = sd.query_devices(self.device if self.device is not None else sd.default.device[0]).get('name', '')
            if self.state == 'error' and self.model:
                self.set_state('ready', 'מוכן')
        except Exception as e:
            self.listening = False
            self.set_state('error', f'אין גישה למיקרופון: {e}')

    def close_mic(self):
        if self.stream:
            try:
                self.stream.stop()
                self.stream.close()
            except Exception:
                pass
            self.stream = None
        self.level = 0.0

    def feed_wav(self):
        """בדיקות: קובץ WAV בקצב אמיתי במקום מיקרופון."""
        import wave
        import numpy as np
        with wave.open(self.args.wav) as w:
            data = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype('float32') / 32768.0
        for i in range(0, len(data), BLOCK):
            if not self.listening:
                return
            self.audio_q.put(data[i:i + BLOCK])
            time.sleep(BLOCK / SAMPLE_RATE)
        silence = np.zeros(BLOCK, dtype='float32')
        while self.listening:
            self.audio_q.put(silence)
            time.sleep(BLOCK / SAMPLE_RATE)

    def segmenter(self):
        """מחלק את השמע למשפטים לפי עוצמה, ביחס לרעש הרקע בחדר."""
        import numpy as np
        floor = 0.001
        speaking, loud, quiet, last_partial = False, 0, 0, 0.0
        pre, buf = [], []
        while True:
            block = self.audio_q.get()
            rms = float(np.sqrt(np.mean(block * block))) if len(block) else 0.0
            self.level = rms
            start_th = max(floor * 3.0, 0.0012)     # מיקרופון שקט של מחשב נייד קולט דיבור חלש מאוד
            stop_th = max(floor * 1.8, 0.0008)
            if not speaking:
                if rms < start_th:
                    floor = floor * 0.97 + rms * 0.03
                pre.append(block)
                del pre[:-10]                        # 300ms לפני תחילת הדיבור
                loud = loud + 1 if rms > start_th else 0
                if loud >= 3:
                    speaking, buf, quiet, last_partial = True, list(pre), 0, time.time()
                continue
            buf.append(block)
            quiet = quiet + 1 if rms < stop_th else 0
            seconds = len(buf) * BLOCK / SAMPLE_RATE
            if quiet >= 23 or seconds >= 12:         # 700ms שקט, או משפט ארוך מאוד
                if seconds - quiet * BLOCK / SAMPLE_RATE >= 0.35:
                    self.submit_final(np.concatenate(buf))
                speaking, buf, pre, loud = False, [], [], 0
            elif time.time() - last_partial >= 0.8:
                last_partial = time.time()
                self.submit_partial(np.concatenate(buf))


# ------------------------------------------------------------------ local HTTP service
def make_handler(engine):
    allowed_hosts = {f'127.0.0.1:{PORT}', f'localhost:{PORT}'}

    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *a):
            pass

        def _send(self, code, obj):
            body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
            self.send_response(code)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(body)

        def _guard(self):
            # רק תוכנות במחשב הזה. אתר בדפדפן שולח Origin ונחסם, וכך גם כתובת אחרת ב-Host.
            origin = self.headers.get('Origin')
            if self.headers.get('Host', '') not in allowed_hosts or (
                    origin and origin != 'null' and not origin.startswith('otzaria-plugin')):
                self._send(403, {'error': 'forbidden'})
                return False
            return True

        def _body(self):
            n = int(self.headers.get('Content-Length') or 0)
            try:
                return json.loads(self.rfile.read(n) or b'{}') if n <= 100000 else {}
            except ValueError:
                return {}

        def do_GET(self):
            if not self._guard():
                return
            u = urlparse(self.path)
            q = parse_qs(u.query)
            if u.path == '/status':
                # התוסף נפתח: מכינים את המודל מראש, כדי שיהיה מוכן כשמתחילים ללמוד
                engine.last_used = time.time()
                engine.ensure_model()
                return self._send(200, {'state': engine.state, 'message': engine.message, 'listening': engine.listening,
                                        'mic': engine.mic_name, 'version': VERSION, 'autostart': autostart_enabled(),
                                        'secondsPerPhrase': round(engine.speed, 1) if engine.speed else None})
            if u.path == '/events':
                try:
                    since = int(q.get('since', ['0'])[0])
                    wait = min(25.0, max(0.0, float(q.get('wait', ['0'])[0])))
                except ValueError:
                    return self._send(400, {'error': 'params'})
                return self._send(200, engine.wait_events(since, wait))
            if u.path == '/samples':
                return self._send(200, engine.samples_info())
            if u.path == '/devices':
                try:
                    import sounddevice as sd
                    devs = [{'index': i, 'name': d['name']} for i, d in enumerate(sd.query_devices()) if d['max_input_channels'] > 0]
                except Exception as e:
                    return self._send(500, {'error': str(e)})
                return self._send(200, {'devices': devs, 'current': engine.device})
            self._send(404, {'error': 'not found'})

        def do_POST(self):
            if not self._guard():
                return
            path = urlparse(self.path).path
            b = self._body()
            if path == '/listen':
                engine.set_listening(b.get('on'))
                return self._send(200, {'listening': engine.listening, 'state': engine.state})
            if path == '/context':
                text = str(b.get('text') or '')[:2000]
                if text != engine.context:
                    engine.line_audio, engine.line_heard = [], []
                engine.context = text
                return self._send(200, {'ok': True})
            if path == '/samples':
                if 'save' in b:
                    engine.save_samples = bool(b['save'])
                    if not engine.save_samples:
                        engine.line_audio, engine.line_heard = [], []
                return self._send(200, engine.samples_info())
            if path == '/sample':
                return self._send(200, {'saved': engine.save_sample(str(b.get('text') or '')[:2000])})
            if path == '/device':
                idx = b.get('index')
                engine.device = idx if isinstance(idx, int) else None
                if engine.listening:
                    engine.close_mic()
                    engine.open_mic()
                return self._send(200, {'ok': True})
            if path == '/show':
                if engine.show_window:
                    engine.show_window()
                return self._send(200, {'ok': True})
            self._send(404, {'error': 'not found'})

    return Handler


# ------------------------------------------------------------------ start with Windows
def autostart_command():
    exe = sys.executable if getattr(sys, 'frozen', False) else f'{sys.executable}" "{os.path.abspath(__file__)}'
    return f'"{exe}" --background'


def autostart_enabled():
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY) as k:
            return winreg.QueryValueEx(k, RUN_NAME)[0] == autostart_command()
    except Exception:
        return False


def set_autostart(on):
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, RUN_KEY, 0, winreg.KEY_SET_VALUE) as k:
            if on:
                winreg.SetValueEx(k, RUN_NAME, 0, winreg.REG_SZ, autostart_command())
            else:
                try:
                    winreg.DeleteValue(k, RUN_NAME)
                except FileNotFoundError:
                    pass
        return True
    except Exception as e:
        log('לא הצלחתי לעדכן הפעלה עם Windows:', e)
        return False


def settings_path():
    return os.path.join(app_dir(), 'engine-settings.json')


def first_run_autostart():
    """בהפעלה הראשונה המנוע נרשם לעלות עם המחשב, ברקע. אפשר לבטל בחלון."""
    if os.path.exists(settings_path()):
        return
    set_autostart(True)
    with open(settings_path(), 'w', encoding='utf-8') as f:
        json.dump({'autostartOffered': True}, f)


# ------------------------------------------------------------------ window
def run_window(engine, hidden):
    import tkinter as tk
    from tkinter import ttk
    root = tk.Tk()
    root.title(f'מנוע הדיבור - {APP_NAME}')
    root.geometry('440x250')
    root.resizable(False, False)
    ui = ('Segoe UI', 10)
    tk.Label(root, text=f'מנוע הדיבור של "{APP_NAME}"', font=('Segoe UI', 13, 'bold')).pack(pady=(14, 2))
    status = tk.Label(root, text='', font=('Segoe UI', 11))
    status.pack()
    info = tk.Label(root, text='', font=('Segoe UI', 9), fg='#5f5f5f')
    info.pack()
    level = ttk.Progressbar(root, length=320, maximum=100)
    level.pack(pady=8)
    heard = tk.Label(root, text='', font=ui, wraplength=410, fg='#36618e')
    heard.pack()
    bottom = tk.Frame(root)
    bottom.pack(side='bottom', fill='x', padx=12, pady=10)
    auto = tk.BooleanVar(value=autostart_enabled())
    tk.Checkbutton(bottom, text='להפעיל אוטומטית עם הפעלת המחשב (ברקע, בלי חלון)', variable=auto, font=ui,
                   command=lambda: auto.set(set_autostart(auto.get()) and auto.get())).pack(anchor='e')
    row = tk.Frame(bottom)
    row.pack(fill='x', pady=(6, 0))
    tk.Button(row, text='כיבוי המנוע', font=ui, command=lambda: os._exit(0)).pack(side='left')
    tk.Label(row, text='סגירת החלון משאירה את המנוע פועל ברקע', font=('Segoe UI', 8), fg='#777').pack(side='right')

    def refresh():
        if engine.state == 'ready':
            text, color = ('מחובר ומקשיב' if engine.listening else 'מוכן, ממתין לתוסף'), ('#2e7d32' if engine.listening else '#111')
        else:
            text, color = engine.message, ('#b3261e' if engine.state == 'error' else '#111')
        status.config(text=text, fg=color)
        line = ('מיקרופון: ' + engine.mic_name) if engine.listening and engine.mic_name else ''
        if engine.speed:
            line += f'   זיהוי משפט: {engine.speed:.1f} שניות'
        info.config(text=line)
        level['value'] = min(100, engine.level * 1500) if engine.listening else 0
        finals = [e for e in engine.events[-5:] if e['kind'] == 'final']
        heard.config(text=finals[-1]['text'] if finals and engine.listening else '')
        root.after(200 if engine.listening else 1000, refresh)

    def show():
        root.after(0, lambda: (root.deiconify(), root.lift(), root.focus_force()))

    engine.show_window = show
    root.protocol('WM_DELETE_WINDOW', root.withdraw)
    if hidden:
        root.withdraw()
    refresh()
    root.mainloop()


def main():
    p = argparse.ArgumentParser(description=f'מנוע הדיבור של {APP_NAME}')
    p.add_argument('--background', action='store_true', help='בלי חלון (הפעלה עם המחשב)')
    p.add_argument('--console', action='store_true', help='בלי חלון, יומן במסוף')
    p.add_argument('--fake', action='store_true', help=argparse.SUPPRESS)
    p.add_argument('--wav', default=None, help=argparse.SUPPRESS)
    p.add_argument('--selftest', action='store_true', help=argparse.SUPPRESS)
    args = p.parse_args()

    if sys.stdout is None or sys.stderr is None:     # תוכנה בלי מסוף: היומן בקובץ ליד התוכנה
        try:
            f = open(os.path.join(app_dir(), 'chaim-engine.log'), 'a', encoding='utf-8', buffering=1)
        except OSError:
            f = open(os.devnull, 'w')
        sys.stdout = sys.stdout or f
        sys.stderr = sys.stderr or f

    if args.selftest:   # בדיקת אריזה ב-CI
        for mod in ('numpy', 'onnxruntime', 'sounddevice', 'tkinter'):
            __import__(mod)
            log('selftest import ok:', mod)
        log('selftest ok')
        return 0

    engine = Engine(args)
    try:
        server = ThreadingHTTPServer(('127.0.0.1', PORT), make_handler(engine))
    except OSError:
        # המנוע כבר פועל (למשל ברקע): מבקשים ממנו להציג את החלון
        if not args.background:
            try:
                import urllib.request
                urllib.request.urlopen(urllib.request.Request(f'http://127.0.0.1:{PORT}/show', data=b'{}', method='POST'), timeout=3)
            except Exception:
                log(f'הכתובת 127.0.0.1:{PORT} תפוסה')
        return 0
    server.daemon_threads = True
    for target in (server.serve_forever, engine.worker, engine.segmenter, engine.housekeeping):
        threading.Thread(target=target, daemon=True).start()
    if args.fake or not args.background:
        engine.ensure_model()          # פתיחה ידנית: מכינים את המודל מיד (כולל הורדה בפעם הראשונה)
    log(f'מנוע הדיבור {VERSION} פועל בכתובת http://127.0.0.1:{PORT}')

    if not args.console:
        if not args.background:
            first_run_autostart()
        try:
            run_window(engine, hidden=args.background)
            return 0
        except Exception as e:
            log('אין חלון, ממשיך בלי:', e)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        return 0


if __name__ == '__main__':
    try:
        code = main() or 0
    except BaseException as e:   # בלי מסוף: לא להשאיר חלון שגיאה תקוע, רק לרשום ביומן
        if isinstance(e, SystemExit):
            raise
        import traceback
        log('שגיאה:', traceback.format_exc())
        code = 1
    os._exit(code)
