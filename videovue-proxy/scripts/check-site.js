#!/usr/bin/env node
'use strict';
// Sanity checks for the static site, all languages:
//   node videovue-proxy/scripts/check-site.js
// • every language folder has the same pages as English
// • <html lang> matches the folder, RTL languages carry dir="rtl"
// • every internal href resolves to a file/page that exists
// • no .html links, no leftover English nav on translated pages
// • legal pages in translations carry the "English prevails" note
// Exits 1 on any problem.

const fs = require('fs');
const path = require('path');

const SITE = path.join(__dirname, '..', 'site');
const RTL = new Set(['ar', 'ur']);
const LEGAL = ['privacy', 'terms', 'disclaimer', 'content-policy', '2257'];
const problems = [];

const enPages = fs.readdirSync(SITE).filter((f) => f.endsWith('.html')).sort();
const langs = fs.readdirSync(SITE).filter((f) => /^[a-z]{2}$/.test(f) && fs.statSync(path.join(SITE, f)).isDirectory()).sort();

function resolves(href) {
  const clean = href.split('#')[0].split('?')[0];
  if (!clean) return true;                       // "#anchor"
  if (/^(https?:|mailto:)/.test(clean)) return true;
  if (clean.startsWith('/watch')) return true;   // proxied to Bibix
  const rel = clean === '/' ? '' : clean.replace(/^\//, '');
  const abs = path.join(SITE, rel);
  if (fs.existsSync(abs)) {
    if (fs.statSync(abs).isDirectory()) return clean.endsWith('/') && fs.existsSync(path.join(abs, 'index.html'));
    return true;
  }
  return fs.existsSync(abs + '.html');
}

function checkFile(lang, file) {
  const html = fs.readFileSync(file, 'utf8');
  const rel = path.relative(SITE, file);
  const slug = path.basename(file, '.html');
  const m = html.match(/<html([^>]*)>/);
  const attrs = (m && m[1]) || '';
  if (!new RegExp(`lang="${lang}"`).test(attrs)) problems.push(`${rel}: <html> lang is not "${lang}" (${attrs.trim()})`);
  if (RTL.has(lang) !== /dir="rtl"/.test(attrs)) problems.push(`${rel}: dir="rtl" ${RTL.has(lang) ? 'missing' : 'should not be set'}`);
  if (!html.includes('<!-- hreflang -->') && slug !== '404') problems.push(`${rel}: hreflang block missing (run i18n-chrome.js)`);
  if (!html.includes('<!-- lang-switcher -->')) problems.push(`${rel}: language switcher missing (run i18n-chrome.js)`);

  for (const [, href] of html.matchAll(/href="([^"]*)"/g)) {
    if (/\.html(#|$)/.test(href)) problems.push(`${rel}: link to .html file: ${href}`);
    if (!resolves(href)) problems.push(`${rel}: broken link ${href}`);
  }
  if (lang !== 'en') {
    for (const [, href] of html.matchAll(/href="\/([^"]*)"/g)) {
      const first = href.split(/[/#?]/)[0];
      if (first && !/\.(css|svg|png|jpg|ico|txt|xml)$/.test(first) && first !== 'watch' && first !== lang) {
        problems.push(`${rel}: link not prefixed with /${lang}/: /${href}`);
      }
    }
    if (/>Watching a link</.test(html)) problems.push(`${rel}: untranslated nav label "Watching a link"`);
    if (LEGAL.includes(slug) && !/<p class="muted small">/.test(html)) problems.push(`${rel}: missing "English version prevails" note`);
    if (/<p class="muted">Last updated 8 December 2026<\/p>/.test(html)) problems.push(`${rel}: untranslated "Last updated" line`);
  }
  // Rough structural parity with the English source.
  if (lang !== 'en') {
    const en = fs.readFileSync(path.join(SITE, path.basename(file)), 'utf8');
    for (const tag of ['<a ', '<li', '<h2', '<h3', '<details', '<section']) {
      const a = (en.match(new RegExp(tag, 'g')) || []).length;
      const b = (html.match(new RegExp(tag, 'g')) || []).length;
      if (a !== b) problems.push(`${rel}: ${tag.trim()} count ${b} differs from English ${a}`);
    }
  }
}

for (const f of enPages) checkFile('en', path.join(SITE, f));
for (const lang of langs) {
  const pages = fs.readdirSync(path.join(SITE, lang)).filter((f) => f.endsWith('.html')).sort();
  for (const f of enPages) if (!pages.includes(f)) problems.push(`${lang}/${f}: missing`);
  for (const f of pages) checkFile(lang, path.join(SITE, lang, f));
}

console.log(`check-site: ${enPages.length} English pages, languages: ${langs.join(', ') || 'none'}`);
if (problems.length) {
  console.log(problems.map((p) => '  ✗ ' + p).join('\n'));
  console.log(`${problems.length} problem(s)`);
  process.exit(1);
}
console.log('all good');
