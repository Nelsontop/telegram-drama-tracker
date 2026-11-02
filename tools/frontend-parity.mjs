#!/usr/bin/env node
/**
 * frontend-parity.mjs — static equivalence check between two built frontends.
 *
 * Usage:
 *   node tools/frontend-parity.mjs \
 *     --baseline artifacts/<run>/baseline/public-<ts> \
 *     --current  artifacts/<run>/build-<ts> \
 *     --out      artifacts/<run>/parity/<ts>
 *
 * Node built-ins only (no dependencies). Writes parity.json + parity.md into --out
 * and exits non-zero when any check fails.
 *
 * Checks
 *   a. Chinese text phrases (>=2 CJK chars) in JS: baseline-only must be 0.
 *   b. Static className tokens in JS: baseline-only and new-only must be 0.
 *   c. /api/... paths (template vars normalised to ${}): symmetric diff 0.
 *   d. Static page routes (/library, /dramas/...): symmetric diff 0.
 *   e. CSS rules (nested @media/@keyframes, normalised selectors+declarations):
 *      symmetric diff and changed-rule diff 0.
 *   f. Targeted assertions for the settings min-download-size change.
 *   g. File sizes / sha256 / gzip sizes for both bundles.
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
  existsSync,
} from 'node:fs';
import { join, resolve, relative, sep } from 'node:path';

/* ------------------------------------------------------------------ args */

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = 'true';
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.baseline || !args.current) {
  console.error('usage: node tools/frontend-parity.mjs --baseline <dir> --current <dir> [--out <dir>]');
  process.exit(2);
}
const baselineDir = resolve(args.baseline);
const currentDir = resolve(args.current);
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const outDir = resolve(args.out ?? join('artifacts', 'static-parity', stamp));

/* ------------------------------------------------------------------ helpers */

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files.sort();
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function fileInfo(root, file) {
  const buf = readFileSync(file);
  return {
    path: relative(root, file).split(sep).join('/'),
    bytes: buf.length,
    sha256: sha256(buf),
    gzipBytes: gzipSync(buf, { level: 9 }).length,
  };
}

function diffSets(baseArr, newArr) {
  const base = new Set(baseArr);
  const next = new Set(newArr);
  return {
    baselineOnly: [...base].filter((x) => !next.has(x)).sort(),
    newOnly: [...next].filter((x) => !base.has(x)).sort(),
  };
}

function loadBundle(dir) {
  if (!existsSync(dir)) throw new Error(`bundle directory not found: ${dir}`);
  const files = walk(dir);
  const htmlFile = files.find((f) => f.endsWith(`${sep}index.html`));
  if (!htmlFile) throw new Error(`index.html not found under ${dir}`);
  const jsFiles = files.filter((f) => f.endsWith('.js'));
  const cssFiles = files.filter((f) => f.endsWith('.css'));
  if (jsFiles.length === 0) throw new Error(`no .js assets under ${dir}`);
  if (cssFiles.length === 0) throw new Error(`no .css assets under ${dir}`);
  return {
    dir,
    html: readFileSync(htmlFile, 'utf8'),
    js: jsFiles.map((f) => readFileSync(f, 'utf8')).join('\n'),
    css: cssFiles.map((f) => readFileSync(f, 'utf8')).join('\n'),
    files: files.map((f) => fileInfo(dir, f)),
  };
}

/* ---------------------------------------------------- a. Chinese phrases */

function chinesePhrases(text) {
  return [...new Set(text.match(/[\u4e00-\u9fff]{2,}/g) ?? [])].sort();
}

/* --------------------------------------------------- b. className tokens */

function classTokens(js) {
  const set = new Set();
  // Static strings assigned to className, including "a" + expr concatenations.
  for (const m of js.matchAll(/className\s*:\s*"([^"]*)"/g)) {
    for (const token of m[1].split(/\s+/)) if (token) set.add(token);
  }
  // JSX-style / hand-written fallback: className="a b"
  for (const m of js.matchAll(/className\s*=\s*"([^"]*)"/g)) {
    for (const token of m[1].split(/\s+/)) if (token) set.add(token);
  }
  return [...set].sort();
}

