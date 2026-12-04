// Injected into every page and frame of the teaching browser.
// Turns a person's clicks and typing into semantic steps (role, accessible name,
// selector, value) and hands each one to the server through a CDP binding.
// It never records passwords or one-time codes: their values become "{{secret}}".
// The placeholder __BINDING__ is replaced by teach-session.mjs with a per-session name.
(() => {
  const BINDING = "__BINDING__";
  if (window[`${BINDING}_installed`]) return;
  window[`${BINDING}_installed`] = true;

  // URLs can contain authorization codes and tokens. Keep the origin and path,
  // but never persist query strings, credentials, or fragments in recordings.
  const safeUrl = (value) => {
    try { const url = new URL(value); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return url.href; }
    catch { return ""; }
  };
  const emit = (step) => {
    try {
      window[BINDING](JSON.stringify({ ...step, ts: Date.now(), frameUrl: safeUrl(location.href) }));
    } catch {
      // The binding is missing in frames the server is not attached to; ignore.
    }
  };

  const INTERACTIVE =
    'a,button,input,select,textarea,summary,label,[role],[onclick],[contenteditable="true"],[tabindex]';

  const isSecret = (el) => {
    const type = (el.getAttribute("type") || "").toLowerCase();
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    const hints = [el.name, el.id, el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("aria-description"),
      ...(el.getAttribute("aria-labelledby") || "").split(/\s+/).map((id) => document.getElementById(id)?.textContent),
      ...(el.labels ? Array.from(el.labels, (label) => label.textContent) : [])].filter(Boolean).join(" ");
    const normalized = hints.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ");
    const credentialHint = /(?:^| )(?:password|passcode|passwd|passphrase|pwd|username|user name|otp|totp|pin|secret|token|cvv|cvc|security code|verification code|verify code|authentication code|auth code|one time code|one time password|2fa|mfa|recovery code|backup code|access code|api key)(?: |$)/.test(normalized);
    const loginForm = !!el.closest("form")?.querySelector('input[type="password"], input[autocomplete="current-password"], input[autocomplete="new-password"]');
    const authenticationPage = /(?:login|log-in|signin|sign-in|auth|verify|verification|two-factor|2fa|mfa)/i.test(
      `${location.pathname || ""} ${document.title || ""} ${el.closest("form")?.textContent || ""}`);
    const genericCodeOnAuthPage = authenticationPage && /(?:^| )(?:code|digits)(?: |$)/.test(normalized);
    const shortNumericCode = (el.getAttribute("inputmode") === "numeric" || type === "tel" || type === "number") &&
      Number(el.getAttribute("maxlength") || 0) > 0 && Number(el.getAttribute("maxlength")) <= 8 &&
      /(?:one[ -]?time|verification|authentication|security|login|sign[ -]?in|2fa|mfa).{0,30}(?:code|pin|digit)|(?:otp|totp)/i.test(
        el.closest('fieldset,[role="group"],form')?.textContent || el.parentElement?.parentElement?.textContent || "");
    return genericCodeOnAuthPage || shortNumericCode || type === "password" || /(?:^|\s)(?:username|current-password|new-password|one-time-code|cc-[\w-]+)(?:\s|$)/.test(ac) || credentialHint ||
      (loginForm && (type === "email" || /(?:^| )(?:username|user name|email|login|user id)(?: |$)/.test(normalized)));
  };

  const implicitRole = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "file") return "file";
      return "textbox";
    }
    return tag;
  };

  const clean = (s) => (s || "").replace(/\s+/g, " ").trim().slice(0, 120);

  const accessibleName = (el) => {
    const aria = el.getAttribute("aria-label");
    if (aria) return clean(aria);
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText || "")
        .join(" ");
      if (clean(text)) return clean(text);
    }
    if (el.labels && el.labels.length) return clean(el.labels[0].innerText);
    const tag = el.tagName.toLowerCase();
    if (tag === "input" && ["button", "submit", "reset"].includes(el.type)) return clean(el.value);
    if (tag === "img") return clean(el.alt);
    const text = clean(el.innerText);
    if (text && !["input", "select", "textarea"].includes(tag)) return text;
    return clean(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name"));
  };

  const cssEscape = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/[^\w-]/g, "\\$&"));
  const unique = (sel) => {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch {
      return false;
    }
  };

  const cssSelector = (el) => {
    // Ids that look generated (long digit runs) change between visits, so skip them.
    if (el.id && !/\d{3,}/.test(el.id) && unique(`#${cssEscape(el.id)}`)) return `#${cssEscape(el.id)}`;
    for (const attr of ["data-testid", "data-test", "name", "aria-label"]) {
      const v = el.getAttribute(attr);
      if (v) {
        const sel = `${el.tagName.toLowerCase()}[${attr}="${v.replace(/"/g, '\\"')}"]`;
        if (unique(sel)) return sel;
      }
    }
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && parts.length < 6) {
      const tag = node.tagName.toLowerCase();
      if (node.id && !/\d{3,}/.test(node.id)) {
        parts.unshift(`#${cssEscape(node.id)}`);
        break;
      }
      const siblings = node.parentElement
        ? Array.from(node.parentElement.children).filter((c) => c.tagName === node.tagName)
        : [];
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${siblings.indexOf(node) + 1})` : tag);
      node = node.parentElement;
    }
    return parts.join(" > ");
  };

  const describe = (el) => ({
    role: el.getAttribute("role") || implicitRole(el),
    name: accessibleName(el),
    tag: el.tagName.toLowerCase(),
    type: el.getAttribute("type") || undefined,
    css: cssSelector(el),
  });

  // Typing is buffered per field and flushed as one "fill" step.
  const pending = new Map();
  const flush = (el) => {
    if (!pending.has(el)) return;
    const secret = pending.get(el) || isSecret(el);
    pending.delete(el);
    emit({ kind: "fill", target: describe(el), value: secret ? "{{secret}}" : el.value });
  };
  const flushAll = () => Array.from(pending.keys()).forEach(flush);

  document.addEventListener(
    "input",
    (e) => {
      const el = e.target;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        if (["checkbox", "radio", "file"].includes(el.type)) return;
        pending.set(el, pending.get(el) || isSecret(el));
      }
    },
    true,
  );

  document.addEventListener("focusout", (e) => flush(e.target), true);

  document.addEventListener(
    "change",
    (e) => {
      const el = e.target;
      if (el instanceof HTMLSelectElement) {
        const opt = el.selectedOptions[0];
        emit({ kind: "select", target: describe(el), value: el.value, optionText: clean(opt?.text) });
      } else if (el instanceof HTMLInputElement && ["checkbox", "radio"].includes(el.type)) {
        emit({ kind: el.checked ? "check" : "uncheck", target: describe(el) });
      } else if (el instanceof HTMLInputElement && el.type === "file") {
        emit({ kind: "upload", target: describe(el), files: Array.from(el.files || []).map((f) => f.name) });
      } else {
        flush(el);
      }
    },
    true,
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Enter") {
        flushAll();
        emit({ kind: "press", key: "Enter", target: e.target instanceof Element ? describe(e.target) : undefined });
      }
    },
    true,
  );

  document.addEventListener(
    "click",
    (e) => {
      const raw = e.composedPath ? e.composedPath()[0] : e.target;
      if (!(raw instanceof Element)) return;
      const el = raw.closest(INTERACTIVE) || raw;
      // Clicks on checkboxes, radios and selects are reported by "change" instead.
      if (el instanceof HTMLSelectElement) return;
      if (el instanceof HTMLInputElement && ["checkbox", "radio", "file"].includes(el.type)) return;
      flushAll();
      emit({ kind: "click", target: describe(el) });
    },
    true,
  );

  document.addEventListener("submit", () => flushAll(), true);
  window.addEventListener("pagehide", flushAll, true);
  // The server calls this when teaching stops, so a half-typed field is not lost.
  window[`${BINDING}_flush`] = flushAll;
})();
