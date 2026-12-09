// Scripts run in a browser tab's page for agents (browser-agent.ts). Each is
// a self-contained function, sent as its source and called with one JSON
// argument, so it must not use anything from this module.
//
// Elements an agent can act on get refs like "e12" in a snapshot; the page
// keeps them in a map of its own (window.__senjuRefs) rather than in the
// DOM, so frameworks never see a changed attribute.

/** Runs a page script with its argument. */
export function pageCall<A>(fn: (arg: A) => unknown, arg: A): string {
  return `(${fn.toString()})(${JSON.stringify(arg)})`;
}

/**
 * A text outline of the page: headings, text, and the elements one can act
 * on with their refs, roles, names and states.
 */
export function snapshotScript({ selector, max }: { selector?: string; max: number }): string {
  const w = window as unknown as { __senjuRefs?: Map<string, WeakRef<Element>>; __senjuIds?: WeakMap<Element, string>; __senjuNext?: number };
  w.__senjuRefs ??= new Map();
  w.__senjuIds ??= new WeakMap();
  w.__senjuNext ??= 0;
  const refs = w.__senjuRefs;
  const ids = w.__senjuIds;
  const root = selector ? document.querySelector(selector) : document.body;
  if (!root) return `Nothing matches ${selector}.`;
  const lines: string[] = [];
  let size = 0;
  let cut = false;
  const push = (depth: number, text: string) => {
    if (cut) return;
    const line = `${'  '.repeat(depth)}${text}`;
    size += line.length + 1;
    if (size > max) {
      cut = true;
      return;
    }
    lines.push(line);
  };
  const clean = (text: string | null | undefined, limit = 120) => {
    const t = (text ?? '').replace(/\s+/g, ' ').trim();
    return t.length > limit ? `${t.slice(0, limit - 1)}…` : t;
  };
  const refOf = (el: Element) => {
    let id = ids.get(el);
    if (!id) {
      w.__senjuNext = (w.__senjuNext ?? 0) + 1;
      id = `e${w.__senjuNext}`;
      ids.set(el, id);
    }
    refs.set(id, new WeakRef(el));
    return id;
  };
  const shown = (el: Element) => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const check = (el as HTMLElement & { checkVisibility?: (o: object) => boolean }).checkVisibility;
    if (check) return check.call(el, { visibilityProperty: true, contentVisibilityAuto: true });
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };
  const label = (el: Element) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const text = by
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
      if (clean(text)) return clean(text);
    }
    const field = el as HTMLInputElement;
    if (field.labels?.length) return clean([...field.labels].map((l) => l.textContent).join(' '));
    if (el.tagName === 'IMG') return clean(el.getAttribute('alt'));
    const text = clean((el as HTMLElement).innerText ?? el.textContent);
    if (text) return text;
    return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || el.querySelector('img[alt]')?.getAttribute('alt') || '');
  };
  const textTypes = ['text', 'email', 'search', 'password', 'number', 'tel', 'url', 'date', 'datetime-local', 'time', 'month', 'week', ''];
  const role = (el: Element): string | null => {
    const explicit = el.getAttribute('role');
    if (explicit && explicit !== 'presentation' && explicit !== 'none' && explicit !== 'generic') return explicit;
    const tag = el.tagName;
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      const type = (el as HTMLInputElement).type;
      if (type === 'hidden') return null;
      if (type === 'checkbox' || type === 'radio' || type === 'range' || type === 'file' || type === 'color') return type === 'range' ? 'slider' : type;
      if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
      return textTypes.includes(type) ? 'textbox' : type;
    }
    if ((el as HTMLElement).isContentEditable && !(el.parentElement as HTMLElement | null)?.isContentEditable) return 'textbox';
    if (el.hasAttribute('onclick') || (el.hasAttribute('tabindex') && Number(el.getAttribute('tabindex')) >= 0)) return 'clickable';
    if (getComputedStyle(el).cursor === 'pointer' && el.parentElement && getComputedStyle(el.parentElement).cursor !== 'pointer') return 'clickable';
    return null;
  };
  const containers: Record<string, string> = { NAV: 'navigation', MAIN: 'main', HEADER: 'header', FOOTER: 'footer', ASIDE: 'aside', FORM: 'form', DIALOG: 'dialog', UL: 'list', OL: 'list', TABLE: 'table', TR: 'row', LI: 'item', FIELDSET: 'group' };
  const landmarks = ['dialog', 'alertdialog', 'list', 'listbox', 'menu', 'menubar', 'tablist', 'navigation', 'form', 'group', 'region', 'table', 'grid', 'tree', 'toolbar', 'radiogroup', 'tabpanel', 'main', 'banner', 'contentinfo', 'complementary', 'alert', 'status', 'row', 'cell', 'listitem', 'article', 'search'];
  const leaves = ['link', 'button', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'slider', 'spinbutton', 'clickable', 'file', 'color'];
  const interactive = 'a[href],button,input,select,textarea,summary,[role],[onclick],[tabindex],[contenteditable],h1,h2,h3,h4,h5,h6,img[alt],iframe';
  const describe = (el: Element, r: string): string => {
    const parts = [`[${refOf(el)}] ${r}`];
    const name = label(el);
    if (name) parts.push(JSON.stringify(name));
    const field = el as HTMLInputElement;
    if (r === 'textbox' || r === 'combobox' || r === 'slider' || r === 'searchbox' || r === 'spinbutton') {
      if (el.tagName === 'SELECT') {
        const select = el as unknown as HTMLSelectElement;
        const chosen = select.selectedOptions[0];
        if (chosen) parts.push(`value=${JSON.stringify(clean(chosen.textContent, 60))}`);
        const options = [...select.options].slice(0, 25).map((o) => clean(o.textContent, 40));
        parts.push(`options=${JSON.stringify(options)}${select.options.length > 25 ? ` (+${select.options.length - 25})` : ''}`);
      } else if (field.type === 'password') {
        if (field.value) parts.push('value=(hidden)');
      } else if ('value' in field && field.value) {
        parts.push(`value=${JSON.stringify(clean(field.value, 200))}`);
      } else if ((el as HTMLElement).isContentEditable) {
        const text = clean((el as HTMLElement).innerText, 200);
        if (text && text !== name) parts.push(`value=${JSON.stringify(text)}`);
      }
      if (field.placeholder && field.placeholder !== name) parts.push(`placeholder=${JSON.stringify(clean(field.placeholder, 60))}`);
    }
    if ((r === 'checkbox' || r === 'radio' || r === 'switch') && ('checked' in field ? field.checked : el.getAttribute('aria-checked') === 'true')) parts.push('checked');
    if (el.getAttribute('aria-expanded')) parts.push(el.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed');
    if (el.getAttribute('aria-selected') === 'true') parts.push('selected');
    if ((field as { disabled?: boolean }).disabled || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    if (r === 'link') {
      const href = el.getAttribute('href') ?? '';
      if (href && !href.startsWith('javascript:')) parts.push(`-> ${clean(href, 100)}`);
    }
    return parts.join(' ');
  };
  const walk = (node: Element, depth: number) => {
    if (cut) return;
    const children = [...((node as HTMLElement).shadowRoot?.children ?? []), ...node.children];
    for (const el of children) {
      if (cut) return;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'SVG' || tag === 'svg' || tag === 'HEAD') continue;
      if (!shown(el)) continue;
      const heading = /^H([1-6])$/.exec(tag);
      if (heading) {
        push(depth, `${'#'.repeat(Number(heading[1]))} ${clean((el as HTMLElement).innerText, 200)}`);
        continue;
      }
      if (tag === 'IFRAME') {
        push(depth, `iframe ${clean(el.getAttribute('src') || el.getAttribute('title') || '', 100)}`.trim());
        continue;
      }
      const r = role(el);
      const container = containers[tag] ?? (r && landmarks.includes(r) ? r : undefined);
      if (r && !container && (r !== 'clickable' || !el.querySelector(interactive))) {
        push(depth, describe(el, r));
        // Controls are named by their text; other roles may hold controls of their own.
        if (!leaves.includes(r) && el.querySelector(interactive)) walk(el, depth + 1);
        continue;
      }
      if (container) {
        const name = el.getAttribute('aria-label');
        if (['LI', 'TR'].includes(tag) || ['listitem', 'row', 'cell'].includes(container)) {
          if (!el.querySelector(interactive)) {
            const text = clean((el as HTMLElement).innerText, 300);
            if (text) push(depth, `- ${text}`);
            continue;
          }
          push(depth, '-');
        } else {
          push(depth, `${container}${name ? ` ${JSON.stringify(clean(name))}` : ''}:`);
        }
        walk(el, depth + 1);
        continue;
      }
      if (!el.querySelector(interactive)) {
        const text = clean((el as HTMLElement).innerText, 400);
        if (text) push(depth, text);
        continue;
      }
      // Text of its own around the elements below it.
      const own = [...el.childNodes]
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? '')
        .join(' ');
      if (clean(own)) push(depth, clean(own, 400));
      walk(el, depth);
    }
  };
  walk(root, 0);
  if (cut) lines.push(`… cut at ${max} characters: snapshot a part with a selector, or scroll.`);
  return lines.join('\n') || '(the page shows nothing)';
}