/* ------------------------------------------------------------- string literals */

function stringLiterals(js) {
  const out = [];
  for (const m of js.matchAll(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g)) {
    out.push(m[0].slice(1, -1));
  }
  return out;
}

/* ------------------------------------------- template interpolation folding */

function normalizeTemplates(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text[i] === '$' && text[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === '{') depth += 1;
        else if (text[j] === '}') depth -= 1;
        j += 1;
      }
      out += '${}';
      i = j;
      continue;
    }
    out += text[i];
    i += 1;
  }
  return out;
}

/* ---------------------------------------------------------- c. API paths */

function apiPaths(js) {
  const normalised = normalizeTemplates(js);
  const set = new Set();
  for (const m of normalised.matchAll(/\/api\/[A-Za-z0-9_\-./${}?=&:%]+/g)) {
    const path = m[0].replace(/[.,;]+$/, '');
    set.add(path);
  }
  return [...set].sort();
}

/* --------------------------------------------------------- d. page routes */

function pageRoutes(js) {
  const set = new Set();
  for (const literal of stringLiterals(js)) {
    const folded = normalizeTemplates(literal);
    if (!folded.startsWith('/')) continue;
    if (folded.startsWith('/api/')) continue;
    if (!/^\/[a-z][a-z0-9-]*(?:\/[a-z0-9:${}-]+)*\/?$/.test(folded)) continue;
    let route = folded.replace(/\$\{\}/g, ':param').replace(/\/+$/, '');
    if (route === '') route = '/';
    set.add(route);
  }
  return [...set].sort();
}

/* --------------------------------------------------------------- CSS parse */

function splitTopLevel(text, sep) {
  const parts = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\') {
        current += text[i + 1] ?? '';
        i += 1;
      } else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function findBlockEnd(css, openIndex) {
  let depth = 0;
  let quote = '';
  for (let i = openIndex; i < css.length; i += 1) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return css.length - 1;
}

function fmtNum(n) {
  const rounded = Math.round(n * 100) / 100;
  return String(rounded);
}

function hexToRgba(hex) {
  let h = hex.slice(1).toLowerCase();
  if (h.length === 3 || h.length === 4) {
    h = h.split('').map((c) => c + c).join('');
  }
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
  return `rgba(${r},${g},${b},${fmtNum(a)})`;
}

function normalizeColorFns(value) {
  return value.replace(/rgba?\(([^()]*)\)/gi, (_m, inner) => {
    let parts = inner
      .replace(/\s*\/\s*/g, ',')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length === 3) parts.push('1');
    if (parts.length !== 4) return `rgba(${parts.join(',')})`;
    const alphaRaw = parts[3];
    const alpha = alphaRaw.endsWith('%')
      ? parseFloat(alphaRaw) / 100
      : parseFloat(alphaRaw);
    parts[3] = Number.isFinite(alpha) ? fmtNum(alpha) : alphaRaw;
    return `rgba(${parts.join(',')})`;
  });
}

