

(function init() {
  console.log('[Tark Agent] Content script active.');


  if (window.__tark_listener_registered) {
    return;
  }
  window.__tark_listener_registered = true;


  const reportContentError = (source, err) => {
    if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return false;
    try {
      chrome.runtime.sendMessage({
        action: 'CLIENT_ERROR',
        payload: {
          source: `content:${source}`,
          message: (err && err.message) || String(err),
          stack: (err && err.stack) || null
        }
      });
      return true;
    } catch {
      return false;
    }
  };


  const OWN_SCRIPT = /chrome-extension:\/\//;
  window.addEventListener('error', (event) => {
    const stack = (event.error && event.error.stack) || '';
    if (!OWN_SCRIPT.test(String(event.filename || '')) && !OWN_SCRIPT.test(stack)) return;
    reportContentError(window.location.href, event.error || event.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    const stack = (event.reason && event.reason.stack) || '';
    if (!OWN_SCRIPT.test(stack)) return;
    reportContentError(window.location.href, event.reason);
  });


  function isTarkUiNode(node) {
    for (let cur = node, depth = 0; cur && depth < 16; depth++) {
      if (cur.nodeType === 1) {
        if (typeof cur.id === 'string' && cur.id.startsWith('tark-')) return true;
        const cls = typeof cur.className === 'string'
          ? cur.className
          : (typeof cur.getAttribute === 'function' ? String(cur.getAttribute('class') || '') : '');
        if (/(?:^|\s)tark-/.test(cls)) return true;
        if (typeof cur.getAttribute === 'function' && cur.getAttribute('data-tark-ui') === '1') return true;
      }
      cur = cur.parentNode || cur.host || null;
    }
    return false;
  }


  function isRecordFromTarkUi(rec, highlightTargets) {
    if (!rec) return true;
    if (isTarkUiNode(rec.target)) return true;
    if (rec.type === 'attributes') {
      if (rec.attributeName === 'data-tark-highlight') return true;
      if (rec.attributeName === 'style' && highlightTargets.has(rec.target)) return true;
      return false;
    }
    if (rec.type === 'childList') {
      const added = rec.addedNodes ? rec.addedNodes.length : 0;
      const removed = rec.removedNodes ? rec.removedNodes.length : 0;
      if (added + removed === 0) return false;
      for (let i = 0; i < added; i++) {
        if (!isTarkUiNode(rec.addedNodes[i])) return false;
      }
      for (let i = 0; i < removed; i++) {
        if (!isTarkUiNode(rec.removedNodes[i])) return false;
      }
      return true;
    }
    return false;
  }


  window.__tark_mutations = 0;
  window.__tark_last_mutation = Date.now();
  try {
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      const observer = new MutationObserver((records) => {
        let realMutation = !Array.isArray(records) || records.length === 0;
        if (Array.isArray(records) && records.length > 0) {
          const highlightTargets = new Set();
          for (let i = 0; i < records.length; i++) {
            const r = records[i];
            if (r && r.type === 'attributes' && r.attributeName === 'data-tark-highlight' && r.target) {
              highlightTargets.add(r.target);
            }
          }
          for (let i = 0; i < records.length; i++) {
            if (!isRecordFromTarkUi(records[i], highlightTargets)) {
              realMutation = true;
              break;
            }
          }
        }
        if (!realMutation) return;
        window.__tark_mutations = (window.__tark_mutations || 0) + 1;
        window.__tark_last_mutation = Date.now();
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true
      });
    }
  } catch {
    window.__tark_mutations = 0;
  }

  function describeElement(el) {
    if (!el || el.nodeType !== 1) return 'unknown';
    const tag = el.tagName.toLowerCase();
    let desc = tag;
    if (el.id) desc += `#${el.id}`;
    else if (el.className && typeof el.className === 'string') {
      const cls = el.className.trim().split(/\s+/).slice(0, 2).join('.');
      if (cls) desc += `.${cls}`;
    }

    const preferredAria = String(preferredAriaLabelOf(el) || '').replaceAll(/\s+/g, ' ').trim();
    const assoc = preferredAria ? '' : associatedLabelTextOf(el);
    let text = preferredAria || assoc;
    if (!text && !isMaskedField(el)) {
      text = tag === 'select'
        ? selectedOptionTextOf(el, 30)
        : (typeof el.innerText === 'string' ? el.innerText : (el.textContent || '')).trim().replaceAll(/\s+/g, ' ');
      if (!text && tag !== 'iframe' && typeof el.getAttribute === 'function') {
        text = String(el.getAttribute('title') || '').trim().replaceAll(/\s+/g, ' ');
      }
    }
    text = text.slice(0, 30);
    if (text) desc += ` "${text}"`;
    return desc;
  }


  function shadowRootOf(el) {
    const api = typeof chrome !== 'undefined' ? chrome.dom : undefined;
    if (api && typeof api.openOrClosedShadowRoot === 'function') {
      let sr;
      try {
        sr = api.openOrClosedShadowRoot(el);
      } catch {
        sr = null;
      }
      if (sr) return sr;
    }
    return el.shadowRoot || null;
  }

  function descendShadowPoint(hit, x, y) {
    let cur = hit;
    for (let depth = 0; cur && depth < 32; depth++) {
      const sr = shadowRootOf(cur);
      if (!sr || typeof sr.elementFromPoint !== 'function') break;
      const inner = sr.elementFromPoint(x, y);
      if (!inner || inner === cur) break;
      cur = inner;
    }
    return cur;
  }


  function deepElementFromPoint(x, y) {
    if (typeof document.elementFromPoint !== 'function') return null;
    return descendShadowPoint(document.elementFromPoint(x, y), x, y);
  }


  const TOOLTIP_INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'IFRAME']);
  const TOOLTIP_INTERACTIVE_ROLES = new Set([
    'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'tab', 'checkbox', 'radio', 'switch', 'textbox', 'combobox', 'listbox', 'menu'
  ]);
  const TOOLTIP_INTERACTIVE_DESC_SEL = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="listbox"], [role="menu"], [tabindex]:not([tabindex="-1"]), [contenteditable]';
  const TOOLTIP_DIALOG_SEL = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog';
  const TOOLTIP_WRAPPER_RE = /(?:^|[\s_-])(?:has|with)[_-]?tooltip|tooltip[_-]?(?:trigger|wrapper|provider|anchor|target|host|container)/i;
  const TOOLTIP_TOKEN_RE = /(?:^|[\s_-])(?:tooltip|tippy)(?:$|[\s_-])/i;

  function classStringOf(node) {
    if (!node) return '';
    if (typeof node.getAttribute === 'function') {
      const cls = node.getAttribute('class');
      if (typeof cls === 'string') return cls;
    }
    if (typeof node.className === 'string') return node.className;
    if (node.className && typeof node.className.baseVal === 'string') return node.className.baseVal;
    return '';
  }

  function isInteractiveSelf(node) {
    if (!node || node.nodeType !== 1) return false;
    const tag = String(node.tagName || '').toUpperCase();
    if (TOOLTIP_INTERACTIVE_TAGS.has(tag)) return true;
    if (isMaskedField(node)) return true;
    const role = typeof node.getAttribute === 'function' ? String(node.getAttribute('role') || '').trim().toLowerCase() : '';
    return Boolean(role && TOOLTIP_INTERACTIVE_ROLES.has(role));
  }

  function isNonBlockingTooltip(el) {
    if (!el || typeof el.closest !== 'function' || isInteractiveSelf(el)) return false;
    let tip = el.closest('[role="tooltip"]');
    let matchedByClass = false;
    if (!tip) {
      tip = el.closest('[data-tooltip], [data-tippy-root], [data-radix-popper-content-wrapper], [data-floating-ui-portal]');
    }
    if (!tip) {
      let cur = el;
      for (let d = 0; cur && d < 4 && cur !== document.body && cur !== document.documentElement; d++) {
        const tokens = `${cur.id || ''} ${classStringOf(cur)}`;
        if (TOOLTIP_TOKEN_RE.test(tokens) && !TOOLTIP_WRAPPER_RE.test(tokens)) {
          tip = cur;
          matchedByClass = true;
          break;
        }
        cur = cur.parentElement;
      }
    }
    if (!tip) return false;
    if (isInteractiveSelf(tip)) return false;
    if (typeof tip.closest === 'function' && tip.closest(TOOLTIP_DIALOG_SEL)) return false;
    if (typeof tip.querySelector === 'function' && tip.querySelector(TOOLTIP_INTERACTIVE_DESC_SEL)) return false;
    if (matchedByClass && typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      let style;
      try { style = window.getComputedStyle(tip); } catch { style = null; }
      const pos = style && style.position;
      if (pos === 'static' || pos === 'relative' || pos === 'sticky') return false;
    }
    return true;
  }

  function pierceNonBlockingHit(x, y, initialHit) {
    let hit = initialHit;
    const initialFacts = securityFactsOf(initialHit);
    const canPierce = Boolean(
      initialHit
      && !isMaskedField(initialHit)
      && !initialFacts.isSubmitControl
      && initialHit.tagName !== 'IFRAME'
      && (isTarkUiNode(initialHit) || isPointerEventsNone(initialHit) || isNonBlockingTooltip(initialHit))
    );
    if (canPierce && typeof document.elementsFromPoint === 'function') {
      let stack;
      try { stack = document.elementsFromPoint(x, y) || []; } catch { stack = []; }
      for (let i = 0; i < stack.length; i++) {
        const cand = descendShadowPoint(stack[i], x, y);
        if (!cand) continue;
        if (isTarkUiNode(cand) || isPointerEventsNone(cand) || isNonBlockingTooltip(cand)) continue;
        hit = cand;
        break;
      }
    }
    return hit;
  }

  function isAcceptedHit(target, hit) {
    if (!hit || !target) return false;
    if (hit === target) return true;
    if (typeof target.contains === 'function' && target.contains(hit)) return true;
    if (typeof hit.contains === 'function' && hit.contains(target)) return true;
    if (hit.shadowRoot && typeof hit.shadowRoot.contains === 'function' && hit.shadowRoot.contains(target)) return true;
    if (composedContains(hit, target) || composedContains(target, hit)) return true;
    if (hit.tagName === 'IFRAME') return true;
    if (isLabelForTarget(target, hit)) return true;
    if (isSameCodeEditor(target, hit)) return true;
    if (isSameInteractiveParent(target, hit)) return true;
    if (isPointerEventsNone(hit)) return true;

    return false;
  }


  function isLabelForTarget(target, hit) {
    if (!hit || typeof hit.closest !== 'function') return false;
    const lbl = hit.closest('label');
    return Boolean(lbl && lbl.control === target);
  }

  function isSameCodeEditor(target, hit) {
    if (!target || !hit || typeof target.closest !== 'function' || typeof hit.closest !== 'function') return false;
    const sel = '.monaco-editor, .CodeMirror, .cm-editor, .ace_editor';
    const tEd = target.closest(sel);
    if (!tEd) return false;
    return hit.closest(sel) === tEd;
  }


  function isSameInteractiveParent(target, hit) {
    if (!target || !hit || typeof target.closest !== 'function' || typeof hit.closest !== 'function') return false;
    const interactiveSel = 'a, button, [role="button"], [role="link"], label, select, input, textarea, summary';
    const targetParent = target.closest(interactiveSel);
    const hitParent = hit.closest(interactiveSel);
    return Boolean(targetParent && hitParent && (
      targetParent === hitParent
      || (typeof targetParent.contains === 'function' && targetParent.contains(hitParent))
      || (typeof hitParent.contains === 'function' && hitParent.contains(targetParent))
    ));
  }


  function isPointerEventsNone(el) {
    if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
    let style;
    try { style = window.getComputedStyle(el); } catch { style = null; }
    return Boolean(style && style.pointerEvents === 'none');
  }

  function composedContains(outer, inner) {
    for (let node = inner, depth = 0; node && depth < 4096; depth++) {
      if (node === outer) return true;
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      node = node.parentNode || (root && root.host) || null;
    }
    return false;
  }

  function hashString(str) {
    let h = 2_166_136_261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 16_777_619) >>> 0;
    }
    return h.toString(16);
  }


  const LAYOUT_GRID_PX = 16;


  function layoutParts(nodes) {
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const grid = (v) => Math.round(v / LAYOUT_GRID_PX);
    const out = [];
    for (let i = 0; i < nodes.length && out.length < 300; i++) {
      const el = nodes[i];
      if (isTarkUiNode(el)) continue;
      if (typeof el.closest === 'function' && el.closest('[role="tooltip"], [role="status"], [role="alert"], [role="progressbar"], [aria-hidden="true"], textarea.inputarea, .ace_text-input, .inline-progress-widget, .monaco-hover, .suggest-widget')) continue;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        let style;
        try { style = window.getComputedStyle(el); } catch { style = null; }
        if (style && (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0 || style.pointerEvents === 'none')) continue;
      }
      if (typeof el.getBoundingClientRect !== 'function') continue;
      let r;
      try { r = el.getBoundingClientRect(); } catch { continue; }
      if (!r || r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) continue;
      const tag = String(el.tagName || '').toLowerCase();
      const role = (typeof el.getAttribute === 'function' && el.getAttribute('role')) || tag;
      out.push(`${tag}:${role}:${grid(r.left)},${grid(r.top)},${grid(r.width)},${grid(r.height)}`);
    }
    return out;
  }

  function getLightPageSignature(wordsToLookFor) {
    const pageText = window.domCompressor ? window.domCompressor.extractPageText() : (document.body ? document.body.innerText : '');
    const normText = (pageText || '').replaceAll(/\s+/g, ' ').trim().slice(0, 2000);
    const textHash = hashString(normText);

    const interactiveSel = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [tabindex]:not([tabindex="-1"])';
    const nodes = document.querySelectorAll(interactiveSel);
    const parts = [];
    let count = 0;

    for (let i = 0; i < nodes.length && count < 150; i++) {
      const el = nodes[i];
      if (el.offsetParent === null && el.offsetWidth === 0 && el.offsetHeight === 0) continue;
      count++;
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || tag;
      const label = (el.getAttribute('aria-label') || el.innerText || el.value || el.placeholder || '').slice(0, 40).trim();
      parts.push(`${tag}:${role}:${label}`);
    }

    const interactiveHash = hashString(parts.join(';'));


    const layoutHash = hashString(layoutParts(nodes).join(';'));
    const priceRegex = /[€$£¥₹]\s?\d|\d\s?(?:[€$£¥₹]|EUR\b|USD\b|GBP\b)/gi;
    const priceMatches = (pageText || '').match(priceRegex);
    const priceHits = priceMatches ? priceMatches.length : 0;

    let visibleWords = [];
    if (Array.isArray(wordsToLookFor) && wordsToLookFor.length > 0) {
      const lower = (pageText || '').toLowerCase();
      visibleWords = wordsToLookFor.filter(w => typeof w === 'string' && lower.includes(w.toLowerCase()));
    }

    return {
      url: window.location.href,
      title: document.title,
      elementCount: count,
      interactiveHash,
      textHash,
      layoutHash,
      scrollY: Math.round(window.scrollY || 0),
      priceHits,
      visibleWords
    };
  }


  const DIFF_MAX_CHARS = 400;
  const LINE_MAX_CHARS = 200;


  function deepActiveElement() {
    let el = document.activeElement;
    for (let depth = 0; el && depth < 32; depth++) {
      const sr = shadowRootOf(el);
      if (!sr || !sr.activeElement || sr.activeElement === el) break;
      el = sr.activeElement;
    }
    if (!el) return null;
    if (el === document.body || el === document.documentElement) {
      const designModeOn = String(document.designMode || '').toLowerCase() === 'on';
      return (el.isContentEditable === true || designModeOn) ? el : null;
    }
    return el;
  }

  const NOT_TEXT_INPUTS = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color', 'hidden']);


  const CC_TOKEN_RE = /(?:^|[^a-z0-9])cc[-_ ]?(?:number|num|no|csc|cvv|cvc|exp|expiry|expiration|name|given|family|type)/i;
  const CC_FIELD_RE = /(?:^|[^a-z0-9])(?:cvv|cvc|csc|kreditkarte|kreditkarten|cardnumber|cardnum|cardholder)(?:[^a-z0-9]|$)/i;
  const CC_WORD_RE = /(?:credit|debit|payment|bank)[-_ ]?card|card[-_ ]?(?:no|num|number|exp|expiry|expiration|month|year|cvv|cvc|csc|security|verification|code|pin|pan|holder|owner|digits|last4|brand|type)|(?:^|\s)card(?:\s|$)/i;
  const OTP_EXPLICIT_RE = /otp|totp|hotp|2fa|twofa|mfa|(?:^|[^a-z0-9])tan(?:[^a-z0-9]|$)|one[-_ ]?time|verification|authenticator|passcode|(?:\d+|four|six|eight)[-_ ]?digit[-_ ]?code|code[-_ .]?(?:verification|verify|challenge|auth)|(?:verification|verify|confirm(?:ation)?|reset|recovery|backup|secret|access|activation|unlock|challenge|two[-_ ]?(?:factor|step)|2[-_ ]?step|multi[-_ ]?factor|single[-_ ]?use|temp(?:orary)?|security|auth|login|signin|sms|email|phone|mobile|device|user|pair(?:ing)?|pass|pin)[-_ .]?code|(?:csrf|auth|access|session|bearer|refresh|api)[-_ .]?tokens?|(?:^|[^a-z0-9])tokens?(?:[^a-z0-9]|$)/i;
  const OTP_HOLDER_RE = /otp|totp|hotp|2fa|twofa|mfa|(?:^|[^a-z0-9])tan(?:[^a-z0-9]|$)|one[-_ ]?time|verification|authenticator|passcode|(?:\d+|four|six|eight)[-_ ]?digit[-_ ]?code|code[-_ .]?(?:verification|verify|challenge|auth)|(?:verification|verify|confirm(?:ation)?|reset|recovery|backup|secret|access|activation|unlock|challenge|two[-_ ]?(?:factor|step)|2[-_ ]?step|multi[-_ ]?factor|single[-_ ]?use|temp(?:orary)?|security|auth|login|signin|sms|email|phone|mobile|device|user|pair(?:ing)?|pass|pin)[-_ .]?code|(?:csrf|auth|access|session|bearer|refresh|api)[-_ .]?tokens?/i;
  const STANDALONE_CODE_RE = /(?:^|[^a-z0-9])code(?:[^a-z0-9]|$)/i;
  const CODE_OCCURRENCE_RE = /(?:^|[^a-z0-9])(code)(?=$|[^a-z0-9])/gi;
  const CODE_CONTENT_SUFFIX_RE = /^[-_ ]?(?:editor|block|snippet|lang|language)(?:[^a-z0-9]|$)/i;
  const GENERIC_CODE_PREFIXES = new Set([
    'enter', 'reenter', 'your', 'the', 'my', 'a', 'an', 'this', 'that', 'our', 'its', 'some', 'any',
    'input', 'inp', 'insert', 'type', 'provide', 'paste', 'please', 'pls', 'new', 'old',
    'valid', 'invalid', 'correct', 'right', 'wrong', 'send', 'sent', 'receive', 'received',
    'get', 'obtain', 'request', 'fill', 'submit', 'give', 'add', 'put', 'set', 'use', 'using',
    'with', 'for', 'of', 'in', 'on', 'to', 'from', 'here', 'now', 'next',
    'field', 'fld', 'txt', 'text', 'box', 'form', 'modal', 'dialog', 'popup', 'panel',
    'ctrl', 'control', 'elem', 'element', 'num', 'number', 'no', 'val', 'value',
    'str', 'string', 'data', 'info', 'code', 'entry', 'label', 'placeholder', 'title',
    'confirm', 'verify', 'check', 'secret', 'private', 'public', 'step', 'digit', 'digits',
    'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'single', 'unique', 'random', 'generated', 'numeric', 'alphanumeric', 'first', 'second', 'last', 'final',
  ]);
  const SECRET_TOKEN_RE = /(?:csrf|auth|access|session|bearer|refresh|api)[-_ .]?tokens?/i;

  const NON_INPUT_HOLDER_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

  function isNonInputTextHolder(el, tag) {
    if (tag === 'input' || tag === 'textarea') return false;
    if (el.isContentEditable === true) return true;
    const ce = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
    if (ce !== null) {
      const lowerCe = String(ce).toLowerCase();
      if (lowerCe === '' || lowerCe === 'true' || lowerCe === 'plaintext-only') return true;
    }
    const role = typeof el.getAttribute === 'function' ? String(el.getAttribute('role') || '').toLowerCase() : '';
    return NON_INPUT_HOLDER_ROLES.has(role);
  }

  function lookupByIdForField(el, id) {
    if (!id) return null;
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : null;
    if (root && typeof root.getElementById === 'function') {
      const found = root.getElementById(id);
      if (found) return found;
    }
    const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    return doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
  }

  function isPieceQualifiedCode(piece) {
    CODE_OCCURRENCE_RE.lastIndex = 0;
    let match;
    while ((match = CODE_OCCURRENCE_RE.exec(piece)) !== null) {
      const codeStart = match.index + match[0].length - match[1].length;
      const codeEnd = codeStart + match[1].length;
      if (CODE_CONTENT_SUFFIX_RE.test(piece.slice(codeEnd))) continue;
      const prefixMatch = /([a-z0-9]+)[-_ .]+$/i.exec(piece.slice(0, codeStart));
      if (!prefixMatch) return false;
      const rawPrefix = prefixMatch[1].toLowerCase();
      const basePrefix = rawPrefix.replace(/\d+$/, '');
      if (basePrefix.length < 2 || GENERIC_CODE_PREFIXES.has(rawPrefix) || GENERIC_CODE_PREFIXES.has(basePrefix)) {
        return false;
      }
    }
    return true;
  }

  function fieldLabelEvidenceOf(el) {
    const pieces = [];
    const push = (v) => {
      const s = typeof v === 'string' ? v.trim().replaceAll(/\s+/g, ' ').toLowerCase() : '';
      if (s) pieces.push(s);
    };
    const attr = (name) => (typeof el.getAttribute === 'function' ? el.getAttribute(name) : null);
    push(attr('name'));
    push(el.id || attr('id'));
    push(attr('autocomplete'));
    push(attr('aria-label'));
    push(attr('placeholder'));
    push(attr('title'));
    const labelledBy = String(attr('aria-labelledby') || '').trim().replaceAll(/\s+/g, ' ');
    if (labelledBy) {
      for (const refId of labelledBy.split(/\s+/)) {
        const refEl = lookupByIdForField(el, refId);
        if (refEl) push(refEl.textContent);
      }
    }
    if (el.labels && 'length' in el.labels) {
      for (const lbl of Array.from(el.labels)) push(lbl.textContent);
    }
    const id = el.id || attr('id') || '';
    const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (id && doc && typeof doc.querySelector === 'function') {
      let lbl;
      try {
        const esc = id.replaceAll(/["\\]/g, String.raw`\$&`);
        lbl = doc.querySelector(`label[for="${esc}"]`);
      } catch {
        lbl = null;
      }
      if (lbl) push(lbl.textContent);
    }
    if (typeof el.closest === 'function') {
      let parentLabel;
      try {
        parentLabel = el.closest('label');
      } catch {
        parentLabel = null;
      }
      if (parentLabel) push(parentLabel.textContent);
    }
    return { pieces, combined: pieces.join(' ') };
  }

  function computeFieldKindOf(el) {
    if (!el) return undefined;
    const tag = String(el.tagName || '').toLowerCase();
    const isNativeField = tag === 'input' || tag === 'textarea';
    const isHolder = !isNativeField && isNonInputTextHolder(el, tag);
    if (!isNativeField && !isHolder) return undefined;
    const lowerType = String((el.getAttribute && el.getAttribute('type')) || el.type || '').toLowerCase();
    if (tag === 'input' && NOT_TEXT_INPUTS.has(lowerType)) return undefined;
    const { pieces, combined } = fieldLabelEvidenceOf(el);
    if (lowerType === 'password' || combined.includes('password') || combined.includes('passwort')) return 'password';
    if (isHolder) {
      if (/(?:e-?mail|mail)[-_ .]?(?:code|otp|token)/i.test(combined)) return 'otp';
      if (CC_TOKEN_RE.test(combined) || CC_FIELD_RE.test(combined) || CC_WORD_RE.test(combined)) return 'cc';
      if (OTP_HOLDER_RE.test(combined)) return 'otp';
      return undefined;
    }
    if (tag === 'textarea') {
      if (SECRET_TOKEN_RE.test(combined)) return 'otp';
      if (/address|street|city|zip|postal|postcode|plz|strasse|(?:^|[^a-z0-9])(?:wohn|geburts|arbeits)?orts?(?:[^a-z0-9]|$)/i.test(combined)) return 'address';
      return 'text';
    }
    if (/(?:e-?mail|mail)[-_ .]?(?:code|otp|token)/i.test(combined)) return 'otp';
    if (lowerType === 'email' || combined.includes('email') || combined.includes('e-mail')) return 'email';
    if (CC_TOKEN_RE.test(combined) || CC_FIELD_RE.test(combined) || CC_WORD_RE.test(combined) || (lowerType === 'tel' && combined.includes('cc'))) return 'cc';
    if (OTP_EXPLICIT_RE.test(combined)) return 'otp';
    if (pieces.some((piece) => STANDALONE_CODE_RE.test(piece) && !isPieceQualifiedCode(piece))) return 'otp';
    if (lowerType === 'search' || /search|suche|query/i.test(combined)) return 'search';
    if (/address|street|city|zip|postal|postcode|plz|strasse|(?:^|[^a-z0-9])(?:wohn|geburts|arbeits)?orts?(?:[^a-z0-9]|$)/i.test(combined)) return 'address';
    return 'text';
  }


  const MASKED_FIELD_KINDS = new Set(['password', 'cc', 'otp']);


  function isMaskedField(el) {
    const kind = computeFieldKindOf(el);
    return kind !== undefined && MASKED_FIELD_KINDS.has(kind);
  }


  const REDACTED_MARKER = '[REDACTED: populated]';


  function isSubmitControlOf(el) {
    if (!el || typeof el.closest !== 'function' || !el.closest('form')) return false;
    const tag = String(el.tagName || '').toLowerCase();
    const type = String((el.getAttribute && el.getAttribute('type')) || el.type || '').toLowerCase();
    if (tag === 'button') return type === '' || type === 'submit';
    return tag === 'input' && (type === 'submit' || type === 'image');
  }


  function formTargetOf(el) {
    const form = el && typeof el.closest === 'function' ? el.closest('form') : null;
    if (!form) return {};
    const out = {};
    const attr = (node, name) => String((node && node.getAttribute && node.getAttribute(name)) || '').trim();
    const action = attr(el, 'formaction') || attr(form, 'action');
    if (action) {
      try {
        const base = new URL(window.location.href);
        const url = new URL(action, base);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.toLowerCase() !== base.hostname.toLowerCase()) {
          out.formActionHost = url.hostname.toLowerCase();
        }
      } catch {
        delete out.formActionHost;
      }
    }
    const method = (attr(el, 'formmethod') || attr(form, 'method')).toLowerCase();
    if (method === 'get') out.formMethod = 'get';
    return out;
  }


  function formHasMaskedFieldOf(el) {
    const form = el && typeof el.closest === 'function' ? el.closest('form') : null;
    if (!form || typeof form.querySelectorAll !== 'function') return false;
    let fields;
    try {
      fields = Array.from(form.querySelectorAll('input, textarea') || []);
      const extra = Array.from(form.querySelectorAll('[contenteditable], [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]') || []);
      if (extra.length) fields = fields.concat(extra);
    } catch { return false; }
    for (const field of fields) {
      if (isMaskedField(field)) return true;
    }
    return false;
  }


  function submitControlPressable(control) {
    if (control.disabled) return false;
    try {
      if (typeof control.closest === 'function' && control.closest('fieldset[disabled]')) return false;
    } catch { return true; }
    return true;
  }


  function submitControlLabel(control) {
    const tag = String(control.tagName || '').toLowerCase();
    const attr = (name) => String((control.getAttribute && control.getAttribute(name)) || '').trim();
    const text = tag === 'input'
      ? attr('alt') || String(control.value === null || control.value === undefined ? '' : control.value)
      : String((typeof control.innerText === 'string' ? control.innerText : (control.textContent || '')) || '');
    return (attr('aria-label') || text).replaceAll(/\s+/g, ' ').trim().slice(0, 60);
  }


  function formSubmitLabelOf(el) {
    const form = el && typeof el.closest === 'function' ? el.closest('form') : null;
    if (!form || typeof form.querySelectorAll !== 'function') return '';
    let controls;
    try { controls = form.querySelectorAll('button, input'); } catch { return ''; }
    for (const control of Array.from(controls || [])) {
      if (!isSubmitControlOf(control)) continue;
      return submitControlPressable(control) ? submitControlLabel(control) : '';
    }
    return '';
  }


  function securityFactsOf(el) {
    const tag = el && el.tagName ? String(el.tagName).toLowerCase() : '';
    const type = tag === 'input' ? String((el.getAttribute && el.getAttribute('type')) || el.type || '') : '';
    const role = el && typeof el.getAttribute === 'function' ? String(el.getAttribute('role') || '').toLowerCase() : '';
    const fieldKind = computeFieldKindOf(el);
    const masked = Boolean(fieldKind && MASKED_FIELD_KINDS.has(fieldKind));
    return {
      tag,
      type,
      role,
      fieldKind,
      isSubmitControl: isSubmitControlOf(el),
      formTarget: formTargetOf(el),
      formHasMaskedField: formHasMaskedFieldOf(el),
      formSubmitLabel: formSubmitLabelOf(el),
      label: el ? labelOfElement(el) : '',
      text: el && !masked ? String((typeof el.innerText === 'string' ? el.innerText : (el.textContent || '')) || '').trim().replaceAll(/\s+/g, ' ').slice(0, 60) : '',
    };
  }


  function isEditableElement(el) {
    if (!el) return false;
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return null;
    if (el.tagName === 'TEXTAREA') return !el.disabled && !el.readOnly;
    if (el.tagName === 'INPUT') return !el.disabled && !el.readOnly && !NOT_TEXT_INPUTS.has(String(el.type || 'text').toLowerCase());
    const doc = el.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (doc && doc.designMode && String(doc.designMode).toLowerCase() === 'on') return true;
    return !!el.isContentEditable;
  }


  function editingHost(el) {
    let host = el;
    while (host && host.parentElement && host.parentElement.isContentEditable) host = host.parentElement;
    return host;
  }


  function readEditorLines(editor, selector) {
    if (!editor || typeof editor.querySelectorAll !== 'function') return null;
    const rawLines = Array.from(editor.querySelectorAll(selector));
    if (rawLines.length === 0) return null;
    const withTop = rawLines.map((line, index) => {
      const styleTop = line.style && line.style.top ? Number.parseFloat(line.style.top) : Number.NaN;
      let top = Number.isFinite(styleTop) ? styleTop : Number.NaN;
      if (!Number.isFinite(top) && typeof line.getBoundingClientRect === 'function') {
        try { top = line.getBoundingClientRect().top; } catch { top = index; }
      }
      return { line, top: Number.isFinite(top) ? top : index, index };
    });
    withTop.sort((a, b) => a.top - b.top || a.index - b.index);
    return withTop.map((entry) => String(entry.line.textContent || '').replaceAll('\u00A0', ' ')).join('\n');
  }

  function fieldTextOf(el) {
    if (!el) return null;
    if (isMaskedField(el)) {
      const filled = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'
        ? String(el.value === null || el.value === undefined ? '' : el.value).length > 0
        : String(typeof el.innerText === 'string' ? el.innerText : (el.textContent || '')).trim().length > 0;
      return filled ? REDACTED_MARKER : null;
    }
    if (el.tagName === 'TEXTAREA' && typeof el.closest === 'function') {
      const monaco = el.closest('.monaco-editor');
      if (monaco) {
        const text = readEditorLines(monaco, '.view-lines .view-line');
        if (text !== null) return text;
      }
      const ace = el.closest('.ace_editor');
      if (ace) {
        const text = readEditorLines(ace, '.ace_text-layer .ace_line');
        if (text !== null) return text;
      }
    }
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return String(el.value === null || el.value === undefined ? '' : el.value);
    const cm = typeof el.closest === 'function' ? el.closest('.cm-content') : null;
    const host = cm || (el.isContentEditable ? editingHost(el) : null);
    if (!host) return null;
    return String(typeof host.innerText === 'string' ? host.innerText : (host.textContent || ''));
  }


  function isInternalAriaTokenOf(value) {
    if (!value || /\s/.test(value)) return false;
    return /^[a-z][a-z0-9]*(?:[-_:](?:[A-Z0-9]{4,}|[a-z0-9]*\d[a-z0-9]*))+$/.test(value);
  }

  function optionDisplayTextOf(opt) {
    if (!opt) return '';
    const cleanText = (v) => (typeof v === 'string' ? v.replaceAll(/\s+/g, ' ').trim() : '');
    const labelAttr = typeof opt.getAttribute === 'function' ? cleanText(opt.getAttribute('label')) : '';
    if (labelAttr) return labelAttr;
    const text = cleanText(opt.textContent);
    if (text) return text;
    const labelProp = typeof opt.label === 'string' ? cleanText(opt.label) : '';
    if (labelProp) return labelProp;
    const valueProp = typeof opt.value === 'string' ? cleanText(opt.value) : '';
    if (valueProp) return valueProp;
    return typeof opt.getAttribute === 'function' ? cleanText(opt.getAttribute('value')) : '';
  }

  function selectedOptionTextOf(el, limit) {
    if (!el || String(el.tagName || '').toUpperCase() !== 'SELECT') return '';
    if (isMaskedField(el)) return '';
    const multiple = typeof el.multiple === 'boolean'
      ? el.multiple
      : (typeof el.getAttribute === 'function' && el.getAttribute('multiple') !== null);
    const hasSelectProps = Boolean(el.options && 'selectedIndex' in el);
    const options = hasSelectProps
      ? Array.from(el.options)
      : (typeof el.querySelectorAll === 'function' ? Array.from(el.querySelectorAll('option')) : []);
    if (options.length === 0) return '';
    const isSelected = (opt) => (typeof opt.selected === 'boolean'
      ? opt.selected
      : (typeof opt.getAttribute === 'function' && opt.getAttribute('selected') !== null));
    let chosen;
    if (multiple && hasSelectProps) {
      chosen = options.filter(isSelected);
    } else if (hasSelectProps && typeof el.selectedIndex === 'number') {
      chosen = el.selectedIndex >= 0 && el.selectedIndex < options.length ? [options[el.selectedIndex]] : [];
    } else {
      const selected = options.filter(isSelected);
      chosen = selected.length > 0 ? selected : (multiple ? [] : [options[0]]);
    }
    const labels = chosen.map(optionDisplayTextOf).filter(Boolean);
    return labels.length ? labels.join(', ').slice(0, limit) : '';
  }

  const LABEL_SKIP_TAGS = new Set(['SELECT', 'TEXTAREA', 'INPUT', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

  function collectLabelNodeTextOf(node, controlEl, out) {
    if (!node || node === controlEl) return;
    if (node.nodeType === 3) {
      if (node.textContent) out.push(node.textContent);
      return;
    }
    if (node.nodeType === 1 || node.nodeType === undefined) {
      const tag = String(node.tagName || '').toUpperCase();
      if (LABEL_SKIP_TAGS.has(tag)) return;
      if (isMaskedField(node)) return;
      if (node.childNodes && node.childNodes.length > 0) {
        for (const child of Array.from(node.childNodes)) collectLabelNodeTextOf(child, controlEl, out);
        return;
      }
      const raw = typeof node.innerText === 'string' && node.innerText ? node.innerText : (node.textContent || '');
      if (raw) out.push(raw);
    }
  }

  function safeLabelTextOf(node, controlEl) {
    const out = [];
    collectLabelNodeTextOf(node, controlEl, out);
    return out.join(' ').replaceAll(/\s+/g, ' ').trim();
  }

  function associatedLabelTextOf(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.labels && typeof el.labels.length === 'number') {
      const texts = Array.from(el.labels)
        .map((lbl) => safeLabelTextOf(lbl, el))
        .filter(Boolean);
      if (texts.length) return texts.join(' ');
    }
    const labelledBy = typeof el.getAttribute === 'function' ? String(el.getAttribute('aria-labelledby') || '').trim() : '';
    if (labelledBy) {
      const joined = labelledBy
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => {
          const n = lookupByIdForField(el, id);
          return n && n !== el ? safeLabelTextOf(n, el) : '';
        })
        .filter(Boolean)
        .join(' ');
      if (joined) return joined;
    }
    return '';
  }

  function preferredAriaLabelOf(el) {
    if (!el || el.nodeType !== 1) return '';
    const hasGetAttr = typeof el.getAttribute === 'function';
    const ariaLabel = hasGetAttr ? (el.getAttribute('aria-label') || '') : '';
    const cleanAria = String(ariaLabel).replaceAll(/\s+/g, ' ').trim();
    if (!cleanAria) return '';
    const ariaDescribedBy = hasGetAttr ? String(el.getAttribute('aria-describedby') || '').replaceAll(/\s+/g, ' ').trim() : '';
    const assocText = associatedLabelTextOf(el).slice(0, 60);
    const ariaIsInternal = (Boolean(ariaDescribedBy) && ariaDescribedBy.split(/\s+/).includes(cleanAria))
      || isInternalAriaTokenOf(cleanAria);
    if (assocText && assocText.toLowerCase() !== cleanAria.toLowerCase() && ariaIsInternal) {
      return assocText;
    }
    return ariaLabel;
  }

  function labelOfElement(el) {
    if (!el || el.nodeType !== 1) return '';
    const tag = el.tagName.toLowerCase();
    let name = preferredAriaLabelOf(el);
    if (!name) name = associatedLabelTextOf(el);
    if (!name) name = el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || '';
    name = String(name).replaceAll(/\s+/g, ' ').trim().slice(0, 60);
    const role = el.getAttribute('role')
      || (tag === 'textarea' || (tag === 'input' && isEditableElement(el)) || el.isContentEditable ? 'textbox' : tag === 'a' ? 'link' : tag);
    return name ? `${role} "${name}"` : describeElement(el);
  }


  function caretLineOf(el) {
    if (!el) return null;
    if (isMaskedField(el)) return null;
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const value = String(el.value === null || el.value === undefined ? '' : el.value);
      let pos = value.length;
      try { if (typeof el.selectionStart === 'number') pos = el.selectionStart; } catch { pos = value.length; }
      const start = value.lastIndexOf('\n', pos - 1) + 1;
      let end = value.indexOf('\n', pos);
      if (end < 0) end = value.length;
      return value.slice(start, end).slice(0, LINE_MAX_CHARS);
    }
    if (!el.isContentEditable) return null;
    const root = typeof el.getRootNode === 'function' ? el.getRootNode() : document;
    const sel = root && typeof root.getSelection === 'function' ? root.getSelection() : window.getSelection();
    if (!sel || !sel.anchorNode) return null;
    const host = editingHost(el);
    const anchor = sel.anchorNode;
    const anchorEl = anchor.nodeType === 1 ? anchor : anchor.parentElement;
    const line = anchorEl && typeof anchorEl.closest === 'function' ? anchorEl.closest('.cm-line, [data-line], p, li, div, pre') : null;
    if (line && line !== host && host.contains(line)) {
      return String(line.innerText || line.textContent || '').replace(/\n+$/, '').slice(0, LINE_MAX_CHARS);
    }

    if (anchor.nodeType === 3) {
      const value = String(anchor.nodeValue || '');
      const pos = Math.min(sel.anchorOffset || 0, value.length);
      const start = value.lastIndexOf('\n', pos - 1) + 1;
      let end = value.indexOf('\n', pos);
      if (end < 0) end = value.length;
      return value.slice(start, end).slice(0, LINE_MAX_CHARS);
    }
    const all = String(host.innerText || host.textContent || '');
    return all.split('\n')[0].slice(0, LINE_MAX_CHARS);
  }


  function scrollContainerOf(el) {
    for (let node = el, depth = 0; node && node.nodeType === 1 && depth < 64; depth++) {
      if (node === document.body || node === document.documentElement) return null;
      try {
        const style = window.getComputedStyle(node);
        const scrolls = /(auto|scroll|overlay)/.test(style.overflowY) || /(auto|scroll|overlay)/.test(style.overflowX);
        if (scrolls && (node.scrollHeight > node.clientHeight + 1 || node.scrollWidth > node.clientWidth + 1)) return node;
      } catch {
        console.debug('tark: scroll container check skipped');
      }
      const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
      node = node.parentElement || (root && root.host) || null;
    }
    return null;
  }


  function labeledControlOf(label) {
    if (!label || String(label.tagName || '').toUpperCase() !== 'LABEL') return null;
    if (label.control && label.control.nodeType === 1) return label.control;
    const forId = typeof label.getAttribute === 'function' ? label.getAttribute('for') : null;
    if (forId) {
      const found = lookupByIdForField(label, forId);
      if (found) return found;
    }
    if (typeof label.querySelector === 'function') {
      try {
        return label.querySelector('input, select, textarea');
      } catch {
        return null;
      }
    }
    return null;
  }


  function isHiddenCheckableControl(ctrl) {
    if (!ctrl || ctrl.nodeType !== 1) return false;
    const cTag = String(ctrl.tagName || '').toUpperCase();
    const cType = String((typeof ctrl.getAttribute === 'function' && ctrl.getAttribute('type')) || ctrl.type || '').toLowerCase();
    if (cTag !== 'INPUT' || (cType !== 'checkbox' && cType !== 'radio')) return false;
    if (typeof ctrl.getAttribute === 'function' && ctrl.getAttribute('hidden') !== null) return true;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      try {
        const cs = window.getComputedStyle(ctrl);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      } catch {
        return false;
      }
    }
    if (ctrl.style && (ctrl.style.display === 'none' || ctrl.style.visibility === 'hidden')) return true;
    try {
      const cr = typeof ctrl.getBoundingClientRect === 'function' ? ctrl.getBoundingClientRect() : null;
      if (!cr || cr.width <= 2 || cr.height <= 2) return true;
    } catch {
      return false;
    }
    return false;
  }


  function controlSummary(el, vw, vh) {
    if (!el || el.nodeType !== 1 || isTarkUiNode(el)) return null;
    const tag = String(el.tagName || '').toUpperCase();
    if (tag === 'LABEL') {
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        let lStyle;
        try { lStyle = window.getComputedStyle(el); } catch { lStyle = null; }
        if (lStyle && (lStyle.display === 'none' || lStyle.visibility === 'hidden' || Number.parseFloat(lStyle.opacity) === 0)) return null;
      }
      let lRect;
      try { lRect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null; } catch { lRect = null; }
      if (!lRect || lRect.width <= 0 || lRect.height <= 0 || lRect.bottom <= 0 || lRect.right <= 0 || lRect.top >= vh || lRect.left >= vw) return null;
      const ctrl = labeledControlOf(el);
      if (!isHiddenCheckableControl(ctrl) || isMaskedField(ctrl)) return null;
      const ctrlType = String((typeof ctrl.getAttribute === 'function' && ctrl.getAttribute('type')) || ctrl.type || '').toLowerCase();
      const rawLabel = (typeof el.getAttribute === 'function' && el.getAttribute('aria-label'))
        || (typeof el.innerText === 'string' ? el.innerText : (el.textContent || ''))
        || (typeof el.getAttribute === 'function' && el.getAttribute('title'))
        || ctrl.id
        || (typeof ctrl.getAttribute === 'function' && ctrl.getAttribute('name'))
        || 'label';
      const labelText = String(rawLabel).replaceAll(/\s+/g, ' ').trim().slice(0, 60);
      const checked = 'checked' in ctrl ? Boolean(ctrl.checked) : (typeof ctrl.getAttribute === 'function' && ctrl.getAttribute('checked') !== null);
      return `[${ctrlType} ${labelText}: ${checked ? 'checked' : 'unchecked'}]`;
    }
    const maskedHolder = tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && isMaskedField(el);
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT' && !maskedHolder) return null;
    const type = String((typeof el.getAttribute === 'function' && el.getAttribute('type')) || el.type || 'text').toLowerCase();
    if (tag === 'INPUT' && (type === 'hidden' || type === 'button' || type === 'submit' || type === 'reset' || type === 'image' || type === 'file')) {
      return null;
    }
    const isToggle = tag === 'INPUT' && (type === 'checkbox' || type === 'radio');
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      let style;
      try { style = window.getComputedStyle(el); } catch { style = null; }
      if (style && (style.display === 'none' || style.visibility === 'hidden')) return null;
      if (!isToggle && style && Number.parseFloat(style.opacity) === 0) return null;
    }
    let rect;
    try { rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null; } catch { rect = null; }
    if (!rect || rect.bottom <= 0 || rect.right <= 0 || rect.top >= vh || rect.left >= vw) return null;
    if (!isToggle && (rect.width <= 0 || rect.height <= 0)) return null;
    if (isMaskedField(el)) {
      const filled = tag === 'INPUT' || tag === 'TEXTAREA'
        ? String(el.value === null || el.value === undefined ? '' : el.value).length > 0
        : String(typeof el.innerText === 'string' ? el.innerText : (el.textContent || '')).trim().length > 0;
      return filled ? '[field redacted: populated]' : '[field redacted: empty]';
    }
    if (isToggle) {
      return `[${type} ${labelOfElement(el).slice(0, 60)}: ${el.checked ? 'checked' : 'unchecked'}]`;
    }
    if (tag === 'SELECT') {
      const selText = selectedOptionTextOf(el, 80);
      return `[select ${labelOfElement(el).slice(0, 60)}: ${selText}]`;
    }
    const val = String(el.value === null || el.value === undefined ? '' : el.value).replaceAll(/\s+/g, ' ').trim().slice(0, 120);
    return val ? `[input ${labelOfElement(el).slice(0, 60)}: ${val}]` : null;
  }


  function visibleTextLines() {
    const lines = [];
    if (!document.body || typeof document.createTreeWalker !== 'function') return lines;
    const vw = window.innerWidth || 0;
    const vh = window.innerHeight || 0;
    const shown = new Map();
    const seenTextNodes = new Set();
    const range = typeof document.createRange === 'function' ? document.createRange() : null;
    const roots = [document.body];
    const seenRoots = new Set([document.body]);
    const MAX_EL_NODES = 3000;
    const VISIBLE_MAX_TEXT_NODES = 12_000;
    const VISIBLE_MAX_LINES = 1200;
    let textCount = 0;
    let elCount = 0;

    function pushVisibleTextNode(node, parent) {
      const text = node.nodeValue;
      if (!text || !text.trim()) return;
      seenTextNodes.add(node);
      textCount++;
      let visible = shown.get(parent);
      if (visible === undefined) {
        const tag = parent.tagName;
        visible = tag !== 'SCRIPT' && tag !== 'STYLE' && tag !== 'NOSCRIPT' && tag !== 'TEMPLATE' && !isTarkUiNode(parent);
        if (visible && typeof window.getComputedStyle === 'function') {
          try {
            const style = window.getComputedStyle(parent);
            visible = !style || (style.visibility !== 'hidden' && style.display !== 'none' && Number.parseFloat(style.opacity) !== 0);
          } catch { visible = true; }
        }
        shown.set(parent, visible);
      }
      if (!visible) return;
      let rect;
      try {
        if (range) { range.selectNodeContents(node); rect = range.getBoundingClientRect(); } else rect = parent.getBoundingClientRect();
      } catch { rect = null; }
      if (!rect || rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.right <= 0 || rect.top >= vh || rect.left >= vw) return;
      for (const part of text.split('\n')) {
        const line = part.replaceAll(/\s+/g, ' ').trim();
        if (line) lines.push(line.slice(0, LINE_MAX_CHARS));
      }
    }

    for (let rIdx = 0; rIdx < roots.length && lines.length < VISIBLE_MAX_LINES && textCount < VISIBLE_MAX_TEXT_NODES; rIdx++) {
      const root = roots[rIdx];
      let walker;
      try { walker = document.createTreeWalker(root, 5); } catch { walker = null; }
      if (!walker) continue;
      let node;
      while ((node = walker.nextNode()) && lines.length < VISIBLE_MAX_LINES && textCount < VISIBLE_MAX_TEXT_NODES) {
        if (node.nodeType === 1) {
          elCount++;
          if (elCount > MAX_EL_NODES) continue;
          if (isTarkUiNode(node)) continue;
          if (node.shadowRoot && !seenRoots.has(node.shadowRoot)) {
            seenRoots.add(node.shadowRoot);
            roots.push(node.shadowRoot);
          }
          const summary = controlSummary(node, vw, vh);
          if (summary) lines.push(summary.slice(0, LINE_MAX_CHARS));
          continue;
        }
        if (node.nodeType !== 3) continue;
        const parent = node.parentElement || (node.parentNode && node.parentNode.host) || null;
        if (!parent) continue;
        pushVisibleTextNode(node, parent);
      }
    }

    if ((lines.length >= VISIBLE_MAX_LINES || textCount >= VISIBLE_MAX_TEXT_NODES || elCount >= MAX_EL_NODES) && typeof document.querySelectorAll === 'function') {
      const lineCap = lines.length + 120;
      const topOverlays = [];
      let matched;
      try {
        matched = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open], [role="alert"], [role="status"]'));
      } catch { matched = []; }
      for (let i = 0; i < matched.length && lines.length < lineCap; i++) {
        const ov = matched[i];
        if (!ov || isTarkUiNode(ov)) continue;
        if (topOverlays.some((p) => typeof p.contains === 'function' && p.contains(ov))) continue;
        topOverlays.push(ov);
        let ow;
        try { ow = document.createTreeWalker(ov, 5); } catch { ow = null; }
        if (!ow) continue;
        let onode;
        while ((onode = ow.nextNode()) && lines.length < lineCap) {
          if (onode.nodeType !== 3 || seenTextNodes.has(onode)) continue;
          const oparent = onode.parentElement || (onode.parentNode && onode.parentNode.host) || ov;
          if (oparent) pushVisibleTextNode(onode, oparent);
        }
      }
    }
    return lines;
  }


  function selectionSigOf(el) {
    if (el && isMaskedField(el)) return '';
    const editorRoot = el && typeof el.closest === 'function'
      ? el.closest('.monaco-editor, .CodeMirror, .cm-editor, .ace_editor')
      : null;
    if (el && !editorRoot && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT')) {
      try {
        if (typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
          return `range:${el.selectionStart}:${el.selectionEnd}`;
        }
      } catch {
        return '';
      }
    }
    let edCount = 0;
    let edWidth = 0;
    const scope = editorRoot || (typeof document !== 'undefined' ? document : null);
    if (scope && typeof scope.querySelectorAll === 'function') {
      try {
        const nodes = scope.querySelectorAll('.selected-text, .ace_selection, .CodeMirror-selected, .cm-selectionBackground');
        edCount = nodes.length;
        for (let i = 0; i < nodes.length && i < 64; i++) {
          const w = nodes[i] && nodes[i].style && nodes[i].style.width ? Number.parseFloat(nodes[i].style.width) : 0;
          if (Number.isFinite(w)) edWidth += Math.round(w);
        }
      } catch {
        edCount = 0;
      }
    }
    let domSig = '';
    if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
      try {
        const sel = window.getSelection();
        if (sel) {
          domSig = `${sel.rangeCount || 0}:${sel.isCollapsed ? 1 : 0}:${String(sel).length}`;
        }
      } catch {
        domSig = '';
      }
    }
    return `ed:${edCount}:${edWidth}|dom:${domSig}`;
  }

  function measurePageState() {
    const focused = deepActiveElement();
    const editable = isEditableElement(focused);
    const centre = deepElementFromPoint(Math.round((window.innerWidth || 0) / 2), Math.round((window.innerHeight || 0) / 2));
    const container = scrollContainerOf(focused || centre);
    const lines = visibleTextLines();
    const fieldText = editable === false ? null : fieldTextOf(focused);
    return {
      url: window.location.href,
      focusEl: focused,
      focus: focused ? {
        label: labelOfElement(focused),
        editable: editable === null ? null : !!editable,
        fieldKind: computeFieldKindOf(focused),
        caretLine: editable ? caretLineOf(focused) : null,
        text: fieldText === null ? null : fieldText.slice(0, 2000)
      } : null,
      selectionSig: selectionSigOf(focused),
      scroll: { x: Math.round(window.scrollX || 0), y: Math.round(window.scrollY || 0) },
      container,
      containerTop: container ? Math.round(container.scrollTop) : 0,
      lines,
      textHash: hashString(lines.join('\n'))
    };
  }


  function lineDiff(before, after) {
    const left = new Map();
    for (const line of before) left.set(line, (left.get(line) || 0) + 1);
    const added = [];
    for (const line of after) {
      const n = left.get(line) || 0;
      if (n > 0) left.set(line, n - 1);
      else added.push(line);
    }
    const removed = [];
    for (const line of before) {
      const n = left.get(line) || 0;
      if (n > 0) { removed.push(line); left.set(line, n - 1); }
    }
    return { added, removed };
  }

  function joinCut(lines, max) {
    if (max <= 0 || !lines.length) return '';
    const text = lines.join(' | ');
    return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
  }


  function effectDetail(baseState, baseUrl) {
    const now = measurePageState();
    const has = !!baseState;
    const focusChanged = has ? baseState.focusEl !== now.focusEl : null;
    const scrollChanged = has ? (baseState.scroll.x !== now.scroll.x || baseState.scroll.y !== now.scroll.y) : null;
    let container = null;
    if (has && baseState.container && baseState.container.isConnected) {
      const top = Math.round(baseState.container.scrollTop);
      container = { label: labelOfElement(baseState.container), top, moved: top - baseState.containerTop };
    } else if (now.container) {
      container = { label: labelOfElement(now.container), top: now.containerTop, moved: null };
    }
    const selectionChanged = has && typeof baseState.selectionSig === 'string'
      ? baseState.selectionSig !== now.selectionSig
      : null;
    let added = '';
    let removed = '';
    let changedChars = 0;
    const textChanged = has ? baseState.textHash !== now.textHash : null;
    if (textChanged) {
      const diff = lineDiff(baseState.lines, now.lines);
      changedChars = diff.added.join('').length + diff.removed.join('').length;
      added = joinCut(diff.added, diff.removed.length ? 250 : DIFF_MAX_CHARS);
      removed = joinCut(diff.removed, DIFF_MAX_CHARS - added.length);
    }
    return {
      base: has,
      url: now.url,
      urlChanged: typeof baseUrl === 'string' ? baseUrl !== now.url : null,
      focus: now.focus,
      focusChanged,
      scroll: now.scroll,
      scrollChanged,
      container,
      textHash: now.textHash,
      textChanged,
      selectionChanged,
      added,
      removed,
      changedChars
    };
  }

  function nextComposedAncestor(node) {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    if (node.parentNode && node.parentNode.host) return node.parentNode.host;
    return node.parentNode || null;
  }

  function parseOpacity(style) {
    if (!style || style.opacity === undefined || style.opacity === null) return null;
    const raw = String(style.opacity).trim();
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  }

  const LABEL_ANCESTOR_BLOCK_ROLES = new Set(['button', 'link', 'menuitem', 'tab']);

  function isContentEditableNode(node) {
    if (node.isContentEditable === true) return true;
    if (typeof node.getAttribute !== 'function') return false;
    const ce = node.getAttribute('contenteditable');
    if (ce === null) return false;
    const lowerCe = String(ce).toLowerCase();
    return lowerCe === '' || lowerCe === 'true' || lowerCe === 'plaintext-only';
  }

  function isInteractiveLabelNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (isInteractiveSelf(node)) return true;
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'SUMMARY' || isContentEditableNode(node)) return true;
    if (typeof node.getAttribute === 'function') {
      const ti = node.getAttribute('tabindex');
      if (ti !== null && String(ti).trim() !== '') {
        const parsed = Number(ti);
        if (Number.isFinite(parsed) && parsed >= 0) return true;
      }
    }
    return false;
  }

  function isUnsafeLabelContext(lbl) {
    let cur = lbl;
    for (let depth = 0; cur && depth < 512; depth++) {
      const tag = String(cur.tagName || '').toUpperCase();
      if (tag === 'BODY' || tag === 'HTML') return false;
      if (tag === 'A' || tag === 'BUTTON' || tag === 'SUMMARY' || isContentEditableNode(cur)) return true;
      if (typeof cur.getAttribute === 'function') {
        const role = String(cur.getAttribute('role') || '').trim().toLowerCase();
        if (role && LABEL_ANCESTOR_BLOCK_ROLES.has(role)) return true;
      }
      cur = nextComposedAncestor(cur);
    }
    return Boolean(cur);
  }

  function isTransparentCheckable(el) {
    if (!el || String(el.tagName || '').toLowerCase() !== 'input') return false;
    const type = String((typeof el.getAttribute === 'function' ? el.getAttribute('type') : '') || el.type || '').toLowerCase();
    if (type !== 'checkbox' && type !== 'radio') return false;
    if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return false;
    let style;
    try { style = window.getComputedStyle(el); } catch { return false; }
    const opacity = parseOpacity(style);
    return opacity !== null && opacity >= 0 && opacity < 0.1;
  }

  function isSafeLabelHit(target, lbl, hit) {
    if (!hit) return false;
    if (hit === target) return true;
    if (!isLabelForTarget(target, hit)) return false;
    if (hit !== lbl && !composedContains(lbl, hit)) return false;
    let node = hit;
    for (let depth = 0; node && node !== lbl && depth < 64; depth++) {
      if (isInteractiveLabelNode(node)) return false;
      node = nextComposedAncestor(node);
    }
    return node === lbl;
  }

  function resolveLabelPoint(el) {
    if (!isTransparentCheckable(el)) return null;
    const labels = el.labels;
    if (!labels || typeof labels.length !== 'number' || labels.length === 0) return null;
    for (let i = 0; i < labels.length; i++) {
      const lbl = labels[i];
      if (!lbl || lbl.control !== el || typeof lbl.getBoundingClientRect !== 'function') continue;
      if (isUnsafeLabelContext(lbl)) continue;
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        let lblStyle;
        try { lblStyle = window.getComputedStyle(lbl); } catch { continue; }
        if (!lblStyle || lblStyle.display === 'none' || lblStyle.visibility === 'hidden' || lblStyle.pointerEvents === 'none') continue;
        const lblOpacity = parseOpacity(lblStyle);
        if (lblOpacity !== null && lblOpacity < 0.1) continue;
      }
      const lr = lbl.getBoundingClientRect();
      if (!lr || lr.width <= 0 || lr.height <= 0) continue;
      const lx = Math.round(lr.left + lr.width / 2);
      const ly = Math.round(lr.top + lr.height / 2);
      const initialLabelHit = deepElementFromPoint(lx, ly);
      const labelHit = initialLabelHit ? pierceNonBlockingHit(lx, ly, initialLabelHit) : null;
      if (isSafeLabelHit(el, lbl, labelHit)) {
        return { x: lx, y: ly, element: lbl };
      }
    }
    return null;
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    const { action, payload } = request;

    if (action === 'GET_DOM_SNAPSHOT') {
      try {
        if (!window.domCompressor) {
          return sendResponse({ success: false, error: 'DOMCompressor engine not initialized on page.' });
        }
        if (window.actionExecutor && typeof window.actionExecutor.removeBadges === 'function') {
          window.actionExecutor.removeBadges();
        }
        const effectivePayload = {
          maxElements: (payload && payload.maxElements) ?? request.maxElements,
          showBadges: (payload && payload.showBadges) ?? request.showBadges,
          ...(payload || {})
        };
        const snapshot = window.domCompressor.getSnapshot(effectivePayload);

        if (effectivePayload.showBadges === true && window.actionExecutor) {
          window.actionExecutor.renderBadges(snapshot.elements);
        }
        const elementInfo = snapshot.elementInfo || window.domCompressor.elementInfo || {};
        sendResponse({ success: true, data: { ...snapshot, elementInfo }, docId: window.domCompressor.docId });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'RESOLVE_ELEMENT_POINT') {
      try {
        if (!window.domCompressor) {
          return sendResponse({ success: false, error: 'DOMCompressor engine not initialized on page.' });
        }
        const resolved = window.domCompressor.resolveElementWithStatus
          ? window.domCompressor.resolveElementWithStatus(payload?.element_id, payload?.docId)
          : { success: !!window.domCompressor.getElement(payload?.element_id), element: window.domCompressor.getElement(payload?.element_id) };

        if (!resolved.success || !resolved.element) {
          return sendResponse({
            success: false,
            stale: resolved.stale || false,
            error: resolved.error || `Element [${payload?.element_id}] not found.`
          });
        }

        const el = resolved.element;
        const savedWinX = typeof window.scrollX === 'number' ? window.scrollX : null;
        const savedWinY = typeof window.scrollY === 'number' ? window.scrollY : null;
        const savedAncestors = [];
        let anc = nextComposedAncestor(el);
        while (anc) {
          if (typeof anc.scrollLeft === 'number' && typeof anc.scrollTop === 'number') {
            savedAncestors.push({ node: anc, left: anc.scrollLeft, top: anc.scrollTop });
          }
          anc = nextComposedAncestor(anc);
        }
        const restoreScroll = () => {
          for (const saved of savedAncestors) {
            if (saved.node.scrollLeft !== saved.left || saved.node.scrollTop !== saved.top) {
              const assignOffsets = () => {
                try {
                  if (saved.node.scrollLeft !== saved.left) saved.node.scrollLeft = saved.left;
                  if (saved.node.scrollTop !== saved.top) saved.node.scrollTop = saved.top;
                } catch {
                  return false;
                }
                return true;
              };
              if (typeof saved.node.scrollTo === 'function') {
                try {
                  saved.node.scrollTo({ left: saved.left, top: saved.top, behavior: 'instant' });
                } catch {
                  assignOffsets();
                }
              } else {
                assignOffsets();
              }
            }
          }
          if (savedWinX !== null && savedWinY !== null && typeof window.scrollTo === 'function') {
            if (window.scrollX !== savedWinX || window.scrollY !== savedWinY) {
              try {
                window.scrollTo({ left: savedWinX, top: savedWinY, behavior: 'instant' });
              } catch {
                window.scrollTo(savedWinX, savedWinY);
              }
            }
          }
        };
        if (typeof el.scrollIntoView === 'function') {
          try {
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
          } catch {
            el.scrollIntoView();
          }
        }

        const proceed = () => {
          try {
            let rect = el.getBoundingClientRect();
            if (el.tagName === 'TEXTAREA' && typeof el.closest === 'function' && (rect.width <= 4 || rect.height <= 4)) {
              const editor = el.closest('.monaco-editor, .CodeMirror, .ace_editor');
              if (editor) {
                const area = (typeof editor.querySelector === 'function' ? editor.querySelector('.view-lines, .CodeMirror-lines, .ace_content') : null) || editor;
                const areaRect = area.getBoundingClientRect();
                if (areaRect.width > 0 && areaRect.height > 0) rect = areaRect;
              }
            }
            if (rect.width === 0 || rect.height === 0) {
              restoreScroll();
              return sendResponse({ success: false, error: `Element [${payload?.element_id}] has zero size.` });
            }
            let x = Math.round(rect.left + rect.width / 2);
            let y = Math.round(rect.top + rect.height / 2);
            let clickTarget = el;

            const initialHit = deepElementFromPoint(x, y);
            const hit = initialHit && !isAcceptedHit(el, initialHit) ? pierceNonBlockingHit(x, y, initialHit) : initialHit;

            if (hit && !isAcceptedHit(el, hit)) {
              const labelPoint = resolveLabelPoint(el);
              if (!labelPoint) {
                restoreScroll();
                const obscuredBy = describeElement(hit);
                return sendResponse({
                  success: false,
                  obscuredBy,
                  error: `Element [${payload?.element_id}] is covered by <${obscuredBy}>.`
                });
              }
              x = labelPoint.x;
              y = labelPoint.y;
              clickTarget = labelPoint.element;
            }

            const tag = el.tagName ? el.tagName.toLowerCase() : '';
            const role = typeof el.getAttribute === 'function' ? (el.getAttribute('role') || el.type || undefined) : undefined;
            const text = (el.innerText || el.textContent || '').trim().replaceAll(/\s+/g, ' ').slice(0, 60);


            if (window.actionExecutor) {
              if (typeof window.actionExecutor.highlightElement === 'function') {
                window.actionExecutor.highlightElement(clickTarget);
              }
              if (typeof window.actionExecutor.animateCursor === 'function') {
                window.actionExecutor.animateCursor(x, y);
              }
            }

            sendResponse({
              success: true,
              point: { x, y },
              tag,
              role,
              text,


              ...securityFactsOf(el)
            });
          } catch (error) {
            restoreScroll();
            sendResponse({ success: false, error: error.message });
          }
        };

        if (typeof requestAnimationFrame === 'function' && !document.hidden) {
          requestAnimationFrame(() => requestAnimationFrame(proceed));
        } else {
          setTimeout(proceed, 10);
        }
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'EFFECT_PROBE_BEGIN') {
      let state;
      try { state = measurePageState(); } catch { state = null; }
      const active = deepActiveElement();
      window.__tark_probe_baseline = {
        url: window.location.href,
        mutCount: window.__tark_mutations || 0,
        value: active && 'value' in active ? String(active.value) : '',
        checked: active && 'checked' in active ? Boolean(active.checked) : null,
        activeTag: active && active.tagName ? active.tagName.toLowerCase() : '',
        activeId: active ? (active.id || '') : '',
        state
      };


      let focusFacts = null;
      if (state && state.focusEl) {
        try {
          const facts = securityFactsOf(state.focusEl);
          focusFacts = {
            tag: facts.tag,
            inputType: facts.type,
            isSubmitControl: facts.isSubmitControl,
            formHasMaskedField: facts.formHasMaskedField,
            formTarget: facts.formTarget,
            formSubmitLabel: facts.formSubmitLabel
          };
        } catch {
          focusFacts = null;
        }
      }
      sendResponse({
        success: true,
        baseline: {
          url: window.location.href,
          focus: state && state.focus
            ? {
                label: state.focus.label,
                editable: state.focus.editable,
                fieldKind: state.focus.fieldKind,
                text: state.focus.text,
                ...(focusFacts || {})
              }
            : null
        }
      });
      return true;
    }

    if (action === 'EFFECT_PROBE_END') {
      const base = window.__tark_probe_baseline;
      const active = deepActiveElement();
      let detail;
      try { detail = effectDetail(base && base.state, base && base.url); } catch { detail = null; }
      let effect = 'none';
      const valChanged = Boolean(active && 'value' in active && base && String(active.value) !== base.value);
      const checkedChanged = Boolean(active && 'checked' in active && base && base.checked !== null && Boolean(active.checked) !== base.checked);
      if (!base || window.location.href !== base.url) {
        effect = 'url_changed';
      } else if (valChanged || checkedChanged) {
        effect = 'value_set';
      } else if ((window.__tark_mutations || 0) > base.mutCount || (detail && detail.textChanged === true)) {
        effect = 'dom_changed';
      } else {
        const curTag = active && active.tagName ? active.tagName.toLowerCase() : '';
        const curId = active ? (active.id || '') : '';
        if (curTag !== base.activeTag || curId !== base.activeId) {
          effect = 'focus_changed';
        }
      }
      const probeEndPayload = { success: true, effect };
      if (detail) probeEndPayload.detail = detail;
      sendResponse(probeEndPayload);
      return true;
    }

    if (action === 'WAIT_DOM_QUIET') {
      const quietMs = (payload && payload.quietMs) || request.quietMs || 100;
      const maxWaitMs = (payload && (payload.maxWaitMs || payload.maxMs)) || request.maxWaitMs || request.maxMs || 500;
      const start = Date.now();

      const checkQuiet = () => {
        const now = Date.now();
        const elapsed = now - start;
        const lastMut = window.__tark_last_mutation || start;
        if (now - lastMut >= quietMs || elapsed >= maxWaitMs) {
          return sendResponse({ success: true, quiet: true, elapsedMs: elapsed });
        }
        setTimeout(checkQuiet, 30);
      };
      setTimeout(checkQuiet, 30);
      return true;
    }

    if (action === 'SHOW_CLICK_ANIMATION') {
      try {
        const x = payload?.x ?? 0;
        const y = payload?.y ?? 0;
        if (window.actionExecutor && typeof window.actionExecutor.showClickEffect === 'function') {
          window.actionExecutor.showClickEffect(x, y);
        }
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'CLEAR_BADGES') {
      try {
        if (window.actionExecutor && typeof window.actionExecutor.removeBadges === 'function') {
          window.actionExecutor.removeBadges();
        }
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'HIDE_AGENT_UI') {


      try {
        if (!window.actionExecutor || typeof window.actionExecutor.hideAgentUi !== 'function') {
          sendResponse({ success: false, error: 'The page executor is not loaded, so the privacy covers could not be put up.' });
          return true;
        }
        window.actionExecutor.hideAgentUi(request.payload && request.payload.shownFramePaths);
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'CHECK_AGENT_UI') {


      try {
        const holds = !!(window.actionExecutor && typeof window.actionExecutor.masksHold === 'function' && window.actionExecutor.masksHold());
        sendResponse({ success: holds });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'SHOW_AGENT_UI') {
      try {
        if (window.actionExecutor && typeof window.actionExecutor.showAgentUi === 'function') {
          window.actionExecutor.showAgentUi();
        }
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'DESCRIBE_POINT') {


      try {
        if (!window.actionExecutor || typeof window.actionExecutor.describePoint !== 'function') {
          return sendResponse({ success: false, error: 'ActionExecutor engine not initialized on page.' });
        }
        let x = Number(payload && payload.x);
        let y = Number(payload && payload.y);


        const snap = payload && payload.snap && typeof window.actionExecutor.snapPoint === 'function'
          ? window.actionExecutor.snapPoint(x, y)
          : null;
        if (snap) {
          x = snap.x;
          y = snap.y;
        }
        const point = window.actionExecutor.describePoint(x, y);
        if (point && point.fieldKind) {
          return sendResponse({
            success: false,
            fieldKind: point.fieldKind,
            what: point.what,
            error: window.actionExecutor.maskedFieldRefusal(point.fieldKind)
          });
        }
        const pointResponse = {
          success: true,
          what: point && point.what,
          interactive: !!(point && point.interactive)
        };
        if (point && point.isSubmitControl) pointResponse.isSubmitControl = true;
        if (point && point.formTarget) pointResponse.formTarget = point.formTarget;
        if (point && point.formHasMaskedField) pointResponse.formHasMaskedField = true;
        if (point && point.frame) pointResponse.frame = point.frame;
        if (point && point.frameUnresolvable) pointResponse.frameUnresolvable = true;
        if (snap) pointResponse.snapped = snap;
        sendResponse(pointResponse);
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'ELEMENT_SECURITY') {


      try {
        if (!window.domCompressor) {
          return sendResponse({ success: false, error: 'DOMCompressor engine not initialized on page.' });
        }
        const resolved = window.domCompressor.resolveElementWithStatus
          ? window.domCompressor.resolveElementWithStatus(payload?.element_id, payload?.docId)
          : { success: !!window.domCompressor.getElement(payload?.element_id), element: window.domCompressor.getElement(payload?.element_id) };
        if (!resolved.success || !resolved.element) {
          return sendResponse({
            success: false,
            stale: resolved.stale || false,
            error: resolved.error || `Element [${payload?.element_id}] not found.`
          });
        }
        const facts = securityFactsOf(resolved.element);
        sendResponse({ success: true, ...facts });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'FOCUS_SECURITY') {
      try {
        const active = deepActiveElement();
        if (!active) {
          sendResponse({ success: true, hasFocus: false });
          return true;
        }
        sendResponse({ success: true, hasFocus: true, ...securityFactsOf(active) });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'VERIFY_CLICK_POINT') {


      try {
        const x = Number(payload && payload.x);
        const y = Number(payload && payload.y);
        const initialHit = deepElementFromPoint(x, y);
        const initialFacts = securityFactsOf(initialHit);
        const hit = pierceNonBlockingHit(x, y, initialHit);
        const resolvedFacts = securityFactsOf(hit);
        const facts = hit && initialHit && hit !== initialHit ? {
          tag: resolvedFacts.tag,
          fieldKind: initialFacts.fieldKind && MASKED_FIELD_KINDS.has(initialFacts.fieldKind)
            ? initialFacts.fieldKind
            : (resolvedFacts.fieldKind || initialFacts.fieldKind),
          isSubmitControl: Boolean(initialFacts.isSubmitControl || resolvedFacts.isSubmitControl),
          formTarget: resolvedFacts.formTarget && resolvedFacts.formTarget.formActionHost
            ? resolvedFacts.formTarget
            : (initialFacts.formTarget && initialFacts.formTarget.formActionHost ? initialFacts.formTarget : resolvedFacts.formTarget),
          formHasMaskedField: Boolean(initialFacts.formHasMaskedField || resolvedFacts.formHasMaskedField),
          formSubmitLabel: resolvedFacts.formSubmitLabel || initialFacts.formSubmitLabel
        } : resolvedFacts;
        const what = hit && initialHit && hit !== initialHit && !isTarkUiNode(initialHit)
          ? `${describeElement(initialHit)} / ${describeElement(hit)}`
          : describeElement(hit);
        const targetId = payload ? payload.element_id : undefined;
        const target = targetId !== undefined && targetId !== null && window.domCompressor && typeof window.domCompressor.getElement === 'function'
          ? window.domCompressor.getElement(targetId)
          : null;
        const askedForElement = targetId !== undefined && targetId !== null;
        let withinTarget = true;
        if (askedForElement && !target) {


          withinTarget = false;
        } else if (target) {
          withinTarget = !!hit && (hit === target
            || (typeof target.contains === 'function' && target.contains(hit))
            || composedContains(target, hit)
            || composedContains(hit, target)
            || isLabelForTarget(target, hit)
            || isSameCodeEditor(target, hit)
            || isSameInteractiveParent(target, hit));
        }
        let frameInfo = null;
        if (hit && String(hit.tagName || '').toLowerCase() === 'iframe') {
          frameInfo = window.actionExecutor && typeof window.actionExecutor.describePoint === 'function'
            ? window.actionExecutor.describePoint(x, y)
            : { frameUnresolvable: true };
        }
        const verifyResponse = {
          success: true,
          what,
          hitTag: facts.tag,
          fieldKind: facts.fieldKind,
          isSubmitControl: facts.isSubmitControl,
          formTarget: facts.formTarget,
          formHasMaskedField: facts.formHasMaskedField,
          formSubmitLabel: facts.formSubmitLabel,
          withinTarget
        };
        if (frameInfo && frameInfo.frame) verifyResponse.frame = frameInfo.frame;
        if (frameInfo && (frameInfo.frameUnresolvable || !frameInfo.frame)) verifyResponse.frameUnresolvable = true;
        if (askedForElement && !target) verifyResponse.targetGone = true;
        sendResponse(verifyResponse);
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'GET_PAGE_SIG') {
      try {
        const sig = getLightPageSignature(payload?.words);
        sendResponse({ success: true, data: sig });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }

    if (action === 'EXECUTE_ACTION') {
      try {
        if (!window.actionExecutor) {
          return sendResponse({ success: false, error: 'ActionExecutor engine not initialized on page.' });
        }

        window.actionExecutor.execute(payload)
          .then((res) => sendResponse(res))
          .catch((error) => sendResponse({ success: false, error: error.message }));
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
      return true;
    }
  });
})();
