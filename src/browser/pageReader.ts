// Turns a web page into short text for Claude: visible text in reading order, with every
// clickable or fillable element numbered like [12]. The numbers are written onto the elements
// (data-pb attributes) so an action can find the element again.

import type { Frame, Locator, Page } from "playwright";

/** Runs inside the page. Must not use anything from outside its own body. */
function readFrame(prefix: string): string {
  const old = document.querySelectorAll("[data-pb]");
  old.forEach((el) => el.removeAttribute("data-pb"));
  let n = 0;
  const lines: string[] = [];
  let line = "";
  const flush = () => {
    const t = line.replace(/\s+/g, " ").trim();
    if (t) lines.push(t);
    line = "";
  };
  const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|TABLE|TBODY|THEAD|TFOOT|TR|UL|BR)$/;
  const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|CANVAS|IFRAME|HEAD|META|LINK)$/;
  const interactiveRoles = /^(button|link|menuitem|tab|checkbox|radio|option|combobox|switch|textbox|searchbox)$/;

  const visible = (el: Element): boolean => {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const clean = (s: string | null | undefined, max = 80) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const labelFor = (el: Element): string => {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria;
    const id = el.getAttribute("id");
    if (id) {
      const label = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (label) return label.textContent ?? "";
    }
    const parentLabel = el.closest("label");
    if (parentLabel) return parentLabel.textContent ?? "";
    return el.getAttribute("title") ?? "";
  };

  const describe = (el: HTMLElement): string => {
    const tag = el.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") {
      const input = el as HTMLInputElement;
      const type = (input.getAttribute("type") ?? "text").toLowerCase();
      const parts = [type === "text" && tag === "TEXTAREA" ? "textarea" : `${type} box`];
      const label = clean(labelFor(el));
      if (label) parts.push(`label "${label}"`);
      if (input.placeholder) parts.push(`placeholder "${clean(input.placeholder)}"`);
      if (input.name) parts.push(`name "${clean(input.name, 40)}"`);
      if (type === "checkbox" || type === "radio") parts.push(input.checked ? "checked" : "not checked");
      else if (type === "password") parts.push(input.value ? "(filled)" : "(empty)");
      else if (input.value) parts.push(`value "${clean(input.value)}"`);
      return parts.join(", ");
    }
    if (tag === "SELECT") {
      const select = el as HTMLSelectElement;
      const options = Array.from(select.options).slice(0, 25).map((o) => (o.selected ? `*${clean(o.text, 40)}*` : clean(o.text, 40)));
      return `dropdown${labelFor(el) ? ` "${clean(labelFor(el))}"` : ""}: ${options.join(" | ")}${select.options.length > 25 ? " | …" : ""}`;
    }
    const text = clean(el.innerText || el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("alt") || (el.querySelector("img")?.getAttribute("alt") ?? ""), 100);
    const kind = tag === "A" ? "link" : tag === "BUTTON" || el.getAttribute("role") === "button" ? "button" : (el.getAttribute("role") ?? tag.toLowerCase());
    const href = tag === "A" ? (el as HTMLAnchorElement).getAttribute("href") ?? "" : "";
    const shortHref = href && !href.startsWith("javascript") && href !== "#" ? ` -> ${clean(href, 80)}` : "";
    return `${kind} "${text}"${shortHref}`;
  };

  const isInteractive = (el: HTMLElement): boolean => {
    const tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return true;
    if (tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || tag === "SUMMARY") return true;
    if (tag === "INPUT") return (el.getAttribute("type") ?? "").toLowerCase() !== "hidden";
    const role = el.getAttribute("role");
    if (role && interactiveRoles.test(role)) return true;
    if (el.isContentEditable) return true;
    return el.hasAttribute("onclick");
  };

  const skip = new Set<Element>();
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      line += ` ${node.textContent ?? ""}`;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    if (SKIP.test(el.tagName)) return;
    if (skip.has(el)) return; // already read as a pop-up
    if (!visible(el)) return;
    const block = BLOCK.test(el.tagName) || el.tagName === "TD" || el.tagName === "TH";
    if (block && el.tagName !== "TD" && el.tagName !== "TH") flush();
    if (isInteractive(el)) {
      n++;
      el.setAttribute("data-pb", String(n));
      line += ` [${prefix}${n}] ${describe(el)} `;
      if (el.tagName === "A" || el.tagName === "BUTTON") {
        // Its text is already in the description.
      } else if (el.tagName !== "SELECT" && el.tagName !== "INPUT" && el.tagName !== "TEXTAREA") {
        el.childNodes.forEach(walk);
      }
    } else {
      el.childNodes.forEach(walk);
      if (el.shadowRoot) el.shadowRoot.childNodes.forEach(walk);
    }
    if (el.tagName === "TD" || el.tagName === "TH") line += " | ";
    else if (block) flush();
  };
  // Pop-ups on top of the page (location pickers, terms, cookie walls) are usually added at the end of the
  // page, so on a long page they could be cut off. Find them and read them first.
  const popups: HTMLElement[] = [];
  const consider = (el: Element | null) => {
    if (!(el instanceof HTMLElement) || !visible(el)) return;
    if (popups.some((p) => p === el || p.contains(el))) return;
    for (let i = popups.length - 1; i >= 0; i--) if (el.contains(popups[i])) popups.splice(i, 1);
    popups.push(el);
  };
  document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]').forEach(consider);
  // Also a fixed layer over the middle of the screen with something to click or fill.
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  for (const y of [0.5, 0.35, 0.65]) {
    let el = document.elementFromPoint(vw / 2, vh * y) as HTMLElement | null;
    while (el && el !== document.body && el !== document.documentElement) {
      const st = getComputedStyle(el);
      if (st.position === "fixed" || (st.position === "absolute" && Number(st.zIndex) >= 100)) {
        const r = el.getBoundingClientRect();
        const big = r.width >= vw * 0.3 && r.height >= vh * 0.2;
        const controls = el.querySelector('button, a[href], input:not([type="hidden"]), select, [role="button"], [role="combobox"]');
        if (big && controls) consider(el);
        break;
      }
      el = el.parentElement;
    }
  }
  if (popups.length) {
    lines.push("=== POP-UP OPEN ON TOP OF THE PAGE. Deal with it first: the page behind can't be used until it's closed ===");
    for (const p of popups) {
      walk(p);
      flush();
      skip.add(p);
    }
    lines.push("=== END OF POP-UP. The page behind it: ===");
  }
  if (document.body) walk(document.body);
  flush();
  return lines.join("\n");
}

