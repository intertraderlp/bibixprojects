#!/usr/bin/env node
'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// Stamps the language "chrome" onto every page of the static site and rebuilds
// sitemap.xml. Run it after adding or editing any page or language:
//
//   node videovue-proxy/scripts/i18n-chrome.js
//
// For each site/<lang>/*.html (English lives in site/ itself) it:
//   • sets <html lang="xx" dir="rtl|ltr">
//   • versions the stylesheet link (/site.css?v=<hash>) for cache-busting
//   • rewrites the <link rel="canonical"> to the page's own URL
//   • (re)writes the <!-- hreflang --> block in <head>
//   • (re)writes the <!-- lang-switcher --> block after the main nav
//   • prefixes internal links (/features, /contact#x, /) with /xx/ for
//     non-English pages, so a translator only has to translate text
// It is idempotent: run it as often as you like.
// ─────────────────────────────────────────────────────────────────────────────

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SITE = path.join(__dirname, '..', 'site');
const BASE = 'https://videovue.net';

// Order = order in the picker.
const LANGS = {
  en: { name: 'English' },
  es: { name: 'Español' },
  fr: { name: 'Français' },
  it: { name: 'Italiano' },
  ro: { name: 'Română' },
  cs: { name: 'Čeština' },
  ar: { name: 'العربية', rtl: true },
  ur: { name: 'اردو', rtl: true },
};
const PAGES = ['index', 'features', 'watching', 'faq', 'about', 'contact', 'privacy', 'terms', 'disclaimer', 'content-policy', '2257'];
const SLUG_RE = PAGES.filter((s) => s !== 'index').join('|');

const pathFor = (lang, slug) => {
  const pre = lang === 'en' ? '' : `/${lang}`;
  return slug === 'index' ? `${pre}/` : `${pre}/${slug}`;
};

function hreflangBlock(slug) {
  const lines = Object.keys(LANGS)
    .filter((l) => fs.existsSync(path.join(dirFor(l), slug + '.html')))
    .map((l) => `<link rel="alternate" hreflang="${l}" href="${BASE}${pathFor(l, slug)}">`);
  lines.push(`<link rel="alternate" hreflang="x-default" href="${BASE}${pathFor('en', slug)}">`);
  return `<!-- hreflang -->\n${lines.join('\n')}\n<!-- /hreflang -->`;
}

function switcherBlock(lang, slug) {
  const opts = Object.keys(LANGS)
    .filter((l) => fs.existsSync(path.join(dirFor(l), slug + '.html')))
    .map((l) => `<option value="${pathFor(l, slug)}" lang="${l}"${l === lang ? ' selected' : ''}>${LANGS[l].name}</option>`)
    .join('\n');
  return `<!-- lang-switcher -->\n<label class="lang"><span class="sr">Language</span><select onchange="location.href=this.value" aria-label="Language">\n${opts}\n</select></label>\n<!-- /lang-switcher -->`;
}

const dirFor = (lang) => (lang === 'en' ? SITE : path.join(SITE, lang));

// Cache-busting: pages reference /site.css?v=<hash of the file>, so a CSS change
// is picked up immediately even though the file itself is served with a long max-age.
const CSS_VER = crypto.createHash('md5').update(fs.readFileSync(path.join(SITE, 'site.css'))).digest('hex').slice(0, 8);

function replaceBlock(html, open, close, block, insertBefore, insertAfter) {
  const re = new RegExp(`${open.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}[\\s\\S]*?${close.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&')}`);
  if (re.test(html)) return html.replace(re, block);
  if (insertBefore && html.includes(insertBefore)) return html.replace(insertBefore, block + '\n' + insertBefore);
  if (insertAfter && html.includes(insertAfter)) return html.replace(insertAfter, insertAfter + '\n' + block);
  throw new Error(`cannot place block ${open}`);
}

let changed = 0;
for (const lang of Object.keys(LANGS)) {
  const dir = dirFor(lang);
  if (!fs.existsSync(dir)) continue;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.html')) continue;
    const slug = f.replace(/\.html$/, '');
    const file = path.join(dir, f);
    const before = fs.readFileSync(file, 'utf8');
    let html = before;

    html = html.replace(/href="\/site\.css[^"]*"/g, `href="/site.css?v=${CSS_VER}"`);

    // <html lang dir>
    html = html.replace(/<html[^>]*>/, `<html lang="${lang}"${LANGS[lang].rtl ? ' dir="rtl"' : ''}>`);

    // Internal links → /xx/… (English pages keep bare paths).
    if (lang !== 'en') {
      html = html.replace(new RegExp(`href="/(${SLUG_RE})?(#[^"]*)?"`, 'g'), (m, s, hash) =>
        `href="${s ? pathFor(lang, s) : pathFor(lang, 'index')}${hash || ''}"`);
    }

    if (slug === '404') {
      // No canonical/hreflang on 404; picker points at each language's home.
      html = replaceBlock(html, '<!-- lang-switcher -->', '<!-- /lang-switcher -->', switcherBlock(lang, 'index'), null, '</nav>');
    } else {
      html = html.replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${BASE}${pathFor(lang, slug)}">`);
      if (!/<link rel="canonical"/.test(html)) html = html.replace('<link rel="icon"', `<link rel="canonical" href="${BASE}${pathFor(lang, slug)}">\n<link rel="icon"`);
      html = replaceBlock(html, '<!-- hreflang -->', '<!-- /hreflang -->', hreflangBlock(slug), '<link rel="icon"', null);
      html = replaceBlock(html, '<!-- lang-switcher -->', '<!-- /lang-switcher -->', switcherBlock(lang, slug), null, '</nav>');
    }

    if (html !== before) { fs.writeFileSync(file, html); changed++; }
  }
}

// sitemap.xml with hreflang alternates
const urls = [];
for (const slug of PAGES) {
  const langs = Object.keys(LANGS).filter((l) => fs.existsSync(path.join(dirFor(l), slug + '.html')));
  for (const l of langs) {
    const alts = langs.map((a) => `    <xhtml:link rel="alternate" hreflang="${a}" href="${BASE}${pathFor(a, slug)}"/>`);
    alts.push(`    <xhtml:link rel="alternate" hreflang="x-default" href="${BASE}${pathFor('en', slug)}"/>`);
    const pri = slug === 'index' ? '1.0' : ['features', 'watching'].includes(slug) ? '0.8' : slug === 'faq' ? '0.7' : ['about', 'contact'].includes(slug) ? '0.5' : '0.3';
    urls.push(`  <url>\n    <loc>${BASE}${pathFor(l, slug)}</loc>\n${alts.join('\n')}\n    <priority>${pri}</priority>\n  </url>`);
  }
}
fs.writeFileSync(path.join(SITE, 'sitemap.xml'),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`);

console.log(`i18n-chrome: ${changed} page(s) updated, sitemap has ${urls.length} URL(s)`);
