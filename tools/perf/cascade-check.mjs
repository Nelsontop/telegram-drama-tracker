#!/usr/bin/env node
/**
 * CSS cascade parity check.
 *
 * Compares two CSS states (for example the pre-split single stylesheet and the
 * split "shared + page" sheets) and reports every `(selector, property)` whose
 * winning declaration differs at any viewport width / colour scheme.
 *
 * The question it answers: after moving rules between files, does the cascade
 * still resolve to the same value? Rules are evaluated in real load order —
 * the order the files are passed on the command line — so "page CSS loads
 * after the entry CSS" is modelled exactly.
 *
 *   node tools/perf/cascade-check.mjs --before <single.css> --tree web/src
 *   node tools/perf/cascade-check.mjs --before <single.css> --after <entry.css> <page.css>...
 *   node tools/perf/cascade-check.mjs --before <single.css> --routes <entry.css> <route:page.css,...>...
 *
 * Options:
 *   --tree <web/src>  discover `styles.css` + every `styles/*.css` automatically
 *                     (recommended: a hand-written file list always goes stale)
 *   --json            machine-readable report on stdout
 *   --quiet           only the summary lines
 *
 * Exit codes: 0 = every common `(selector, property)` resolves identically,
 *             1 = at least one cascade difference, 2 = usage/parse error.
 *
 * What is evaluated: plain style rules, `@media` (width, colour scheme, the two
 * reduced-motion/transparency features — see below), top-level `@container` is
 * NOT evaluated, it is skipped and counted.
 *
 * What is NOT evaluated (skipped and counted in the summary, never silently
 * reported as "0 differences"):
 *   - `@container` blocks (container sizes are not modelled here);
 *   - `@supports` / `@layer` / `@keyframes` / `@font-face` blocks;
 *   - cross-selector competition: this tool compares the winner of the same
 *     `(selector, property)` across two states. Two different selectors that
 *     match the same element (`.x .y` vs `.p .q`) are not modelled; that needs
 *     a DOM and is covered by the browser snapshot suite instead.
 *
 * No dependencies: the parser below is deliberately the smallest thing that is
 * still honest about this repo's CSS (plain selectors, no nesting inside style
 * rules, no custom media).
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const WIDTHS = [
  320, 360, 375, 390, 414, 480, 520, 559, 560, 600, 640, 700, 759, 760, 800,
  899, 900, 901, 1024, 1059, 1179, 1180, 1280, 1440,
];
const SCHEMES = ['light', 'dark'];

/* ------------------------------------------------------------------ */
/* parse                                                               */
/* ------------------------------------------------------------------ */

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

