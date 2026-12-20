// Injected on demand into pages (isolated world). Exposes globalThis.__nohead.handle(method, params, session).
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { EXT_KIND, extOf, streamTypeOf, type MediaItem } from "@nohead/protocol";

type Err = { __error: { code: string; message: string; data?: any } };
const fail = (code: string, message: string, data?: any): never => {
  throw { __nohead: true, code, message, data };
};

// ------------------------------------------------------------------ refs (per session)
interface RefStore { n: number; byRef: Map<string, WeakRef<Element>>; byEl: WeakMap<Element, string> }
const stores = new Map<string, RefStore>();
function store(session: string): RefStore {
  let s = stores.get(session);
  if (!s) stores.set(session, (s = { n: 0, byRef: new Map(), byEl: new WeakMap() }));
  return s;
}
function refFor(session: string, el: Element): string {
  const s = store(session);
  let r = s.byEl.get(el);
  if (!r) {
    r = "e" + ++s.n;
    s.byEl.set(el, r);
    s.byRef.set(r, new WeakRef(el));
  }
  return r;
}
function resolve(session: string, p: any): Element {
  if (p.ref) {
    const ref = String(p.ref).replace(/^@/, "").replace(/^ref=/, "");
    const el = store(session).byRef.get(ref)?.deref();
    if (!el || !el.isConnected) fail("stale_ref", `ref ${ref} is stale or unknown; take a new snapshot`);
    return el!;
  }
  if (p.selector) {
    const el = deepQuery(document, p.selector);
    if (!el) fail("not_found", `no element matches selector ${p.selector}`);
    return el!;
  }
  return fail("bad_params", "ref or selector required");
}
function deepQuery(root: Document | ShadowRoot | Element, sel: string): Element | null {
  const direct = root.querySelector(sel);
  if (direct) return direct;
  for (const el of root.querySelectorAll("*")) {
    if ((el as any).shadowRoot) {
      const f = deepQuery((el as any).shadowRoot, sel);
      if (f) return f;
    }
  }
  return null;
}

// ------------------------------------------------------------------ visibility / roles / names
function isVisible(el: Element): boolean {
  const anyEl = el as any;
  if (typeof anyEl.checkVisibility === "function") {
    if (!anyEl.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })) return false;
  } else {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
  }
  const r = el.getBoundingClientRect();
  return r.width > 0 || r.height > 0 || el.tagName === "OPTION";
}

const INPUT_ROLES: Record<string, string> = {
  button: "button", submit: "button", reset: "button", image: "button", checkbox: "checkbox", radio: "radio", range: "slider",
  search: "searchbox", email: "textbox", text: "textbox", tel: "textbox", url: "textbox", password: "textbox", number: "spinbutton", file: "button",
};
function roleOf(el: Element): string | null {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit.split(" ")[0];
  const t = el.tagName.toLowerCase();
  switch (t) {
    case "a": return el.hasAttribute("href") ? "link" : null;
    case "button": return "button";
    case "input": {
      const ty = ((el as HTMLInputElement).type || "text").toLowerCase();
      if (ty === "hidden") return null;
      return INPUT_ROLES[ty] ?? "textbox";
    }
    case "textarea": return "textbox";
    case "select": return (el as HTMLSelectElement).multiple ? "listbox" : "combobox";
    case "option": return "option";
    case "img": return "img";
    case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return "heading";
    case "ul": case "ol": return "list";
    case "li": return "listitem";
    case "nav": return "navigation";
    case "main": return "main";
    case "header": return "banner";
    case "footer": return "contentinfo";
    case "aside": return "complementary";
    case "form": return "form";
    case "table": return "table";
    case "tr": return "row";
    case "th": return "columnheader";
    case "td": return "cell";
    case "dialog": return "dialog";
    case "summary": return "button";
    case "p": return "paragraph";
    case "video": return "video";
    case "audio": return "audio";
    case "iframe": return "iframe";
    case "label": return null;
    case "blockquote": return "blockquote";
    case "pre": return "code";
    case "hr": return "separator";
  }
  if ((el as HTMLElement).isContentEditable && el.getAttribute("contenteditable") !== null) return "textbox";
  return null;
}
const INTERACTIVE = new Set(["link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "slider", "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "switch", "treeitem", "img", "video", "audio", "iframe"]);

