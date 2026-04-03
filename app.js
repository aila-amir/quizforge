/**
 * QuizForge — app.js
 * ════════════════════════════════════════════════════════
 * Vanilla JS quiz powered by Open Trivia DB (opentdb.com)
 *
 * KEY FIX vs previous version:
 *   - Overlay uses class toggle (.overlay-hidden) NOT the
 *     hidden attribute. The hidden attribute takes precedence
 *     over all CSS and caused the "blurred blank page" bug.
 *   - Screens use only CSS class (.active) — no hidden attr.
 *   - Category loading never blocks the Start button forever.
 *   - Robust error recovery on every async path.
 *
 * Architecture:
 *   api          — raw API calls
 *   tokenManager — localStorage token with 6h TTL
 *   quizState    — runtime state, persisted to localStorage
 *   ui           — DOM helpers, all text via textContent (XSS-safe)
 *   quizCtrl     — orchestration: load, page, scoring
 *   init()       — event binding + bootstrap
 * ════════════════════════════════════════════════════════
 */

'use strict';

/* ── CONSTANTS ── */
const BASE_URL        = 'https://opentdb.com';
const API_URL         = `${BASE_URL}/api.php`;
const TOKEN_URL       = `${BASE_URL}/api_token.php`;
const CATEGORY_URL    = `${BASE_URL}/api_category.php`;
const TOKEN_TTL_MS    = 6 * 60 * 60 * 1000;  // 6 hours
const MIN_API_GAP_MS  = 5000;                 // min gap between API calls
const RATE_WAIT_MS    = 5000;                 // back-off on rate-limit (code 5)
const FETCH_AMOUNT    = 10;                   // questions per API call
const PAGE_SIZE       = 5;                    // questions shown at once
const LETTERS         = ['A','B','C','D'];

const LS_TOKEN  = 'qf_token';
const LS_STATE  = 'qf_state';
const LS_THEME  = 'qf_theme';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ── RATE GATE ── */
let _lastCall = 0;
async function rateGate() {
  const gap = Date.now() - _lastCall;
  if (gap < MIN_API_GAP_MS) await sleep(MIN_API_GAP_MS - gap);
  _lastCall = Date.now();
}