function findBlockEnd(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevel(text, separator) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    if (ch === separator && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function declarations(body) {
  const out = [];
  for (const chunk of splitTopLevel(body, ';')) {
    const colon = chunk.indexOf(':');
    if (colon < 0) continue;
    const property = chunk.slice(0, colon).trim();
    let value = chunk.slice(colon + 1).trim();
    if (!property) continue;
    const important = /!\s*important\s*$/i.test(value);
    if (important) value = value.replace(/!\s*important\s*$/i, '').trim();
    out.push({ property, value: value.replace(/\s+/g, ' '), important });
  }
  return out;
}

/** Count the declarations inside a block we are going to skip. */
function scanSkipped(text, start, end) {
  let rules = 0;
  let decls = 0;
  const walk = (from, to) => {
    let i = from;
    let preludeStart = from;
    while (i < to) {
      const ch = text[i];
      if (ch === ';') {
        preludeStart = i + 1;
        i += 1;
        continue;
      }
      if (ch === '{') {
        const prelude = text.slice(preludeStart, i).trim();
        const close = findBlockEnd(text, i);
        if (close < 0) return;
        if (prelude.startsWith('@')) walk(i + 1, close);
        else {
          rules += 1;
          decls += declarations(text.slice(i + 1, close)).length;
        }
        i = close + 1;
        preludeStart = i;
        continue;
      }
      if (ch === '}') {
        i += 1;
        preludeStart = i;
        continue;
      }
      i += 1;
    }
  };
  walk(start, end);
  return { rules, decls };
}

function emptySkipped() {
  return {};
}

function addSkipped(skipped, at, stats) {
  const key = at.replace(/^@/, '');
  const entry = skipped[key] ?? { blocks: 0, rules: 0, decls: 0 };
  entry.blocks += 1;
  entry.rules += stats.rules;
  entry.decls += stats.decls;
  skipped[key] = entry;
}

/** @returns {{rules: Array, skipped: Object}} */
function parseState(sources) {
  const rules = [];
  const skipped = emptySkipped();
  let order = 0;

  const walk = (text, start, end, media) => {
    let i = start;
    let preludeStart = start;
    while (i < end) {
      const ch = text[i];
      if (ch === ';') {
        // stray at-statement such as `@charset` — ignore
        preludeStart = i + 1;
        i += 1;
        continue;
      }
      if (ch === '{') {
        const prelude = text.slice(preludeStart, i).trim().replace(/\s+/g, ' ');
        const close = findBlockEnd(text, i);
        if (close < 0) return;
        if (prelude.startsWith('@')) {
          const at = prelude.split(/\s+/)[0];
          if (at === '@media') {
            walk(text, i + 1, close, [...media, prelude]);
          } else {
            // @container / @supports / @layer / @keyframes / @font-face:
            // skipped, counted, and reported in every run.
            addSkipped(skipped, at, scanSkipped(text, i + 1, close));
          }
        } else {
          const body = text.slice(i + 1, close);
          const decls = declarations(body);
          for (const branch of splitTopLevel(prelude, ',')) {
            rules.push({
              selector: branch,
              specificity: specificityOf(branch),
              media,
              order: order++,
              decls,
            });
          }
        }
        i = close + 1;
        preludeStart = i;
        continue;
      }
      if (ch === '}') {
        i += 1;
        preludeStart = i;
        continue;
      }
      i += 1;
    }
  };

  for (const source of sources) {
    const text = stripComments(readFileSync(source, 'utf8'));
    walk(text, 0, text.length, []);
  }
  return { rules, skipped };
}

function specificityOf(selector) {
  const withoutAttrs = selector.replace(/\[[^\]]*\]/g, ' .attr ');
  const ids = (withoutAttrs.match(/#[\w-]+/g) ?? []).length;
  const classes =
    (withoutAttrs.match(/\.[\w-]+/g) ?? []).length +
    (withoutAttrs.match(/:(?!:)[\w-]+(\([^)]*\))?/g) ?? []).length;
  const elements =
    (withoutAttrs.match(/::[\w-]+/g) ?? []).length +
    (withoutAttrs
      .replace(/\.[\w-]+/g, ' ')
      .replace(/#[\w-]+/g, ' ')
      .replace(/:[^:\s]+/g, ' ')
      .match(/(^|[\s>+~,(])([a-z][\w-]*)/g) ?? []).length;
  return ids * 10000 + classes * 100 + elements;
}

/* ------------------------------------------------------------------ */
/* media evaluation                                                    */
/* ------------------------------------------------------------------ */

function mediaMatches(condition, width, scheme) {
  if (!condition) return true;
  const text = condition.replace(/^@media\s*/i, '').trim();
  return splitTopLevel(text, ',').some((query) =>
    query
      .split(/\s+and\s+/i)
      .map((part) => part.trim().replace(/^\(|\)$/g, ''))
      .every((feature) => featureMatches(feature, width, scheme)),
  );
}

function featureMatches(feature, width, scheme) {
  let m;
  if ((m = feature.match(/^max-width:\s*(\d+)px$/))) return width <= Number(m[1]);
  if ((m = feature.match(/^min-width:\s*(\d+)px$/))) return width >= Number(m[1]);
  if ((m = feature.match(/^prefers-color-scheme:\s*(light|dark)$/))) return m[1] === scheme;
  // This script does not evaluate these two preferences. Both sides are treated
  // the same way, so they cannot produce a difference; it is *not* a claim that
  // the rules under them were checked.
  if (/^prefers-reduced-motion:\s*reduce$/.test(feature)) return false;
  if (/^prefers-reduced-transparency:\s*reduce$/.test(feature)) return false;
  return false; // unknown feature: never silently assumed true
}

/* ------------------------------------------------------------------ */
/* winner resolution                                                   */
/* ------------------------------------------------------------------ */

function winnerFor(rules, selector, property, width, scheme) {
  let best = null;
  for (const rule of rules) {
    if (rule.selector !== selector) continue;
    let matches = true;
    for (const condition of rule.media) {
      if (!mediaMatches(condition, width, scheme)) matches = false;
    }
    if (!matches) continue;
    for (const decl of rule.decls) {
      if (decl.property !== property) continue;
      const candidate = {
        value: decl.value,
        important: decl.important,
        specificity: rule.specificity,
        order: rule.order,
        media: rule.media.join(' '),
      };
      if (!best || beats(candidate, best)) best = candidate;
    }
  }
  return best;
}

function beats(a, b) {
  if (a.important !== b.important) return a.important;
  if (a.specificity !== b.specificity) return a.specificity > b.specificity;
  return a.order > b.order;
}

/* ------------------------------------------------------------------ */
/* comparison                                                          */
/* ------------------------------------------------------------------ */

function collectPairs(rules) {
  const pairs = new Map(); // key -> {selector, property}
  for (const rule of rules) {
    for (const decl of rule.decls) {
      const key = `${rule.selector}\u0000${decl.property}`;
      if (!pairs.has(key)) pairs.set(key, { selector: rule.selector, property: decl.property });
    }
  }
  return pairs;
}

function compare(beforeRules, afterRules, options = {}) {
  const { routeName = null, pageRoutes = new Map() } = options;
  const beforePairs = collectPairs(beforeRules);
  const afterPairs = collectPairs(afterRules);
  const differences = [];
  let comparisons = 0;

  for (const [key, pair] of beforePairs) {
    if (!afterPairs.has(key)) continue; // deleted rules are reported separately
    // A selector that lives in another route's page sheet is not rendered here;
    // comparing it on this route would report a difference that cannot happen.
    const owners = pageRoutes.get(pair.selector);
    if (owners && routeName && !owners.has(routeName)) continue;
    const { selector, property } = pair;
    for (const scheme of SCHEMES) {
      for (const width of WIDTHS) {
        const a = winnerFor(beforeRules, selector, property, width, scheme);
        const b = winnerFor(afterRules, selector, property, width, scheme);
        comparisons += 1;
        const aValue = a ? a.value : null;
        const bValue = b ? b.value : null;
        if (aValue === bValue) continue;
        differences.push({
          selector,
          property,
          width,
          scheme,
          before: aValue,
          after: bValue,
          beforeMedia: a ? a.media : '',
          afterMedia: b ? b.media : '',
        });
      }
    }
  }

  const onlyBefore = [...beforePairs.keys()].filter((key) => !afterPairs.has(key)).length;
  const onlyAfter = [...afterPairs.keys()].filter((key) => !beforePairs.has(key)).length;
  return { differences, comparisons, onlyBefore, onlyAfter };
}

/* ------------------------------------------------------------------ */
/* cli                                                                 */
/* ------------------------------------------------------------------ */

function parseArgs(argv) {
  const args = { before: null, after: [], routes: [], tree: null, json: false, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--before') args.before = argv[++i];
    else if (token === '--after') {
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) args.after.push(argv[++i]);
    } else if (token === '--routes') {
      while (argv[i + 1] && !argv[i + 1].startsWith('--')) args.routes.push(argv[++i]);
    } else if (token === '--tree') args.tree = argv[++i];
    else if (token === '--json') args.json = true;
    else if (token === '--quiet') args.quiet = true;
    else if (token === '--help' || token === '-h') args.help = true;
    else {
      console.error(`unknown argument: ${token}`);
      process.exit(2);
    }
  }
  return args;
}

/** `<web/src>` → styles.css + styles/*.css, all discovered (never a stale list). */
function discoverTree(treeArg) {
  const tree = path.resolve(treeArg);
  const entry = path.join(tree, 'styles.css');
  const stylesDir = path.join(tree, 'styles');
  if (!existsSync(entry) || !existsSync(stylesDir) || !statSync(stylesDir).isDirectory()) {
    throw new Error(`--tree expects web/src (with styles.css and styles/): ${tree}`);
  }
  const pages = readdirSync(stylesDir)
    .filter((name) => name.endsWith('.css'))
    .sort()
    .map((name) => path.join(stylesDir, name));
  if (pages.length === 0) throw new Error(`no page CSS under ${stylesDir}`);
  return [entry, ...pages];
}

function parseSkippedSummary(skipped) {
  const keys = Object.keys(skipped).sort();
  if (keys.length === 0) return 'skipped (not evaluated): none';
  return (
    'skipped (not evaluated): ' +
    keys
      .map((key) => {
        const s = skipped[key];
        return `@${key} ${s.blocks} block(s) / ${s.decls} declaration(s)`;
      })
      .join(', ')
  );
}

function skippedTotal(skipped) {
  return Object.values(skipped).reduce((n, s) => n + s.blocks, 0);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.before || (!args.tree && args.after.length === 0 && args.routes.length === 0)) {
    console.error(
      'usage: node tools/perf/cascade-check.mjs --before <file> --tree <web/src>\n' +
        '       node tools/perf/cascade-check.mjs --before <file> --after <entry.css> <page.css>...\n' +
        '       node tools/perf/cascade-check.mjs --before <file> --routes <entry.css> <route:page.css,...>...',
    );
    return 2;
  }

  const before = parseState([args.before]);
  const states = [];
  if (args.tree) {
    states.push({ name: 'tree', sources: discoverTree(args.tree) });
  }
  if (args.routes.length > 0) {
    const [entry, ...routes] = args.routes;
    for (const route of routes) {
      const [name, pageFiles] = route.includes(':') ? route.split(':') : [route, route];
      const files = pageFiles ? pageFiles.split(',').filter(Boolean) : [];
      states.push({ name, sources: files.length ? [entry, ...files] : [entry] });
    }
  }
  if (args.after.length > 0) states.push({ name: 'after', sources: args.after });

  // Which page sheet owns each selector (shared selectors are absent here and
  // are compared on every route). In `--routes` mode the ownership is read from
  // *every* sheet next to the entry, not just the listed routes: otherwise a
  // partial route list compares another page's selectors here and reports a
  // difference that page's media override simply was not loaded for.
  const pageRoutes = new Map();
  const routeStates = states.filter((state) => state.name !== 'after' && state.name !== 'tree');
  if (routeStates.length > 0) {
    const entryDir = path.dirname(routeStates[0].sources[0]);
    const stylesDir = path.join(entryDir, 'styles');
    const discovered = existsSync(stylesDir) && statSync(stylesDir).isDirectory()
      ? readdirSync(stylesDir).filter((name) => name.endsWith('.css')).sort().map((name) => path.join(stylesDir, name))
      : [];
    const addOwners = (selector, owners) => {
      if (!pageRoutes.has(selector)) pageRoutes.set(selector, new Set());
      for (const owner of owners) pageRoutes.get(selector).add(owner);
    };
    for (const state of routeStates) {
      const pageFiles = state.sources.slice(1);
      if (pageFiles.length === 0) continue;
      const parsed = parseState(pageFiles);
      for (const rule of parsed.rules) addOwners(rule.selector, [state.name]);
    }
    for (const file of discovered) {
      const owners = new Set();
      for (const state of routeStates) if (state.sources.includes(file)) owners.add(state.name);
      if (owners.size === 0) owners.add(path.basename(file, '.css'));
      const parsed = parseState([file]);
      for (const rule of parsed.rules) addOwners(rule.selector, owners);
    }
  } else {
    for (const state of states) {
      if (state.name === 'after') continue;
      for (const file of state.sources.slice(1)) {
        const parsed = parseState([file]);
        for (const rule of parsed.rules) {
          if (!pageRoutes.has(rule.selector)) pageRoutes.set(rule.selector, new Set());
          pageRoutes.get(rule.selector).add(state.name);
        }
      }
    }
  }

  const report = [];
  let failed = false;
  for (const state of states) {
    const after = parseState(state.sources);
    const result = compare(before.rules, after.rules, { routeName: state.name, pageRoutes });
    if (result.differences.length > 0) failed = true;
    report.push({ state: state.name, sources: state.sources, skipped: after.skipped, ...result });
  }

  const aggregateSkipped = {};
  for (const item of report) {
    for (const [key, value] of Object.entries(item.skipped)) {
      const entry = aggregateSkipped[key] ?? { blocks: 0, rules: 0, decls: 0 };
      entry.blocks += value.blocks;
      entry.rules += value.rules;
      entry.decls += value.decls;
      aggregateSkipped[key] = entry;
    }
  }

  if (args.json) {
    console.log(JSON.stringify({ before: args.before, skipped: before.skipped, report }, null, 2));
  } else {
    if (!args.quiet) {
      console.log(`before: ${args.before} (${before.rules.length} selector branches)`);
      for (const item of report) {
        const files = item.sources.map((s) => s.split('/').slice(-3).join('/')).join(' -> ');
        console.log(
          `\n[${item.state}] ${files}` +
            `\n  comparisons ${item.comparisons}, differences ${item.differences.length},` +
            ` only-before ${item.onlyBefore}, only-after ${item.onlyAfter}`,
        );
        for (const diff of item.differences.slice(0, 200)) {
          console.log(
            `  ! ${diff.selector} { ${diff.property} } @${diff.width}px ${diff.scheme}` +
              `  before=${JSON.stringify(diff.before)}${diff.beforeMedia ? ` [${diff.beforeMedia}]` : ''}` +
              `  after=${JSON.stringify(diff.after)}${diff.afterMedia ? ` [${diff.afterMedia}]` : ''}`,
          );
        }
        if (item.differences.length > 200) console.log(`  … ${item.differences.length - 200} more`);
      }
    }
    const total = report.reduce((n, item) => n + item.differences.length, 0);
    console.log(`\n${parseSkippedSummary(aggregateSkipped)}`);
    const skipped = skippedTotal(aggregateSkipped);
    if (skipped > 0) {
      console.log(
        'WARNING: rules inside skipped at-rules are NOT compared; a difference there will not be reported.',
      );
    }
    const compact = Object.keys(aggregateSkipped)
      .sort()
      .map((key) => `@${key}×${aggregateSkipped[key].blocks}/${aggregateSkipped[key].decls}decl`)
      .join(' ');
    console.log(
      `${total === 0 ? 'OK' : 'FAIL'}: ${total} cascade difference(s) across ${report.length} state(s)` +
        (compact ? ` [skipped: ${compact}]` : ''),
    );
  }
  return failed ? 1 : 0;
}

process.exitCode = main();