const clean = (s: string | null | undefined, n = 100) => {
  const t = (s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};
function nameOf(el: Element): string {
  const aria = el.getAttribute("aria-label");
  if (aria) return clean(aria);
  const lb = el.getAttribute("aria-labelledby");
  if (lb) {
    const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent || "").join(" ");
    if (t.trim()) return clean(t);
  }
  const t = el.tagName;
  if (t === "IMG" || (t === "INPUT" && (el as HTMLInputElement).type === "image")) return clean(el.getAttribute("alt") || el.getAttribute("title") || "");
  if (t === "INPUT" || t === "TEXTAREA" || t === "SELECT") {
    const id = el.id;
    if (id) {
      const l = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (l) return clean(l.textContent);
    }
    const wrap = el.closest("label");
    if (wrap) return clean(wrap.textContent);
    const inp = el as HTMLInputElement;
    if (["submit", "button", "reset"].includes(inp.type)) return clean(inp.value || inp.type);
    return clean(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("name") || "");
  }
  if (t === "IFRAME") return clean(el.getAttribute("title") || el.getAttribute("src") || "");
  if (t === "VIDEO" || t === "AUDIO") return clean(el.getAttribute("title") || (el as HTMLMediaElement).currentSrc || (el as HTMLMediaElement).src || "");
  const title = el.getAttribute("title");
  const txt = (el as HTMLElement).innerText ?? el.textContent;
  return clean(txt || title || "");
}
function isSensitive(el: Element) {
  const i = el as HTMLInputElement;
  if (el.tagName !== "INPUT") return false;
  if (i.type === "password") return true;
  const ac = (i.autocomplete || "").toLowerCase();
  return /cc-number|cc-csc|cc-exp|one-time-code|new-password|current-password/.test(ac);
}
function pointerish(el: Element) {
  if ((el as HTMLElement).onclick || el.hasAttribute("onclick")) return true;
  const ti = el.getAttribute("tabindex");
  if (ti !== null && Number(ti) >= 0) return true;
  try {
    return getComputedStyle(el).cursor === "pointer" && !(el.parentElement && getComputedStyle(el.parentElement).cursor === "pointer");
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ snapshot
function snapshot(session: string, p: any) {
  const max = p.max_chars ?? 40000;
  const lines: string[] = [];
  let size = 0;
  let truncated = false;
  let refs = 0;
  const push = (depth: number, s: string) => {
    if (truncated) return;
    const line = "  ".repeat(depth) + "- " + s;
    size += line.length + 1;
    if (size > max) {
      truncated = true;
      return;
    }
    lines.push(line);
  };
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "svg", "SVG", "PATH"]);
  const walk = (node: Node, depth: number) => {
    if (truncated) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const t = clean(node.textContent, 300);
      if (t) push(depth, "text: " + JSON.stringify(t));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (SKIP.has(el.tagName)) return;
    if (el.getAttribute("aria-hidden") === "true" || (el as HTMLElement).hidden) return;
    if (!isVisible(el) && !(el.tagName === "SELECT" || el.tagName === "OPTION")) {
      // invisible containers can still hold visible fixed children; cheap check
      if (getComputedStyle(el).display === "none") return;
    }
    let role = roleOf(el);
    const interactive = (role && INTERACTIVE.has(role)) || (!role && pointerish(el));
    if (!role && interactive) role = "clickable";
    let childDepth = depth;
    if (role) {
      let s = role;
      const nm = nameOf(el);
      // leaf-ish roles: name already includes text
      const leaf = ["link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "img", "heading", "option", "paragraph", "cell", "columnheader", "listitem", "clickable", "menuitem", "tab", "code", "slider", "spinbutton", "listbox", "video", "audio", "iframe", "blockquote", "switch"].includes(role);
      if (nm) s += " " + JSON.stringify(nm);
      if (role === "heading") s += ` [level=${el.tagName.slice(1) || el.getAttribute("aria-level") || ""}]`;
      if (interactive) {
        s += ` [ref=${refFor(session, el)}]`;
        refs++;
      }
      const inp = el as HTMLInputElement;
      if (role === "checkbox" || role === "radio" || role === "switch") s += inp.checked || el.getAttribute("aria-checked") === "true" ? " [checked]" : " [unchecked]";
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
        if (inp.value) s += " value=" + (isSensitive(el) ? '"••••"' : JSON.stringify(clean(inp.value, 200)));
        if (inp.disabled) s += " [disabled]";
      }
      if (el.tagName === "SELECT") {
        const sel = el as HTMLSelectElement;
        s += " value=" + JSON.stringify([...sel.selectedOptions].map((o) => o.text).join(", "));
        s += " options=" + JSON.stringify([...sel.options].slice(0, 30).map((o) => o.text));
      }
      if (role === "link") {
        const href = el.getAttribute("href");
        if (href && !href.startsWith("javascript:")) s += " -> " + href.slice(0, 200);
      }
      if (role === "img") {
        const src = (el as HTMLImageElement).currentSrc || (el as HTMLImageElement).src;
        if (src && !src.startsWith("data:")) s += " src=" + src.slice(0, 200);
      }
      if ((el as HTMLButtonElement).disabled) s += " [disabled]";
      push(depth, s);
      childDepth = depth + 1;
      if (leaf && el.tagName !== "SELECT") {
        // still descend into leaf containers that hold interactive children (e.g. li > a)
        const inner = el.querySelector("a[href],button,input,select,textarea,[role=button],[role=link],[tabindex]");
        if (!inner || role === "link" || role === "button") return;
      }
    }
    if (el.tagName === "SELECT") return;
    const kids: Node[] = [];
    if ((el as any).shadowRoot) kids.push(...(el as any).shadowRoot.childNodes);
    kids.push(...el.childNodes);
    if (el.tagName === "IFRAME") {
      try {
        const d = (el as HTMLIFrameElement).contentDocument;
        if (d?.body) kids.push(d.body);
      } catch {}
    }
    for (const k of kids) walk(k, childDepth);
  };
  const root = p.ref || p.selector ? resolve(session, p) : document.body;
  if (root) walk(root, 0);
  return { snapshot: lines.join("\n"), truncated, refs, chars: size };
}

