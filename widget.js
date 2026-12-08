/*!
 * website-chatbot-widget v1.0.0
 * A tiny, dependency-free FAQ chat widget for small-business websites.
 *
 * It answers ONLY from the FAQ list in its config. When it is not confident,
 * it says it doesn't know and offers hand-off buttons (Telegram / call /
 * WhatsApp) instead of inventing an answer. It needs no server and no API
 * key, and it keeps working offline once the script has loaded.
 *
 * Usage A — one script tag with an embedded JSON config:
 *   <script src="widget.js" data-config='{"businessName":"Fade & Co. Barbers",
 *     "faqs":[{"q":"What are your opening hours?","a":"Mon-Fri 9-6."}]}'
 *   ></script>
 *   (HTML-escape &, <, >, ' inside the attribute — the demo page's editor
 *    generates this tag for you.)
 *
 * Usage B — programmatic API:
 *   FAQWidget.init(config);      // start (or restart) the widget
 *   FAQWidget.update(config);    // live-apply new config, keep conversation
 *   FAQWidget.destroy();         // remove the widget from the page
 *   FAQWidget.open() / close() / toggle() / isOpen()
 *   FAQWidget.send(text)         // open + act as if a visitor typed this
 *   FAQWidget.matchQuestion(text, faqs?)  // the local matcher, for testing
 *   FAQWidget.getConfig()        // sanitised config currently in use
 *
 * Everything is rendered inside a Shadow DOM so host-site CSS cannot break
 * the widget and the widget cannot break the host site. All dynamic text is
 * inserted with textContent (never innerHTML), and all hand-off URLs are
 * rebuilt from validated username/phone digits only — raw URLs from config
 * are rejected, so javascript:/data: injection is not possible.
 *
 * MIT License — https://github.com/ViraBuilds/website-chatbot-widget
 */
