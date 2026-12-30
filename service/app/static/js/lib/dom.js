/*
 * Shared DOM helpers, on the one global namespace window.PR.
 *
 * There is no bundler, so every page script is a classic script and reaches
 * these through PR.esc(...) and friends. base.html loads this file plain (not
 * deferred) in the head, before anything else that might call it; the
 * standalone pages (setup, start, login) load it themselves.
 *
 * esc(s)            Text for HTML: element content and quoted attribute values.
 *                   Escapes & < > " ' and the backtick, and copes with null,
 *                   undefined and numbers.
 * escAttrJs(v)      A value written as an argument inside a data-on-* action
 *                   (see below): a JSON literal, then attribute-escaped. The
 *                   browser decodes the attribute before the action is read,
 *                   so HTML escaping alone would let a quote in the value close
 *                   the string. Numbers and booleans stay as they are; null
 *                   and undefined become "".
 * escAttrJsStr(v)   The same, but always hands the handler a string, for the
 *                   setup panes whose handlers compare ids as strings.
 * fetchJSON(url, o) fetch() plus the app's error wording. Resolves to the
 *                   parsed JSON body (null for an empty reply) and throws an
 *                   Error whose message is the server's own explanation when
 *                   the status is not 2xx. A plain object body is sent as
 *                   JSON. Cross-site write protection is the browser's own
 *                   Sec-Fetch-Site header, which the server checks, so there is
 *                   no token to attach; the request stays same-origin with the
 *                   session cookie. Pass a page-relative URL (no leading
 *                   slash) so it works behind Home Assistant Ingress.
 *
 * Actions: data-on-click and friends
 *
 * The Content-Security-Policy refuses inline script, so markup never carries
 * onclick= or any other on*= attribute. It names what to run with
 * data-on-<event>="fn(args)" instead, and one listener per event type on the
 * document runs it. The value is not JavaScript: it is a short call list read
 * by the small parser below, and anything outside that shape is refused.
 *
 *   data-on-click="saveThing(this, 'id', 3)"
 *   data-on-change="setMode(this.value)"
 *   data-on-submit="return PR.confirmSubmit(this, 'Delete this rule?', event)"
 *
 * Allowed: calls separated by ';', 'return' on the last one (returning false
 * cancels the event, as an inline handler did), '!', literals (strings,
 * numbers, true, false, null, arrays, objects), and these values: this (the
 * element carrying the attribute), event, and a short list of their members
 * (this.value, this.checked, this.dataset.x, this.closest(sel),
 * event.preventDefault() and so on). A bare name calls a function the page
 * itself defined (a global such as saveThing, or a dotted path such as
 * PR.copyText); built-in browser functions are refused. A question before a
 * submit goes through PR.confirmSubmit (lib/dialog.js), not confirm().
 * Bubbling events run from the target outwards and stop when an action calls
 * event.stopPropagation(); error and load run on the element itself.
 * data-on-enter is a keydown of the Enter key, with the default (a form
 * submit, say) already cancelled.
 *
 * clickById(id), hideById(id), setValueById(id, v), setTextById(id, v)
 *                   Small element chores for actions to call, so a button
 *                   that opens a file picker or closes a card needs no page
 *                   function of its own. clickById returns false, so
 *                   "return PR.clickById('x')" also cancels a link.
 * on(name, fn)      Registers a page function under a name for actions to
 *                   call, for scripts that keep their functions private.
 *
 * Polling: poller and loadImage
 *
 * poller(fn, o)     Wraps a function that asks the server for something on a
 *                   repeat, for setInterval. A call while the last run is
 *                   still going does nothing, so a slow answer never stacks a
 *                   second request behind it. fn gets an AbortSignal to pass
 *                   to fetch() (or loadImage); it fires after o.timeout ms
 *                   (15 seconds unless given) and the moment the page is being
 *                   left. A browser keeps a page it has just left in its
 *                   back/forward cache with its requests still running, and
 *                   allows six connections to one site, so requests from
 *                   pages already left used to fill them and freeze the next
 *                   page. fn may return a promise; the run ends when it
 *                   settles. Extra arguments are passed on after the signal.
 * loadImage(src, s) Loads an image (a camera snapshot, say) and resolves to it
 *                   once it has loaded, or to null when it fails or the signal
 *                   fires. Aborting drops the image's request.
 */