// ------------------------------------------------------------------ content / html
function htmlOf(session: string, p: any) {
  const root: Element = p.ref || p.selector ? resolve(session, p) : document.documentElement;
  let html: string;
  if (p.include_shadow_dom && typeof (root as any).getHTML === "function") {
    const shadowRoots: ShadowRoot[] = [];
    root.querySelectorAll("*").forEach((e) => (e as any).shadowRoot && shadowRoots.push((e as any).shadowRoot));
    html = (root as any).getHTML({ serializableShadowRoots: true, shadowRoots });
    if (root === document.documentElement) html = `<html>${html}</html>`;
  } else html = root.outerHTML;
  const strip: string[] = p.strip === true ? ["script", "style", "noscript"] : Array.isArray(p.strip) ? p.strip : [];
  if (strip.length) {
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    tpl.content.querySelectorAll(strip.join(",")).forEach((e) => e.remove());
    html = tpl.innerHTML;
  }
  const len = html.length;
  if (p.max_chars && len > p.max_chars) html = html.slice(0, p.max_chars);
  return { html, length: len, truncated: !!p.max_chars && len > p.max_chars, doctype: document.doctype ? `<!DOCTYPE ${document.doctype.name}>` : null, frame_url: location.href };
}

function contentOf(session: string, p: any) {
  const fmt = p.format ?? "markdown";
  const scope: Element | null = p.ref || p.selector ? resolve(session, p) : null;
  if (fmt === "text") {
    const t = ((scope ?? document.body) as HTMLElement).innerText;
    return cap({ format: "text", text: t }, p, "text");
  }
  if (fmt === "links") {
    const links = [...(scope ?? document).querySelectorAll("a[href]")].map((a) => ({ text: clean((a as HTMLElement).innerText || a.getAttribute("title") || "", 200), href: (a as HTMLAnchorElement).href })).filter((l) => !l.href.startsWith("javascript:"));
    return { format: "links", links: links.slice(0, p.limit ?? 1000), total: links.length };
  }
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
  td.remove(["script", "style", "noscript", "iframe"] as any);
  let md = "";
  let title = document.title;
  let byline: string | null = null;
  if (!scope && p.readability !== false) {
    try {
      const art = new Readability(document.cloneNode(true) as Document, { charThreshold: 200 }).parse();
      if (art?.content && (art.textContent || "").trim().length > 200) {
        md = td.turndown(art.content);
        title = art.title || title;
        byline = art.byline ?? null;
      }
    } catch {}
  }
  if (!md) md = td.turndown(((scope ?? document.body) as HTMLElement).innerHTML);
  return cap({ format: "markdown", title, byline, markdown: md, readability: !!byline || md.length > 0 }, p, "markdown");
}
function cap(o: any, p: any, key: string) {
  const max = p.max_chars ?? 100000;
  const v: string = o[key] || "";
  o.length = v.length;
  if (v.length > max) {
    o[key] = v.slice(0, max);
    o.truncated = true;
  }
  return o;
}

