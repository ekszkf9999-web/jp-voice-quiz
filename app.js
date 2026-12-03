/* 개초보 일본어 음성 퀴즈 — 앱 로직
 * 데이터(window.JP_LESSONS / JP_ITEMS / JP_ROLEPLAY)는 data.js 에서 옵니다.
 * 저장은 이 기기 브라우저의 localStorage 에만 합니다(서버 전송 없음).
 * 기존 데이터에 일차를 추가하면 필터·퀴즈·복습장에 자동으로 늘어납니다.
 */
(function () {
  'use strict';

  var STORE_KEY = 'jpVoiceQuiz.v1';
  var DEFAULT_SETTINGS = { rate: 1, auto: true, hint: false };

  var lessons = window.JP_LESSONS || [];
  var items = window.JP_ITEMS || [];
  var roleplays = window.JP_ROLEPLAY || [];

  var itemById = {};
  items.forEach(function (it) { itemById[it.id] = it; });

  /* 롤플레이 웹툰 컷 — 단일 HTML 빌드에서는 build_single.py 가 JP_SCENES 에
   * base64 데이터 URI 를 넣어 주므로, 있으면 그쪽을 쓰고 없으면 파일 경로 그대로 씁니다. */
  var sceneCache = {};
  function sceneSrc(path) {
    if (!path) return '';
    var map = window.JP_SCENES;
    return (map && map[path]) || path;
  }
  function preloadScene(path) {
    if (!path) return;
    var src = sceneSrc(path);
    if (sceneCache[src]) return;
    sceneCache[src] = new Image();
    sceneCache[src].src = src;
  }

  var lessonByDay = {};
  var situById = {};
  lessons.forEach(function (l) {
    lessonByDay[l.day] = l;
    (l.situations || []).forEach(function (s) {
      situById[s.id] = { id: s.id, emoji: s.emoji, name: s.name, desc: s.desc, day: l.day, dayLabel: l.label };
    });
  });

  var store = loadStore();
  var state = {
    mode: 'quiz',
    filter: '6',
    quiz: [],
    qIndex: 0,
    options: [],
    answered: false,
    picked: -1,
    finished: false,
    rpList: [],
    rpIndex: 0,
    revealed: false,
    rpFinished: false,
    autoPlayedFor: '',
    stt: { rp: null, review: {} }
  };

  var viewEl, toastEl, sheetEl, interimEl, toastTimer = null;

  /* ── 저장 ───────────────────────────── */
  function loadStore() {
    var base = { v: 1, wrong: {}, stats: { answered: 0, correct: 0 }, days: [], settings: Object.assign({}, DEFAULT_SETTINGS) };
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return base;
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return base;
      var out = {
        v: 1,
        wrong: {},
        stats: {
          answered: Math.max(0, Number(parsed.stats && parsed.stats.answered) || 0),
          correct: Math.max(0, Number(parsed.stats && parsed.stats.correct) || 0)
        },
        days: Array.isArray(parsed.days) ? parsed.days.filter(function (d) { return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d); }) : [],
        settings: Object.assign({}, DEFAULT_SETTINGS, parsed.settings || {})
      };
      if (out.settings.rate !== 0.75 && out.settings.rate !== 1) out.settings.rate = 1;
      out.settings.auto = out.settings.auto !== false;
      out.settings.hint = out.settings.hint === true;
      if (parsed.wrong && typeof parsed.wrong === 'object') {
        Object.keys(parsed.wrong).forEach(function (id) {
          if (!itemById[id]) return; // 사라진 문장은 오답노트에서도 제외
          var w = parsed.wrong[id] || {};
          out.wrong[id] = { n: Math.max(1, Number(w.n) || 1), t: Number(w.t) || Date.now() };
        });
      }
      return out;
    } catch (e) {
      return base;
    }
  }

  function saveStore() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(store));
      return true;
    } catch (e) {
      toast('저장 공간을 쓸 수 없어 기록이 남지 않아요.');
      return false;
    }
  }

  /* ── 작은 도구들 ─────────────────────── */
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function dayKey(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function todayKey() { return dayKey(new Date()); }
  function markStudied() {
    var t = todayKey();
    if (store.days.indexOf(t) === -1) { store.days.push(t); }
  }
  function shuffle(arr) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  /* ── 후리가나 표시 ───────────────────────
   * 데이터에는 표시용으로만 `{한자:よみ}` 표기를 넣어 두고(jaRuby·tipRuby·situationRuby),
   * 화면에 그릴 때 <ruby>한자<rt>よみ</rt></ruby> 로 바꿉니다.
   * TTS(it.ja)·음성인식 비교(judgeSpeech)는 원문(ja)만 쓰므로 후리가나가 섞이지 않습니다.
   */
  var RUBY_RE = /\{([^{}:]+):([^{}:]+)\}/g;
  function rubyHtml(s) {
    var t = String(s == null ? '' : s);
    var out = '', pos = 0, m;
    RUBY_RE.lastIndex = 0;
    while ((m = RUBY_RE.exec(t))) {
      if (m.index > pos) out += esc(t.slice(pos, m.index));
      out += '<ruby>' + esc(m[1]) + '<rt>' + esc(m[2]) + '</rt></ruby>';
      pos = m.index + m[0].length;
    }
    return out + esc(t.slice(pos));
  }
  function jaHtml(it) { return it && it.jaRuby ? rubyHtml(it.jaRuby) : esc(it ? it.ja : ''); }
  function tipHtml(it) { return it && it.tipRuby ? rubyHtml(it.tipRuby) : esc(it ? it.tip : ''); }
  function situationHtml(r) { return r && r.situationRuby ? rubyHtml(r.situationRuby) : esc(r ? r.situation : ''); }

  function wrongIds() { return Object.keys(store.wrong); }
  function isWrong(id) { return !!store.wrong[id]; }

  function itemsForFilter(filter) {
    if (filter === 'wrong') {
      return items.filter(function (it) { return isWrong(it.id); });
    }
    if (/^\d+$/.test(filter)) {
      var d = Number(filter);
      return items.filter(function (it) { return it.day === d; });
    }
    return items.slice();
  }

  /* ── 음성(TTS) ───────────────────────── */
  var speech = {
    synth: null,
    voice: null,
    ok: false,
    ready: false,
    init: function () {
      try { this.synth = window.speechSynthesis || null; } catch (e) { this.synth = null; }
      this.refresh();
      var self = this;
      if (this.synth) {
        try {
          if (typeof this.synth.addEventListener === 'function') {
            this.synth.addEventListener('voiceschanged', function () { self.refresh(); });
          } else {
            this.synth.onvoiceschanged = function () { self.refresh(); };
          }
        } catch (e) { /* 무시 */ }
      }
      this.ready = true;
    },
    refresh: function () {
      var voices = [];
      try { voices = this.synth && this.synth.getVoices ? (this.synth.getVoices() || []) : []; } catch (e) { voices = []; }
      var ja = null;
      for (var i = 0; i < voices.length; i++) {
        var v = voices[i] || {};
        if (/^ja/i.test(String(v.lang || ''))) { ja = v; break; }
      }
      this.voice = ja;
      var ok = !!ja;
      var changed = ok !== this.ok;
      this.ok = ok;
      renderTtsNote();
      if (changed && this.ready) { state.autoPlayedFor = ''; renderView(); }
    },
    say: function (text, done) {
      if (!text) return false;
      if (!this.ok || !this.synth) {
        toast('이 기기에서는 일본어 음성을 찾지 못했어요.');
        return false;
      }
      try {
        this.synth.cancel();
        var Utter = window.SpeechSynthesisUtterance || window.webkitSpeechSynthesisUtterance;
        if (!Utter) return false;
        var u = new Utter(text);
        u.lang = 'ja-JP';
        // 일부 브라우저는 목록에 없는 voice 객체를 넣으면 오류를 냅니다 → 소리만 기본 음성으로 대체
        if (this.voice) { try { u.voice = this.voice; } catch (e2) { /* 기본 음성 사용 */ } }
        u.rate = Number(store.settings.rate) || 1;
        u.pitch = 1;
        u.onstart = function () { setPlaying(true); };
        u.onend = function () { setPlaying(false); if (done) { var d = done; done = null; d(); } };
        u.onerror = function () { setPlaying(false); if (done) { var d2 = done; done = null; d2(); } };
        this.synth.speak(u);
        return true;
      } catch (e) {
        setPlaying(false);
        return false;
      }
    },
    // 여러 문장을 차례로 들려줍니다(모범 대사 → 점원 응답).
    sayQueue: function (texts) {
      var list = (texts || []).filter(Boolean);
      if (!list.length) return false;
      if (!this.ok || !this.synth) return false;
      var self = this;
      var i = 0;
      function step() {
        if (i >= list.length) return;
        var text = list[i++];
        var moved = false;
        // onend 가 오지 않는 기기를 위해 안전장치
        var guard = setTimeout(function () { if (moved) return; moved = true; step(); }, 900 + text.length * 220);
        var ok = self.say(text, function () {
          if (moved) return;
          moved = true;
          clearTimeout(guard);
          step();
        });
        if (!ok) { clearTimeout(guard); }
      }
      step();
      return true;
    }
  };

  function setPlaying(on) {
    var btns = document.querySelectorAll('.playbtn');
    for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('playing', !!on);
  }

  function speakItem(id) {
    var it = itemById[id];
    if (!it) return;
    speech.say(it.ja);
  }

  function renderTtsNote() {
    var note = document.getElementById('tts-note');
    if (!note) return;
    note.hidden = speech.ok;
  }

  /* ── 발음 판정 도구 ───────────────────────
   * 인식된 글자와 학습 데이터의 문장을 같은 모양으로 만들어 비교합니다.
   * 문장부호·공백·장음(ー)·가타카나/히라가나·전각 숫자 차이는 무시합니다.
   */
  function normalizeJa(s) {
    var t = String(s == null ? '' : s).trim();
    t = t.replace(/[\s\u3000]+/g, '');
    t = t.replace(/[。、．，,．.!！?？〜~ー「」『』（）()【】\[\]・…‥:：;；'"’”／\/]/g, '');
    t = t.replace(/[０-９Ａ-Ｚａ-ｚ]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    });
    // 가타카나 → 히라가나 (ビール / びいる 를 같은 소리로 봅니다)
    t = t.replace(/[\u30A1-\u30F6]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0x60);
    });
    return t.toLowerCase();
  }

  function editDistance(a, b) {
    var al = a.length, bl = b.length;
    if (!al) return bl;
    if (!bl) return al;
    var prev = [], cur = [], i, j;
    for (j = 0; j <= bl; j++) prev[j] = j;
    for (i = 1; i <= al; i++) {
      cur[0] = i;
      for (j = 1; j <= bl; j++) {
        var cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      }
      var tmp = prev; prev = cur; cur = tmp;
    }
    return prev[bl];
  }

  function similarRate(a, b) {
    if (!a.length || !b.length) return 0;
    return 1 - editDistance(a, b) / Math.max(a.length, b.length);
  }

  // 인식 후보 전체 × 허용 표기 전체를 견줘 가장 잘 맞는 하나를 고릅니다.
  function judgeSpeech(heardList, item, extra) {
    var rawTargets = [];
    if (item) {
      if (item.ja) rawTargets.push(item.ja);
      (item.accept || []).forEach(function (t) { rawTargets.push(t); });
    }
    (extra || []).forEach(function (t) { rawTargets.push(t); });
    var targets = [], seen = {};
    rawTargets.forEach(function (t) {
      var n = normalizeJa(t);
      if (!n || seen[n]) return;
      seen[n] = true;
      targets.push({ raw: String(t), n: n });
    });
    var heard = [];
    (heardList || []).forEach(function (t) {
      var s = String(t == null ? '' : t).trim();
      if (s && heard.indexOf(s) === -1) heard.push(s);
    });
    var best = null;
    heard.forEach(function (h) {
      var hn = normalizeJa(h);
      if (!hn) return;
      targets.forEach(function (t) {
        var exact = hn === t.n;
        var sim = exact ? 1 : similarRate(hn, t.n);
        // 핵심 어절이 통째로 들어 있으면(예: これください + お願いします) 거의 맞은 것으로 봅니다.
        if (!exact && Math.min(hn.length, t.n.length) >= 4 &&
            (hn.indexOf(t.n) !== -1 || t.n.indexOf(hn) !== -1)) {
          sim = Math.max(sim, 0.86);
        }
        if (!best || sim > best.sim) best = { sim: sim, heard: h, exact: exact, variant: t.raw };
      });
    });
    if (!best) return { grade: 'bad', sim: 0, heard: '', alts: heard, variant: '' };
    return {
      grade: best.exact ? 'perfect' : (best.sim >= 0.7 ? 'near' : 'bad'),
      sim: best.sim,
      heard: best.heard,
      alts: heard,
      variant: best.variant
    };
  }

  /* ── 음성 인식(STT) ───────────────────── */
  var stt = {
    Rec: window.SpeechRecognition || window.webkitSpeechRecognition || null,
    ok: false,
    problem: '',
    rec: null,
    listening: false,
    target: null,
    alts: [],
    timer: null,
    settled: true,
    pendingMsg: '',
    init: function () {
      var fileMode = /^file:$/.test(location.protocol);
      this.ok = !!this.Rec && !fileMode && !!window.isSecureContext;
      this.problem = !this.Rec ? 'unsupported'
        : fileMode ? 'file'
        : !window.isSecureContext ? 'insecure'
        : '';
      renderSttNote();
    },
    start: function (target) {
      if (!this.ok) { toast(sttProblemToast(this.problem)); return; }
      if (this.listening) this.finish(true);
      if (speech.synth) { try { speech.synth.cancel(); } catch (e) { } }
      var self = this;
      var rec = null;
      try { rec = new this.Rec(); } catch (e) { rec = null; }
      if (!rec) { toast('음성 인식을 시작하지 못했어요. 크롬에서 다시 시도해 주세요.'); return; }
      rec.lang = 'ja-JP';
      rec.interimResults = true;
      rec.maxAlternatives = 5;
      rec.continuous = false;
      this.rec = rec;
      this.target = target;
      this.listening = true;
      this.alts = [];
      this.settled = false;
      this.pendingMsg = '';
      rec.onresult = function (e) { self.onResult(e); };
      rec.onerror = function (e) { self.onError(e); };
      rec.onend = function () { self.finish(false); };
      try { rec.onspeechend = function () { try { rec.stop(); } catch (e) { } }; } catch (e) { }
      document.body.classList.add('is-listening');
      openSheet();
      try {
        rec.start();
      } catch (e) {
        this.settled = true;
        this.listening = false;
        this.rec = null;
        document.body.classList.remove('is-listening');
        closeSheet();
        toast('마이크를 켜지 못했어요. 잠시 뒤 다시 시도해 주세요.');
        return;
      }
      this.timer = setTimeout(function () { self.finish(false); }, 12000);
    },
    onResult: function (e) {
      var interim = '', finals = [];
      try {
        for (var i = e.resultIndex || 0; i < e.results.length; i++) {
          var r = e.results[i];
          if (!r) continue;
          if (r.isFinal) {
            for (var j = 0; j < r.length; j++) {
              var tr = r[j] && r[j].transcript;
              if (tr) finals.push(tr);
            }
          } else if (r[0] && r[0].transcript) {
            interim += r[0].transcript;
          }
        }
      } catch (err) { /* 무시 */ }
      if (finals.length) { this.alts = finals; this.finish(false); return; }
      if (interim) setSheetText(interim);
    },
    onError: function (e) {
      var code = (e && e.error) || '';
      var msgs = {
        'no-speech': '아무 소리도 못 들었어요. 다시 한 번 말해 주세요.',
        aborted: '',
        'not-allowed': '마이크 권한이 꺼져 있어요. 주소창 옆 자물쇠(⋮) → 마이크 → 허용으로 바꿔 주세요.',
        'service-not-allowed': '이 브라우저에서는 마이크를 쓸 수 없어요. 크롬에서 열어 주세요.',
        network: '인터넷 연결을 확인해 주세요. 음성 인식은 구글 서버를 거쳐요.',
        'audio-capture': '마이크를 찾지 못했어요. 다른 앱이 마이크를 쓰고 있는지 확인해 주세요.',
        'language-not-supported': '이 기기에서 일본어 음성 인식을 지원하지 않아요.'
      };
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        this.problem = 'denied';
        renderSttNote();
      }
      this.pendingMsg = msgs[code] !== undefined ? msgs[code] : '음성 인식에 문제가 생겼어요. 다시 시도해 주세요.';
      this.finish(code === 'aborted');
    },
    finish: function (quiet) {
      if (this.settled) return;
      this.settled = true;
      this.listening = false;
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      var rec = this.rec;
      this.rec = null;
      if (rec) {
        try { rec.onresult = null; rec.onerror = null; rec.onend = null; rec.onspeechend = null; } catch (e) { }
        try { rec.abort(); } catch (e) { }
      }
      document.body.classList.remove('is-listening');
      closeSheet();
      var target = this.target;
      var alts = this.alts.slice();
      this.target = null;
      var msg = '';
      if (this.pendingMsg) { msg = this.pendingMsg; this.pendingMsg = ''; toast(msg); }
      if (!alts.length) {
        if (!quiet && !msg) toast('잘 안 들렸어요. 마이크에 조금 더 가까이서 다시 말해 보세요.');
        render();
        return;
      }
      applySpeechResult(target, alts);
    }
  };

  function sttProblemToast(problem) {
    if (problem === 'file') return '파일로 연 화면에서는 마이크를 쓸 수 없어요. 주소(https)로 열어 주세요.';
    if (problem === 'denied') return '마이크 권한을 허용해 주세요. 주소창 옆 자물쇠 → 마이크 → 허용.';
    if (problem === 'insecure') return '마이크는 https 주소에서만 쓸 수 있어요.';
    return '이 브라우저는 음성 인식을 지원하지 않아요. 크롬에서 열어 주세요.';
  }

  function renderSttNote() {
    var note = document.getElementById('stt-note');
    if (!note) return;
    if (!stt.problem) { note.hidden = true; return; }
    note.hidden = false;
    var map = {
      file: {
        t: '파일로 열면 마이크 인식을 쓸 수 없어요.',
        d: '인터넷 주소(https)로 열면 마이크로 발음 연습을 할 수 있어요. 듣기 퀴즈·롤플레이는 지금도 그대로 됩니다.'
      },
      insecure: {
        t: '마이크는 https 주소에서만 쓸 수 있어요.',
        d: '주소가 https:// 로 시작하는지 확인해 주세요. 듣기 퀴즈·롤플레이는 그대로 쓸 수 있습니다.'
      },
      denied: {
        t: '마이크 권한이 꺼져 있어요.',
        d: '주소창 옆 자물쇠(또는 ⋮) → 권한 → 마이크 → 허용으로 바꾼 뒤 새로고침해 주세요.'
      },
      unsupported: {
        t: '이 브라우저는 음성 인식을 지원하지 않아요.',
        d: '안드로이드 크롬에서 열면 마이크로 발음 연습을 할 수 있어요. 듣기 퀴즈·롤플레이는 그대로 됩니다.'
      }
    };
    var msg = map[stt.problem] || map.unsupported;
    note.innerHTML = '<b>' + esc(msg.t) + '</b><span>' + esc(msg.d) + '</span>';
  }

  function openSheet() {
    if (!sheetEl) return;
    sheetEl.hidden = false;
    interimEl = document.getElementById('stt-interim');
    setSheetText('');
    requestAnimationFrame(function () { sheetEl.classList.add('show'); });
  }

  function closeSheet() {
    if (!sheetEl) return;
    sheetEl.classList.remove('show');
    var el = sheetEl;
    setTimeout(function () { el.hidden = true; }, 180);
  }

  function setSheetText(text) {
    if (!interimEl) interimEl = document.getElementById('stt-interim');
    if (!interimEl) return;
    interimEl.textContent = text || '';
    interimEl.classList.toggle('is-empty', !text);
  }

  function applySpeechResult(target, alts) {
    if (!target) { render(); return; }
    if (stt.problem === 'denied') { stt.problem = ''; renderSttNote(); }
    if (target.kind === 'rp') {
      var r = state.rpList[state.rpIndex];
      if (!r) { render(); return; }
      var answer = itemById[r.answer];
      var res = judgeSpeech(alts, answer, r.accept);
      state.stt.rp = res;
      if (res.grade === 'perfect' && !state.revealed) {
        state.revealed = true;
        markStudied();
        saveStore();
        render();
        scrollToBox('.rp-answer');
        playRpSequence(r);
        return;
      }
      render();
      scrollToBox('[data-slot="rp"]');
      return;
    }
    if (target.kind === 'review') {
      var it = itemById[target.id];
      if (!it) { render(); return; }
      var res2 = judgeSpeech(alts, it, null);
      state.stt.review[target.id] = res2;
      if (res2.grade === 'perfect') { markStudied(); saveStore(); }
      render();
      scrollToBox('[data-slot="' + target.id + '"]');
    }
  }

  function playRpSequence(r) {
    var answer = r && itemById[r.answer];
    var reply = r && r.reply ? itemById[r.reply] : null;
    var list = [];
    if (answer) list.push(answer.ja);
    if (reply) list.push(reply.ja);
    if (!speech.ok || !list.length) return;
    setTimeout(function () { speech.sayQueue(list); }, 340);
  }

  function micIcon() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.6" y="2.6" width="6.8" height="11" rx="3.4" fill="currentColor"/><path d="M5.4 11.4a6.6 6.6 0 0 0 13.2 0M12 18v3.2M8.6 21.2h6.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>';
  }

  function micBtnHtml(act, id, label) {
    if (!stt.ok) return '';
    return '<button class="micbtn" type="button" data-act="' + act + '"' + (id ? ' data-id="' + esc(id) + '"' : '') + '>'
      + '<span class="micbtn__ico">' + micIcon() + '</span>'
      + '<span class="micbtn__label">' + esc(label) + '</span></button>';
  }

  function sttResultHtml(res, opts) {
    if (!res) return '';
    opts = opts || {};
    var grade = res.grade;
    var cls = grade === 'perfect' ? 'ok' : grade === 'near' ? 'near' : 'bad';
    var badge = grade === 'perfect' ? '⭕ 완벽해요! 정확히 말했어요'
      : grade === 'near' ? '🟡 거의 다 왔어요!'
      : '❌ 다시 한 번 말해 보세요!';
    var html = '<div class="sttres sttres--' + cls + (opts.compact ? ' sttres--compact' : '') + '" data-slot="' + esc(opts.slot || '') + '" role="status">';
    html += '<div class="sttres__head"><span class="sttres__badge">' + badge + '</span>';
    if (grade === 'near') html += '<span class="sttres__sim">비슷해요 ' + Math.round(res.sim * 100) + '%</span>';
    html += '</div>';
    html += '<div class="sttres__heard"><span class="sttres__lab">내가 말한 인식 결과</span>'
      + '<b lang="ja">' + esc(res.heard) + '</b></div>';
    if (res.alts && res.alts.length > 1) {
      var own = normalizeJa(res.heard);
      var others = res.alts.filter(function (a) { return normalizeJa(a) !== own; }).slice(0, 3);
      if (others.length) {
        html += '<div class="sttres__alts">다른 후보 ' + others.map(function (a) {
          return '<span lang="ja">' + esc(a) + '</span>';
        }).join(' · ') + '</div>';
      }
    }
    if (grade !== 'perfect' && opts.tip) html += '<p class="sttres__tip">' + esc(opts.tip) + '</p>';
    html += '</div>';
    return html;
  }

  /* ── 토스트 ─────────────────────────── */
  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.hidden = false;
    requestAnimationFrame(function () { toastEl.classList.add('show'); });
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      toastEl.classList.remove('show');
      toastTimer = setTimeout(function () { toastEl.hidden = true; }, 220);
    }, 2400);
  }

  /* ── 공통 크롬 ───────────────────────── */
  function renderChrome() {
    var rateBtns = document.querySelectorAll('[data-act="rate"]');
    for (var i = 0; i < rateBtns.length; i++) {
      var on = Number(rateBtns[i].getAttribute('data-rate')) === store.settings.rate;
      rateBtns[i].classList.toggle('on', on);
      rateBtns[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    var counts = {
      all: items.length,
      wrong: wrongIds().length
    };
    lessons.forEach(function (l) {
      counts[l.day] = items.filter(function (it) { return it.day === l.day; }).length;
    });
    var countEls = document.querySelectorAll('[data-count]');
    for (var k = 0; k < countEls.length; k++) {
      var key = countEls[k].getAttribute('data-count');
      countEls[k].textContent = counts[key] == null ? 0 : counts[key];
    }
    var chips = document.querySelectorAll('[data-act="filter"]');
    for (var c = 0; c < chips.length; c++) {
      var active = chips[c].getAttribute('data-filter') === state.filter;
      chips[c].setAttribute('aria-pressed', active ? 'true' : 'false');
      // 좁은 화면에서 지금 고른 일차 칩이 오른쪽으로 밀려 안 보이면 가로로만 당겨 옵니다
      if (active && chips[c].parentElement) {
        var row = chips[c].parentElement;
        var left = chips[c].offsetLeft - 12;
        if (chips[c].offsetLeft + chips[c].offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = left;
      }
    }
    var tabs = document.querySelectorAll('[data-act="mode"]');
    for (var t = 0; t < tabs.length; t++) {
      tabs[t].setAttribute('aria-selected', tabs[t].getAttribute('data-mode') === state.mode ? 'true' : 'false');
    }
    var sub = document.getElementById('brand-sub');
    if (sub) {
      sub.textContent = state.mode === 'quiz' ? '듣고 · 뜻 고르기'
        : state.mode === 'roleplay' ? '상대 대사 듣고 · 내가 말하기'
        : '문장 다시 듣기 · 오답노트';
    }
  }

  function tagsFor(it) {
    var situ = situById[it.situId] || { emoji: '💬', name: '회화' };
    var lesson = lessonByDay[it.day];
    var html = '';
    html += '<span class="tag tag--day">' + esc(lesson ? lesson.label : it.day + '일차') + '</span>';
    html += '<span class="tag">' + esc(situ.emoji) + ' ' + esc(situ.name) + '</span>';
    html += '<span class="tag tag--role">' + esc(it.role || '나') + '</span>';
    if (it.core) html += '<span class="tag tag--core">⭐ 핵심</span>';
    return html;
  }

  function speakerIcon() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.2L12 5.3v13.4L7.2 14.5H4a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1z" fill="currentColor"/><path d="M15.6 8.6a4.6 4.6 0 0 1 0 6.8M18.2 6.2a8.2 8.2 0 0 1 0 11.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg>';
  }

  /* ── 퀴즈 ───────────────────────────── */
  function ensureQuiz() {
    if (state.quiz.length) return;
    var pool = itemsForFilter(state.filter);
    var seen = {};
    var qs = [];
    pool.forEach(function (it) {
      var key = it.ja.replace(/\s+/g, '');
      if (seen[key]) return;
      seen[key] = true;
      qs.push(it);
    });
    state.quiz = shuffle(qs);
    state.qIndex = 0;
    state.answered = false;
    state.picked = -1;
    state.finished = state.quiz.length === 0;
    state.autoPlayedFor = '';
    state.options = state.quiz.length ? buildOptions(state.quiz[0]) : [];
  }

  function buildOptions(q) {
    var correct = q.ko;
    var seen = {};
    seen[correct] = true;
    var pool = [];
    var others = items.filter(function (it) { return it.id !== q.id; });
    shuffle(others).forEach(function (it) {
      if (pool.length >= 3) return;
      if (seen[it.ko]) return;
      seen[it.ko] = true;
      pool.push(it.ko);
    });
    var opts = [{ text: correct, correct: true }];
    pool.forEach(function (ko) { opts.push({ text: ko, correct: false }); });
    return shuffle(opts);
  }

  function currentQuestion() { return state.quiz[state.qIndex] || null; }

  function renderQuiz() {
    ensureQuiz();
    var total = state.quiz.length;
    if (!total) {
      viewEl.innerHTML = emptyQuizHtml();
      return;
    }
    if (state.finished) {
      viewEl.innerHTML = quizSummaryHtml();
      return;
    }
    var q = currentQuestion();
    var pct = Math.round(((state.qIndex + (state.answered ? 1 : 0)) / total) * 100);
    var html = '<div class="stack">';

    html += '<div class="progress"><div class="progress__bar"><div class="progress__fill" style="width:' + pct + '%"></div></div>'
      + '<span class="progress__text">' + (state.qIndex + 1) + ' / ' + total + '</span>'
      + '<span class="progress__score">정답 ' + store.stats.correct + '</span></div>';

    html += '<div class="qopts">'
      + '<button class="ghostbtn" type="button" data-act="auto" aria-pressed="' + (store.settings.auto ? 'true' : 'false') + '">🔁 자동재생 ' + (store.settings.auto ? '켜짐' : '꺼짐') + '</button>'
      + '<button class="ghostbtn" type="button" data-act="hint" aria-pressed="' + (store.settings.hint ? 'true' : 'false') + '">한글 힌트 ' + (store.settings.hint ? '켜짐' : '꺼짐') + '</button>'
      + '<button class="ghostbtn" type="button" data-act="restart">🔀 다시 섞기</button>'
      + '</div>';

    html += '<div class="card">';
    html += '<div class="qmeta">' + tagsFor(q) + '</div>';

    html += '<div class="soundzone">'
      + '<button class="playbtn" type="button" data-act="play" data-id="' + q.id + '" aria-label="일본어 발음 다시 듣기">' + speakerIcon() + '</button>'
      + '<span class="soundzone__hint">' + (speech.ok ? '버튼을 눌러 다시 들어보세요' : '일본어 음성 없이 글자로 출제 중') + '</span>'
      + '</div>';

    var reveal = state.answered || !speech.ok;
    if (reveal) {
      html += '<p class="qja" lang="ja">' + jaHtml(q) + '</p>';
      html += '<p class="qsub"><span class="kana">' + esc(q.kana) + '</span> · ' + esc(q.romaji) + '</p>';
    } else {
      html += '<p class="qja qja--masked">일본어 음성을 듣고 알맞은 뜻을 골라보세요</p>';
    }

    if (store.settings.hint) {
      html += '<div class="hintbox"><span class="hintbox__label">한글 발음</span>'
        + '<span class="hintbox__val">' + esc(pronOf(q)) + '</span>'
        + '<span class="hintbox__romaji">' + esc(q.romaji) + '</span></div>';
    }

    html += '<div class="options">';
    state.options.forEach(function (o, i) {
      var cls = 'opt';
      var mark = '';
      if (state.answered) {
        if (o.correct) { cls += ' is-correct'; mark = '✓'; }
        else if (i === state.picked) { cls += ' is-wrong'; mark = '✗'; }
        else cls += ' is-dim';
      }
      html += '<button class="' + cls + '" type="button" data-act="pick" data-idx="' + i + '"' + (state.answered ? ' disabled' : '') + '>'
        + '<span class="opt__num">' + (i + 1) + '</span>'
        + '<span class="opt__text">' + esc(o.text) + '</span>'
        + (mark ? '<span class="opt__mark">' + mark + '</span>' : '')
        + '</button>';
    });
    html += '</div>';

    if (state.answered) {
      var right = state.picked >= 0 && state.options[state.picked] && state.options[state.picked].correct;
      html += '<div class="feedback">';
      html += '<div class="feedback__head"><span class="fb-badge ' + (right ? 'ok' : 'bad') + '">'
        + (right ? '✓ 정답!' : '✗ 아쉬워요') + '</span>'
        + (right ? '' : '<span class="fb-correct">정답은 <b>' + esc(q.ko) + '</b></span>')
        + '</div>';
      html += '<p class="answer-ja" lang="ja">' + jaHtml(q) + '</p>';
      html += '<p class="answer-read"><span class="kana">' + esc(q.kana) + '</span> · ' + esc(q.romaji) + '</p>';
      html += '<p class="answer-read">한글 발음 <b style="color:var(--accent-2)">' + esc(pronOf(q)) + '</b></p>';
      html += '<p class="answer-ko">' + esc(q.ko) + '</p>';
      if (q.tip) html += '<div class="tipbox"><b>💡 팁</b> ' + tipHtml(q) + '</div>';
      if (isWrong(q.id)) {
        html += '<div class="rownote">오답노트에 담겨 있어요.'
          + ' <button class="ghostbtn" type="button" data-act="clear-wrong" data-id="' + q.id + '">오답노트에서 빼기</button></div>';
      }
      html += '<div class="btn-row" style="margin-top:12px">'
        + '<button class="btn btn--ghost btn--sm" type="button" data-act="play" data-id="' + q.id + '">🔊 다시 듣기</button>'
        + '<button class="btn btn--sm" type="button" data-act="next">' + (state.qIndex + 1 >= total ? '결과 보기' : '다음 문제 →') + '</button>'
        + '</div>';
      html += '</div>';
    }

    html += '</div></div>';
    viewEl.innerHTML = html;

    if (!state.answered && store.settings.auto && speech.ok) {
      var key = state.filter + ':' + state.qIndex + ':' + q.id;
      if (state.autoPlayedFor !== key) {
        state.autoPlayedFor = key;
        setTimeout(function () { speech.say(q.ja); }, 260);
      }
    }
  }

  // 스크립트에 적힌 한글 발음(예: 코레, 쿠다사이)을 그대로 보여 줍니다.
  function pronOf(it) { return (it && (it.pron || it.hangul)) || ''; }

  function emptyQuizHtml() {
    var isWrongFilter = state.filter === 'wrong';
    return '<div class="empty"><b>' + (isWrongFilter ? '오답노트가 비어 있어요' : '아직 문제가 없어요') + '</b>'
      + (isWrongFilter
        ? '퀴즈에서 틀린 문장이 자동으로 여기에 쌓여요.<br>먼저 전체 문제를 풀어 보세요.'
        : '일차를 바꾸거나 데이터를 확인해 주세요.')
      + (isWrongFilter ? '<button class="btn btn--sm" type="button" data-act="filter" data-filter="all">전체 문제 풀기</button>' : '')
      + '</div>';
  }

  function quizSummaryHtml() {
    var answered = store.stats.answered;
    var rate = answered ? Math.round((store.stats.correct / answered) * 100) : 0;
    var wrongN = wrongIds().length;
    return '<div class="stack">'
      + '<div class="card" style="text-align:center">'
      + '<p style="font-size:38px;line-height:1.2">🎌</p>'
      + '<h2 style="font-size:18px;font-weight:800;margin-top:6px">이번 판 끝!</h2>'
      + '<p style="font-size:13px;color:var(--muted);margin-top:6px">' + state.quiz.length + '문제를 모두 풀었어요.</p>'
      + '<div class="statgrid" style="margin-top:16px">'
      + '<div class="stat"><div class="stat__val">' + store.stats.correct + '</div><div class="stat__lab">누적 정답</div></div>'
      + '<div class="stat"><div class="stat__val">' + rate + '<small>%</small></div><div class="stat__lab">정답률</div></div>'
      + '<div class="stat"><div class="stat__val">' + wrongN + '</div><div class="stat__lab">오답노트</div></div>'
      + '</div>'
      + '<div class="btn-row" style="margin-top:16px">'
      + '<button class="btn btn--ghost btn--sm" type="button" data-act="restart">한 번 더</button>'
      + (wrongN
        ? '<button class="btn btn--sm" type="button" data-act="mode" data-mode="review">오답 복습</button>'
        : '<button class="btn btn--sm" type="button" data-act="mode" data-mode="roleplay">롤플레이</button>')
      + '</div></div></div>';
  }

  function pickOption(idx) {
    if (state.answered) return;
    var q = currentQuestion();
    var o = state.options[idx];
    if (!q || !o) return;
    state.answered = true;
    state.picked = idx;
    store.stats.answered += 1;
    if (o.correct) {
      store.stats.correct += 1;
    } else {
      var prev = store.wrong[q.id];
      store.wrong[q.id] = { n: (prev ? prev.n : 0) + 1, t: Date.now() };
    }
    markStudied();
    saveStore();
    render();
    scrollToFeedback();
  }

  // 오답 피드백이 화면 아래로 밀렸으면 부드럽게 내려서 보여 줍니다
  function scrollToFeedback() {
    var fb = document.querySelector('.feedback');
    if (!fb) return;
    var rect = fb.getBoundingClientRect();
    if (rect.bottom > window.innerHeight - 90) {
      var top = rect.top + window.pageYOffset - 104;
      try { window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' }); }
      catch (e) { window.scrollTo(0, Math.max(0, top)); }
    }
  }

  function scrollToBox(sel) {
    var el = document.querySelector(sel);
    if (!el) return;
    var rect = el.getBoundingClientRect();
    if (rect.bottom > window.innerHeight - 70) {
      var top = rect.top + window.pageYOffset - 104;
      try { window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' }); }
      catch (e) { window.scrollTo(0, Math.max(0, top)); }
    }
  }

  function nextQuestion() {
    if (state.qIndex + 1 >= state.quiz.length) {
      state.finished = true;
      render();
      return;
    }
    state.qIndex += 1;
    state.answered = false;
    state.picked = -1;
    state.options = buildOptions(state.quiz[state.qIndex]);
    render();
  }

  /* ── 롤플레이 ────────────────────────── */
  function ensureRp() {
    if (state.rpList.length) return;
    var list = roleplays.filter(function (r) {
      if (/^\d+$/.test(state.filter)) return r.day === Number(state.filter);
      if (state.filter === 'wrong') return isWrong(r.answer);
      return true;
    });
    state.rpList = shuffle(list);
    state.rpIndex = 0;
    state.revealed = false;
    state.rpFinished = state.rpList.length === 0;
    state.stt.rp = null;
    state.autoPlayedFor = '';
  }

  function renderRoleplay() {
    ensureRp();
    var total = state.rpList.length;
    if (!total) {
      viewEl.innerHTML = '<div class="empty"><b>이 필터에는 상황극이 없어요</b>다른 일차를 골라 보세요.'
        + '<button class="btn btn--sm" type="button" data-act="filter" data-filter="all">전체 보기</button></div>';
      return;
    }
    if (state.rpFinished) {
      viewEl.innerHTML = '<div class="stack"><div class="card" style="text-align:center">'
        + '<p style="font-size:38px;line-height:1.2">🗣️</p>'
        + '<h2 style="font-size:18px;font-weight:800;margin-top:6px">상황극 ' + total + '개 완료!</h2>'
        + '<p style="font-size:13px;color:var(--muted);margin-top:6px">입으로 한 번씩 다 말해 봤어요. 오늘 이 표현들이 진짜 여행에서 나옵니다.</p>'
        + '<div class="btn-row" style="margin-top:16px">'
        + '<button class="btn btn--ghost btn--sm" type="button" data-act="rp-restart">처음부터</button>'
        + '<button class="btn btn--sm" type="button" data-act="mode" data-mode="review">복습장 보기</button>'
        + '</div></div></div>';
      return;
    }

    var r = state.rpList[state.rpIndex];
    var staff = r.staff ? itemById[r.staff] : null;
    var answer = itemById[r.answer];
    var reply = r.reply ? itemById[r.reply] : null;
    var situ = situById[r.situId] || { emoji: '💬', name: '회화' };
    var lesson = lessonByDay[r.day];
    var pct = Math.round(((state.rpIndex + (state.revealed ? 1 : 0)) / total) * 100);

    var html = '<div class="stack">';
    html += '<div class="progress"><div class="progress__bar"><div class="progress__fill" style="width:' + pct + '%"></div></div>'
      + '<span class="progress__text">' + (state.rpIndex + 1) + ' / ' + total + '</span></div>';

    html += '<div class="card">';
    html += '<div class="qmeta"><span class="tag tag--day">' + esc(lesson ? lesson.label : r.day + '일차') + '</span>'
      + '<span class="tag">' + esc(situ.emoji) + ' ' + esc(situ.name) + '</span>'
      + '<span class="tag tag--role">상황극</span></div>';

    if (r.scene) {
      var cutting = state.revealed && r.sceneReveal ? r.sceneReveal : r.scene;
      html += '<figure class="rp-cut">'
        + '<img class="rp-cut__img' + (state.revealed ? ' is-revealed' : '') + '" src="' + esc(sceneSrc(cutting)) + '"'
        + ' alt="' + esc((lesson ? lesson.label + ' ' : '') + situ.name + ' 상황 웹툰 컷') + '" width="640" height="640" decoding="async">'
        + '</figure>';
      preloadScene(r.sceneReveal);
      var nxt = state.rpList[state.rpIndex + 1];
      if (nxt) preloadScene(nxt.scene);
    }

    html += '<div class="rp-scene"><span class="rp-scene__label">이런 상황이에요</span>' + situationHtml(r) + '</div>';

    if (staff) {
      var staffWho = staff.role && staff.role !== '나' ? staff.role : '점원';
      html += '<div style="margin-top:12px" class="bubble bubble--staff">'
        + '<span class="bubble__who">' + esc(staffWho) + '</span>'
        + '<div class="bubble__body"><p class="bubble__ja" lang="ja">' + jaHtml(staff) + '</p>'
        + '<p class="bubble__ko">' + esc(staff.ko) + '</p></div>'
        + '<button class="speakbtn" type="button" data-act="play" data-id="' + staff.id + '" aria-label="상대 대사 다시 듣기">' + speakerIcon() + '</button>'
        + '</div>';
    } else {
      html += '<div class="rp-empty" style="margin-top:12px">상대가 먼저 말을 걸지 않아요. 내가 먼저 말을 거는 상황이에요.</div>';
    }

    if (!state.revealed) {
      if (stt.ok) {
        html += '<div class="miczone">'
          + micBtnHtml('mic-rp', '', '마이크로 말하기')
          + '<span class="miczone__hint">상황에 맞게 일본어로 말해 보세요. 말한 내용을 인식해 발음을 판정해 드려요.</span>'
          + '</div>';
      }
      html += sttResultHtml(state.stt.rp, { slot: 'rp', tip: '모범 대사를 보고 다시 말해 보세요. 조금 천천히 말하면 더 잘 들려요.' });
      html += '<p class="ropnote">말해 본 뒤 아래 버튼으로 모범 대사를 확인하세요.</p>'
        + '<button class="btn" type="button" data-act="reveal">정답 확인 &amp; 발음 듣기</button>';
    } else {
      html += '<div class="rp-answer">'
        + '<div class="bubble bubble--me">'
        + '<span class="bubble__who">나</span>'
        + '<div class="bubble__body"><p class="bubble__ja" lang="ja">' + jaHtml(answer) + '</p>'
        + '<p class="bubble__ko"><span class="kana">' + esc(answer.kana) + '</span> · ' + esc(answer.romaji) + '</p>'
        + '<p class="bubble__ko"><b style="color:var(--accent-2)">' + esc(pronOf(answer)) + '</b></p>'
        + '<p class="bubble__ko">' + esc(answer.ko) + '</p></div>'
        + '<button class="speakbtn" type="button" data-act="play" data-id="' + answer.id + '" aria-label="모범 대사 듣기">' + speakerIcon() + '</button>'
        + '</div>';
      if (answer.tip) html += '<div class="tipbox"><b>💡 팁</b> ' + tipHtml(answer) + '</div>';
      html += sttResultHtml(state.stt.rp, { slot: 'rp' });
      if (stt.ok) {
        html += '<div class="miczone miczone--after">'
          + micBtnHtml('mic-rp', '', '다시 말해 보기')
          + '</div>';
      }
      if (reply) {
        var replyWho = reply.role && reply.role !== '나' ? reply.role : '점원';
        html += '<div style="margin-top:10px" class="bubble bubble--staff">'
          + '<span class="bubble__who">' + esc(replyWho) + '</span>'
          + '<div class="bubble__body"><p class="bubble__ja" lang="ja">' + jaHtml(reply) + '</p>'
          + '<p class="bubble__ko">' + esc(reply.ko) + '</p></div>'
          + '<button class="speakbtn" type="button" data-act="play" data-id="' + reply.id + '" aria-label="상대 응답 듣기">' + speakerIcon() + '</button>'
          + '</div>';
      }
      html += '<div class="btn-row" style="margin-top:14px">'
        + '<button class="btn btn--ghost btn--sm" type="button" data-act="play" data-id="' + answer.id + '">🔊 다시 듣기</button>'
        + '<button class="btn btn--sm" type="button" data-act="rp-next">' + (state.rpIndex + 1 >= total ? '마치기' : '다음 상황 →') + '</button>'
        + '</div></div>';
    }
    html += '</div></div>';
    viewEl.innerHTML = html;

    if (!state.revealed && staff && store.settings.auto && speech.ok) {
      var key = 'rp:' + state.rpIndex + ':' + staff.id;
      if (state.autoPlayedFor !== key) {
        state.autoPlayedFor = key;
        setTimeout(function () { speech.say(staff.ja); }, 260);
      }
    }
  }

  function revealRp() {
    if (state.revealed) return;
    state.revealed = true;
    var r = state.rpList[state.rpIndex];
    var answer = r && itemById[r.answer];
    markStudied();
    saveStore();
    render();
    scrollToBox('.rp-answer');
    if (answer && speech.ok) setTimeout(function () { speech.say(answer.ja); }, 200);
  }

  function nextRp() {
    if (state.rpIndex + 1 >= state.rpList.length) {
      state.rpFinished = true;
      render();
      return;
    }
    state.rpIndex += 1;
    state.revealed = false;
    state.stt.rp = null;
    state.autoPlayedFor = '';
    render();
  }

  /* ── 복습장 ─────────────────────────── */
  function computeStreak() {
    var set = {};
    store.days.forEach(function (d) { set[d] = true; });
    var d = new Date();
    if (!set[dayKey(d)]) {
      d.setDate(d.getDate() - 1);
      if (!set[dayKey(d)]) return 0;
    }
    var n = 0;
    while (set[dayKey(d)]) {
      n += 1;
      d.setDate(d.getDate() - 1);
    }
    return n;
  }

  function renderReview() {
    var answered = store.stats.answered;
    var rateTxt = answered ? Math.round((store.stats.correct / answered) * 100) + '<small>%</small>' : '—';
    var html = '<div class="stack">';

    html += '<div class="card"><div class="cardhead"><h2>내 학습 기록</h2>'
      + '<span class="cardhead__note">이 기기에만 저장</span></div>'
      + '<div class="statgrid">'
      + '<div class="stat"><div class="stat__val">' + computeStreak() + '<small>일</small></div><div class="stat__lab">연속 학습</div></div>'
      + '<div class="stat"><div class="stat__val">' + answered + '</div><div class="stat__lab">누적 푼 문제</div></div>'
      + '<div class="stat"><div class="stat__val">' + rateTxt + '</div><div class="stat__lab">정답률</div></div>'
      + '</div></div>';

    var wrongList = items.filter(function (it) { return isWrong(it.id); });
    if (!/^\d+$/.test(state.filter)) {
      html += '<div class="secthead"><h2>오답노트</h2><span>' + wrongList.length + '문장</span></div>';
      if (!wrongList.length) {
        html += '<div class="empty" style="padding:20px 16px"><b>아직 틀린 문장이 없어요</b>듣기 퀴즈에서 틀린 문장이 자동으로 여기에 쌓입니다.</div>';
      } else {
        html += '<div class="card" style="padding:10px">';
        wrongList.forEach(function (it) {
          html += reviewRow(it, store.wrong[it.id].n);
        });
        html += '</div>';
      }
    }

    var days = lessons.filter(function (l) {
      if (/^\d+$/.test(state.filter)) return String(l.day) === state.filter;
      return true;
    });

    html += '<div class="secthead"><h2>전체 문장</h2><span>' + itemsForFilter(state.filter === 'wrong' ? 'all' : state.filter).length + '문장</span></div>';
    if (stt.ok) {
      html += '<p class="reviewhint"><b>🎤</b> 를 누르면 그 문장을 따라 말하고, 인식된 발음이 맞는지 바로 확인할 수 있어요.</p>';
    }
    days.forEach(function (l) {
      var list = items.filter(function (it) { return it.day === l.day; });
      if (!list.length) return;
      html += '<div class="daygroup"><div class="dayhead"><span class="dayhead__badge">' + esc(l.label) + '</span>'
        + '<span class="dayhead__title">' + esc(l.title) + '</span>'
        + '<span class="dayhead__n">' + list.length + '문장</span></div>';
      (l.situations || []).forEach(function (s) {
        var situItems = list.filter(function (it) { return it.situId === s.id; });
        if (!situItems.length) return;
        html += '<div class="secthead" style="margin:2px 2px 6px"><h2 style="font-size:12.5px;color:var(--muted)">'
          + esc(s.emoji) + ' ' + esc(s.name) + '</h2><span>' + situItems.length + '</span></div>';
        html += '<div class="card" style="padding:10px;margin-bottom:8px">';
        situItems.forEach(function (it) { html += reviewRow(it, isWrong(it.id) ? store.wrong[it.id].n : 0); });
        html += '</div>';
      });
      html += '</div>';
    });

    html += '</div>';
    viewEl.innerHTML = html;
  }

  function reviewRow(it, wrongCount) {
    var row = '<button class="rowitem" type="button" data-act="play" data-id="' + it.id + '">'
      + '<span class="rowitem__main">'
      + '<span class="rowitem__ja" lang="ja">' + (it.core ? '⭐ ' : '') + jaHtml(it) + '</span>'
      + '<span class="rowitem__read"><b style="color:var(--accent-2)">' + esc(pronOf(it)) + '</b> · ' + esc(it.romaji) + '</span>'
      + '<span class="rowitem__ko">' + esc(it.ko) + '</span>'
      + '</span>'
      + (wrongCount
        ? '<span class="rowitem__badge">' + wrongCount + '회</span>'
        : '<span class="rowitem__badge" style="background:transparent;color:var(--muted)">' + esc(it.role) + '</span>')
      + '</button>';
    var mic = stt.ok
      ? '<button class="rowitem__mic" type="button" data-act="mic-review" data-id="' + it.id + '" aria-label="' + esc(it.ja) + ' 따라 말하기"><span aria-hidden="true">🎤</span></button>'
      : '';
    var clear = wrongCount
      ? '<button class="rowitem__clear" type="button" data-act="clear-wrong" data-id="' + it.id + '" aria-label="오답노트에서 빼기">해제</button>'
      : '';
    var html = '<div class="rowblock">'
      + '<div class="rowwrap">' + row + mic + clear + '</div>'
      + sttResultHtml(state.stt.review[it.id], {
        slot: it.id, compact: true,
        tip: '발음이 조금 달랐어요. 파란 글씨 한글 발음을 보고 천천히 다시 말해 보세요.'
      })
      + '</div>';
    return html;
  }

  /* ── 마이크 시작/종료 ────────────────── */
  function startMic(kind, id) {
    if (stt.listening) { stt.finish(true); return; }
    if (kind === 'rp') {
      state.stt.rp = null;
      render();
    } else if (id) {
      if (state.stt.review[id]) { delete state.stt.review[id]; render(); }
    }
    stt.start(kind === 'rp' ? { kind: 'rp' } : { kind: 'review', id: id });
  }

  /* ── 렌더/이벤트 ────────────────────── */
  function renderView() {
    if (state.mode === 'quiz') renderQuiz();
    else if (state.mode === 'roleplay') renderRoleplay();
    else renderReview();
  }

  function render() {
    renderChrome();
    renderView();
  }

  function setFilter(f) {
    if (state.filter === f) return;
    state.filter = f;
    state.quiz = [];
    state.rpList = [];
    state.finished = false;
    state.rpFinished = false;
    state.stt.rp = null;
    state.autoPlayedFor = '';
    if (stt.listening) stt.finish(true);
    if (speech.synth) { try { speech.synth.cancel(); } catch (e) {} }
    render();
  }

  function setMode(m) {
    if (state.mode === m) return;
    state.mode = m;
    state.autoPlayedFor = '';
    if (stt.listening) stt.finish(true);
    if (speech.synth) { try { speech.synth.cancel(); } catch (e) {} }
    render();
  }

  function restartQuiz() {
    state.quiz = [];
    state.finished = false;
    state.autoPlayedFor = '';
    render();
    toast('문제를 새로 섞었어요');
  }

  function restartRp() {
    state.rpList = [];
    state.rpFinished = false;
    state.revealed = false;
    state.stt.rp = null;
    state.autoPlayedFor = '';
    render();
  }

  function clearWrong(id) {
    if (!store.wrong[id]) return;
    delete store.wrong[id];
    saveStore();
    // 오답노트 필터로 풀던 중이면 목록에서도 바로 빼고, 남은 게 없으면 안내 화면으로
    if (state.filter === 'wrong') {
      state.quiz = state.quiz.filter(function (q) { return q.id !== id; });
      state.rpList = state.rpList.filter(function (r) { return r.answer !== id; });
      state.answered = false;
      state.picked = -1;
      if (!state.quiz.length) { state.finished = true; state.qIndex = 0; }
      else if (state.qIndex >= state.quiz.length) { state.qIndex = 0; state.options = buildOptions(state.quiz[0]); }
      if (state.rpIndex >= state.rpList.length) { state.rpIndex = 0; state.revealed = false; }
      if (!state.rpList.length) state.rpFinished = true;
    }
    render();
    toast('오답노트에서 뺐어요');
  }

  function onClick(e) {
    var el = e.target.closest ? e.target.closest('[data-act]') : null;
    if (!el) return;
    var act = el.getAttribute('data-act');
    switch (act) {
      case 'rate': {
        var rate = Number(el.getAttribute('data-rate'));
        store.settings.rate = rate === 0.75 ? 0.75 : 1;
        saveStore();
        renderChrome();
        toast(store.settings.rate === 0.75 ? '0.75배속 — 천천히 재생해요' : '1.0배속 — 보통 속도로 재생해요');
        break;
      }
      case 'filter': setFilter(el.getAttribute('data-filter')); break;
      case 'mode': setMode(el.getAttribute('data-mode')); break;
      case 'play': speakItem(el.getAttribute('data-id')); break;
      case 'auto': {
        store.settings.auto = !store.settings.auto;
        saveStore();
        render();
        toast(store.settings.auto ? '자동재생을 켰어요' : '자동재생을 껐어요');
        break;
      }
      case 'hint': {
        store.settings.hint = !store.settings.hint;
        saveStore();
        render();
        toast(store.settings.hint ? '한글 발음 힌트를 켰어요' : '한글 발음 힌트를 껐어요');
        break;
      }
      case 'pick': pickOption(Number(el.getAttribute('data-idx'))); break;
      case 'mic-rp': startMic('rp'); break;
      case 'mic-review': startMic('review', el.getAttribute('data-id')); break;
      case 'stt-cancel': stt.finish(true); break;
      case 'next': nextQuestion(); break;
      case 'restart': restartQuiz(); break;
      case 'reveal': revealRp(); break;
      case 'rp-next': nextRp(); break;
      case 'rp-restart': restartRp(); break;
      case 'clear-wrong': {
        e.stopPropagation();
        clearWrong(el.getAttribute('data-id'));
        break;
      }
      default: break;
    }
  }

  function init() {
    viewEl = document.getElementById('view');
    toastEl = document.getElementById('toast');
    sheetEl = document.getElementById('sttsheet');
    interimEl = document.getElementById('stt-interim');
    speech.init();
    renderTtsNote();
    stt.init();
    render();
    document.addEventListener('click', onClick);
    // 검증·디버깅용 (앱 화면에서는 쓰이지 않음)
    try {
      window.JP_STT = {
        judge: judgeSpeech,
        normalize: normalizeJa,
        supported: function () { return stt.ok; }
      };
    } catch (e) { /* 무시 */ }
    // 오프라인 실행용 서비스 워커 (단일 HTML 파일로 열었을 때는 등록하지 않음)
    try {
      if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
        // 이미 예전 버전이 깔려 있던 앱이면, 새 버전이 제어를 넘겨받는 순간 화면을 한 번 새로 고쳐
        // 마이크 버튼 같은 새 기능이 바로 보이게 합니다(처음 설치일 때는 새로고침하지 않음).
        if (navigator.serviceWorker.controller) {
          var reloaded = false;
          navigator.serviceWorker.addEventListener('controllerchange', function () {
            if (reloaded) return;
            reloaded = true;
            try { location.reload(); } catch (e) { /* 무시 */ }
          });
        }
        window.addEventListener('load', function () {
          navigator.serviceWorker.register('./sw.js').catch(function () { /* 오프라인이면 무시 */ });
        });
      }
    } catch (e) { /* 무시 */ }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