(function () {
  var root = typeof globalThis !== 'undefined' ? globalThis : window;
  var PR = root.PR = root.PR || {};

  var ENTITIES = {
    '&': '&amp;', '<': '&lt;', '>': '&gt;',
    '"': '&quot;', "'": '&#39;', '`': '&#96;'
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"'`]/g, function (c) {
      return ENTITIES[c];
    });
  }

  function escAttrJs(v) {
    return esc(JSON.stringify(v == null ? '' : v));
  }

  function escAttrJsStr(v) {
    return esc(JSON.stringify(v == null ? '' : String(v)));
  }

  async function errText(r) {
    if (typeof root.prErrText === 'function') return root.prErrText(r);
    try {
      var j = await r.json();
      if (j && (j.detail || j.message || j.error)) return j.detail || j.message || j.error;
    } catch (e) { /* not JSON */ }
    return 'The server returned an error (HTTP ' + r.status + ').';
  }

  async function fetchJSON(url, opts) {
    var o = Object.assign({ credentials: 'same-origin' }, opts || {});
    var headers = new Headers(o.headers || {});
    if (!headers.has('Accept')) headers.set('Accept', 'application/json');
    var b = o.body;
    if (b != null && typeof b === 'object' && !(b instanceof FormData)
        && !(b instanceof URLSearchParams) && !(b instanceof Blob)
        && !(b instanceof ArrayBuffer)) {
      o.body = JSON.stringify(b);
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    }
    o.headers = headers;
    var r = await fetch(url, o);
    if (!r.ok) {
      var err = new Error(await errText(r));
      err.status = r.status;
      err.response = r;
      throw err;
    }
    var text = await r.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch (e) {
      throw new Error('The server sent a reply the page could not read.');
    }
  }

  // ---- polling --------------------------------------------------------

  var pollCtls = [];
  var pageLeaving = false;
  function abortPolls() {
    var list = pollCtls;
    pollCtls = [];
    list.forEach(function (c) { try { c.abort(); } catch (e) { /* already done */ } });
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('beforeunload', function () {
      // beforeunload runs before the browser asks for the next page, so the
      // connections are free in time. A leave that does not happen (a
      // download link, a cancelled navigation) leaves the page alive, so the
      // polls pick up again a moment later.
      pageLeaving = true;
      abortPolls();
      setTimeout(function () { pageLeaving = false; }, 3000);
    });
    window.addEventListener('pagehide', function () { pageLeaving = true; abortPolls(); });
    window.addEventListener('pageshow', function (ev) { if (ev.persisted) pageLeaving = false; });
  }

  function poller(fn, o) {
    var timeout = (o && o.timeout) || 15000;
    var busy = null;
    return function () {
      if (busy || pageLeaving) return busy || undefined;
      var ctl = typeof AbortController === 'function' ? new AbortController() : null;
      var giveUp = null;
      if (ctl) {
        pollCtls.push(ctl);
        giveUp = setTimeout(function () { ctl.abort(); }, timeout);
      }
      var args = [ctl ? ctl.signal : undefined].concat(Array.prototype.slice.call(arguments));
      var run;
      try { run = Promise.resolve(fn.apply(this, args)); } catch (e) { run = Promise.reject(e); }
      busy = run.catch(function () { /* the poll keeps its own error handling */ })
        .then(function () {
          if (giveUp) clearTimeout(giveUp);
          var i = ctl ? pollCtls.indexOf(ctl) : -1;
          if (i >= 0) pollCtls.splice(i, 1);
          busy = null;
        });
      return busy;
    };
  }

  function loadImage(src, signal) {
    return new Promise(function (resolve) {
      if (signal && signal.aborted) { resolve(null); return; }
      var img = new Image();
      function done(v) {
        img.onload = img.onerror = null;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(v);
      }
      function onAbort() { img.src = ''; done(null); }
      if (signal) signal.addEventListener('abort', onAbort);
      img.onload = function () { done(img); };
      img.onerror = function () { done(null); };
      img.src = src;
    });
  }

  // ---- actions --------------------------------------------------------

  // Members an action may read or call on this (the element) and event.
  var MEMBER_OK = {
    value: 1, checked: 1, dataset: 1, key: 1, closest: 1, select: 1,
    remove: 1, preventDefault: 1, stopPropagation: 1, focus: 1, blur: 1,
    click: 1, form: 1, files: 1, id: 1, name: 1, shiftKey: 1, ctrlKey: 1,
    metaKey: 1, altKey: 1, textContent: 1
  };
  var NAME_BAD = { constructor: 1, __proto__: 1, prototype: 1 };
  var registry = Object.create(null);

  function on(name, fn) { registry[name] = fn; }

  var WS = /^\s+/;
  var NUM = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
  var IDENT = /^[A-Za-z_$][\w$]*/;
  var ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

  function tokenize(src) {
    var toks = [], i = 0, n = src.length, m;
    while (i < n) {
      var rest = src.slice(i), c = src[i];
      if ((m = WS.exec(rest))) { i += m[0].length; continue; }
      if (c === '"' || c === "'") {
        var j = i + 1, out = '';
        for (;;) {
          if (j >= n) throw new SyntaxError('unterminated string');
          var d = src[j];
          if (d === c) break;
          if (d === '\\') {
            var e = src[j + 1];
            j += 2;
            if (e === 'x') { out += String.fromCharCode(parseInt(src.substr(j, 2), 16)); j += 2; }
            else if (e === 'u') { out += String.fromCharCode(parseInt(src.substr(j, 4), 16)); j += 4; }
            else if (Object.prototype.hasOwnProperty.call(ESCAPES, e)) out += ESCAPES[e];
            else if (e !== '\n') out += e;
            continue;
          }
          out += d;
          j++;
        }
        toks.push({ t: 'str', v: out });
        i = j + 1;
        continue;
      }
      if ((m = NUM.exec(rest))) {
        toks.push({ t: 'num', v: Number(m[0]) });
        i += m[0].length;
        continue;
      }
      if ((m = IDENT.exec(rest))) {
        toks.push({ t: 'id', v: m[0] });
        i += m[0].length;
        continue;
      }
      if (rest.slice(0, 2) === '?.') { toks.push({ t: 'p', v: '.' }); i += 2; continue; }
      if ('.(),;![]{}:'.indexOf(c) >= 0) { toks.push({ t: 'p', v: c }); i++; continue; }
      throw new SyntaxError('unexpected ' + JSON.stringify(c));
    }
    return toks;
  }

  function rootOf(node) {
    while (node.k === 'get' || node.k === 'call') node = node.k === 'get' ? node.o : node.f;
    return node;
  }

  // Nodes: lit, this, event, glob (a page function name), get (member),
  // call, not, arr, obj.
  function parse(src) {
    var toks = tokenize(src), pos = 0;
    function peek(v) { var t = toks[pos]; return !!t && t.t === 'p' && t.v === v; }
    function eat(v) {
      if (!peek(v)) throw new SyntaxError('expected ' + v);
      pos++;
    }
    function list(close) {
      var items = [];
      while (!peek(close)) {
        items.push(expr());
        if (!peek(close)) eat(',');
      }
      eat(close);
      return items;
    }
    function primary() {
      var t = toks[pos++];
      if (!t) throw new SyntaxError('unexpected end');
      if (t.t === 'str' || t.t === 'num') return { k: 'lit', v: t.v };
      if (t.t === 'p' && t.v === '!') return { k: 'not', e: expr() };
      if (t.t === 'p' && t.v === '(') { var inner = expr(); eat(')'); return inner; }
      if (t.t === 'p' && t.v === '[') return { k: 'arr', a: list(']') };
      if (t.t === 'p' && t.v === '{') {
        var props = [];
        while (!peek('}')) {
          var kt = toks[pos++];
          if (!kt || kt.t === 'p' || NAME_BAD[kt.v]) throw new SyntaxError('bad key');
          eat(':');
          props.push([String(kt.v), expr()]);
          if (!peek('}')) eat(',');
        }
        eat('}');
        return { k: 'obj', a: props };
      }
      if (t.t === 'id') {
        if (t.v === 'true') return { k: 'lit', v: true };
        if (t.v === 'false') return { k: 'lit', v: false };
        if (t.v === 'null') return { k: 'lit', v: null };
        if (t.v === 'undefined') return { k: 'lit', v: undefined };
        if (t.v === 'this') return { k: 'this' };
        if (t.v === 'event') return { k: 'event' };
        if (NAME_BAD[t.v]) throw new SyntaxError('refused name ' + t.v);
        return { k: 'glob', v: t.v };
      }
      throw new SyntaxError('unexpected ' + t.v);
    }
    function postfix() {
      var node = primary();
      for (;;) {
        var r = rootOf(node);
        if (peek('.')) {
          pos++;
          var t = toks[pos++];
          if (!t || t.t !== 'id' || NAME_BAD[t.v]) throw new SyntaxError('bad member');
          if (r.k === 'glob') {
            if (node.k !== 'glob' && node.k !== 'get') throw new SyntaxError('cannot chain on a page function result');
          } else if (r.k === 'this' || r.k === 'event') {
            var inDataset = node.k === 'get' && node.v === 'dataset';
            if (!inDataset && !MEMBER_OK[t.v]) throw new SyntaxError('refused member ' + t.v);
          } else {
            throw new SyntaxError('bad member');
          }
          node = { k: 'get', o: node, v: t.v };
        } else if (peek('(')) {
          pos++;
          if (r.k === 'glob' && node.k !== 'glob' && node.k !== 'get') {
            throw new SyntaxError('cannot chain on a page function result');
          }
          if (r.k !== 'glob' && node.k !== 'get') throw new SyntaxError('bad call');
          node = { k: 'call', f: node, a: list(')') };
        } else {
          return node;
        }
      }
    }
    function expr() {
      var node = postfix();
      var r = rootOf(node);
      if (r.k === 'glob' && node.k !== 'call') throw new SyntaxError('a page function can only be called');
      return node;
    }
    var stmts = [], ret = false;
    while (pos < toks.length) {
      if (peek(';')) { pos++; continue; }
      if (ret) throw new SyntaxError('return must come last');
      var tk = toks[pos];
      if (tk.t === 'id' && tk.v === 'return') { pos++; ret = true; }
      stmts.push(expr());
      if (pos < toks.length) eat(';');
    }
    return { s: stmts, r: ret };
  }

  var cache = new Map();
  function compile(src) {
    var p = cache.get(src);
    if (!p) { p = parse(src); cache.set(src, p); }
    return p;
  }

  function isNative(fn) {
    try { return /\[native code\]/.test(Function.prototype.toString.call(fn)); } catch (e) { return true; }
  }

  function evaluate(node, el, ev) {
    switch (node.k) {
      case 'lit': return node.v;
      case 'this': return el;
      case 'event': return ev;
      case 'not': return !evaluate(node.e, el, ev);
      case 'arr': return node.a.map(function (x) { return evaluate(x, el, ev); });
      case 'obj': {
        var o = {};
        node.a.forEach(function (kv) { o[kv[0]] = evaluate(kv[1], el, ev); });
        return o;
      }
      case 'glob': {
        if (Object.prototype.hasOwnProperty.call(registry, node.v)) return registry[node.v];
        return root[node.v];
      }
      case 'get': {
        var base = evaluate(node.o, el, ev);
        return base == null ? undefined : base[node.v];
      }
      case 'call': {
        var f = node.f, fn, self;
        var fromPage = rootOf(f).k === 'glob';
        if (f.k === 'glob') {
          fn = evaluate(f, el, ev);
        } else {
          self = evaluate(f.o, el, ev);
          if (self == null) return undefined;   // a missing element, like ?.
          fn = self[f.v];
        }
        if (typeof fn !== 'function') throw new TypeError(f.v + ' is not a function');
        if (fromPage && isNative(fn)) {
          throw new TypeError(f.v + ' is not a page function');
        }
        var args = node.a.map(function (x) { return evaluate(x, el, ev); });
        return fn.apply(self, args);
      }
    }
    throw new TypeError('bad action');
  }

  function runAction(src, el, ev) {
    var prog = compile(src), result;
    for (var i = 0; i < prog.s.length; i++) result = evaluate(prog.s[i], el, ev);
    return prog.r ? result : undefined;
  }

  var BUBBLING = ['click', 'dblclick', 'change', 'input', 'keydown', 'keyup', 'submit',
    'dragstart', 'dragend', 'dragenter', 'dragover', 'dragleave', 'drop'];
  var ON_TARGET = ['error', 'load'];

  // The event as the action sees it: the same event, except currentTarget is
  // the element carrying the attribute (as it was for an inline handler), not
  // the document the listener sits on. Methods stay bound to the real event.
  function eventFor(ev, node) {
    if (typeof Proxy !== 'function') return ev;
    return new Proxy(ev, {
      get: function (target, key) {
        if (key === 'currentTarget') return node;
        var v = target[key];
        return typeof v === 'function' ? v.bind(target) : v;
      }
    });
  }

  function fire(node, type, ev) {
    var src = node.getAttribute('data-on-' + type);
    try {
      if (runAction(src, node, eventFor(ev, node)) === false) ev.preventDefault();
    } catch (e) {
      if (root.console) root.console.error('data-on-' + type + '="' + src + '" failed:', e);
    }
  }

  if (typeof document !== 'undefined' && document && document.addEventListener && !root.__prActions) {
    root.__prActions = true;
    BUBBLING.forEach(function (type) {
      var attr = 'data-on-' + type;
      document.addEventListener(type, function (ev) {
        var enter = type === 'keydown' && ev.key === 'Enter';
        for (var node = ev.target; node && node.nodeType !== 9; node = node.parentNode) {
          if (node.nodeType !== 1) continue;
          if (node.hasAttribute(attr)) fire(node, type, ev);
          if (enter && !ev.cancelBubble && node.hasAttribute('data-on-enter')) {
            ev.preventDefault();
            fire(node, 'enter', ev);
          }
          if (ev.cancelBubble) break;
        }
      });
    });
    ON_TARGET.forEach(function (type) {
      document.addEventListener(type, function (ev) {
        var node = ev.target;
        if (node && node.nodeType === 1 && node.hasAttribute('data-on-' + type)) fire(node, type, ev);
      }, true);
    });
  }

  // Small element chores that used to be one-line inline handlers.
  function byId(id) { return document.getElementById(id); }
  function clickById(id) { var el = byId(id); if (el) el.click(); return false; }
  function hideById(id) { var el = byId(id); if (el) el.classList.add('d-none'); }
  function setValueById(id, v) { var el = byId(id); if (el) el.value = v; }
  function setTextById(id, v) { var el = byId(id); if (el) el.textContent = v; }

  // Focus goes back to whatever opened a dialog once it closes. Bootstrap does
  // this only for a data-bs-toggle trigger; the dialogs a page script opens
  // (inventory Edit and Move, the recipe previews) otherwise left focus on the
  // page body, so a keyboard user started over from the top. When the list
  // behind the dialog re-rendered while it was open, the button with the same
  // action in the new list takes focus instead.
  function trackModalOpeners(doc) {
    var openers = new WeakMap();
    function visible(el) {
      return !!(el && el.isConnected && (el.offsetParent !== null || el.getClientRects().length));
    }
    doc.addEventListener('show.bs.modal', function (ev) {
      var modal = ev.target;
      var opener = ev.relatedTarget || doc.activeElement;
      if (!opener || opener === doc.body || modal.contains(opener)) return;
      openers.set(modal, {
        el: opener,
        action: opener.getAttribute ? opener.getAttribute('data-on-click') : null,
        id: opener.id || '',
      });
    });
    doc.addEventListener('hidden.bs.modal', function (ev) {
      var modal = ev.target;
      var rec = openers.get(modal);
      openers.delete(modal);
      if (!rec) return;
      var active = doc.activeElement;
      // Leave focus alone when something else already took it on purpose.
      if (active && active !== doc.body && !modal.contains(active)) return;
      var target = rec.el;
      if (!visible(target) && rec.id) target = doc.getElementById(rec.id);
      if (!visible(target) && rec.action) {
        var list = doc.querySelectorAll('[data-on-click]');
        for (var i = 0; i < list.length; i++) {
          if (list[i].getAttribute('data-on-click') === rec.action) { target = list[i]; break; }
        }
      }
      if (!visible(target)) {
        var dd = rec.el && rec.el.closest ? rec.el.closest('.dropdown') : null;
        target = dd ? dd.querySelector('[data-bs-toggle="dropdown"]') : null;
      }
      if (visible(target) && target.focus) {
        try { target.focus({ preventScroll: true }); } catch (e) { target.focus(); }
      }
    });
  }
  if (typeof document !== 'undefined' && document.addEventListener && typeof WeakMap !== 'undefined') {
    try { trackModalOpeners(document); } catch (e) { /* focus return is a nicety */ }
  }

  // Shared kitchen-timer audio engine.
  //
  // Two iOS/iPadOS Safari traps make naive Web Audio timers silent:
  //   1. Any AudioContext created outside a user gesture starts suspended (and
  //      transitions to 'interrupted' after screen sleep/app switch).
  //   2. On iPadOS/iOS, Web Audio routes to the "ambient/ringer" channel, which
  //      is muted whenever the iPad's Silent Mode bell switch is on — even at
  //      100% volume! HTML <audio> (playing a CSP-safe blob: WAV) routes to the
  //      media playback channel and ignores Silent Mode, and navigator.audioSession
  //      ('playback' on iPadOS 17+) moves Web Audio there too.
  //
  // We synthesize a crisp 3-tone PCM WAV into a blob: URL once, unlock a single
  // HTMLAudioElement + AudioContext on touchend/click/keydown, and coordinate
  // repeating chimes across every timer view (Timers, floating chips, kiosk bar,
  // On the Line, and /screen) until dismissed (respecting Quiet mode).
  var timerAudio = (function () {
    var ctx = null;
    var audioEl = null;
    var wavUrl = null;
    var silentWavUrl = null;
    var htmlUnlocked = false;
    var probed = false;
    var audioBlocked = false;
    var playSeq = 0;
    var bySource = {};         // source -> { id: 1 }
    var activeIds = {};        // id -> first-seen-expired timestamp (ms)
    var dismissedIds = {};     // id -> dismissed timestamp (ms), prevents re-ringing from stale polls
    var repeatHandle = null;
    var lastChimeAt = 0;
    var REPEAT_MS = 4000;      // repeat 3-tone chime every 4s indefinitely until dismissed
    var DISMISS_HOLD_MS = 10000;
    var pendingRing = false;
    var stateListeners = [];

    function isUnlocked() {
      return !!(htmlUnlocked || (ctx && ctx.state === 'running'));
    }

    function isBlocked() {
      return !!(pendingRing || (audioBlocked && !isUnlocked()));
    }

    function notifyState() {
      for (var i = 0; i < stateListeners.length; i++) {
        try { stateListeners[i](); } catch (e) { }
      }
    }

    function isQuiet() {
      try {
        return typeof document !== 'undefined' &&
          document.documentElement &&
          document.documentElement.getAttribute('data-quiet-mode') === 'true';
      } catch (e) { return false; }
    }

    function setPlaybackSession() {
      try {
        if (typeof navigator !== 'undefined' && navigator.audioSession &&
            navigator.audioSession.type !== 'playback') {
          navigator.audioSession.type = 'playback';
        }
      } catch (e) { /* unsupported browser */ }
    }

    function encodePcmWavBlobUrl(sampleRate, numSamples, sampleAt) {
      if (typeof Uint8Array === 'undefined' || typeof Blob === 'undefined' ||
          typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
        return null;
      }
      try {
        var bytesPerSample = 2;
        var dataSize = numSamples * bytesPerSample;
        var bytes = new Uint8Array(44 + dataSize);

        function writeStr(off, s) {
          for (var i = 0; i < s.length; i++) bytes[off + i] = s.charCodeAt(i);
        }
        function writeU32(off, v) {
          bytes[off] = v & 0xff;
          bytes[off + 1] = (v >>> 8) & 0xff;
          bytes[off + 2] = (v >>> 16) & 0xff;
          bytes[off + 3] = (v >>> 24) & 0xff;
        }
        function writeU16(off, v) {
          bytes[off] = v & 0xff;
          bytes[off + 1] = (v >>> 8) & 0xff;
        }

        writeStr(0, 'RIFF');
        writeU32(4, 36 + dataSize);
        writeStr(8, 'WAVE');
        writeStr(12, 'fmt ');
        writeU32(16, 16);
        writeU16(20, 1);
        writeU16(22, 1);
        writeU32(24, sampleRate);
        writeU32(28, sampleRate * bytesPerSample);
        writeU16(32, bytesPerSample);
        writeU16(34, 16);
        writeStr(36, 'data');
        writeU32(40, dataSize);

        if (sampleAt) {
          for (var n = 0; n < numSamples; n++) {
            var sample = sampleAt(n / sampleRate);
            if (sample > 1) sample = 1;
            else if (sample < -1) sample = -1;
            var s16 = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
            var off = 44 + n * 2;
            bytes[off] = s16 & 0xff;
            bytes[off + 1] = (s16 >>> 8) & 0xff;
          }
        }
        return URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
      } catch (e) {
        return null;
      }
    }

    function buildChimeWavBlobUrl() {
      if (wavUrl) return wavUrl;
      // Three crisp ascending chimes (A5 -> D6 -> E6) with a bright 2nd
      // harmonic so small iPad/tablet speakers project clearly.
      var sampleRate = 22050;
      var numSamples = Math.floor(sampleRate * 0.72);
      var freqs = [880, 1174.66, 1318.51];
      var noteStep = 0.22;
      var noteDur = 0.20;
      var twoPi = Math.PI * 2;
      wavUrl = encodePcmWavBlobUrl(sampleRate, numSamples, function (t) {
        var sample = 0;
        for (var k = 0; k < freqs.length; k++) {
          var dt = t - k * noteStep;
          if (dt >= 0 && dt < noteDur) {
            var env = dt < 0.012 ? (dt / 0.012) : Math.exp(-9 * (dt - 0.012));
            var f = freqs[k];
            sample += env * (0.72 * Math.sin(twoPi * f * dt) + 0.28 * Math.sin(twoPi * f * 2 * dt));
          }
        }
        return sample;
      });
      return wavUrl;
    }

    function buildSilentWavBlobUrl() {
      if (silentWavUrl) return silentWavUrl;
      // 40ms of all-zero PCM: played unmuted to probe the browser's real
      // unmuted autoplay policy without making any audible sound.
      silentWavUrl = encodePcmWavBlobUrl(8000, 320, null);
      return silentWavUrl;
    }

    function getAudioEl() {
      if (audioEl) return audioEl;
      if (typeof window === 'undefined' || typeof window.Audio !== 'function') return null;
      var url = buildChimeWavBlobUrl();
      if (!url) return null;
      try {
        var el = new window.Audio(url);
        el.preload = 'auto';
        try { el.playsInline = true; } catch (e) { }
        try { el.setAttribute('playsinline', ''); } catch (e) { }
        audioEl = el;
        return audioEl;
      } catch (e) {
        return null;
      }
    }

    function getCtx() {
      var Ctx = (typeof window !== 'undefined') &&
        (window.AudioContext || window.webkitAudioContext);
      if (!Ctx) return null;
      if (!ctx || ctx.state === 'closed') {
        try {
          ctx = new Ctx();
          try {
            ctx.onstatechange = function () {
              if (ctx && ctx.state === 'running') audioBlocked = false;
              notifyState();
            };
          } catch (e2) { }
        } catch (e) { return null; }
      }
      return ctx;
    }

    function hasActive() {
      return Object.keys(activeIds).length > 0;
    }

    function scheduleWebAudioNotes(c) {
      var freqs = [880, 1174.66, 1318.51];
      var base = c.currentTime + 0.01;
      for (var i = 0; i < freqs.length; i++) {
        var t0 = base + i * 0.22;
        var osc = c.createOscillator();
        var gain = c.createGain();
        osc.type = 'triangle';
        if (osc.frequency && typeof osc.frequency.setValueAtTime === 'function') {
          osc.frequency.setValueAtTime(freqs[i], t0);
        } else {
          osc.frequency.value = freqs[i];
        }
        osc.connect(gain);
        gain.connect(c.destination);
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(0.5, t0 + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.19);
        osc.start(t0);
        osc.stop(t0 + 0.2);
      }
      lastChimeAt = Date.now();
    }

    function playWebAudio() {
      var c = getCtx();
      if (!c) return false;
      try {
        if (c.state !== 'running' && typeof c.resume === 'function') {
          pendingRing = true;
          notifyState();
          var p = c.resume();
          if (p && typeof p.then === 'function') {
            p.then(function () {
              if (c.state === 'running') {
                audioBlocked = false;
                pendingRing = false;
                scheduleWebAudioNotes(c);
                notifyState();
              }
            }).catch(function () { notifyState(); });
          }
          return false;
        }
        audioBlocked = false;
        pendingRing = false;
        scheduleWebAudioNotes(c);
        notifyState();
        return true;
      } catch (e) {
        return false;
      }
    }

    function playBurst(force) {
      if (!force && isQuiet()) return false;
      setPlaybackSession();
      playSeq += 1;

      // Primary path: HTMLAudioElement with blob: WAV — routes to iPad/iOS
      // media playback channel so timers ring even when Silent Mode is on.
      var el = getAudioEl();
      if (el && typeof el.play === 'function') {
        try {
          el.muted = false;
          el.volume = 1.0;
          try { el.currentTime = 0; } catch (e) { }
          var p = el.play();
          lastChimeAt = Date.now();
          if (p && typeof p.then === 'function') {
            p.then(function () {
              htmlUnlocked = true;
              audioBlocked = false;
              pendingRing = false;
              notifyState();
            }).catch(function () {
              // Blocked before first gesture or unsupported: try Web Audio.
              if (!playWebAudio()) {
                audioBlocked = true;
                pendingRing = true;
                notifyState();
              }
            });
          } else {
            htmlUnlocked = true;
            audioBlocked = false;
            pendingRing = false;
            notifyState();
          }
          return true;
        } catch (e) { /* fall through to Web Audio */ }
      }
      return playWebAudio();
    }

    function unlock() {
      setPlaybackSession();
      // Unlock HTMLAudioElement with a silent play-then-pause inside the user
      // gesture, guarded by playSeq so an explicit chime() is never cut off.
      var el = getAudioEl();
      if (el && !htmlUnlocked && typeof el.play === 'function') {
        var seq = playSeq;
        try {
          el.muted = true;
          var hp = el.play();
          if (hp && typeof hp.then === 'function') {
            hp.then(function () {
              htmlUnlocked = true;
              audioBlocked = false;
              if (playSeq === seq) {
                try { el.pause(); el.currentTime = 0; el.muted = false; } catch (e) { }
                if (pendingRing && hasActive()) {
                  pendingRing = false;
                  playBurst(false);
                }
              }
              notifyState();
            }).catch(function () {
              if (playSeq === seq) {
                try { el.muted = false; } catch (e) { }
              }
              notifyState();
            });
          } else {
            htmlUnlocked = true;
            audioBlocked = false;
            if (playSeq === seq) {
              try { el.pause(); el.currentTime = 0; el.muted = false; } catch (e) { }
            }
            notifyState();
          }
        } catch (e) {
          try { el.muted = false; } catch (e2) { }
        }
      }

      // Also unlock Web Audio (resuming both 'suspended' and WebKit 'interrupted').
      var c = getCtx();
      if (!c) return null;
      try {
        if (c.state !== 'running' && typeof c.resume === 'function') {
          var p = c.resume();
          if (p && typeof p.then === 'function') {
            p.then(function () {
              audioBlocked = false;
              if (pendingRing && hasActive()) {
                pendingRing = false;
                playBurst(false);
              }
              notifyState();
            }).catch(function () { notifyState(); });
          }
        }
        if (typeof c.createBuffer === 'function' && typeof c.createBufferSource === 'function') {
          var buf = c.createBuffer(1, 1, 22050);
          var src = c.createBufferSource();
          src.buffer = buf;
          src.connect(c.destination);
          if (typeof src.start === 'function') src.start(0);
        }
      } catch (e) { /* ignore unlock errors */ }
      return c;
    }

    function stopLoop() {
      if (repeatHandle !== null) {
        clearInterval(repeatHandle);
        repeatHandle = null;
      }
      pendingRing = false;
    }

    function ensureLoop() {
      if (repeatHandle !== null) return;
      repeatHandle = setInterval(function () {
        if (!hasActive() || isQuiet()) {
          stopLoop();
          return;
        }
        if (Date.now() - lastChimeAt >= REPEAT_MS - 150) {
          playBurst(false);
        }
      }, 1000);
    }

    function reconcile() {
      var now = Date.now();
      Object.keys(dismissedIds).forEach(function (k) {
        if (now - dismissedIds[k] > DISMISS_HOLD_MS) delete dismissedIds[k];
      });
      var union = {};
      var sources = Object.keys(bySource);
      for (var s = 0; s < sources.length; s++) {
        var map = bySource[sources[s]] || {};
        var keys = Object.keys(map);
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          if (!dismissedIds[k]) union[k] = 1;
        }
      }
      var hasNew = false;
      Object.keys(union).forEach(function (k) {
        if (!(k in activeIds)) {
          activeIds[k] = now;
          hasNew = true;
        }
      });
      Object.keys(activeIds).forEach(function (k) {
        if (!union[k]) delete activeIds[k];
      });
      if (!Object.keys(activeIds).length || !hasActive()) {
        stopLoop();
        return;
      }
      if (hasNew && now - lastChimeAt >= 500) {
        playBurst(false);
      }
      ensureLoop();
    }

    function syncExpired(ids, source) {
      var srcKey = String(source || 'default');
      var map = {};
      if (Array.isArray(ids)) {
        for (var i = 0; i < ids.length; i++) {
          if (ids[i] != null && ids[i] !== '') map[String(ids[i])] = 1;
        }
      }
      bySource[srcKey] = map;
      reconcile();
    }

    function dismiss(id) {
      if (id == null || id === '') return;
      var k = String(id);
      dismissedIds[k] = Date.now();
      delete activeIds[k];
      Object.keys(bySource).forEach(function (s) {
        if (bySource[s]) delete bySource[s][k];
      });
      if (!Object.keys(activeIds).length || !hasActive()) stopLoop();
    }

    function stop() {
      var now = Date.now();
      Object.keys(activeIds).forEach(function (k) { dismissedIds[k] = now; });
      activeIds = {};
      bySource = {};
      stopLoop();
    }

    // Keep lightweight gesture listeners on iPad-trusted activation events
    // (touchend, click, keydown). Do not unlock when clicking #timerTestSound
    // because that button immediately invokes chime() directly.
    if (typeof document !== 'undefined' && document.addEventListener) {
      var onGesture = function (ev) {
        if (ev && ev.target && ev.target.closest && ev.target.closest('#timerTestSound')) {
          return;
        }
        var needsHtml = !htmlUnlocked;
        var needsCtx = !ctx || ctx.state !== 'running';
        if (needsHtml || needsCtx || pendingRing) {
          unlock();
        }
      };
      ['touchend', 'click', 'keydown'].forEach(function (ev) {
        document.addEventListener(ev, onGesture, true);
      });
    }

    // Probe the browser's genuine unmuted autoplay policy once per page load
    // using an inaudible all-zero PCM WAV. Same-origin user navigation in
    // desktop browsers typically keeps unmuted autoplay allowed, so this avoids
    // showing a false "tap to enable sound" warning after switching tabs/pages.
    function probe() {
      if (probed || isUnlocked()) return;
      probed = true;
      var c = getCtx();
      if (c && c.state === 'running') {
        audioBlocked = false;
        notifyState();
        return;
      }
      if (typeof window !== 'undefined' && typeof window.Audio === 'function') {
        var url = buildSilentWavBlobUrl();
        if (url) {
          try {
            var probeEl = new window.Audio(url);
            probeEl.muted = false;
            probeEl.volume = 1.0;
            var p = probeEl.play();
            if (p && typeof p.then === 'function') {
              p.then(function () {
                htmlUnlocked = true;
                audioBlocked = false;
                try { probeEl.pause(); } catch (e) { }
                notifyState();
              }).catch(function () {
                if (!isUnlocked()) {
                  audioBlocked = true;
                  notifyState();
                }
              });
              return;
            } else {
              htmlUnlocked = true;
              audioBlocked = false;
              try { probeEl.pause(); } catch (e) { }
              notifyState();
              return;
            }
          } catch (e) { /* fall through */ }
        }
      }
      if (c && c.state !== 'running' && !isUnlocked()) {
        audioBlocked = true;
        notifyState();
      }
    }

    return {
      unlock: unlock,
      probe: probe,
      chime: function () {
        setPlaybackSession();
        // Play directly on the gesture without muted-unlock pause racing it.
        var ok = playBurst(true);
        // Also warm up Web Audio in case anything falls back to it later.
        var c = getCtx();
        if (c && c.state !== 'running' && typeof c.resume === 'function') {
          try { c.resume().catch(function () { }); } catch (e) { }
        }
        return ok;
      },
      syncExpired: syncExpired,
      dismiss: dismiss,
      stop: stop,
      isQuiet: isQuiet,
      isUnlocked: isUnlocked,
      isBlocked: isBlocked,
      isPendingRing: function () { return !!pendingRing; },
      onStateChange: function (fn) {
        if (typeof fn === 'function' && stateListeners.indexOf(fn) === -1) {
          stateListeners.push(fn);
        }
      }
    };
  })();

  // Update every active-timer badge in the navbar / hamburger / sub-pill bar.
  // Shows active count in primary blue while running, and switches to flashing
  // danger red when one or more timers have finished.
  function updateTimersNavBadge(totalCount, expiredCount) {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    var badges = document.querySelectorAll('[data-timers-nav-badge]');
    if (!badges.length) return;
    var n = Number(totalCount) || 0;
    var exp = Number(expiredCount) || 0;
    for (var i = 0; i < badges.length; i++) {
      var el = badges[i];
      if (n <= 0) {
        el.classList.add('d-none');
        el.classList.remove('text-bg-primary', 'text-bg-danger', 'pr-timers-nav-badge-expired');
        el.textContent = '0';
      } else {
        el.textContent = String(n);
        el.classList.remove('d-none');
        if (exp > 0) {
          el.classList.remove('text-bg-primary');
          el.classList.add('text-bg-danger', 'pr-timers-nav-badge-expired');
          el.title = exp === 1 ? '1 timer done' : (exp + ' timers done');
        } else {
          el.classList.remove('text-bg-danger', 'pr-timers-nav-badge-expired');
          el.classList.add('text-bg-primary');
          el.title = n === 1 ? '1 active timer' : (n + ' active timers');
        }
      }
    }
  }

  // Shared recipe-detail ingredient & instruction renderers used by both the
  // Cook and Recipes quick-view modals so both show identical Cook-tab-style
  // in-stock / staple / missing / expiring indicators and section headings.
  function renderRecipeStockBadges(d) {
    if (!d || !d.stock_checked) return '';
    var ings = Array.isArray(d.ingredients) ? d.ingredients : [];
    if (!ings.length) return '';
    var html = '';
    if (d.coverage != null) {
      var pct = Math.round((Number(d.coverage) || 0) * 100);
      var color = pct >= 90 ? 'success' : (pct >= 50 ? 'info' : 'warning');
      var extraCls = color === 'warning' ? ' text-dark' : '';
      html += '<span class="badge text-bg-' + color + extraCls + '">' + pct + '% in stock</span>';
    }
    var exp = Array.isArray(d.expiring_items_used) ? d.expiring_items_used : [];
    if (exp.length) {
      html += '<span class="badge text-bg-warning text-dark" title="Uses expiring: ' + esc(exp.join(', ')) + '">'
        + '<i class="bi bi-clock-history me-1"></i>' + exp.length + ' expiring soon</span>';
    }
    return html;
  }

  function formatMatchedStockHint(line, matchedNames) {
    if (!Array.isArray(matchedNames) || !matchedNames.length) return '';
    if (matchedNames.length === 1 &&
        String(matchedNames[0] || '').trim().toLowerCase() === String(line || '').trim().toLowerCase()) {
      return '';
    }
    var shown = matchedNames.slice(0, 3).map(function (n) { return esc(n); }).join(', ');
    var extra = matchedNames.length > 3 ? ' +' + (matchedNames.length - 3) : '';
    return ' <small class="pr-matched-stock">&rarr; ' + shown + extra + '</small>';
  }

  function renderRecipeIngredients(ingredients, sections, opts) {
    ingredients = Array.isArray(ingredients) ? ingredients : [];
    if (!ingredients.length) return '<li class="text-secondary">None listed</li>';
    sections = Array.isArray(sections) ? sections : [];
    opts = opts || {};
    var statuses = (opts.stockChecked && Array.isArray(opts.statuses)) ? opts.statuses : [];
    var addHandler = opts.addHandler ? String(opts.addHandler) : '';

    var html = '';
    var current = null;
    for (var i = 0; i < ingredients.length; i++) {
      var line = String(ingredients[i] || '');
      var sec = String(sections[i] || '').trim();
      if (sec && sec !== current) {
        html += '<li class="pr-ing-section-hdr" data-ing-text="' + esc(sec) + '">' + esc(sec) + '</li>';
      }
      current = sec;

      var st = statuses[i];
      var mainHtml;
      if (st && st.status) {
        var opt = !!st.optional;
        var hint = formatMatchedStockHint(line, st.matched_stock);
        if (st.status === 'expiring') {
          var expLbl = opt ? '(optional, expires soon)' : '(expires soon)';
          mainHtml = '<i class="bi bi-clock-history text-success flex-shrink-0" title="' + (opt ? 'Optional · in stock · expires soon' : 'In stock · expires soon') + '"></i>'
            + '<span>' + esc(line) + hint + ' <small class="text-success">' + expLbl + '</small></span>';
        } else if (st.status === 'in_stock') {
          mainHtml = '<i class="bi bi-check-circle-fill text-success flex-shrink-0" title="' + (opt ? 'Optional · in stock' : 'In stock') + '"></i>'
            + '<span>' + esc(line) + hint + (opt ? ' <small class="text-secondary">(optional)</small>' : '') + '</span>';
        } else if (st.status === 'staple') {
          var stLbl = opt ? '(optional, staple)' : '(staple)';
          mainHtml = '<i class="bi bi-box-seam text-info flex-shrink-0" title="' + (opt ? 'Optional pantry staple' : 'Pantry staple') + '"></i>'
            + '<span class="text-secondary">' + esc(line) + ' <small>' + stLbl + '</small></span>';
        } else if (st.status === 'on_shopping_list') {
          var shopLbl = opt ? '(optional, on shopping list)' : '(on shopping list)';
          mainHtml = '<i class="bi bi-cart-check-fill text-warning flex-shrink-0" title="' + (opt ? 'Optional · on shopping list (not in stock)' : 'On shopping list (not in stock)') + '"></i>'
            + '<span class="text-secondary">' + esc(line) + ' <small class="text-warning">' + shopLbl + '</small></span>';
        } else if (st.status === 'missing') {
          var missIcon = opt ? 'bi-plus-circle' : 'bi-cart-plus';
          var missTitle = opt ? 'Optional · not in stock' : 'Missing';
          var missLbl = opt ? '(optional)' : '(missing)';
          mainHtml = '<i class="bi ' + missIcon + ' text-secondary flex-shrink-0" title="' + missTitle + '"></i>'
            + '<span class="text-secondary">' + esc(line) + ' <small>' + missLbl + '</small></span>';
        } else {
          mainHtml = '<i class="bi bi-check-circle text-secondary flex-shrink-0" title="Always on hand"></i>'
            + '<span class="text-secondary">' + esc(line) + '</span>';
        }
      } else {
        mainHtml = '<i class="bi bi-dot text-secondary flex-shrink-0" aria-hidden="true"></i>'
          + '<span>' + esc(line) + '</span>';
      }

      var onListAlready = !!(st && st.status === 'on_shopping_list');
      var addBtn = (addHandler && !onListAlready)
        ? '<button type="button" class="btn btn-sm btn-outline-secondary py-0 px-1 flex-shrink-0" '
          + 'title="Add to shopping list" aria-label="Add ' + esc(line) + ' to shopping list" '
          + 'data-on-click="' + addHandler + '(' + escAttrJs(line) + ', this)">'
          + '<i class="bi bi-cart-plus"></i></button>'
        : '';

      html += '<li class="pr-ing-row" data-ing-text="' + esc(line) + '"'
        + (sec ? ' data-ing-section="' + esc(sec.replace(/:+\s*$/, '').trim()) + '"' : '') + '>'
        + '<span class="pr-ing-main">' + mainHtml + '</span>'
        + addBtn
        + '</li>';
    }
    return html;
  }

  function renderRecipeInstructions(instructions, sections) {
    instructions = Array.isArray(instructions) ? instructions : [];
    if (!instructions.length) return '<li class="text-secondary">None listed</li>';
    sections = Array.isArray(sections) ? sections : [];
    var html = '';
    var current = null;
    for (var i = 0; i < instructions.length; i++) {
      var step = String(instructions[i] || '');
      var sec = String(sections[i] || '').trim();
      if (sec && sec !== current) {
        html += '<li class="list-unstyled fw-semibold mt-2">' + esc(sec) + '</li>';
      }
      current = sec;
      html += '<li>' + esc(step) + '</li>';
    }
    return html;
  }

  PR.clickById = clickById;
  PR.hideById = hideById;
  PR.setValueById = setValueById;
  PR.setTextById = setTextById;
  PR.esc = esc;
  PR.escAttrJs = escAttrJs;
  PR.escAttrJsStr = escAttrJsStr;
  PR.fetchJSON = fetchJSON;
  PR.poller = poller;
  PR.loadImage = loadImage;
  PR.on = on;
  PR.parseAction = parse;
  PR.runAction = runAction;
  PR.timerAudio = timerAudio;
  PR.updateTimersNavBadge = updateTimersNavBadge;
  PR.renderRecipeIngredients = renderRecipeIngredients;
  PR.renderRecipeInstructions = renderRecipeInstructions;
  PR.renderRecipeStockBadges = renderRecipeStockBadges;

  if (typeof module !== 'undefined' && module.exports) module.exports = PR;
})();