function normalizeValue(raw) {
  let v = raw.trim().replace(/\s+/g, ' ');
  v = v.replace(/\s*!\s*important\b/gi, '!important');
  v = v.replace(/\s*,\s*/g, ',');
  v = v.replace(/\(\s*/g, '(').replace(/\s*\)/g, ')');
  // Leading-dot decimals: .5 -> 0.5
  v = v.replace(/(^|[^\d.])\.(\d+)/g, '$1 0.$2').replace(/\s+/g, ' ');
  // Colours: 8/6/4/3-digit hex -> rgba(r,g,b,a); rgb()/rgba() canonicalised.
  v = v.replace(/#[0-9a-fA-F]{8}(?![0-9a-fA-F])|#[0-9a-fA-F]{6}(?![0-9a-fA-F])|#[0-9a-fA-F]{4}(?![0-9a-fA-F])|#[0-9a-fA-F]{3}(?![0-9a-fA-F])/g, (m, offset, whole) => {
    const before = String(whole).slice(Math.max(0, offset - 4), offset).toLowerCase();
    if (before === 'url(') return m;
    return hexToRgba(m);
  });
  v = normalizeColorFns(v);
  // Transform translation canonical form: translate(x,0).
  v = v.replace(/translateX\(([^()]*)\)/gi, (_m, a) => `translate(${a},0)`);
  v = v.replace(/translateY\(([^()]*)\)/gi, (_m, a) => `translate(0,${a})`);
  v = v.replace(/translate\(([^(),]*)\)/gi, (_m, a) => `translate(${a},0)`);
  v = v.replace(/\s*,\s*/g, ',');
  v = v.replace(/\s+/g, ' ').trim();
  return v;
}

function splitSpaceTopLevel(value) {
  const parts = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      current += ch;
      if (ch === '\\') {
        current += value[i + 1] ?? '';
        i += 1;
      } else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(ch) && depth === 0) {
      if (current) parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

function parseDeclarations(body) {
  const decls = [];
  for (const chunk of splitTopLevel(body, ';')) {
    const text = chunk.trim();
    if (!text) continue;
    const colon = text.indexOf(':');
    if (colon <= 0) continue;
    let prop = text.slice(0, colon).trim();
    if (!prop.startsWith('--')) prop = prop.toLowerCase();
    const rawValue = text.slice(colon + 1).trim();
    if (!rawValue) continue;
    const value = normalizeValue(rawValue);
    if (prop === 'inset') {
      const parts = splitSpaceTopLevel(value);
      let top;
      let right;
      let bottom;
      let left;
      if (parts.length === 1) [top, right, bottom, left] = [parts[0], parts[0], parts[0], parts[0]];
      else if (parts.length === 2) [top, right, bottom, left] = [parts[0], parts[1], parts[0], parts[1]];
      else if (parts.length === 3) [top, right, bottom, left] = [parts[0], parts[1], parts[2], parts[1]];
      else if (parts.length === 4) [top, right, bottom, left] = parts;
      else {
        decls.push([prop, value]);
        continue;
      }
      decls.push(['top', top], ['right', right], ['bottom', bottom], ['left', left]);
      continue;
    }
    decls.push([prop, value]);
  }
  return decls;
}

function normalizeSelector(selector) {
  return splitTopLevel(selector, ',')
    .map((part) => {
      let s = part.trim();
      s = s.replace(/["']/g, '');
      s = s.replace(/::/g, ':');
      s = s.replace(/\s+/g, ' ');
      s = s.replace(/\s*([>+~])\s*/g, '$1');
      s = s.replace(/\s*,\s*/g, ',');
      s = s.replace(/\(\s*/g, '(').replace(/\s*\)/g, ')');
      if (s === 'from') s = '0%';
      if (s === 'to') s = '100%';
      return s;
    })
    .sort()
    .join(',');
}

function normalizeAtRule(prelude) {
  let s = prelude.trim().replace(/\s+/g, ' ');
  s = s.replace(/\(\s*/g, '(').replace(/\s*\)/g, ')');
  s = s.replace(/\s*:\s*/g, ':');
  s = s.replace(/\s*,\s*/g, ',');
  return s;
}

const GROUP_AT_RULES = new Set([
  'media',
  'supports',
  'layer',
  'container',
  'scope',
  'document',
  'starting-style',
]);

function parseCssRules(css, atContext, out) {
  let i = 0;
  let preludeStart = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < css.length) {
        if (css[i] === '\\') i += 2;
        else if (css[i] === quote) {
          i += 1;
          break;
        } else i += 1;
      }
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? css.length : end + 2;
      continue;
    }
    if (ch === ')') {
      i += 1;
      continue;
    }
    if (ch === ';') {
      preludeStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      i += 1;
      preludeStart = i;
      continue;
    }
    if (ch !== '{') {
      i += 1;
      continue;
    }

    const prelude = css.slice(preludeStart, i).trim();
    const end = findBlockEnd(css, i);
    const body = css.slice(i + 1, end);
    i = end + 1;
    preludeStart = i;

    if (!prelude) continue;
    if (prelude.startsWith('@')) {
      const nameMatch = prelude.match(/^@([\w-]+)/);
      const name = nameMatch ? nameMatch[1].toLowerCase().replace(/^-[a-z]+-/, '') : '';
      const at = normalizeAtRule(prelude);
      if (GROUP_AT_RULES.has(name)) {
        parseCssRules(body, atContext ? `${atContext} ${at}` : at, out);
        continue;
      }
      if (name === 'keyframes') {
        parseCssRules(body, atContext ? `${atContext} ${at}` : at, out);
        continue;
      }
      // @font-face, @page, @property, @counter-style ...: declaration-only block.
      const decls = parseDeclarations(body).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      out.push({
        at: atContext,
        selector: at,
        decls,
        text: decls.map(([p, v]) => `${p}:${v}`).join(';'),
      });
      continue;
    }

    const selector = normalizeSelector(prelude);
    const decls = parseDeclarations(body).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    out.push({
      at: atContext,
      selector,
      decls,
      text: decls.map(([p, v]) => `${p}:${v}`).join(';'),
    });
  }
}