/* ════════════════════════════════════════════════
   API
════════════════════════════════════════════════ */
const api = {

  async getCategories() {
    const res = await fetch(CATEGORY_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    return d.trivia_categories;
  },

  async requestToken() {
    await rateGate();
    const res = await fetch(`${TOKEN_URL}?command=request`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    if (d.response_code !== 0) throw new Error('Token request failed');
    return d.token;
  },

  async resetToken(token) {
    await rateGate();
    const res = await fetch(`${TOKEN_URL}?command=reset&token=${encodeURIComponent(token)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    if (d.response_code !== 0) throw new Error('Token reset failed');
    return token;
  },

  /**
   * Fetch questions. Handles ALL OpenTDB response codes.
   * @param {{category:string, difficulty:string, token:string}} params
   * @param {number} retries
   */
  async fetchQuestions(params, retries = 3) {
    await rateGate();

    const url = new URL(API_URL);
    url.searchParams.set('amount', String(FETCH_AMOUNT));
    url.searchParams.set('encode', 'url3986');
    url.searchParams.set('token',  params.token);
    if (params.category)   url.searchParams.set('category',   params.category);
    if (params.difficulty) url.searchParams.set('difficulty',  params.difficulty);

    let res;
    try {
      res = await fetch(url.toString());
    } catch (e) {
      throw Object.assign(new Error('Network error — check your connection.'), { code: 'NETWORK' });
    }
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: 'HTTP' });

    const data = await res.json();
    const rc   = data.response_code;

    if (rc === 0) return data.results.map(decodeQuestion);   // ✓ success

    if (rc === 1) throw Object.assign(
      new Error('No questions found for this category/difficulty. Try different settings.'),
      { code: 'NO_RESULTS' });

    if (rc === 2) throw Object.assign(
      new Error('Invalid request parameters. Please change your settings.'),
      { code: 'INVALID_PARAM' });

    if (rc === 3) {
      // Token not found — get a new one and retry
      const fresh = await api.requestToken();
      tokenManager.save(fresh);
      if (retries <= 0) throw new Error('Could not recover session token.');
      return api.fetchQuestions({ ...params, token: fresh }, retries - 1);
    }

    if (rc === 4) {
      // Token empty — try reset, then fresh token
      try {
        const same = await api.resetToken(params.token);
        tokenManager.save(same);
        if (retries <= 0) throw new Error('no retries');
        return api.fetchQuestions({ ...params, token: same }, retries - 1);
      } catch {
        const fresh = await api.requestToken();
        tokenManager.save(fresh);
        throw Object.assign(
          new Error('All questions in this category have been shown. Continuing may repeat questions.'),
          { code: 'TOKEN_EMPTY', newToken: fresh });
      }
    }

    if (rc === 5) {
      if (retries <= 0) throw Object.assign(
        new Error('Rate limit reached. Please wait and try again.'), { code: 'RATE_LIMIT' });
      await ui.countdownOverlay(RATE_WAIT_MS, 'Too many requests — retrying in');
      return api.fetchQuestions(params, retries - 1);
    }

    throw new Error(`Unknown API response code: ${rc}`);
  }
};

/* ════════════════════════════════════════════════
   DECODE  (url3986 → plain text, XSS-safe)
════════════════════════════════════════════════ */
function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function decodeQuestion(q) {
  return {
    category:          safeDecode(q.category),
    type:              safeDecode(q.type),
    difficulty:        safeDecode(q.difficulty),
    question:          safeDecode(q.question),
    correct_answer:    safeDecode(q.correct_answer),
    incorrect_answers: q.incorrect_answers.map(safeDecode),
  };
}

/* ════════════════════════════════════════════════
   TOKEN MANAGER
════════════════════════════════════════════════ */
const tokenManager = {
  save(token) {
    try { localStorage.setItem(LS_TOKEN, JSON.stringify({ token, ts: Date.now() })); } catch {}
  },
  load() {
    try {
      const raw = localStorage.getItem(LS_TOKEN);
      if (!raw) return null;
      const { token, ts } = JSON.parse(raw);
      if (Date.now() - ts > TOKEN_TTL_MS) { this.clear(); return null; }
      return token;
    } catch { return null; }
  },
  clear() { try { localStorage.removeItem(LS_TOKEN); } catch {} },
  async ensure() {
    const stored = this.load();
    if (stored) return stored;
    const fresh = await api.requestToken();
    this.save(fresh);
    return fresh;
  }
};

/* ════════════════════════════════════════════════
   QUIZ STATE
════════════════════════════════════════════════ */
const quizState = {
  category: '', difficulty: '',
  questions: [],   // decoded questions in current batch
  queueIdx:  0,    // next index to render from questions[]
  totalAnswered: 0,
  correct: 0,
  wrong:   0,
  pageAnswered: 0,  // answered on current visible page

  save() {
    try {
      localStorage.setItem(LS_STATE, JSON.stringify({
        category: this.category, difficulty: this.difficulty,
        questions: this.questions, queueIdx: this.queueIdx,
        totalAnswered: this.totalAnswered,
        correct: this.correct, wrong: this.wrong,
        pageAnswered: this.pageAnswered,
      }));
    } catch {}
  },

  load() {
    try {
      const raw = localStorage.getItem(LS_STATE);
      if (!raw) return false;
      Object.assign(this, JSON.parse(raw));
      return this.questions.length > 0;
    } catch { return false; }
  },

  reset() {
    this.category = ''; this.difficulty = '';
    this.questions = []; this.queueIdx = 0;
    this.totalAnswered = 0; this.correct = 0; this.wrong = 0;
    this.pageAnswered = 0;
    try { localStorage.removeItem(LS_STATE); } catch {}
  }
};

/* ════════════════════════════════════════════════
   UI  — all user-facing text via textContent (XSS-safe)
════════════════════════════════════════════════ */
const ui = {
  $: id => document.getElementById(id),

  /* ── Screen switching ──
     Uses CSS class only. No hidden attribute (that was the bug). */
  showScreen(name) {
    ['setup','quiz','results'].forEach(n => {
      const el = this.$(`${n}Screen`);
      if (el) el.classList.toggle('active', n === name);
    });
  },

  /* ── Overlay ──
     Toggled by .overlay-hidden class — NOT the hidden attribute. */
  showOverlay(icon, msg, actions = []) {
    const el = this.$('overlay');
    this.$('overlayIcon').textContent = icon;
    this.$('overlayMsg').textContent  = msg;

    const actEl = this.$('overlayActions');
    actEl.innerHTML = '';   // safe: we fill it ourselves
    actions.forEach(({ label, cls, cb }) => {
      const btn = document.createElement('button');
      btn.className   = `btn ${cls}`;
      btn.textContent = label;
      btn.addEventListener('click', () => { this.hideOverlay(); cb(); });
      actEl.appendChild(btn);
    });

    el.classList.remove('overlay-hidden');
  },

  showLoading(msg = 'Loading') {
    const el = this.$('overlay');
    this.$('overlayIcon').textContent = '⟳';
    this.$('overlayIcon').className   = 'overlay-icon spin';

    const p = this.$('overlayMsg');
    p.textContent = msg + '…';
    this.$('overlayActions').innerHTML = '';

    el.classList.remove('overlay-hidden');
  },

  hideOverlay() {
    this.$('overlay').classList.add('overlay-hidden');
    // Reset icon class
    this.$('overlayIcon').className = 'overlay-icon';
  },

  /* Rate-limit countdown */
  async countdownOverlay(ms, prefix) {
    const secs = Math.ceil(ms / 1000);
    for (let i = secs; i > 0; i--) {
      this.showOverlay('⏳', `${prefix} ${i}s…`);
      await sleep(1000);
    }
  },

  /* ── Category select ── */
  populateCategories(cats) {
    const sel = this.$('categorySelect');
    sel.innerHTML = '';           // safe: we build it ourselves
    const any = document.createElement('option');
    any.value = ''; any.textContent = 'Any Category';
    sel.appendChild(any);
    cats.forEach(({ id, name }) => {
      const o = document.createElement('option');
      o.value = String(id);
      o.textContent = name;      // textContent — safe
      sel.appendChild(o);
    });
    this.$('startBtn').disabled = false;
    this.$('setupStatus').textContent = `${cats.length} categories loaded.`;
    setTimeout(() => {
      const s = this.$('setupStatus');
      if (s) s.textContent = '';
    }, 2500);
  },

  setCategoryFallback() {
    const sel = this.$('categorySelect');
    sel.innerHTML = '';
    const o = document.createElement('option');
    o.value = ''; o.textContent = 'Any Category (failed to load list)';
    sel.appendChild(o);
    this.$('startBtn').disabled = false;
    this.$('setupStatus').textContent = 'Could not load categories — you can still play.';
  },

  /* ── Score panel ── */
  updateScorePanel() {
    const s = quizState;
    this.bumpNum(this.$('scoreTotal'),   s.totalAnswered);
    this.bumpNum(this.$('scoreCorrect'), s.correct);
    this.bumpNum(this.$('scoreWrong'),   s.wrong);

    // Progress counter with <small>
    const prog = this.$('scoreProgress');
    prog.textContent = '';
    prog.appendChild(document.createTextNode(String(s.pageAnswered)));
    const sm = document.createElement('small');
    sm.textContent = `/${PAGE_SIZE}`;
    prog.appendChild(sm);

    // Bar
    const pct = s.totalAnswered > 0 ? Math.round((s.correct / s.totalAnswered) * 100) : 0;
    this.$('scoreBarFill').style.width = `${pct}%`;

    // Next button
    const nextBtn  = this.$('nextBtn');
    const nextHint = this.$('nextHint');
    nextBtn.disabled = s.pageAnswered < PAGE_SIZE;
    nextHint.textContent = nextBtn.disabled
      ? `Answer all ${PAGE_SIZE} questions to continue`
      : 'Ready for the next set!';
  },

  bumpNum(el, val) {
    const cur = parseInt(el.dataset.val || '0', 10);
    el.dataset.val = String(val);
    if (val !== cur) {
      el.textContent = val;
      el.classList.remove('bump');
      void el.offsetWidth;
      el.classList.add('bump');
    }
  },

  /* ── Batch info ── */
  setBatchInfo(text) {
    this.$('batchInfo').textContent = text;
  },

  /* ── Render question page ── */
  renderQuestions(questions, pageStart) {
    const container = this.$('questionsContainer');
    container.innerHTML = '';   // safe: cleared before trusted content added

    questions.forEach((q, i) => {
      container.appendChild(this.buildCard(q, pageStart + i, i));
    });

    quizState.pageAnswered = 0;
    this.updateScorePanel();
  },

  /* Build one question card — all text via textContent */
  buildCard(q, displayNum, pageIdx) {
    const answers = shuffle([...q.incorrect_answers, q.correct_answer]);

    const card = document.createElement('article');
    card.className    = 'question-card';
    card.dataset.page = String(pageIdx);

    /* Meta */
    const meta    = document.createElement('div');
    meta.className = 'question-meta';

    const numEl = document.createElement('span');
    numEl.className = 'question-num';
    numEl.textContent = `Q${displayNum}`;

    const diffTag = document.createElement('span');
    diffTag.className = `q-tag ${q.difficulty}`;
    diffTag.textContent = q.difficulty.charAt(0).toUpperCase() + q.difficulty.slice(1);

    const typeTag = document.createElement('span');
    typeTag.className = `q-tag ${q.type === 'boolean' ? 'boolean' : 'multiple'}`;
    typeTag.textContent = q.type === 'boolean' ? 'True / False' : 'Multiple Choice';

    meta.appendChild(numEl);
    meta.appendChild(diffTag);
    meta.appendChild(typeTag);

    /* Question text */
    const qp = document.createElement('p');
    qp.className = 'question-text';
    qp.textContent = q.question;    // XSS-safe

    /* Answers */
    const list = document.createElement('ul');
    list.className = 'answers-list';
    list.setAttribute('role', 'list');

    answers.forEach((ans, i) => {
      const li  = document.createElement('li');
      li.className = 'answer-item';

      const btn = document.createElement('button');
      btn.type      = 'button';
      btn.className = 'answer-btn';
      btn.setAttribute('aria-label', `${LETTERS[i]}: ${ans}`);

      const indicator = document.createElement('span');
      indicator.className   = 'answer-indicator';
      indicator.textContent = LETTERS[i];
      indicator.setAttribute('aria-hidden', 'true');

      const txt = document.createElement('span');
      txt.className   = 'answer-text';
      txt.textContent = ans;    // XSS-safe

      btn.appendChild(indicator);
      btn.appendChild(txt);
      btn.addEventListener('click', () =>
        quizCtrl.onAnswer(card, btn, ans, q.correct_answer, list));

      li.appendChild(btn);
      list.appendChild(li);
    });

    card.appendChild(meta);
    card.appendChild(qp);
    card.appendChild(list);
    return card;
  },

  /* ── Results ── */
  showResults(total, correct) {
    const pct   = total > 0 ? Math.round((correct / total) * 100) : 0;
    const wrong = total - correct;

    this.$('finalTotal').textContent   = String(total);
    this.$('finalCorrect').textContent = String(correct);
    this.$('finalPercent').textContent = `${pct}%`;

    const trophy = this.$('resultsTrophy');
    const msg    = this.$('resultsMsg');

    if (pct >= 90)      { trophy.textContent = '🏆'; msg.textContent = 'Outstanding! You\'re a trivia master!'; }
    else if (pct >= 70) { trophy.textContent = '🥇'; msg.textContent = 'Great job! You really know your stuff.'; }
    else if (pct >= 50) { trophy.textContent = '🥈'; msg.textContent = 'Not bad! A bit more practice and you\'ll ace it.'; }
    else                { trophy.textContent = '📚'; msg.textContent = 'Every quiz makes you smarter — keep going!'; }

    this.showScreen('results');
  }
};

/* ════════════════════════════════════════════════
   QUIZ CONTROLLER
════════════════════════════════════════════════ */
const quizCtrl = {

  async start(category, difficulty) {
    quizState.reset();
    quizState.category   = category;
    quizState.difficulty = difficulty;
    ui.showLoading('Getting your session ready');
    try {
      const token = await tokenManager.ensure();
      await this.loadBatch(token);
    } catch (err) {
      this.handleError(err);
    }
  },

  async loadBatch(token) {
    ui.showLoading('Fetching questions');
    const tok = token || tokenManager.load() || await tokenManager.ensure();
    try {
      const questions = await api.fetchQuestions({
        category:   quizState.category,
        difficulty: quizState.difficulty,
        token:      tok,
      });
      quizState.questions = questions;
      quizState.queueIdx  = 0;
      quizState.save();
      ui.hideOverlay();
      ui.showScreen('quiz');
      this.renderPage();
    } catch (err) {
      this.handleError(err);
    }
  },

  renderPage() {
    const start = quizState.queueIdx;
    const end   = Math.min(start + PAGE_SIZE, quizState.questions.length);
    const page  = quizState.questions.slice(start, end);
    const seen  = quizState.totalAnswered;

    ui.setBatchInfo(`Questions ${seen + 1}–${seen + page.length} · Batch ${Math.ceil((seen + 1) / FETCH_AMOUNT)}`);
    ui.renderQuestions(page, seen + 1);
    ui.showScreen('quiz');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  },

  onAnswer(card, selectedBtn, selected, correct, list) {
    if (card.dataset.answered === '1') return;
    card.dataset.answered = '1';
    card.classList.add('answered');

    const isCorrect = selected === correct;

    // Disable all options in this card
    list.querySelectorAll('.answer-btn').forEach(btn => {
      btn.disabled = true;
      const t = btn.querySelector('.answer-text').textContent;
      if (t === correct && !isCorrect) {
        btn.classList.add('reveal-correct');
        btn.querySelector('.answer-indicator').textContent = '✓';
      }
    });

    if (isCorrect) {
      selectedBtn.classList.add('correct-choice');
      selectedBtn.querySelector('.answer-indicator').textContent = '✓';
      quizState.correct++;
    } else {
      selectedBtn.classList.add('wrong-choice');
      selectedBtn.querySelector('.answer-indicator').textContent = '✗';
      quizState.wrong++;
    }

    quizState.totalAnswered++;
    quizState.pageAnswered++;
    quizState.save();
    ui.updateScorePanel();
  },

  async onNext() {
    quizState.queueIdx += PAGE_SIZE;
    if (quizState.queueIdx < quizState.questions.length) {
      quizState.save();
      this.renderPage();
    } else {
      await this.loadBatch();
    }
  },

  handleError(err) {
    console.error('[QuizForge]', err.code || '', err.message);
    const code = err.code || 'UNKNOWN';

    if (code === 'NO_RESULTS') {
      ui.showOverlay('🔍', err.message, [
        { label: 'Change Settings', cls: 'btn-primary', cb: () => ui.showScreen('setup') }
      ]); return;
    }
    if (code === 'TOKEN_EMPTY') {
      const tok = err.newToken;
      ui.showOverlay('🔄', err.message, [
        { label: 'Continue (may repeat)', cls: 'btn-primary', cb: async () => {
            if (tok) { tokenManager.save(tok); await quizCtrl.loadBatch(tok); }
          }},
        { label: 'Change Category', cls: 'btn-ghost',  cb: () => ui.showScreen('setup') },
        { label: 'See Results',     cls: 'btn-ghost',  cb: () => ui.showResults(quizState.totalAnswered, quizState.correct) },
      ]); return;
    }
    if (code === 'RATE_LIMIT') {
      ui.showOverlay('⏳', err.message, [
        { label: 'Try Again',     cls: 'btn-warning', cb: () => quizCtrl.loadBatch() },
        { label: 'Back to Setup', cls: 'btn-ghost',   cb: () => ui.showScreen('setup') },
      ]); return;
    }
    if (code === 'NETWORK' || code === 'HTTP') {
      ui.showOverlay('📡', err.message, [
        { label: 'Retry',         cls: 'btn-primary', cb: () => quizCtrl.loadBatch() },
        { label: 'Back to Setup', cls: 'btn-ghost',   cb: () => ui.showScreen('setup') },
      ]); return;
    }
    if (code === 'INVALID_PARAM') {
      ui.showOverlay('⚙️', err.message, [
        { label: 'Change Settings', cls: 'btn-primary', cb: () => ui.showScreen('setup') }
      ]); return;
    }
    ui.showOverlay('⚠️', err.message || 'Something went wrong.', [
      { label: 'Retry',         cls: 'btn-primary', cb: () => quizCtrl.loadBatch() },
      { label: 'Back to Setup', cls: 'btn-ghost',   cb: () => ui.showScreen('setup') },
    ]);
  },

  restoreSession() {
    if (!quizState.load()) return false;
    ui.showScreen('quiz');
    this.renderPage();
    ui.updateScorePanel();
    return true;
  },

  resetAll() {
    tokenManager.clear();
    quizState.reset();
    ui.showScreen('setup');
    ui.updateScorePanel();
  }
};

/* ════════════════════════════════════════════════
   FISHER-YATES SHUFFLE
════════════════════════════════════════════════ */
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ════════════════════════════════════════════════
   INIT — runs on DOMContentLoaded
════════════════════════════════════════════════ */
function init() {

  /* Restore saved theme */
  try {
    const t = localStorage.getItem(LS_THEME);
    if (t) document.body.dataset.theme = t;
  } catch {}

  /* Theme toggle */
  document.getElementById('themeToggle').addEventListener('click', () => {
    const next = document.body.dataset.theme === 'light' ? 'dark' : 'light';
    document.body.dataset.theme = next;
    try { localStorage.setItem(LS_THEME, next); } catch {}
  });

  /* Difficulty badges ↔ select sync */
  const badges  = document.querySelectorAll('.diff-badge');
  const diffSel = document.getElementById('difficultySelect');

  badges.forEach(b => {
    b.addEventListener('click', () => {
      badges.forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      diffSel.value = b.dataset.diff;
    });
  });
  diffSel.addEventListener('change', () => {
    badges.forEach(b => b.classList.toggle('active', b.dataset.diff === diffSel.value));
  });

  /* Setup form */
  document.getElementById('setupForm').addEventListener('submit', async e => {
    e.preventDefault();
    await quizCtrl.start(
      document.getElementById('categorySelect').value,
      document.getElementById('difficultySelect').value
    );
  });

  /* Next button */
  document.getElementById('nextBtn').addEventListener('click', async () => {
    await quizCtrl.onNext();
  });

  /* Reset button */
  document.getElementById('resetBtn').addEventListener('click', () => {
    ui.showOverlay('⟳', 'Reset all progress and start fresh?', [
      { label: 'Yes, Reset', cls: 'btn-danger', cb: () => quizCtrl.resetAll() },
      { label: 'Cancel',     cls: 'btn-ghost',  cb: () => {} },
    ]);
  });

  /* Results buttons */
  document.getElementById('playAgainBtn').addEventListener('click', async () => {
    await quizCtrl.start(quizState.category, quizState.difficulty);
  });
  document.getElementById('changeCategoryBtn').addEventListener('click', () => {
    quizState.reset();
    ui.showScreen('setup');
  });

  /* Load categories (non-blocking — Start btn enabled regardless) */
  loadCategories();

  /* Try to restore previous session */
  if (!quizCtrl.restoreSession()) {
    ui.showScreen('setup');   // always shows setup if no session
  }
}

async function loadCategories() {
  try {
    const cats = await api.getCategories();
    ui.populateCategories(cats);
  } catch (err) {
    console.warn('[QuizForge] Category load failed:', err.message);
    ui.setCategoryFallback();
  }
}

/* Bootstrap */
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();   // already parsed (e.g. script at bottom with defer)
}