// ------------------------------------------------------------------ actions
function absRect(el: Element) {
  const r = el.getBoundingClientRect();
  let x = r.left, y = r.top;
  let w: Window | null = el.ownerDocument.defaultView;
  while (w && w !== window.top && w.frameElement) {
    const fr = w.frameElement.getBoundingClientRect();
    x += fr.left;
    y += fr.top;
    w = w.parent;
  }
  return { x, y, width: r.width, height: r.height };
}
function describe(el: Element) {
  const role = roleOf(el) ?? el.tagName.toLowerCase();
  return `${role} ${JSON.stringify(nameOf(el))}`;
}
function locate(session: string, p: any) {
  const el = resolve(session, p);
  if (p.scroll !== false) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
  const rect = absRect(el);
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, rect, dpr: devicePixelRatio, scrollX, scrollY, desc: describe(el), visible: isVisible(el), hidden: document.visibilityState === "hidden" };
}
// ---- viewport coordinates (CSS px from the top-left of the top-level viewport)
function checkPoint(p: any) {
  const x = Number(p.x), y = Number(p.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) fail("bad_params", "x and y (viewport CSS pixels) are required");
  if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) fail("bad_params", `point (${x}, ${y}) is outside the viewport (${innerWidth}x${innerHeight} CSS px)`, { viewport: { width: innerWidth, height: innerHeight } });
  return { x, y };
}
function elementAt(x: number, y: number): Element | null {
  let el = document.elementFromPoint(x, y);
  // descend into open shadow roots
  while (el && (el as any).shadowRoot) {
    const inner = (el as any).shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}
function at(p: any) {
  const { x, y } = checkPoint(p);
  const el = elementAt(x, y);
  return {
    x, y,
    target: el ? describeAt(el) : null,
    frame: el?.tagName === "IFRAME" ? (el as HTMLIFrameElement).src || "(iframe)" : undefined,
    viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
    hidden: document.visibilityState === "hidden",
  };
}
function describeAt(el: Element) {
  const d = describe(el);
  const id = el.id ? `#${el.id}` : "";
  const cls = typeof (el as HTMLElement).className === "string" && (el as HTMLElement).className.trim() ? "." + (el as HTMLElement).className.trim().split(/\s+/).slice(0, 2).join(".") : "";
  return `${d} <${el.tagName.toLowerCase()}${id}${cls}>`;
}
const BTN: Record<string, number> = { left: 0, middle: 1, right: 2 };
const BTNS: Record<string, number> = { left: 1, middle: 4, right: 2 };
function pointerAt(el: Element, type: string, x: number, y: number, extra: any = {}) {
  const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x + screenX, screenY: y + screenY, ...extra };
  const E = type.startsWith("pointer") ? PointerEvent : type === "wheel" ? WheelEvent : MouseEvent;
  return el.dispatchEvent(new E(type, { pointerId: 1, isPrimary: true, pointerType: "mouse", ...init } as any));
}
function clickAt(p: any) {
  const { x, y } = checkPoint(p);
  const el = elementAt(x, y) ?? fail("not_found", `nothing at (${x}, ${y})`);
  const b = p.button ?? "left";
  const button = BTN[b] ?? 0, buttons = BTNS[b] ?? 1;
  for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) pointerAt(el, t, x, y);
  const n = p.double ? 2 : 1;
  for (let i = 1; i <= n; i++) {
    pointerAt(el, "pointerdown", x, y, { button, buttons, detail: i });
    pointerAt(el, "mousedown", x, y, { button, buttons, detail: i });
    if (i === 1 && (el as HTMLElement).focus) (el as HTMLElement).focus({ preventScroll: true });
    pointerAt(el, "pointerup", x, y, { button, buttons: 0, detail: i });
    pointerAt(el, "mouseup", x, y, { button, buttons: 0, detail: i });
    if (b === "left") pointerAt(el, "click", x, y, { button, detail: i });
    else if (b === "right") pointerAt(el, "contextmenu", x, y, { button, buttons: 0 });
    else pointerAt(el, "auxclick", x, y, { button });
  }
  if (p.double && b === "left") pointerAt(el, "dblclick", x, y, { button, detail: 2 });
  return { clicked: describeAt(el), x, y };
}
function hoverAt(p: any) {
  const { x, y } = checkPoint(p);
  const el = elementAt(x, y) ?? fail("not_found", `nothing at (${x}, ${y})`);
  for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) pointerAt(el, t, x, y);
  return { hovered: describeAt(el), x, y };
}
async function dragAt(p: any) {
  const a = checkPoint(p);
  const b = checkPoint({ x: p.to_x, y: p.to_y });
  const el = elementAt(a.x, a.y) ?? fail("not_found", `nothing at (${a.x}, ${a.y})`);
  const btn = p.button ?? "left";
  const button = BTN[btn] ?? 0, buttons = BTNS[btn] ?? 1;
  const steps = Math.max(1, Math.min(200, p.steps ?? 12));
  const delay = Math.max(0, (p.duration_ms ?? 300) / steps);
  pointerAt(el, "pointermove", a.x, a.y);
  pointerAt(el, "pointerdown", a.x, a.y, { button, buttons });
  pointerAt(el, "mousedown", a.x, a.y, { button, buttons });
  try { (el as any).setPointerCapture?.(1); } catch {}
  let last = el;
  for (let i = 1; i <= steps; i++) {
    const x = a.x + ((b.x - a.x) * i) / steps, y = a.y + ((b.y - a.y) * i) / steps;
    last = elementAt(x, y) ?? last;
    const tgt = el.isConnected ? el : last;
    pointerAt(tgt, "pointermove", x, y, { buttons });
    pointerAt(tgt, "mousemove", x, y, { buttons });
    if (delay) await new Promise((r) => setTimeout(r, delay));
  }
  const end = el.isConnected ? el : last;
  pointerAt(end, "pointerup", b.x, b.y, { button, buttons: 0 });
  pointerAt(end, "mouseup", b.x, b.y, { button, buttons: 0 });
  return { dragged: describeAt(el), from: a, to: b };
}
function wheelAt(p: any) {
  const { x, y } = checkPoint(p);
  const el = elementAt(x, y) ?? fail("not_found", `nothing at (${x}, ${y})`);
  const notCanceled = pointerAt(el, "wheel", x, y, { deltaX: p.dx || 0, deltaY: p.dy ?? 100, deltaMode: 0 });
  // synthetic wheel events don't scroll; emulate it when the page didn't handle the event
  if (notCanceled) {
    let s: Element | null = el;
    while (s && s !== document.documentElement && !(s.scrollHeight > s.clientHeight && /(auto|scroll)/.test(getComputedStyle(s).overflowY))) s = s.parentElement;
    (s && s !== document.documentElement ? s : window).scrollBy(p.dx || 0, p.dy ?? 100);
  }
  return { wheel: describeAt(el), x, y, dx: p.dx || 0, dy: p.dy ?? 100, scrollX, scrollY };
}