function parseCss(css) {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  parseCssRules(cleaned, '', out);
  return out;
}

function ruleKey(rule) {
  return `${rule.at ? `${rule.at} ` : ''}${rule.selector}`;
}

function ruleMap(rules) {
  const map = new Map();
  for (const rule of rules) {
    const key = ruleKey(rule);
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(rule.text);
  }
  return map;
}

function compareCss(baselineCss, currentCss) {
  const baseRules = parseCss(baselineCss);
  const newRules = parseCss(currentCss);
  const baseMap = ruleMap(baseRules);
  const newMap = ruleMap(newRules);

  const baselineOnly = [];
  const newOnly = [];
  const changed = [];
  for (const [key, values] of baseMap) {
    if (!newMap.has(key)) {
      for (const text of values) baselineOnly.push(`${key}{${text}}`);
      continue;
    }
    const other = newMap.get(key);
    const missing = [...values].filter((v) => !other.has(v));
    const added = [...other].filter((v) => !values.has(v));
    if (missing.length || added.length) {
      changed.push({
        rule: key,
        baseline: [...values],
        current: [...other],
      });
    }
  }
  for (const [key, values] of newMap) {
    if (!baseMap.has(key)) {
      for (const text of values) newOnly.push(`${key}{${text}}`);
    }
  }
  baselineOnly.sort();
  newOnly.sort();
  return {
    baselineRuleCount: baseRules.length,
    currentRuleCount: newRules.length,
    baselineSelectorCount: baseMap.size,
    currentSelectorCount: newMap.size,
    baselineOnly,
    newOnly,
    changed,
  };
}

/* --------------------------------------------------------------- html info */

function htmlInfo(html) {
  const title = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1].trim() ?? null;
  const lang = html.match(/<html[^>]*\blang="([^"]*)"/i)?.[1] ?? null;
  const viewport = html.match(/<meta[^>]*name="viewport"[^>]*content="([^"]*)"/i)?.[1] ?? null;
  return { title, lang, viewport };
}

/* ------------------------------------------------------------------- main */

const baseline = loadBundle(baselineDir);
const current = loadBundle(currentDir);

const baseChinese = chinesePhrases(baseline.js);
const newChinese = chinesePhrases(current.js);
const chineseDiff = diffSets(baseChinese, newChinese);

const baseClasses = classTokens(baseline.js);
const newClasses = classTokens(current.js);
const classDiff = diffSets(baseClasses, newClasses);

const baseApi = apiPaths(baseline.js);
const newApi = apiPaths(current.js);
const apiDiff = diffSets(baseApi, newApi);

