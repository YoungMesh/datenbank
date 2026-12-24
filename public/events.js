// Ersetzt Inline-Handler, damit die CSP kein 'unsafe-inline' für Skripte braucht.
// Versteht nur data-on<ereignis>="funktion(arg, ...)" – kein eval.
(() => {
  const EVENTS = ['click', 'change', 'input', 'keydown', 'submit'];
  const SELECTOR = EVENTS.map(e => `[data-on${e}]`).join(',');
  const bound = new WeakSet();

  function parseArg(raw, el, event) {
    if (raw === 'event') return event;
    if (raw === 'this') return el;
    if (raw === 'this.value') return el.value;
    if (raw === 'this.checked') return el.checked;
    if (raw === 'true' || raw === 'false') return raw === 'true';
    if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw);
    const text = raw.match(/^'([^']*)'$/);
    if (text) return text[1];
    throw new Error(`Unbekanntes Argument: ${raw}`);
  }

  function run(expr, el, event) {
    if (expr === 'event.stopPropagation()') return event.stopPropagation();
    const call = expr.match(/^([A-Za-z_$][\w$]*)\((.*)\)$/);
    const fn = call && window[call[1]];
    if (typeof fn !== 'function') return console.error('Unbekannter Handler:', expr);
    const args = call[2].trim() ? call[2].split(',').map(a => parseArg(a.trim(), el, event)) : [];
    fn.apply(el, args);
  }

  function bind(el) {
    if (bound.has(el)) return;
    bound.add(el);
    EVENTS.forEach(type => {
      if (el.hasAttribute(`data-on${type}`)) {
        el.addEventListener(type, event => run(el.getAttribute(`data-on${type}`).trim(), el, event));
      }
    });
  }

  function scan(root) {
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    if (root.matches(SELECTOR)) bind(root);
    root.querySelectorAll(SELECTOR).forEach(bind);
  }

  scan(document.documentElement);
  new MutationObserver(list => list.forEach(m => m.addedNodes.forEach(scan)))
    .observe(document.documentElement, { childList: true, subtree: true });
})();