export interface PageText {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
}

const MAX_CHARS = 9000;

/** Read the page and its frames. Element numbers in frames look like [f1:12]. */
export async function readPage(page: Page, maxChars = MAX_CHARS): Promise<PageText> {
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  const parts: string[] = [];
  const frames = page.frames().slice(0, 6);
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    const prefix = i === 0 ? "" : `f${i}:`;
    try {
      const text = await frame.evaluate(readFrame, prefix);
      if (!text.trim()) continue;
      parts.push(i === 0 ? text : `--- inside a frame (${safeHost(frame.url())}) ---\n${text}`);
    } catch {
      // Frames from other sites or that are still loading can't always be read.
    }
  }
  const full = parts.join("\n");
  return {
    url: page.url(),
    title: await page.title().catch(() => ""),
    text: full.slice(0, maxChars),
    truncated: full.length > maxChars,
  };
}

/** Find the element numbered by readPage ("12" or "f1:12"). */
export function locate(page: Page, ref: string): { locator: Locator; frame: Frame } {
  const m = /^(?:f(\d+):)?(\d+)$/.exec(ref.trim().replace(/^\[|\]$/g, ""));
  if (!m) throw new Error(`"${ref}" isn't an element number from the page. Use a number like 12 or f1:12.`);
  const frame = m[1] ? page.frames()[Number(m[1])] : page.mainFrame();
  if (!frame) throw new Error(`Frame ${m[1]} is gone. Read the page again.`);
  return { locator: frame.locator(`[data-pb="${m[2]}"]`).first(), frame };
}

export function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** "shop.example.com" -> "example.com" (good enough for the supplier sites we use). */
export function siteDomain(url: string): string {
  const host = safeHost(url).toLowerCase();
  const labels = host.split(".");
  if (labels.length <= 2 || /^[\d.]+$/.test(host) || host.includes(":")) return host;
  const twoPartTld = /^(co|com|net|org|gov|ac)\.[a-z]{2}$/.test(labels.slice(-2).join("."));
  return labels.slice(twoPartTld ? -3 : -2).join(".");
}

export function onSite(url: string, website: string): boolean {
  const host = safeHost(url).toLowerCase();
  const domain = siteDomain(website);
  return !!domain && (host === domain || host.endsWith(`.${domain}`));
}