const baseRoutes = pageRoutes(baseline.js);
const newRoutes = pageRoutes(current.js);
const routeDiff = diffSets(baseRoutes, newRoutes);

const cssDiff = compareCss(baseline.css, current.css);

const baseHtml = htmlInfo(baseline.html);
const newHtml = htmlInfo(current.html);

const oldNotice = '已加入编辑中的白名单，保存 QQ 配置后生效';

const assertions = [
  {
    id: 'new-js-has-min-download-size-label',
    pass: current.js.includes('最小文件体积'),
    detail: 'new JS contains 最小文件体积',
  },
  {
    id: 'new-js-has-save-hint',
    pass: current.js.includes('点右上角'),
    detail: 'new JS contains 点右上角',
  },
  {
    id: 'new-js-has-minDownloadSizeMb',
    pass: current.js.includes('minDownloadSizeMb'),
    detail: 'new JS contains minDownloadSizeMb',
  },
  {
    id: 'new-js-drops-old-qq-notice',
    pass: !current.js.includes(oldNotice),
    detail: `new JS does not contain "${oldNotice}"`,
  },
  {
    id: 'new-js-drops-standalone-foot-class',
    pass: !current.js.includes('standalone-foot'),
    detail: 'new JS does not contain standalone-foot (CSS rule may remain)',
  },
  {
    id: 'new-css-has-settings-sticky-header',
    pass: /\.settings-sticky-header\b/.test(current.css),
    detail: 'new CSS contains .settings-sticky-header',
  },
  {
    id: 'new-css-has-webkit-appearance',
    pass: current.css.includes('-webkit-appearance'),
    detail: 'new CSS contains -webkit-appearance',
  },
  {
    id: 'new-css-has-moz-appearance',
    pass: current.css.includes('-moz-appearance'),
    detail: 'new CSS contains -moz-appearance',
  },
  {
    id: 'new-css-has-webkit-user-select',
    pass: current.css.includes('-webkit-user-select'),
    detail: 'new CSS contains -webkit-user-select',
  },
  {
    id: 'html-title-equal',
    pass: baseHtml.title === newHtml.title,
    detail: `title baseline=${JSON.stringify(baseHtml.title)} current=${JSON.stringify(newHtml.title)}`,
  },
  {
    id: 'html-lang-equal',
    pass: baseHtml.lang === newHtml.lang,
    detail: `lang baseline=${JSON.stringify(baseHtml.lang)} current=${JSON.stringify(newHtml.lang)}`,
  },
  {
    id: 'html-viewport-equal',
    pass: baseHtml.viewport === newHtml.viewport,
    detail: `viewport baseline=${JSON.stringify(baseHtml.viewport)} current=${JSON.stringify(newHtml.viewport)}`,
  },
];

const checks = {
  a_chinese_text: {
    pass: chineseDiff.baselineOnly.length === 0,
    baselineCount: baseChinese.length,
    newCount: newChinese.length,
    baselineOnly: chineseDiff.baselineOnly,
    newOnly: chineseDiff.newOnly,
    rule: 'baseline-only must be 0; new-only allowed with explanation',
  },
  b_class_names: {
    pass: classDiff.baselineOnly.length === 0 && classDiff.newOnly.length === 0,
    baselineCount: baseClasses.length,
    newCount: newClasses.length,
    baselineOnly: classDiff.baselineOnly,
    newOnly: classDiff.newOnly,
    rule: 'baseline-only must be 0 and new-only must be 0',
  },
  c_api_paths: {
    pass: apiDiff.baselineOnly.length === 0 && apiDiff.newOnly.length === 0,
    baselineCount: baseApi.length,
    newCount: newApi.length,
    baselineOnly: apiDiff.baselineOnly,
    newOnly: apiDiff.newOnly,
    rule: 'symmetric diff must be 0',
  },
  d_page_routes: {
    pass: routeDiff.baselineOnly.length === 0 && routeDiff.newOnly.length === 0,
    baselineCount: baseRoutes.length,
    newCount: newRoutes.length,
    baselineOnly: routeDiff.baselineOnly,
    newOnly: routeDiff.newOnly,
    rule: 'symmetric diff must be 0',
  },
  e_css_rules: {
    pass:
      cssDiff.baselineOnly.length === 0 &&
      cssDiff.newOnly.length === 0 &&
      cssDiff.changed.length === 0,
    ...cssDiff,
    rule: 'baseline-only / new-only / changed must be 0',
  },
  f_assertions: {
    pass: assertions.every((item) => item.pass),
    items: assertions,
  },
};