function mouse(el: Element, type: string, extra: any = {}) {
  const r = el.getBoundingClientRect();
  const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button: 0, ...extra };
  const E = type.startsWith("pointer") ? PointerEvent : MouseEvent;
  return el.dispatchEvent(new E(type, { pointerId: 1, isPrimary: true, pointerType: "mouse", ...init } as any));
}
function syntheticClick(el: Element, double = false) {
  el.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
  for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointerdown", "mousedown"]) mouse(el, t);
  if ((el as HTMLElement).focus) (el as HTMLElement).focus({ preventScroll: true });
  for (const t of ["pointerup", "mouseup"]) mouse(el, t);
  (el as HTMLElement).click();
  if (double) {
    (el as HTMLElement).click();
    mouse(el, "dblclick", { detail: 2 });
  }
}
function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter ? setter.call(el, value) : (el.value = value);
}
function editable(el: Element) {
  const t = el.tagName;
  if (t === "TEXTAREA") return true;
  if (t === "INPUT") return !["checkbox", "radio", "button", "submit", "reset", "file", "image", "range", "color"].includes((el as HTMLInputElement).type);
  return (el as HTMLElement).isContentEditable;
}
function focusEl(session: string, p: any) {
  const el = resolve(session, p) as HTMLElement;
  el.scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
  el.focus();
  const ed = editable(el);
  if (ed && p.clear !== false && (p.clear || p.text !== undefined)) {
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      if (p.clear) {
        setNativeValue(el as HTMLInputElement, "");
        el.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        const i = el as HTMLInputElement;
        try { i.setSelectionRange(i.value.length, i.value.length); } catch {}
      }
    } else if (p.clear) {
      el.textContent = "";
    }
  }
  return { desc: describe(el), editable: ed, hidden: document.visibilityState === "hidden" };
}
function typeText(session: string, p: any) {
  const el = resolve(session, p) as HTMLElement;
  if (!editable(el)) fail("bad_params", `element is not editable: ${describe(el)}`);
  el.focus();
  const text = String(p.text ?? "");
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    const i = el as HTMLInputElement;
    const base = p.clear ? "" : i.value;
    for (const ch of text) i.dispatchEvent(new KeyboardEvent("keydown", { key: ch, bubbles: true }));
    setNativeValue(i, base + text);
    i.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    i.dispatchEvent(new Event("change", { bubbles: true }));
  } else {
    if (p.clear) el.textContent = "";
    document.execCommand("insertText", false, text);
  }
  if (p.submit) pressKey(el, "Enter");
  return { typed: describe(el), value: isSensitive(el) ? "••••" : (el as HTMLInputElement).value ?? el.textContent };
}
function pressKey(target: Element, key: string) {
  const k = key.split("+").pop() || key;
  const init = { key: k, bubbles: true, cancelable: true, composed: true, ctrlKey: /ctrl|control/i.test(key), metaKey: /meta|cmd/i.test(key), shiftKey: /shift/i.test(key), altKey: /alt/i.test(key) };
  const notCanceled = target.dispatchEvent(new KeyboardEvent("keydown", init));
  target.dispatchEvent(new KeyboardEvent("keypress", init));
  target.dispatchEvent(new KeyboardEvent("keyup", init));
  if (notCanceled && k.toLowerCase() === "enter") {
    const form = (target as HTMLInputElement).form;
    if (form && target.tagName === "INPUT") form.requestSubmit ? form.requestSubmit() : form.submit();
    else if (target.tagName === "BUTTON" || target.tagName === "A") (target as HTMLElement).click();
  }
}

