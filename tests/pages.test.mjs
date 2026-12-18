// The two pages' head tags: what a search result, a browser tab and a shared link show.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";

const SITE = "https://markyangl.github.io/lens/";
const PAGES = [["index.html", SITE], ["traffic.html", SITE + "traffic.html"]];
/** The `want` attribute of the first <tag> whose `key` attribute is `value` (a quoted value may hold ">"). */
const attr = (html, tag, key, value, want) => {
  for (const m of html.matchAll(new RegExp(`<${tag}\\b((?:[^>"]|"[^"]*")*)>`, "g"))) {
    const attrs = Object.fromEntries([...m[1].matchAll(/([\w:-]+)="([^"]*)"/g)].map((a) => [a[1], a[2]]));
    if (attrs[key] === value) return attrs[want] ?? null;
  }
  return null;
};

for (const [file, url] of PAGES) {
  test(`${file}: title, description, icon and theme colours`, () => {
    const html = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(html, /<title>Lens · [^<]{10,}<\/title>/);
    assert.ok((attr(html, "meta", "name", "description", "content") || "").length > 60);
    assert.ok((attr(html, "link", "rel", "icon", "href") || "").startsWith("data:image/svg+xml,"));
    assert.equal(html.match(/<meta name="theme-color"/g).length, 2);
  });
  test(`${file}: a shared link has its own address, a title and a picture that exists`, () => {
    const html = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.equal(attr(html, "link", "rel", "canonical", "href"), url);
    assert.equal(attr(html, "meta", "property", "og:url", "content"), url);
    assert.ok(attr(html, "meta", "property", "og:title", "content"));
    assert.ok(attr(html, "meta", "property", "og:description", "content"));
    assert.equal(attr(html, "meta", "property", "og:image", "content"), SITE + "og.png");
    assert.equal(attr(html, "meta", "property", "og:image:width", "content"), "1200");
    assert.equal(attr(html, "meta", "property", "og:image:height", "content"), "630");
    assert.ok(attr(html, "meta", "property", "og:image:alt", "content"));
    assert.equal(attr(html, "meta", "name", "twitter:card", "content"), "summary_large_image");
    assert.ok(statSync(new URL("../og.png", import.meta.url)).size > 10_000);
  });
}