const allPass = Object.values(checks).every((check) => check.pass);

/* ------------------------------------------------------------------- output */

mkdirSync(outDir, { recursive: true });

const result = {
  generatedAt: new Date().toISOString(),
  baselineDir,
  currentDir,
  outDir,
  overallPass: allPass,
  files: {
    baseline: baseline.files,
    current: current.files,
  },
  html: {
    baseline: baseHtml,
    current: newHtml,
  },
  checks,
};

writeFileSync(join(outDir, 'parity.json'), `${JSON.stringify(result, null, 2)}\n`);

/* ----------------------------------------------------------------- markdown */

const lines = [];
const status = (pass) => (pass ? 'PASS' : 'FAIL');
const codeList = (items, empty = '0') =>
  items.length === 0 ? empty : items.map((item) => `- \`${item}\``).join('\n');

lines.push('# Frontend static parity report', '');
lines.push(`- Generated: ${result.generatedAt}`);
lines.push(`- Baseline: \`${baselineDir}\``);
lines.push(`- Current:  \`${currentDir}\``);
lines.push(`- Overall: **${allPass ? 'PASS' : 'FAIL'}**`);
lines.push('');
lines.push('## Artifacts', '');
lines.push('| bundle | file | bytes | gzip | sha256 |');
lines.push('| --- | --- | ---: | ---: | --- |');
for (const file of baseline.files) {
  lines.push(`| baseline | \`${file.path}\` | ${file.bytes} | ${file.gzipBytes} | \`${file.sha256}\` |`);
}
for (const file of current.files) {
  lines.push(`| current | \`${file.path}\` | ${file.bytes} | ${file.gzipBytes} | \`${file.sha256}\` |`);
}
lines.push('');
lines.push('## Checks', '');
lines.push('| check | status | baseline | current | baseline-only | new-only |');
lines.push('| --- | --- | ---: | ---: | ---: | ---: |');
lines.push(`| a. Chinese text | ${status(checks.a_chinese_text.pass)} | ${checks.a_chinese_text.baselineCount} | ${checks.a_chinese_text.newCount} | ${checks.a_chinese_text.baselineOnly.length} | ${checks.a_chinese_text.newOnly.length} |`);
lines.push(`| b. className tokens | ${status(checks.b_class_names.pass)} | ${checks.b_class_names.baselineCount} | ${checks.b_class_names.newCount} | ${checks.b_class_names.baselineOnly.length} | ${checks.b_class_names.newOnly.length} |`);
lines.push(`| c. API paths | ${status(checks.c_api_paths.pass)} | ${checks.c_api_paths.baselineCount} | ${checks.c_api_paths.newCount} | ${checks.c_api_paths.baselineOnly.length} | ${checks.c_api_paths.newOnly.length} |`);
lines.push(`| d. Page routes | ${status(checks.d_page_routes.pass)} | ${checks.d_page_routes.baselineCount} | ${checks.d_page_routes.newCount} | ${checks.d_page_routes.baselineOnly.length} | ${checks.d_page_routes.newOnly.length} |`);
lines.push(`| e. CSS rules | ${status(checks.e_css_rules.pass)} | ${checks.e_css_rules.baselineSelectorCount} | ${checks.e_css_rules.currentSelectorCount} | ${checks.e_css_rules.baselineOnly.length} | ${checks.e_css_rules.newOnly.length} |`);
lines.push(`| f. Targeted assertions | ${status(checks.f_assertions.pass)} | - | - | - | - |`);
lines.push('');