(function () {
  'use strict';

  if (window.FAQWidget && window.FAQWidget.version) {
    return; // already loaded — never double-initialise
  }

  var VERSION = '1.0.0';
  var DEFAULT_ACCENT = '#4f46e5';
  var Z_INDEX = 2147483000;

  var LIMITS = {
    businessName: 80,
    greeting: 300,
    faqQ: 200,
    faqA: 1500,
    faqCount: 100,
    handoff: 64,
    accent: 9,
    workerUrl: 500,
    input: 500,
    answer: 1500,
  };

  /* ==========================================================================
   * 1. Text and colour helpers
   * ========================================================================== */

  function clampText(value, max) {
    if (typeof value !== 'string') return '';
    var cleaned = value
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u2028\u2029]/g, '')
      .trim();
    return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
  }

  function isValidHex(value) {
    return /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value);
  }

  function normalizeHex(value) {
    var v = clampText(value, LIMITS.accent);
    if (!isValidHex(v)) return '';
    v = v.toLowerCase();
    if (v.length === 4) {
      v = '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
    }
    return v;
  }

  function hexToRgb(hex) {
    var h = hex.replace('#', '');
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
    };
  }

  function relativeLuminance(hex) {
    var c = hexToRgb(hex);
    var a = [c.r, c.g, c.b].map(function (v) {
      v = v / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * a[0] + 0.7152 * a[1] + 0.0722 * a[2];
  }

  /** Black or white text on the accent colour, whichever contrasts more. */
  function contrastOn(hex) {
    return relativeLuminance(hex) > 0.4 ? '#1c1917' : '#ffffff';
  }

  function shadeHex(hex, factor) {
    var c = hexToRgb(hex);
    function f(v) {
      v = Math.round(Math.max(0, Math.min(255, v * factor)));
      return ('0' + v.toString(16)).slice(-2);
    }
    return '#' + f(c.r) + f(c.g) + f(c.b);
  }

  function rgbaFromHex(hex, alpha) {
    var c = hexToRgb(hex);
    return 'rgba(' + c.r + ',' + c.g + ',' + c.b + ',' + alpha + ')';
  }

  /* ==========================================================================
   * 2. Config sanitising + hand-off URL validation
   *
   * Hand-off links are NEVER taken as raw URLs from config. They are rebuilt
   * from validated usernames / phone digits only, so a malicious config value
   * like "javascript:alert(1)" simply yields no button.
   * ========================================================================== */

  /** Telegram username: 4-32 chars, starts with a letter, then letters/digits/_. */
  function buildTelegramLink(raw) {
    var v = clampText(raw, LIMITS.handoff).replace(/^@+/, '');
    if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(v)) return null;
    return 'https://t.me/' + v;
  }

  /** Phone: only digits, +, spaces, dots, brackets, hyphens allowed. */
  function buildPhoneLink(raw) {
    var v = clampText(raw, LIMITS.handoff);
    if (!v) return null;
    if (!/^\+?[0-9\s().-]{6,24}$/.test(v)) return null; // letters/colons/slashes reject
    var digits = v.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) return null;
    return 'tel:+' + digits;
  }

  /** WhatsApp: full international number, digits only after cleaning. */
  function buildWhatsAppLink(raw) {
    var v = clampText(raw, LIMITS.handoff);
    if (!v) return null;
    if (!/^\+?[0-9\s-]{6,24}$/.test(v)) return null;
    var digits = v.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) return null;
    if (digits[0] === '0') return null; // local format with leading zero is not routable on wa.me
    return 'https://wa.me/' + digits;
  }

  function defaultGreeting(businessName) {
    return (
      "Hi! I'm the FAQ assistant for " + businessName + '. Ask me a question — I answer ' +
      'only from the FAQ, and if I don\u2019t know, I\u2019ll point you to a human.'
    );
  }

  function sanitizeConfig(raw) {
    raw = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    var cfg = {};

    cfg.businessName = clampText(raw.businessName, LIMITS.businessName) || 'This business';
    cfg.greeting = clampText(raw.greeting, LIMITS.greeting) || defaultGreeting(cfg.businessName);

    cfg.faqs = [];
    var list = Array.isArray(raw.faqs) ? raw.faqs : [];
    for (var i = 0; i < list.length && cfg.faqs.length < LIMITS.faqCount; i++) {
      var item = list[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      var q = clampText(item.q, LIMITS.faqQ);
      var a = clampText(item.a, LIMITS.faqA);
      if (q && a) cfg.faqs.push({ q: q, a: a });
    }

    cfg.telegram = clampText(raw.telegram, LIMITS.handoff);
    cfg.phone = clampText(raw.phone, LIMITS.handoff);
    cfg.whatsapp = clampText(raw.whatsapp, LIMITS.handoff);
    cfg.links = {
      telegram: buildTelegramLink(cfg.telegram),
      phone: buildPhoneLink(cfg.phone),
      whatsapp: buildWhatsAppLink(cfg.whatsapp),
    };

    cfg.accentColor = normalizeHex(raw.accentColor) || DEFAULT_ACCENT;
    cfg.position = raw.position === 'bottom-left' ? 'bottom-left' : 'bottom-right';

    // Optional AI hook: https-only. Anything else is ignored (local matching
    // keeps working either way).
    var wu = clampText(raw.workerUrl, LIMITS.workerUrl);
    cfg.workerUrl = /^https:\/\/\S+$/i.test(wu) ? wu : '';

    return cfg;
  }

  /* ==========================================================================
   * 3. Local FAQ matching (keyword + fuzzy, fully offline)
   *
   * Honest by design: every word of the visitor's question must match
   * something in the FAQ (token overlap, prefix or small edit distance) and
   * the average similarity must clear a confidence threshold. One unmatched
   * meaningful word ("dogs" in "do you sell gift cards for dogs?") is enough
   * to reject the match — that is what stops the widget from pretending.
   * ========================================================================== */

  var STOPWORDS = {};
  (
    'a an the and or but nor so yet because if then else when while of to in into on onto at by ' +
    'for with without about as from up down out off over under again once here there all any both ' +
    'each few more most other some such no not only own same than too very just also really quite ' +
    'pretty much many lots plenty kind sort type thing things stuff one another i me my myself we ' +
    'us our ours you your yours he him his she her hers it its they them their theirs what which ' +
    'who whom whose where why how is am are was were be been being do does did doing have has had ' +
    'having get gets got go goes going come comes came make makes made take takes taken want wants ' +
    'would could can will should shall may might must now need needs please sorry thanks thank hi hey hello yes ok ' +
    'dont cant wont doesnt didnt isnt arent wasnt werent couldnt shouldnt wouldnt im ive ill id ' +
    'youre youve youll theyre whats wheres whos hows lets thats theres heres aint its'
  )
    .split(' ')
    .forEach(function (w) {
      STOPWORDS[w] = true;
    });

  function normalizeText(s) {
    return String(s == null ? '' : s)
      .toLowerCase()
      .replace(/[\u2018\u2019\u02BC']/g, '')
      .replace(/[^a-z0-9-]+/g, ' ')
      .replace(/-{2,}/g, '-')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function tokenize(s) {
    return normalizeText(s)
      .split(' ')
      .map(function (t) {
        return t.replace(/^-+|-+$/g, '');
      })
      .filter(function (t) {
        return t.length >= 2 && !STOPWORDS[t];
      });
  }

  function editDistance(a, b) {
    if (a === b) return 0;
    var m = a.length;
    var n = b.length;
    if (!m) return n;
    if (!n) return m;
    var prev = new Array(n + 1);
    var cur = new Array(n + 1);
    for (var j = 0; j <= n; j++) prev[j] = j;
    for (var i = 1; i <= m; i++) {
      cur[0] = i;
      for (var k = 1; k <= n; k++) {
        var cost = a.charCodeAt(i - 1) === b.charCodeAt(k - 1) ? 0 : 1;
        cur[k] = Math.min(prev[k] + 1, cur[k - 1] + 1, prev[k - 1] + cost);
      }
      var tmp = prev;
      prev = cur;
      cur = tmp;
    }
    return prev[n];
  }

  /** 1 = identical, 0.9 = same word stem (prefix), 0.75 = close spelling, 0 = no. */
  function tokenSim(a, b) {
    if (a === b) return 1;
    var minL = Math.min(a.length, b.length);
    if (minL >= 4 && (a.indexOf(b) === 0 || b.indexOf(a) === 0)) return 0.9;
    var maxDist = a.length >= 8 || b.length >= 8 ? 2 : minL >= 5 ? 1 : 0;
    if (maxDist > 0 && Math.abs(a.length - b.length) <= maxDist && editDistance(a, b) <= maxDist) {
      return 0.75;
    }
    return 0;
  }

  function bestSim(t, tokensA, tokensB) {
    var best = 0;
    var i, s;
    if (tokensA) {
      for (i = 0; i < tokensA.length; i++) {
        s = tokenSim(t, tokensA[i]);
        if (s > best) best = s;
        if (best === 1) return 1;
      }
    }
    if (tokensB) {
      for (i = 0; i < tokensB.length; i++) {
        s = tokenSim(t, tokensB[i]);
        if (s > best) best = s;
        if (best === 1) return 1;
      }
    }
    return best;
  }

  function buildIndex(faqs) {
    return (faqs || []).map(function (f) {
      return { faq: f, qTokens: tokenize(f.q), aTokens: tokenize(f.a) };
    });
  }

  /**
   * Scores one FAQ against tokenized input.
   * conf: confidence — 0 unless EVERY input token matched the FAQ (>= 0.3
   *       similarity each) AND the average similarity is high. This is the
   *       value compared against MATCH_THRESHOLD.
   * raw:  plain average similarity, used only to rank "did you mean..." chips.
   */
  function scoreEntry(tokens, entry) {
    if (!tokens.length) return { conf: 0, raw: 0 };
    var sum = 0;
    var allMatched = true;
    for (var i = 0; i < tokens.length; i++) {
      var s = bestSim(tokens[i], entry.qTokens, entry.aTokens);
      sum += s;
      if (s < 0.3) allMatched = false;
    }
    var avg = sum / tokens.length;
    return { conf: allMatched ? avg : 0, raw: avg };
  }

  var MATCH_THRESHOLD = 0.45;
  var SUGGEST_THRESHOLD = 0.2;

  var GREET_RE = /^(good\s*(morning|afternoon|evening|day)|hi+|hey+|hello+|hiya|howdy|yo|greetings|sup)\b/;
  var THANKS_RE = /^(thanks|thank\s*you|thankyou|thx|ty|cheers|appreciated|appreciate\s*it|many\s*thanks)\b/;
  var PRAISE_RE = /^(ok|okay|cool|nice|great|awesome|perfect|brilliant|lovely)\b/;
  var BYE_RE = /^(bye+|goodbye|good\s*bye|see\s*ya+|cya)\b/;
  var GREET_SINGLE = {
    hi: 1, hii: 1, hiya: 1, hello: 1, hey: 1, heyy: 1, yo: 1, howdy: 1,
    sup: 1, greetings: 1, morning: 1, afternoon: 1, evening: 1, there: 1, bot: 1,
  };
  var THANKS_SINGLE = { thanks: 1, thank: 1, thx: 1, ty: 1, cheers: 1, appreciated: 1 };
  var HELP_WORDS = {
    help: 1, faq: 1, faqs: 1, question: 1, questions: 1, menu: 1,
    options: 1, support: 1, info: 1, topics: 1,
  };

  function stripPrefix(norm, re) {
    var m = norm.match(re);
    return m ? norm.slice(m[0].length).trim() : null;
  }

  /**
   * The local matcher. Returns one of:
   *  { kind: 'answer',  text, score }
   *  { kind: 'unknown', suggestions: [q, ...], score }
   *  { kind: 'greeting' | 'thanks' | 'praise' | 'bye' | 'help' | 'clarify' }
   */
  function matchAgainst(text, index) {
    var norm = normalizeText(text);
    if (!norm) return { kind: 'clarify' };

    var rest;
    rest = stripPrefix(norm, BYE_RE);
    if (rest !== null && !rest) return { kind: 'bye' };
    rest = stripPrefix(norm, THANKS_RE);
    if (rest !== null && !rest) return { kind: 'thanks' };
    rest = stripPrefix(norm, PRAISE_RE);
    if (rest !== null && !rest) return { kind: 'praise' };
    rest = stripPrefix(norm, GREET_RE);
    var strippedGreeting = false;
    if (rest !== null) {
      strippedGreeting = true;
      if (!rest) return { kind: 'greeting' };
      norm = rest;
    }

    var tokens = tokenize(norm);
    if (!tokens.length) return { kind: strippedGreeting ? 'greeting' : 'clarify' };
    if (tokens.every(function (t) { return GREET_SINGLE[t]; })) return { kind: 'greeting' };
    if (tokens.every(function (t) { return THANKS_SINGLE[t]; })) return { kind: 'thanks' };
    if (tokens.length === 1 && HELP_WORDS[tokens[0]]) return { kind: 'help' };

    // Drop a leading greeting word when a real question follows ("hi, hours?").
    if (tokens.length > 1 && GREET_SINGLE[tokens[0]]) tokens = tokens.slice(1);

    var best = null;
    var ranked = [];
    for (var i = 0; i < index.length; i++) {
      var sc = scoreEntry(tokens, index[i]);
      ranked.push({ entry: index[i], raw: sc.raw });
      if (sc.conf >= MATCH_THRESHOLD && (!best || sc.conf > best.conf)) {
        best = { entry: index[i], conf: sc.conf };
      }
    }

    if (best) {
      return { kind: 'answer', text: best.entry.faq.a, score: best.conf };
    }

    var suggestions = ranked
      .filter(function (r) { return r.raw >= SUGGEST_THRESHOLD; })
      .sort(function (a, b) { return b.raw - a.raw; })
      .slice(0, 3)
      .map(function (r) { return r.entry.faq.q; });

    return { kind: 'unknown', suggestions: suggestions, score: 0 };
  }

  /* ==========================================================================
   * 4. Widget UI (Shadow DOM)
   * ========================================================================== */

  var SVG = {
    open:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path></svg>',
    close:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>',
    send:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>',
    telegram:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>',
    phone:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg>',
    whatsapp:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path>' +
      '<path d="M10.5 8.2c.2-.5.4-.5.6-.5h.5c.2 0 .4 0 .6.5l1.2 2.8c.1.3 0 .6-.2.8l-.6.5c-.2.2-.2.4-.1.6.5 1 1.4 1.9 2.4 2.4.2.1.5.1.6-.1l.5-.6c.2-.2.5-.3.8-.2l2.8 1.2"></path></svg>',
  };

  var STYLE =
    ':host{all:initial}' +
    '*{box-sizing:border-box}' +
    '.wcb-launcher,.wcb-panel,.wcb-panel *{font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}' +

    '.wcb-launcher{position:fixed;bottom:18px;right:18px;width:56px;height:56px;border-radius:50%;' +
    'border:0;cursor:pointer;display:grid;place-items:center;background:var(--wcb-accent);' +
    'color:var(--wcb-accent-contrast);box-shadow:0 6px 20px rgba(0,0,0,.28);padding:0;' +
    'transition:transform .15s ease,box-shadow .15s ease;z-index:1}' +
    '.wcb-launcher:hover{transform:translateY(-2px);box-shadow:0 10px 26px rgba(0,0,0,.32)}' +
    '.wcb-launcher:active{transform:translateY(0) scale(.96)}' +
    '.wcb-launcher svg{width:26px;height:26px;display:block}' +
    '.wcb-launcher .wcb-ic-close{display:none}' +
    '.wcb-launcher[aria-expanded="true"] .wcb-ic-open{display:none}' +
    '.wcb-launcher[aria-expanded="true"] .wcb-ic-close{display:block}' +
    ':host([data-pos="bottom-left"]) .wcb-launcher{right:auto;left:18px}' +

    '.wcb-panel{position:fixed;bottom:84px;right:18px;width:min(370px,calc(100vw - 28px));' +
    'height:min(540px,calc(100vh - 110px));height:min(540px,calc(100dvh - 110px));' +
    'display:flex;flex-direction:column;background:#fff;color:#26221d;border-radius:16px;' +
    'overflow:hidden;box-shadow:0 18px 50px rgba(0,0,0,.30),0 2px 8px rgba(0,0,0,.12);' +
    'opacity:0;transform:translateY(10px) scale(.98);transform-origin:100% 100%;' +
    'transition:opacity .18s ease,transform .18s ease;z-index:2;margin:0}' +
    ':host([data-pos="bottom-left"]) .wcb-panel{right:auto;left:18px;transform-origin:0 100%}' +
    '.wcb-panel[hidden]{display:none}' +
    '.wcb-panel.wcb-open{opacity:1;transform:none}' +
    '@media (max-width:480px){' +
    '.wcb-panel{left:8px!important;right:8px!important;width:auto;border-radius:14px;' +
    'bottom:80px;height:calc(100vh - 98px);height:calc(100dvh - 98px)}}' +

    '.wcb-head{display:flex;align-items:center;gap:10px;padding:13px 12px 12px 16px;' +
    'background:var(--wcb-accent);color:var(--wcb-accent-contrast);flex:0 0 auto}' +
    '.wcb-head-txt{min-width:0;flex:1}' +
    '.wcb-title{margin:0;font-size:15px;font-weight:650;line-height:1.3;white-space:nowrap;' +
    'overflow:hidden;text-overflow:ellipsis}' +
    '.wcb-sub{margin:2px 0 0;font-size:12px;line-height:1.35;opacity:.85}' +
    '.wcb-close{flex:0 0 auto;width:36px;height:36px;border:0;border-radius:9px;' +
    'background:transparent;color:inherit;cursor:pointer;display:grid;place-items:center;padding:0}' +
    '.wcb-close:hover{background:rgba(255,255,255,.18)}' +
    '.wcb-close svg{width:18px;height:18px}' +

    '.wcb-log{flex:1 1 auto;overflow-y:auto;padding:14px 14px 6px;background:#f6f5f2;' +
    'display:flex;flex-direction:column;gap:10px;scrollbar-width:thin}' +
    '.wcb-row{display:flex;flex-direction:column;max-width:100%}' +
    '.wcb-row--user{align-items:flex-end}' +
    '.wcb-row--bot{align-items:flex-start}' +
    '.wcb-bubble{max-width:86%;padding:9px 12px;border-radius:14px;font-size:14px;line-height:1.5;' +
    'overflow-wrap:break-word;word-break:break-word;white-space:pre-wrap}' +
    '.wcb-bubble--bot{background:#fff;border:1px solid #e6e2da;color:#2a2622;border-bottom-left-radius:5px}' +
    '.wcb-bubble--user{background:var(--wcb-accent);color:var(--wcb-accent-contrast);border-bottom-right-radius:5px}' +

    '.wcb-handoff{display:flex;flex-wrap:wrap;align-items:center;gap:6px;max-width:94%;margin-top:2px}' +
    '.wcb-handoff-label{font-size:12px;color:#6f675c;margin-right:2px}' +
    '.wcb-hbtn{display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border-radius:999px;' +
    'border:1px solid var(--wcb-accent);background:#fff;color:var(--wcb-accent-dark);font-size:13px;' +
    'font-weight:550;text-decoration:none}' +
    '.wcb-hbtn:hover{background:var(--wcb-accent-soft)}' +
    '.wcb-hbtn svg{width:14px;height:14px}' +

    '.wcb-chips{flex:0 0 auto;display:flex;flex-wrap:wrap;gap:6px;padding:9px 12px;' +
    'border-top:1px solid #ece8e0;background:#fff;max-height:100px;overflow-y:auto}' +
    '.wcb-chips[hidden]{display:none}' +
    '.wcb-chip{border:1px solid #d9d2c6;background:#fff;color:#3c3730;font:inherit;font-size:13px;' +
    'padding:8px 12px;border-radius:999px;cursor:pointer;text-align:left;max-width:100%}' +
    '.wcb-chip:hover{border-color:var(--wcb-accent);color:var(--wcb-accent-dark);background:var(--wcb-accent-soft)}' +

    '.wcb-form{flex:0 0 auto;display:flex;gap:8px;padding:10px;background:#fff;border-top:1px solid #ece8e0}' +
    '.wcb-input{flex:1;min-width:0;font:inherit;font-size:14px;padding:10px 12px;border:1px solid #d9d2c6;' +
    'border-radius:11px;background:#fff;color:#26221d}' +
    '.wcb-input::placeholder{color:#9b9285}' +
    '.wcb-input:focus{border-color:var(--wcb-accent)}' +
    '.wcb-send{flex:0 0 auto;width:42px;height:42px;border:0;border-radius:11px;' +
    'background:var(--wcb-accent);color:var(--wcb-accent-contrast);cursor:pointer;' +
    'display:grid;place-items:center;padding:0}' +
    '.wcb-send:hover{background:var(--wcb-accent-dark)}' +
    '.wcb-send svg{width:18px;height:18px}' +
    '@media (max-width:480px){.wcb-input{font-size:16px}}' +

    '.wcb-foot{flex:0 0 auto;display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;' +
    'padding:8px 14px;font-size:12px;color:#6f675c;background:#fbfaf7;border-top:1px solid #ece8e0}' +
    '.wcb-foot[hidden]{display:none}' +
    '.wcb-flink{color:var(--wcb-accent-dark);font-weight:550;text-decoration:none;' +
    'display:inline-flex;align-items:center;gap:5px;padding:3px 2px}' +
    '.wcb-flink:hover{text-decoration:underline}' +
    '.wcb-flink svg{width:13px;height:13px}' +

    '.wcb-typing{display:inline-flex;gap:5px;align-items:center;padding:12px 14px}' +
    '.wcb-typing span{width:7px;height:7px;border-radius:50%;background:#a49a8b;' +
    'animation:wcbBlink 1.2s infinite}' +
    '.wcb-typing span:nth-child(2){animation-delay:.15s}' +
    '.wcb-typing span:nth-child(3){animation-delay:.3s}' +
    '@keyframes wcbBlink{0%,80%,100%{opacity:.3}40%{opacity:1}}' +

    '.wcb-launcher:focus-visible,.wcb-close:focus-visible,.wcb-send:focus-visible,' +
    '.wcb-chip:focus-visible,.wcb-hbtn:focus-visible,.wcb-flink:focus-visible,' +
    '.wcb-input:focus-visible{outline:2px solid #26221d;outline-offset:2px}' +
    '@media (prefers-reduced-motion:reduce){.wcb-launcher,.wcb-panel,.wcb-typing span' +
    '{transition:none!important;animation:none!important}}';

  /* --------------------------------------------------------------------------
   * Widget state
   * ------------------------------------------------------------------------ */

  var state = { host: null, root: null, els: null, cfg: null, index: [], open: false, chain: Promise.resolve() };
  var scriptTag = document.currentScript;

  function buildDom() {
    var host = document.createElement('div');
    host.className = 'website-chatbot-widget-host';
    host.style.cssText = 'position:fixed;width:0;height:0;overflow:visible;z-index:' + Z_INDEX + ';';
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML =
      '<style>' + STYLE + '</style>' +
      '<div class="wcb-panel" role="dialog" aria-modal="false" hidden>' +
      '<header class="wcb-head">' +
      '<div class="wcb-head-txt"><p class="wcb-title"></p><p class="wcb-sub"></p></div>' +
      '<button type="button" class="wcb-close" aria-label="Close chat">' + SVG.close + '</button>' +
      '</header>' +
      '<div class="wcb-log" role="log" aria-live="polite" aria-relevant="additions" aria-label="Conversation"></div>' +
      '<div class="wcb-chips" role="group" aria-label="Suggested questions" hidden></div>' +
      '<form class="wcb-form">' +
      '<input class="wcb-input" type="text" enterkeyhint="send" autocomplete="off" maxlength="' +
      LIMITS.input + '" placeholder="Ask a question\u2026" aria-label="Type your question">' +
      '<button type="submit" class="wcb-send" aria-label="Send message">' + SVG.send + '</button>' +
      '</form>' +
      '<footer class="wcb-foot" hidden><span class="wcb-foot-label">Need a human?</span>' +
      '<span class="wcb-foot-links"></span></footer>' +
      '</div>' +
      '<button type="button" class="wcb-launcher" aria-label="Open chat" aria-expanded="false" aria-haspopup="dialog">' +
      '<span class="wcb-ic-open">' + SVG.open + '</span>' +
      '<span class="wcb-ic-close">' + SVG.close + '</span>' +
      '</button>';

    (document.body || document.documentElement).appendChild(host);

    state.host = host;
    state.root = root;
    state.els = {
      panel: root.querySelector('.wcb-panel'),
      title: root.querySelector('.wcb-title'),
      sub: root.querySelector('.wcb-sub'),
      closeBtn: root.querySelector('.wcb-close'),
      log: root.querySelector('.wcb-log'),
      chips: root.querySelector('.wcb-chips'),
      form: root.querySelector('.wcb-form'),
      input: root.querySelector('.wcb-input'),
      sendBtn: root.querySelector('.wcb-send'),
      foot: root.querySelector('.wcb-foot'),
      footLinks: root.querySelector('.wcb-foot-links'),
      launcher: root.querySelector('.wcb-launcher'),
    };

    state.els.launcher.addEventListener('click', function () {
      state.open ? close() : open();
    });
    state.els.closeBtn.addEventListener('click', function () {
      close();
    });
    state.els.form.addEventListener('submit', function (e) {
      e.preventDefault();
      var text = state.els.input.value;
      state.els.input.value = '';
      queue(text);
    });
    state.els.chips.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.wcb-chip') : null;
      if (btn && btn.__q) queue(btn.__q);
    });

    // Keyboard: Esc closes from anywhere; Tab is trapped inside the open panel.
    root.addEventListener('keydown', function (e) {
      if (!state.open) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'Tab') {
        trapTab(e);
      }
    });
    state.docEsc = function (e) {
      if (state.open && e.key === 'Escape') {
        e.preventDefault();
        close();
      }
    };
    document.addEventListener('keydown', state.docEsc, true);

    // Keep the newest message in view when the layout changes (rotate,
    // on-screen keyboard, viewport resize).
    state.onResize = function () {
      if (state.open && state.els) {
        state.els.log.scrollTop = state.els.log.scrollHeight;
      }
    };
    window.addEventListener('resize', state.onResize);
  }

  function trapTab(e) {
    var focusables = [];
    var list = state.els.panel.querySelectorAll(
      'a[href],button:not([disabled]),input,textarea,[tabindex]:not([tabindex="-1"])'
    );
    for (var i = 0; i < list.length; i++) focusables.push(list[i]);
    if (!focusables.length) return;
    var active = state.root.activeElement;
    var idx = focusables.indexOf(active);
    if (e.shiftKey) {
      if (idx <= 0) {
        e.preventDefault();
        focusables[focusables.length - 1].focus();
      }
    } else if (idx === focusables.length - 1 || idx === -1) {
      e.preventDefault();
      focusables[0].focus();
    }
  }

  function applyConfig(raw) {
    state.cfg = sanitizeConfig(raw);
    state.index = buildIndex(state.cfg.faqs);
    if (!state.host) return;

    var cfg = state.cfg;
    var h = state.host;
    h.setAttribute('data-pos', cfg.position);
    h.style.setProperty('--wcb-accent', cfg.accentColor);
    h.style.setProperty('--wcb-accent-dark', shadeHex(cfg.accentColor, 0.82));
    h.style.setProperty('--wcb-accent-soft', rgbaFromHex(cfg.accentColor, 0.12));
    h.style.setProperty('--wcb-accent-contrast', contrastOn(cfg.accentColor));

    state.els.title.textContent = cfg.businessName;
    state.els.sub.textContent = 'Answers only from the FAQ \u00b7 says so when unsure';
    state.els.panel.setAttribute('aria-label', 'Chat with ' + cfg.businessName);
    state.els.input.placeholder = 'Ask ' + cfg.businessName + ' a question\u2026';
    state.els.input.maxLength = Math.min(LIMITS.input, 500);

    setHandoffLinks();
    refreshGreeting();
    renderChips(faqQuestions());
  }

  function faqQuestions() {
    return state.cfg.faqs.map(function (f) { return f.q; });
  }

  function refreshGreeting() {
    // While the conversation holds nothing but the greeting, live-update it.
    var log = state.els.log;
    var first = log.firstElementChild;
    if (state.greetingBubble && first === state.greetingRow && log.children.length === 1) {
      state.greetingBubble.textContent = state.cfg.greeting;
    }
  }

  function setHandoffLinks() {
    var links = state.cfg.links;
    var any = !!(links.telegram || links.phone || links.whatsapp);
    state.els.foot.hidden = !any;
    if (any) {
      state.els.footLinks.textContent = '';
      appendHandoffButtons(state.els.footLinks);
    }
  }

  /** Builds validated hand-off anchors using textContent only. */
  function appendHandoffButtons(container) {
    var links = state.cfg.links;
    var defs = [
      { key: 'telegram', label: 'Telegram', icon: SVG.telegram, aria: 'Chat with us on Telegram' },
      { key: 'phone', label: 'Call', icon: SVG.phone, aria: 'Call us by phone' },
      { key: 'whatsapp', label: 'WhatsApp', icon: SVG.whatsapp, aria: 'Chat with us on WhatsApp' },
    ];
    for (var i = 0; i < defs.length; i++) {
      var href = links[defs[i].key];
      if (!href) continue;
      var a = document.createElement('a');
      a.href = href;
      a.className = 'wcb-hbtn wcb-flink';
      a.setAttribute('aria-label', defs[i].aria);
      if (href.indexOf('https:') === 0) {
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
      }
      var spanIcon = document.createElement('span');
      spanIcon.style.cssText = 'display:inline-flex;width:14px;height:14px;';
      spanIcon.innerHTML = defs[i].icon; // constant, trusted markup only
      var spanLabel = document.createElement('span');
      spanLabel.textContent = defs[i].label;
      a.appendChild(spanIcon);
      a.appendChild(spanLabel);
      container.appendChild(a);
    }
    return container.children.length > 0;
  }

  /* ------------------------------- messages ------------------------------- */

  function addMsg(role, text, withHandoff) {
    var row = document.createElement('div');
    row.className = 'wcb-row wcb-row--' + role;
    var bubble = document.createElement('div');
    bubble.className = 'wcb-bubble wcb-bubble--' + role;
    bubble.textContent = text; // textContent only — config/user text can never inject HTML
    row.appendChild(bubble);

    if (withHandoff) {
      var links = state.cfg.links;
      if (links.telegram || links.phone || links.whatsapp) {
        var handoff = document.createElement('div');
        handoff.className = 'wcb-handoff';
        var label = document.createElement('span');
        label.className = 'wcb-handoff-label';
        label.textContent = 'Talk to a human:';
        handoff.appendChild(label);
        appendHandoffButtons(handoff);
        row.appendChild(handoff);
      }
    }

    state.els.log.appendChild(row);
    state.els.log.scrollTop = state.els.log.scrollHeight;
    // Re-scroll after layout settles (content height can change right after append).
    requestAnimationFrame(function () {
      if (state.els) state.els.log.scrollTop = state.els.log.scrollHeight;
    });
    return bubble;
  }

  function renderChips(questions) {
    var chips = state.els.chips;
    chips.textContent = '';
    if (!questions || !questions.length) {
      chips.hidden = true;
      return;
    }
    for (var i = 0; i < questions.length; i++) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wcb-chip';
      btn.textContent = questions[i];
      btn.__q = questions[i];
      btn.setAttribute('aria-label', 'Ask: ' + questions[i]);
      chips.appendChild(btn);
    }
    chips.hidden = false;
  }

  var typingRow = null;

  function showTyping() {
    hideTyping();
    typingRow = document.createElement('div');
    typingRow.className = 'wcb-row wcb-row--bot';
    var bubble = document.createElement('div');
    bubble.className = 'wcb-bubble wcb-bubble--bot wcb-typing';
    bubble.setAttribute('role', 'img');
    bubble.setAttribute('aria-label', 'Assistant is typing');
    for (var i = 0; i < 3; i++) bubble.appendChild(document.createElement('span'));
    typingRow.appendChild(bubble);
    state.els.log.appendChild(typingRow);
    state.els.log.scrollTop = state.els.log.scrollHeight;
  }

  function hideTyping() {
    if (typingRow && typingRow.parentNode) typingRow.parentNode.removeChild(typingRow);
    typingRow = null;
  }

  /* ----------------------------- answer flow ------------------------------ */

  var AI_TIMEOUT_MS = 15000;

  function fetchWithTimeout(url, options, ms) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = null;
    if (ctrl) {
      options.signal = ctrl.signal;
      timer = setTimeout(function () { ctrl.abort(); }, ms);
    }
    return fetch(url, options).finally(function () {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * Optional AI mode: ask the worker first (https-only URL, already validated
   * in the config). On ANY failure — network, timeout, bad payload, non-OK
   * status — fall back to the built-in local matcher. Without workerUrl the
   * widget is fully local and offline.
   */
  async function answerFor(text) {
    var cfg = state.cfg;
    if (cfg.workerUrl) {
      try {
        var res = await fetchWithTimeout(
          cfg.workerUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              question: text,
              faqs: cfg.faqs,
              businessName: cfg.businessName,
            }),
          },
          AI_TIMEOUT_MS
        );
        if (res.ok) {
          var data = await res.json();
          var answer = clampText(data && data.answer, LIMITS.answer);
          if (answer) {
            if (data.known === false) return { kind: 'unknown', suggestions: faqQuestions().slice(0, 3), score: 0 };
            return { kind: 'answer', text: answer, score: 1 };
          }
        }
        // fall through to local matching on any malformed/error response
      } catch (err) {
        // network error / timeout / invalid JSON -> local matching
      }
    }
    return matchAgainst(text, state.index);
  }

  /** "Fade & Co. Barbers" -> "Fade & Co. Barbers\u2019s"; avoids "Barbers\u2019s" vs "Barbers's" oddities for names ending in s. */
  function possessive(name) {
    return /[sS]$/.test(name) ? name + '\u2019' : name + '\u2019s';
  }

  function unknownText() {
    var cfg = state.cfg;
    var hasLinks = cfg.links.telegram || cfg.links.phone || cfg.links.whatsapp;
    if (!cfg.faqs.length) {
      return hasLinks
        ? 'I don\u2019t know the answer to that yet \u2014 there are no FAQ entries configured for ' +
            cfg.businessName + '. You can reach a human here:'
        : 'I don\u2019t know the answer to that yet \u2014 there are no FAQ entries configured for ' +
            cfg.businessName + '.';
    }
    return hasLinks
      ? 'I don\u2019t know the answer to that yet \u2014 I only answer from ' + possessive(cfg.businessName) +
        ' FAQ, and I won\u2019t guess. You can reach a human here:'
      : 'I don\u2019t know the answer to that yet \u2014 I only answer from ' + possessive(cfg.businessName) +
        ' FAQ, and I won\u2019t guess. Try rephrasing, or pick one of the suggestions below.';
  }

  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function handle(text) {
    addMsg('user', text);
    showTyping();
    var startedAt = Date.now();
    return answerFor(text)
      .catch(function () {
        return { kind: 'unknown', suggestions: [], score: 0 };
      })
      .then(function (res) {
        // Keep the typing indicator perceptible for instant local answers.
        return delay(Math.max(0, 500 - (Date.now() - startedAt))).then(function () { return res; });
      })
      .then(function (res) {
        hideTyping();
        renderAnswer(res);
      });
  }

  function renderAnswer(res) {
    var cfg = state.cfg;
    switch (res.kind) {
      case 'answer':
        addMsg('bot', res.text);
        break;
      case 'greeting':
        addMsg('bot', 'Hi again! What would you like to know about ' + cfg.businessName + '?');
        break;
      case 'thanks':
        addMsg('bot', 'You\u2019re welcome! If there\u2019s anything else about ' + cfg.businessName + ', just ask.');
        break;
      case 'praise':
        addMsg('bot', 'Thanks! Anything else I can help with about ' + cfg.businessName + '?');
        break;
      case 'bye':
        addMsg('bot', 'Goodbye \u2014 thanks for visiting ' + cfg.businessName + '!');
        break;
      case 'help':
        addMsg('bot', 'I can answer questions from ' + cfg.businessName +
          '\u2019s FAQ \u2014 tap a suggestion below, or type your own question.');
        renderChips(faqQuestions());
        break;
      case 'clarify':
        addMsg('bot', 'Could you phrase that as a question? Tap a suggestion below, or type it here.');
        break;
      default:
        // 'unknown': the honest answer. Never invent \u2014 offer a human instead.
        addMsg('bot', unknownText(), true);
        if (res.suggestions && res.suggestions.length) {
          renderChips(res.suggestions);
        }
        break;
    }
  }

  function queue(text) {
    var t = clampText(text, LIMITS.input);
    if (!t || !state.els) return;
    state.chain = state.chain
      .then(function () { return handle(t); })
      .catch(function () { hideTyping(); });
  }

  /* --------------------------- open / close ------------------------------- */

  function open() {
    if (!state.els || state.open) return;
    state.open = true;
    var p = state.els.panel;
    p.hidden = false;
    // Double rAF so the transition runs after display flips.
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        p.classList.add('wcb-open');
      });
    });
    state.els.launcher.setAttribute('aria-expanded', 'true');
    state.els.launcher.setAttribute('aria-label', 'Close chat');
    state.els.log.scrollTop = state.els.log.scrollHeight;
    setTimeout(function () {
      if (state.open && state.els) state.els.input.focus();
    }, 180);
  }

  function close() {
    if (!state.els || !state.open) return;
    state.open = false;
    state.els.panel.classList.remove('wcb-open');
    state.els.launcher.setAttribute('aria-expanded', 'false');
    state.els.launcher.setAttribute('aria-label', 'Open chat');
    var host = state.host;
    setTimeout(function () {
      if (host && host.isConnected && !state.open && state.els) state.els.panel.hidden = true;
    }, 200);
    state.els.launcher.focus(); // focus returns to the launcher button
  }

  function destroy() {
    document.removeEventListener('keydown', state.docEsc, true);
    window.removeEventListener('resize', state.onResize);
    if (state.host && state.host.parentNode) state.host.parentNode.removeChild(state.host);
    state = { host: null, root: null, els: null, cfg: null, index: [], open: false, chain: Promise.resolve() };
  }

  /* ------------------------------ public API ------------------------------ */

  function init(config) {
    destroy();
    buildDom();
    applyConfig(config || {});
    state.greetingRow = state.els.log.firstElementChild;
    state.greetingBubble = addMsg('bot', state.cfg.greeting);
    state.greetingRow = state.els.log.firstElementChild;
  }

  function update(config) {
    if (!state.els) {
      init(config);
      return;
    }
    applyConfig(config);
  }

  window.FAQWidget = {
    version: VERSION,
    init: init,
    update: update,
    destroy: destroy,
    open: open,
    close: close,
    toggle: function () { state.open ? close() : open(); },
    isOpen: function () { return !!state.open; },
    send: function (text) { open(); queue(text); },
    matchQuestion: function (text, faqs) {
      return matchAgainst(text, buildIndex(Array.isArray(faqs) ? faqs : (state.cfg ? state.cfg.faqs : [])));
    },
    getConfig: function () {
      return state.cfg ? JSON.parse(JSON.stringify(state.cfg)) : null;
    },
  };

  /* ------------------- auto-init from the script tag ---------------------- */

  function bootFromTag() {
    if (!scriptTag) return;
    var attr = scriptTag.getAttribute('data-config');
    if (!attr) return;
    var cfg;
    try {
      cfg = JSON.parse(attr);
    } catch (err) {
      console.error(
        '[website-chatbot-widget] data-config is not valid JSON \u2014 the widget did not start. ' +
          'Fix the attribute or call FAQWidget.init(config) manually.'
      );
      return;
    }
    init(cfg);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootFromTag);
  } else {
    bootFromTag();
  }
})();