// ------------------------------------------------------------------ media
const LAZY_ATTRS = ["data-src", "data-srcset", "data-original", "data-lazy", "data-lazy-src", "data-url", "data-bg", "data-background", "data-hi-res-src", "data-full", "data-zoom-src"];
function abs(u: string | null | undefined): string | null {
  if (!u) return null;
  u = u.trim();
  if (!u || /^(javascript|about|mailto|tel):/i.test(u) || u.startsWith("#")) return null;
  try {
    return new URL(u, document.baseURI).href;
  } catch {
    return null;
  }
}
function parseSrcset(s: string | null) {
  if (!s) return [] as { url: string; w?: number; x?: number }[];
  return s
    .split(/,\s+(?=\S)/)
    .map((part) => {
      const [u, d] = part.trim().split(/\s+/);
      const url = abs(u);
      if (!url) return null;
      const w = d?.endsWith("w") ? parseInt(d) : undefined;
      const x = d?.endsWith("x") ? parseFloat(d) : undefined;
      return { url, w, x };
    })
    .filter(Boolean) as any[];
}
const EMBEDS: [RegExp, string][] = [
  [/(?:youtube\.com|youtube-nocookie\.com)\/embed\/([\w-]{6,})/, "youtube"],
  [/youtu\.be\/([\w-]{6,})/, "youtube"],
  [/player\.vimeo\.com\/video\/(\d+)/, "vimeo"],
  [/dailymotion\.com\/embed\/video\/(\w+)/, "dailymotion"],
  [/player\.twitch\.tv\/\?.*(?:video|channel)=(\w+)/, "twitch"],
  [/open\.spotify\.com\/embed\/(\w+\/\w+)/, "spotify"],
  [/w\.soundcloud\.com\/player\/\?url=([^&]+)/, "soundcloud"],
];