lines.push('### a. Chinese text (baseline-only must be 0)', '');
lines.push('Baseline-only:', '');
lines.push(codeList(checks.a_chinese_text.baselineOnly));
lines.push('');
lines.push('New-only:', '');
lines.push(codeList(checks.a_chinese_text.newOnly));
lines.push('');

lines.push('### b. className tokens', '');
lines.push('Baseline-only:', '');
lines.push(codeList(checks.b_class_names.baselineOnly));
lines.push('');
lines.push('New-only:', '');
lines.push(codeList(checks.b_class_names.newOnly));
lines.push('');

lines.push('### c. API paths', '');
lines.push('Baseline-only:', '');
lines.push(codeList(checks.c_api_paths.baselineOnly));
lines.push('');
lines.push('New-only:', '');
lines.push(codeList(checks.c_api_paths.newOnly));
lines.push('');

lines.push('### d. Page routes', '');
lines.push(`Baseline: ${baseRoutes.map((route) => `\`${route}\``).join(', ')}`);
lines.push('');
lines.push(`Current: ${newRoutes.map((route) => `\`${route}\``).join(', ')}`);
lines.push('');
lines.push('Baseline-only:', '');
lines.push(codeList(checks.d_page_routes.baselineOnly));
lines.push('');
lines.push('New-only:', '');
lines.push(codeList(checks.d_page_routes.newOnly));
lines.push('');

lines.push('### e. CSS rules', '');
lines.push(`Parsed rules: baseline=${cssDiff.baselineRuleCount}, current=${cssDiff.currentRuleCount}; unique normalised selectors: baseline=${cssDiff.baselineSelectorCount}, current=${cssDiff.currentSelectorCount}.`);
lines.push('');
lines.push('Baseline-only rules:', '');
lines.push(codeList(checks.e_css_rules.baselineOnly));
lines.push('');
lines.push('New-only rules:', '');
lines.push(codeList(checks.e_css_rules.newOnly));
lines.push('');
lines.push('Changed rules:', '');
if (cssDiff.changed.length === 0) lines.push('0');
else {
  for (const change of cssDiff.changed) {
    lines.push(`- \`${change.rule}\``);
    lines.push(`  - baseline: ${change.baseline.map((text) => `\`${text}\``).join(' | ')}`);
    lines.push(`  - current:  ${change.current.map((text) => `\`${text}\``).join(' | ')}`);
  }
}
lines.push('');

lines.push('### f. Targeted assertions', '');
lines.push('| assertion | status | detail |');
lines.push('| --- | --- | --- |');
for (const item of assertions) {
  lines.push(`| ${item.id} | ${status(item.pass)} | ${item.detail} |`);
}
lines.push('');

lines.push('### g. HTML', '');
lines.push('| field | baseline | current |');
lines.push('| --- | --- | --- |');
lines.push(`| title | ${JSON.stringify(baseHtml.title)} | ${JSON.stringify(newHtml.title)} |`);
lines.push(`| lang | ${JSON.stringify(baseHtml.lang)} | ${JSON.stringify(newHtml.lang)} |`);
lines.push(`| viewport | ${JSON.stringify(baseHtml.viewport)} | ${JSON.stringify(newHtml.viewport)} |`);
lines.push('');

writeFileSync(join(outDir, 'parity.md'), `${lines.join('\n')}\n`);

console.log(`report: ${join(outDir, 'parity.json')}`);
console.log(`report: ${join(outDir, 'parity.md')}`);
for (const [name, check] of Object.entries(checks)) {
  console.log(`${check.pass ? 'PASS' : 'FAIL'} ${name}`);
}
console.log(`OVERALL ${allPass ? 'PASS' : 'FAIL'}`);
process.exit(allPass ? 0 : 1);
