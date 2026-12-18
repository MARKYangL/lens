// WCAG AA check for a rendered page: every visible piece of text, and every placeholder shown,
// against the background it is drawn on. Returns the failures (text, colours, ratio, required).
// Backgrounds are composed from the element's HTML ancestors. Left out, as the guideline leaves
// them out: text marked aria-hidden (decorative glyphs) and disabled controls.
export const lowContrast = (page) => page.evaluate(async () => {
  // colours in the middle of a transition (a button just enabled, a theme just applied) are not the page's colours
  await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {})));
  const parse = (c) => {
    const n = (c.match(/-?[\d.]+(?:e-?\d+)?/g) || []).map(Number);
    if (c.startsWith("color(srgb")) return [n[0] * 255, n[1] * 255, n[2] * 255, n[3] ?? 1];
    return n.length >= 3 ? [n[0], n[1], n[2], n[3] ?? 1] : null;
  };
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const lum = ([r, g, b]) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const hex = (c) => "#" + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
  const background = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c && c[3] > 0) layers.push(c);
      if (c && c[3] === 1) break;
    }
    let base = layers.length && layers.at(-1)[3] === 1 ? layers.pop().slice(0, 3) : [255, 255, 255];
    for (const l of layers.reverse()) base = base.map((v, i) => l[i] * l[3] + v * (1 - l[3]));
    return base;
  };
  const failures = [];
  const measure = (el, text, cs, colour) => {
    if (el.closest("[aria-hidden=true], :disabled, [aria-disabled=true], script, style, title")) return;
    if (el.checkVisibility && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
    const box = el.getBoundingClientRect(), fg = parse(colour);
    if (!box.width || !box.height || !fg) return;
    let alpha = fg[3];
    for (let e = el; e; e = e.parentElement) alpha *= Number(getComputedStyle(e).opacity);
    const bg = background(el), ink = fg.slice(0, 3).map((v, i) => v * alpha + bg[i] * (1 - alpha));
    const [hi, lo] = [lum(ink), lum(bg)].sort((a, b) => b - a), ratio = (hi + 0.05) / (lo + 0.05);
    const px = parseFloat(cs.fontSize), bold = Number(cs.fontWeight) >= 700;
    const need = px >= 24 || (bold && px >= 18.66) ? 3 : 4.5;
    if (ratio < need) failures.push(`"${text.slice(0, 30)}" ${hex(ink)} on ${hex(bg)} ${ratio.toFixed(2)} < ${need}`);
  };
  const seen = new Set(), walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent.trim(), el = node.parentElement;
    if (!text || !el || seen.has(el)) continue;
    seen.add(el);
    const cs = getComputedStyle(el);
    measure(el, text, cs, el instanceof SVGElement ? cs.fill : cs.color);
  }
  for (const el of document.querySelectorAll("input[placeholder], textarea[placeholder]")) {
    if (!el.value) measure(el, el.placeholder, getComputedStyle(el), getComputedStyle(el, "::placeholder").color);
  }
  return failures;
});