/** The element of a ref or selector: scrolled into view, with its center in the viewport. */
export function locateScript({ ref, selector }: { ref?: string; selector?: string }): { x: number; y: number; width: number; height: number; left: number; top: number; label: string; covered?: string } | { error: string } {
  const w = window as unknown as { __senjuRefs?: Map<string, WeakRef<Element>> };
  const el = ref ? w.__senjuRefs?.get(ref)?.deref() : selector ? document.querySelector(selector) : null;
  if (!el || !el.isConnected) return { error: ref ? `There is no element ${ref} on the page any more: take a new snapshot.` : `Nothing matches ${selector}.` };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const name = (e: Element) => {
    const text = ((e as HTMLElement).innerText || e.getAttribute('aria-label') || e.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    return `${e.tagName.toLowerCase()}${text ? ` "${text}"` : ''}`;
  };
  const hit = document.elementFromPoint(x, y);
  const covered = hit && hit !== el && !el.contains(hit) && !hit.contains(el) ? name(hit) : undefined;
  return { x, y, width: rect.width, height: rect.height, left: rect.left, top: rect.top, label: `${ref ? `${ref} ` : ''}${name(el)}`, covered };
}

/** Focuses a field to type into; without `append`, selects what it holds so typing replaces it. */
export function focusScript({ ref, selector, append }: { ref?: string; selector?: string; append?: boolean }): { label: string } | { error: string } {
  const w = window as unknown as { __senjuRefs?: Map<string, WeakRef<Element>> };
  const el = (ref ? w.__senjuRefs?.get(ref)?.deref() : selector ? document.querySelector(selector) : document.activeElement) as HTMLElement | null | undefined;
  if (!el || !el.isConnected) return { error: ref ? `There is no element ${ref} on the page any more: take a new snapshot.` : selector ? `Nothing matches ${selector}.` : 'No field has the focus: name one.' };
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  el.focus();
  const field = el as HTMLInputElement;
  if (typeof field.select === 'function' && 'value' in field) {
    if (append) field.setSelectionRange?.(field.value.length, field.value.length);
    else field.select();
  } else if (el.isContentEditable) {
    const range = document.createRange();
    range.selectNodeContents(el);
    if (append) range.collapse(false);
    const selection = getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
  return { label: `${ref ? `${ref} ` : ''}${el.tagName.toLowerCase()}` };
}

/** Chooses an option of a select by its value or label. */
export function selectScript({ ref, selector, value }: { ref?: string; selector?: string; value: string }): { text: string } | { error: string } {
  const w = window as unknown as { __senjuRefs?: Map<string, WeakRef<Element>> };
  const el = (ref ? w.__senjuRefs?.get(ref)?.deref() : selector ? document.querySelector(selector) : null) as HTMLSelectElement | null | undefined;
  if (!el || !el.isConnected) return { error: ref ? `There is no element ${ref} on the page any more: take a new snapshot.` : `Nothing matches ${selector}.` };
  if (el.tagName !== 'SELECT') return { error: `${ref ?? selector} is not a select: click it and then the option.` };
  const wanted = value.trim().toLowerCase();
  const option = [...el.options].find((o) => o.value === value) ?? [...el.options].find((o) => (o.textContent ?? '').trim().toLowerCase() === wanted);
  if (!option) return { error: `${ref ?? selector} has no option ${JSON.stringify(value)}; it has ${JSON.stringify([...el.options].map((o) => (o.textContent ?? '').trim()).slice(0, 30))}.` };
  el.value = option.value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { text: `Selected ${JSON.stringify((option.textContent ?? '').trim())}` };
}

/** Whether text or an element is on the page. */
export function findScript({ text, selector }: { text?: string; selector?: string }): boolean {
  if (selector) {
    const el = document.querySelector(selector) as HTMLElement | null;
    return !!el && (el.checkVisibility?.() ?? true);
  }
  return !!text && (document.body?.innerText ?? '').includes(text);
}

/** Where the page is scrolled to. */
export function scrollScript(): { x: number; y: number; height: number; viewport: number } {
  return { x: Math.round(scrollX), y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: innerHeight };
}