function collectMedia(session: string, p: any) {
  const items: MediaItem[] = [];
  const page = location.href;
  const scope: Element | Document = p.in_scope ? (/^@?e\d+$/.test(p.in_scope) ? resolve(session, { ref: p.in_scope }) : deepQuery(document, p.in_scope) ?? fail("not_found", "in_scope not found")) : document;
  const srcs: Set<string> | null = p.source?.length ? new Set(p.source) : null;
  const want = (s: string) => !srcs || srcs.has(s);
  let blobMedia = 0;
  const add = (url: string | null, o: Partial<MediaItem> & { source: MediaItem["source"] }, el?: Element) => {
    if (!url) return;
    if (url.startsWith("blob:")) {
      blobMedia++;
      return;
    }
    if (url.startsWith("data:") && !p.include_data) return;
    const ext = extOf(url);
    const st = streamTypeOf(url, o.mime);
    let kind = o.kind ?? (st ? "stream" : ext ? EXT_KIND[ext] : undefined) ?? "other";
    if (st) kind = "stream";
    const it: MediaItem = { url, kind, ext, page_url: page, ...o, stream_type: st ?? o.stream_type } as MediaItem;
    if (el) {
      it.visible = isVisible(el);
      if (p.refs !== false) it.ref = refFor(session, el);
      it.tag = it.tag ?? el.tagName.toLowerCase();
    }
    items.push(it);
  };
  const all = (sel: string) => [...(scope as any).querySelectorAll(sel)] as Element[];

  if (want("dom")) {
    for (const img of all("img") as HTMLImageElement[]) {
      const set = parseSrcset(img.getAttribute("srcset"));
      if (set.length && p.best_srcset !== false) {
        const best = set.slice().sort((a, b) => (b.w ?? (b.x ?? 1) * 1000) - (a.w ?? (a.x ?? 1) * 1000))[0];
        add(best.url, { kind: "image", source: "srcset", width: best.w ?? (img.naturalWidth || undefined), height: best.w && img.naturalWidth ? Math.round((best.w * img.naturalHeight) / img.naturalWidth) : (img.naturalHeight || undefined), alt: img.alt || undefined }, img);
      } else {
        for (const c of set) add(c.url, { kind: "image", source: "srcset", width: c.w, alt: img.alt || undefined }, img);
      }
      const cur = img.currentSrc || img.src;
      if (cur && !(set.length && p.best_srcset !== false)) add(abs(cur), { kind: "image", source: "dom", width: img.naturalWidth || undefined, height: img.naturalHeight || undefined, alt: img.alt || undefined }, img);
      else if (cur && set.length && !set.some((s) => s.url === cur)) add(abs(cur), { kind: "image", source: "dom", width: img.naturalWidth || undefined, height: img.naturalHeight || undefined, alt: img.alt || undefined }, img);
      for (const a of LAZY_ATTRS) {
        const v = img.getAttribute(a);
        if (!v) continue;
        if (a.endsWith("srcset")) for (const c of parseSrcset(v)) add(c.url, { kind: "image", source: "lazy", width: c.w, alt: img.alt || undefined }, img);
        else add(abs(v), { kind: "image", source: "lazy", alt: img.alt || undefined }, img);
      }
    }
    for (const s of all("picture > source")) {
      const type = s.getAttribute("type") || undefined;
      for (const c of parseSrcset(s.getAttribute("srcset") || s.getAttribute("data-srcset"))) add(c.url, { kind: "image", source: "srcset", mime: type, width: c.w }, s.parentElement?.querySelector("img") || s);
    }
    for (const el of all("[data-src],[data-bg],[data-background],[data-original]").filter((e) => e.tagName !== "IMG")) {
      for (const a of LAZY_ATTRS) {
        const v = el.getAttribute(a);
        if (v && !a.endsWith("srcset")) add(abs(v), { source: "lazy" }, el);
      }
    }
    for (const v of all("video, audio") as HTMLMediaElement[]) {
      const kind = v.tagName === "VIDEO" ? "video" : "audio";
      const src = v.currentSrc || v.getAttribute("src");
      if (src) add(abs(src), { kind, source: "dom", width: (v as HTMLVideoElement).videoWidth || undefined, height: (v as HTMLVideoElement).videoHeight || undefined }, v);
      if (v.tagName === "VIDEO" && v.getAttribute("poster")) add(abs(v.getAttribute("poster")), { kind: "image", source: "dom", tag: "poster" }, v);
      for (const s of v.querySelectorAll("source")) {
        const u = abs(s.getAttribute("src"));
        if (u && u !== abs(src)) add(u, { kind, source: "dom", mime: s.getAttribute("type") || undefined, tag: "source" }, v);
      }
      for (const t of v.querySelectorAll("track")) add(abs(t.getAttribute("src")), { kind: "other", source: "dom", tag: "track", mime: "text/vtt" }, v);
    }
    for (const o of all("object[data], embed[src]")) add(abs(o.getAttribute("data") || o.getAttribute("src")), { source: "dom", mime: o.getAttribute("type") || undefined }, o);
    for (const i of all("input[type=image]")) add(abs(i.getAttribute("src")), { kind: "image", source: "dom" }, i);
  }
  if (want("css")) {
    const els = all("*").slice(0, 8000);
    for (const el of els) {
      const cs = getComputedStyle(el);
      for (const prop of [cs.backgroundImage, cs.listStyleImage, cs.borderImageSource, cs.content]) {
        if (!prop || prop === "none" || !prop.includes("url(")) continue;
        for (const m of prop.matchAll(/url\((['"]?)(.*?)\1\)/g)) add(abs(m[2]), { kind: "image", source: "css" }, el);
      }
    }
  }
  if (want("link")) {
    for (const a of all("a[href]") as HTMLAnchorElement[]) {
      const u = abs(a.getAttribute("href"));
      if (!u) continue;
      const ext = extOf(u);
      if ((ext && EXT_KIND[ext]) || a.hasAttribute("download")) add(u, { source: "link", alt: clean(a.innerText, 120) || undefined }, a);
    }
  }
  if (want("meta") && scope === document) {
    const metas: [string, MediaItem["kind"]][] = [
      ["og:image", "image"], ["og:image:url", "image"], ["og:image:secure_url", "image"], ["twitter:image", "image"], ["twitter:image:src", "image"],
      ["og:video", "video"], ["og:video:url", "video"], ["og:video:secure_url", "video"], ["og:audio", "audio"], ["twitter:player:stream", "video"],
    ];
    for (const [prop, kind] of metas) {
      for (const m of document.querySelectorAll(`meta[property="${prop}"], meta[name="${prop}"]`)) add(abs(m.getAttribute("content")), { kind, source: "meta", tag: prop });
    }
    for (const l of document.querySelectorAll("link[rel~=icon], link[rel=apple-touch-icon], link[rel=preload][as=image], link[rel=preload][as=video], link[rel=preload][as=audio], link[rel=image_src]")) {
      const as = l.getAttribute("as");
      add(abs(l.getAttribute("href")), { kind: as === "video" ? "video" : as === "audio" ? "audio" : "image", source: "meta", tag: "link:" + l.getAttribute("rel") });
    }
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const walk = (o: any) => {
          if (!o || typeof o !== "object") return;
          if (Array.isArray(o)) return o.forEach(walk);
          for (const [k, v] of Object.entries(o)) {
            if (typeof v === "string" && ["contentUrl", "thumbnailUrl", "embedUrl", "image", "url"].includes(k)) {
              const u = abs(v);
              if (!u) continue;
              const ext = extOf(u);
              if (k === "url" && !(ext && EXT_KIND[ext])) continue;
              const kind = k === "image" || k === "thumbnailUrl" ? "image" : undefined;
              add(u, { kind: kind ?? (ext ? EXT_KIND[ext] : undefined) ?? "other", source: "meta", tag: "ld+json:" + k });
            } else walk(v);
          }
        };
        walk(JSON.parse(s.textContent || "null"));
      } catch {}
    }
  }
  if (want("embed")) {
    for (const f of all("iframe")) {
      const src = abs(f.getAttribute("src") || f.getAttribute("data-src"));
      if (!src) continue;
      for (const [re, platform] of EMBEDS) {
        const m = re.exec(src);
        if (m) {
          add(src, { kind: "embed", source: "embed", platform, embed_id: decodeURIComponent(m[1]) }, f);
          break;
        }
      }
    }
  }
  if (want("network") && scope === document) {
    // Resource Timing works in both browsers (no mime, but sizes when TAO allows)
    for (const e of performance.getEntriesByType("resource") as PerformanceResourceTiming[]) {
      const ext = extOf(e.name);
      const st = streamTypeOf(e.name);
      const kind = st ? "stream" : ext ? EXT_KIND[ext] : undefined;
      if (!kind) continue;
      items.push({ url: e.name, kind, ext, source: "network", page_url: page, tag: e.initiatorType, bytes: e.decodedBodySize || undefined, stream_type: st });
    }
  }
  return { items, blob_media: blobMedia };
}

async function scrollToLoad(p: any) {
  const steps = p.max_scroll_steps ?? 40;
  let lastH = 0;
  for (let i = 0; i < steps; i++) {
    window.scrollBy(0, Math.max(200, innerHeight * 0.9));
    await new Promise((r) => setTimeout(r, p.scroll_delay ?? 250));
    const atBottom = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
    if (atBottom && document.documentElement.scrollHeight === lastH) break;
    lastH = document.documentElement.scrollHeight;
  }
  window.scrollTo(0, 0);
  await new Promise((r) => setTimeout(r, 200));
}

// ------------------------------------------------------------------ dispatcher
async function handle(method: string, p: any, session: string): Promise<any> {
  try {
    switch (method) {
      case "snapshot": return snapshot(session, p);
      case "content": return contentOf(session, p);
      case "html": return htmlOf(session, p);
      case "check": {
        const text = p.text ? (document.body?.innerText || "").includes(p.text) : null;
        let sel: boolean | null = null;
        if (p.selector) {
          const el = deepQuery(document, p.selector);
          sel = !!el && (p.state === "attached" || isVisible(el));
        }
        const present = (text ?? true) && (sel ?? true);
        return { ok: p.gone ? !present : present, url: location.href };
      }
      case "locate": return locate(session, p);
      case "at": return at(p);
      case "click_at": return clickAt(p);
      case "hover_at": return hoverAt(p);
      case "drag_at": return dragAt(p);
      case "wheel_at": return wheelAt(p);
      case "metrics": return { hidden: document.visibilityState === "hidden", scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight, innerWidth, innerHeight, dpr: devicePixelRatio, scrollX, scrollY };
      case "click": {
        const el = resolve(session, p);
        syntheticClick(el, !!p.double);
        return { clicked: describe(el) };
      }
      case "hover": {
        const el = resolve(session, p);
        for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) mouse(el, t);
        return { hovered: describe(el) };
      }
      case "focus": return focusEl(session, p);
      case "value": {
        const el = resolve(session, p) as HTMLInputElement;
        return { value: isSensitive(el) ? "••••" : el.value ?? el.textContent };
      }
      case "type": return typeText(session, p);
      case "check_box": {
        const el = resolve(session, p) as HTMLInputElement;
        const want = p.checked === undefined ? true : p.checked === true || p.checked === "true" || p.checked === "on";
        if (el.checked !== want) syntheticClick(el);
        return { checked: el.checked, desc: describe(el) };
      }
      case "select": {
        const el = resolve(session, p) as HTMLSelectElement;
        if (el.tagName !== "SELECT") fail("bad_params", "not a <select>");
        const vals: string[] = (p.values ?? [p.value]).map(String);
        let n = 0;
        for (const o of el.options) {
          const hit = vals.includes(o.value) || vals.includes(o.text.trim());
          if (hit) n++;
          if (el.multiple) o.selected = hit;
          else if (hit) { o.selected = true; break; }
        }
        if (!n) fail("not_found", `no option matches ${JSON.stringify(vals)}`);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return { selected: [...el.selectedOptions].map((o) => o.value) };
      }
      case "press": {
        const target = (p.ref || p.selector ? resolve(session, p) : document.activeElement) || document.body;
        for (const k of String(p.key).split(/\s+/).filter(Boolean)) pressKey(target, k);
        return { pressed: p.key, target: describe(target) };
      }
      case "scroll": {
        if (p.ref || p.selector) {
          const el = resolve(session, p);
          if (p.dx || p.dy) el.scrollBy(p.dx || 0, p.dy || 0);
          else el.scrollIntoView({ block: "center" });
        } else if (p.to === "top") window.scrollTo(0, 0);
        else if (p.to === "bottom") window.scrollTo(0, document.documentElement.scrollHeight);
        else window.scrollBy(p.dx || 0, p.dy ?? innerHeight * 0.8);
        return { scrollX, scrollY, scrollHeight: document.documentElement.scrollHeight };
      }
      case "media": {
        if (p.scroll_to_load) await scrollToLoad(p);
        return collectMedia(session, p);
      }
    }
    return fail("bad_params", `unknown content method ${method}`);
  } catch (e: any) {
    if (e && e.__nohead) return { __error: { code: e.code, message: e.message, data: e.data } } as Err;
    return { __error: { code: "internal", message: String(e?.stack || e?.message || e) } } as Err;
  }
}

(globalThis as any).__nohead = { handle, version: 1 };
