/* review-artifact: renders review.md + changes.diff as a guided code review.
   Needs (vendored): marked, DOMPurify, highlight.js, diff2html-ui-slim.
   Lazy: mermaid (only for ```mermaid), d3 + Observable Plot (only for ```chart). */
(() => {
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, attrs, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith('aria-') && typeof v === 'boolean') { n.setAttribute(k, String(v)); continue; }
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null) n.append(c.nodeType ? c : document.createTextNode(c));
  return n;
};
const unesc = (s) => s.replace(/<\\\/script/g, '</script').replace(/<\\!--/g, '<!--');
const sanitize = (html) => DOMPurify.sanitize(html, { ADD_ATTR: ['target'] });
const md = (src) => sanitize(marked.parse(src));
const errBox = (title, detail, src) => el('div', { class: 'err', role: 'alert' }, el('b', { text: title }), detail ? ' ' + detail : '', src ? el('pre', { text: src }) : null);

/* ---------------------------------------------------------------- loading */
async function getSource(id, url, label) {
  const n = document.getElementById(id);
  if (n) return unesc(n.textContent);
  let r;
  try { r = await fetch(url, { cache: 'no-store' }); }
  catch (e) { throw new Error(`Could not load ${label} (${e.message}). Opening the page from file:// blocks fetch; use the single-file bundle (review-check --bundle) or serve the folder over http.`); }
  if (!r.ok) throw new Error(`Could not load ${label}: HTTP ${r.status}`);
  return r.text();
}
const libs = {};
function loadLib(name) {   // lazy vendor script: inline #vendor-<name> (bundle) or ./vendor/<name>.js
  if (libs[name]) return libs[name];
  return libs[name] = new Promise((resolve, reject) => {
    const inl = document.getElementById('vendor-' + name);
    const s = document.createElement('script');
    if (inl) { s.textContent = inl.textContent; document.head.append(s); resolve(); return; }
    s.src = './vendor/' + name + '.js';
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`failed to load vendor/${name}.js`));
    document.head.append(s);
  });
}

/* ------------------------------------------------------------ frontmatter */
function parseFrontmatter(src) {
  src = src.replace(/^\uFEFF/, '');
  const m = src.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { meta: null, body: src };
  const lines = m[1].split('\n').map((l) => l.replace(/\r$/, ''));
  const meta = {};
  for (let i = 0; i < lines.length;) {
    const km = lines[i++].match(/^([A-Za-z_][\w-]*):[ \t]*(.*?)\s*$/);
    if (!km) continue;
    let [, key, val] = km;
    if (/^[|>][+-]?$/.test(val)) {
      let block = [];
      while (i < lines.length && (lines[i].trim() === '' || /^[ \t]+/.test(lines[i]))) block.push(lines[i++]);
      const ind = Math.min(...block.filter((b) => b.trim()).map((b) => b.length - b.trimStart().length), Infinity);
      block = block.map((b) => b.slice(Number.isFinite(ind) ? ind : 0));
      while (block.length && block[block.length - 1].trim() === '') block.pop();
      if (val[0] === '>') {
        const out = []; let para = [];
        for (const b of [...block, '']) {
          if (b.trim() === '') { if (para.length) { out.push(para.join(' ')); para = []; } } else para.push(b.trim());
        }
        val = out.join('\n\n');
      } else val = block.join('\n');
    } else {
      const q = val.match(/^(["'])(.*)\1$/);
      if (q) val = q[2];
    }
    meta[key] = val;
  }
  return { meta, body: src.slice(m[0].length) };
}

/* ------------------------------------------------------------ review.md */
const plain = (s) => s.replace(/[`*_]/g, '');
function fenceInfo(tok) {
  const first = (tok.raw || '').split('\n', 1)[0];
  const m = first.match(/^\s{0,3}(?:`{3,}|~{3,})\s*(.*?)\s*$/);
  return m ? m[1] : (tok.lang || '');
}
function parseRange(t) {
  const m = t.match(/^(?:(old|new):)?(-)?(\d+)(?:-(\d+))?$/);
  if (!m) return null;
  const a = +m[3];
  return { kind: 'range', side: (m[1] === 'old' || m[2]) ? 'old' : 'new', a, b: m[4] ? +m[4] : a };
}
function parseRef(rest) {
  let parts = rest.split(/\s+/).filter(Boolean), loc = null;
  if (parts.length >= 3 && parts[parts.length - 2] === 'hunk' && /^\d+$/.test(parts[parts.length - 1])) {
    loc = { kind: 'hunk', n: +parts[parts.length - 1] }; parts = parts.slice(0, -2);
  } else if (parts.length >= 2) {
    const r = parseRange(parts[parts.length - 1]);
    if (r) { loc = r; parts = parts.slice(0, -1); }
  }
  return { path: parts.join(' '), loc };
}
function buildSteps(body) {
  const toks = marked.lexer(body);
  const steps = []; let cur = null;
  for (const t of toks) {
    if (t.type === 'heading' && t.depth === 2) { cur = { title: plain(t.text), tokens: [] }; steps.push(cur); continue; }
    if (!cur) {
      if (t.type === 'space') continue;
      cur = { title: 'Overview', tokens: [] }; steps.push(cur);
    }
    cur.tokens.push(t);
  }
  return { steps, links: toks.links };
}

/* ------------------------------------------------------------------ diff */
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
function parseDiff(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const files = []; let f = null;
  for (let i = 0; i < lines.length;) {
    const ln = lines[i]; let m;
    if ((m = ln.match(/^diff --git a\/(.*) b\/(.*)$/))) {
      f = { a: m[1], b: m[2], head: [ln], hunks: [], binary: false, isNew: false, deleted: false };
      files.push(f); i++; continue;
    }
    if (ln.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
      if (!f || f.hunks.length || f.head.some((h) => h.startsWith('--- '))) {
        f = { a: null, b: null, head: [], hunks: [], binary: false, isNew: false, deleted: false }; files.push(f);
      }
      const a = ln.slice(4).replace(/\t.*$/, ''), b = lines[i + 1].slice(4).replace(/\t.*$/, '');
      f.head.push(ln, lines[i + 1]);
      if (a !== '/dev/null') f.a = a.replace(/^a\//, '');
      if (b !== '/dev/null') f.b = b.replace(/^b\//, '');
      f.isNew = a === '/dev/null'; f.deleted = b === '/dev/null';
      if (f.a == null) f.a = f.b;
      if (f.b == null) f.b = f.a;
      i += 2; continue;
    }
    if (f && (m = ln.match(HUNK_RE))) {
      let oc = m[2] != null ? +m[2] : 1, nc = m[4] != null ? +m[4] : 1;
      const h = { os: +m[1], oc, ns: +m[3], nc, ctx: m[5], lines: [] };
      i++;
      while (i < lines.length && (oc > 0 || nc > 0)) {
        const l = lines[i];
        if (l.startsWith('diff --git ') || HUNK_RE.test(l)) break;
        const t = l === '' ? ' ' : l[0];
        if (t === ' ') { oc--; nc--; } else if (t === '-') oc--; else if (t === '+') nc--; else break;
        h.lines.push([t, l.slice(1)]); i++;
      }
      while (i < lines.length && lines[i].startsWith('\\')) { h.lines.push(['\\', lines[i].slice(1)]); i++; }
      f.hunks.push(h); continue;
    }
    if (f && !f.hunks.length) {
      if (ln.startsWith('new file mode')) f.isNew = true;
      else if (ln.startsWith('deleted file mode')) f.deleted = true;
      else if (ln.startsWith('rename from ')) f.a = ln.slice(12);
      else if (ln.startsWith('rename to ')) f.b = ln.slice(10);
      else if (/^(Binary files|GIT binary patch)/.test(ln)) f.binary = true;
      if (ln && !ln.startsWith('--- ')) f.head.push(ln);
    }
    i++;
  }
  files.forEach((x, idx) => {
    x.id = idx; x.path = x.deleted ? x.a : x.b;
    x.add = x.hunks.reduce((s, h) => s + h.lines.filter((l) => l[0] === '+').length, 0);
    x.del = x.hunks.reduce((s, h) => s + h.lines.filter((l) => l[0] === '-').length, 0);
  });
  return files;
}
function findFiles(files, path) {
  path = path.trim().replace(/^\.\//, '');
  const exact = files.filter((f) => f.b === path || f.a === path);
  if (exact.length) return exact;
  return files.filter((f) => f.b.endsWith('/' + path) || f.a.endsWith('/' + path));
}
/* -> [{hi, lines:[[t, text, oldNo, newNo]]}]  (mirrors select_lines in review_check.py) */
function selectLines(f, loc) {
  const out = [];
  f.hunks.forEach((h, idx) => {
    const hi = idx + 1;
    if (loc && loc.kind === 'hunk' && loc.n !== hi) return;
    let o = h.os, n = h.ns, prevIn = false; const sel = [];
    for (const [t, s] of h.lines) {
      if (t === '\\') { if (prevIn) sel.push([t, s, null, null]); continue; }
      let lo = null, ln = null;
      if (t === ' ') { lo = o; ln = n; o++; n++; }
      else if (t === '-') { lo = o; o++; }
      else { ln = n; n++; }
      let inc = true;
      if (loc && loc.kind === 'range') {
        let v;
        if (t === ' ') v = loc.side === 'old' ? lo : ln;
        else if (loc.side === 'old') v = t === '-' ? lo : o;
        else v = t === '+' ? ln : n;
        inc = loc.a <= v && v <= loc.b;
      }
      if (inc) sel.push([t, s, lo, ln]);
      prevIn = inc;
    }
    if (sel.some((x) => x[0] !== '\\')) out.push({ hi, lines: sel });
  });
  return out;
}
function hunkText(f, slices) {
  const parts = [...f.head];
  for (const { lines } of slices) {
    const real = lines.filter((l) => l[0] !== '\\');
    const oc = real.filter((l) => l[0] !== '+').length, nc = real.filter((l) => l[0] !== '-').length;
    // start numbers: first included line that has the side, else the running position
    const firstOld = real.find((l) => l[2] != null), firstNew = real.find((l) => l[3] != null);
    const os = firstOld ? firstOld[2] : 0, ns = firstNew ? firstNew[3] : 0;
    parts.push(`@@ -${os},${oc} +${ns},${nc} @@`);
    for (const [t, s] of lines) parts.push(t + s);
  }
  return parts.join('\n') + '\n';
}
function allHunksText(f) {
  return hunkText(f, f.hunks.map((h) => ({ lines: (() => { let o = h.os, n = h.ns; return h.lines.map(([t, s]) => {
    if (t === '\\') return [t, s, null, null];
    const r = [t, s, t === '+' ? null : o, t === '-' ? null : n];
    if (t !== '+') o++; if (t !== '-') n++; return r; }); })() })));
}
function span(lines, idx) {
  const v = lines.map((l) => l[idx]).filter((x) => x != null);
  return v.length ? (Math.min(...v) === Math.max(...v) ? `L${v[0]}` : `L${Math.min(...v)}\u2013${Math.max(...v)}`) : null;
}

/* ----------------------------------------------------------- commit meta */
function parseCommits(text) {
  text = text.replace(/\r\n/g, '\n');
  const re = /^(?:From ([0-9a-f]{7,40}) .*|commit ([0-9a-f]{40})(?: .*)?)$/gm;
  const starts = []; let m;
  const firstDiff = text.search(/^diff --git |^--- .*\n\+\+\+ /m);
  while ((m = re.exec(text))) starts.push({ idx: m.index, sha: m[1] || m[2] });
  const commits = [];
  starts.forEach((s, i) => {
    const seg = text.slice(s.idx, i + 1 < starts.length ? starts[i + 1].idx : text.length);
    const d = seg.search(/^diff --git |^--- .*\n\+\+\+ /m);
    const head = (d < 0 ? seg : seg.slice(0, d)).split('\n');
    const c = { sha: s.sha, author: '', date: '', subject: '', body: '' };
    if (/^From /.test(head[0])) {
      let k = 1, cur = null; const hdr = {};
      for (; k < head.length && head[k] !== ''; k++) {
        const hm = head[k].match(/^([A-Za-z-]+):\s*(.*)$/);
        if (hm) { cur = hm[1].toLowerCase(); hdr[cur] = hm[2]; } else if (cur && /^\s/.test(head[k])) hdr[cur] += ' ' + head[k].trim();
      }
      c.author = hdr.from || ''; c.date = hdr.date || '';
      c.subject = (hdr.subject || '').replace(/^\[PATCH[^\]]*\]\s*/, '');
      const msg = [];
      for (k++; k < head.length && head[k] !== '---'; k++) msg.push(head[k]);
      c.body = msg.join('\n').trim();
    } else {
      let k = 1;
      for (; k < head.length && head[k] !== ''; k++) {
        const hm = head[k].match(/^(Author|Date):\s*(.*)$/);
        if (hm) c[hm[1].toLowerCase()] = hm[2];
      }
      const msg = head.slice(k + 1).map((l) => l.replace(/^ {4}/, ''));
      const body = msg.join('\n').trim().split('\n');
      c.subject = body[0] || ''; c.body = body.slice(1).join('\n').trim();
    }
    commits.push(c);
  });
  return commits;
}

/* ----------------------------------------------------------- diff render */
function d2h() { return (window.Diff2HtmlUI && window.Diff2HtmlUI.Diff2HtmlUI) || window.Diff2HtmlUI; }
function drawDiff(container, text, format) {
  const D = d2h();
  if (!D) throw new Error('diff2html failed to load');
  const ui = new D(container, text, {
    drawFileList: false, matching: 'words', outputFormat: format || 'line-by-line',
    highlight: true, renderNothingWhenEmpty: false, fileContentToggle: false, stickyFileHeaders: false,
  }, window.hljs);
  ui.draw(); ui.highlightCode();
}
function renderExcerpt(ref, info) {
  const { path, loc } = ref;
  const label = `${path}${loc ? ' ' + (loc.kind === 'hunk' ? 'hunk ' + loc.n : (loc.side === 'old' ? 'old:' : '') + loc.a + (loc.b !== loc.a ? '-' + loc.b : '')) : ''}`;
  if (!state.files) return errBox('Cannot show diff reference', `${label}: ${state.diffError || 'changes.diff is not loaded'}.`);
  const cands = findFiles(state.files, path);
  if (!cands.length) return errBox('Diff reference not found', `\`${label}\`: no such file in changes.diff. Files in diff: ${state.files.map((f) => f.path).join(', ') || '(none)'}.`);
  let f = null, slices = null;
  for (const c of cands) {
    if (!loc) { f = c; slices = null; break; }
    if (loc.kind === 'hunk' && !(loc.n >= 1 && loc.n <= c.hunks.length)) continue;
    const s = selectLines(c, loc);
    if (s.length) { f = c; slices = s; break; }
  }
  if (!f) {
    const c = cands[0];
    const why = loc.kind === 'hunk' ? `${c.path} has ${c.hunks.length} hunk(s); hunk ${loc.n} does not exist.`
      : `${loc.side}-side lines ${loc.a}-${loc.b} are not in any hunk of ${c.path}. Hunks: ` +
        c.hunks.map((h) => `old ${h.os}-${h.os + Math.max(h.oc, 1) - 1} / new ${h.ns}-${h.ns + Math.max(h.nc, 1) - 1}`).join('; ');
    return errBox('Diff reference out of range', `\`${label}\`: ${why}`);
  }
  const text = slices ? hunkText(f, slices) : allHunksText(f);
  const flat = slices ? slices.flatMap((s) => s.lines.filter((l) => l[0] !== '\\')) : f.hunks.flatMap((h) => {
    let o = h.os, n = h.ns; return h.lines.filter((l) => l[0] !== '\\').map(([t]) => { const r = [t, '', t === '+' ? null : o, t === '-' ? null : n]; if (t !== '+') o++; if (t !== '-') n++; return r; });
  });
  const bs = span(flat, 2), hs = span(flat, 3);
  const head = el('div', { class: 'excerpt-head' },
    el('span', { class: 'path', text: f.path }),
    el('span', { class: 'side base' }, el('b', { text: 'base' }), el('span', { text: f.isNew ? 'new file' : f.a + (bs ? ' ' + bs : '') })),
    el('span', { class: 'side head' }, el('b', { text: 'head' }), el('span', { text: f.deleted ? 'deleted' : f.b + (hs ? ' ' + hs : '') })));
  const body = el('div', { class: 'diffbody' });
  const card = el('figure', { class: 'excerpt', style: 'margin:1.2em 0' }, head, body);
  try { drawDiff(body, text, 'line-by-line'); }
  catch (e) { body.append(errBox('Could not render diff', String(e && e.message || e))); }
  return card;
}

/* ---------------------------------------------------------- charts / mermaid */
function cssColor(v) { const p = el('i', { style: `color:var(${v});display:none` }); document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; }
async function renderChart(src) {
  let spec;
  try { spec = JSON.parse(src); } catch (e) { return errBox('Chart JSON is invalid', e.message, src); }
  const bad = (m) => errBox('Bad chart spec', m, src);
  if (!spec || typeof spec !== 'object') return bad('spec must be an object');
  if (!['bar', 'line', 'dot'].includes(spec.type)) return bad('type must be bar, line or dot');
  if (!Array.isArray(spec.data) || !spec.data.length) return bad('data must be a non-empty array');
  if (!spec.x || !spec.y) return bad('x and y must name fields of data');
  await loadLib('d3'); await loadLib('plot');
  const P = window.Plot;
  const text = cssColor('--text'), accent = cssColor('--accent'), muted = cssColor('--muted'), border = cssColor('--border');
  const cats = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => cssColor('--cat-' + i));
  const grouped = spec.color && spec.data.some((r) => spec.color in r);
  const named = !grouped && spec.color && getComputedStyle(document.documentElement).getPropertyValue('--mado-' + spec.color).trim() ? cssColor('--mado-' + spec.color) : null;  // palette name like "beni"
  const fill = grouped ? spec.color : (named || spec.color || accent);
  const opt = (k) => (grouped ? { [k]: spec.color } : { [k]: fill });
  const mark = { bar: () => P.barY(spec.data, { x: spec.x, y: spec.y, ...opt('fill') }),
                 line: () => P.line(spec.data, { x: spec.x, y: spec.y, strokeWidth: 2, ...opt('stroke') }),
                 dot: () => P.dot(spec.data, { x: spec.x, y: spec.y, r: 4, ...opt('fill') }) }[spec.type]();
  const marks = [P.ruleY([0], { stroke: border }), mark];
  if (spec.type === 'line') marks.push(P.dot(spec.data, { x: spec.x, y: spec.y, r: 3, ...opt('fill') }));
  const plot = P.plot({
    title: spec.title, height: spec.height || 280, marginLeft: 48, marginBottom: 40,
    x: { label: spec.xLabel || spec.x, tickFormat: spec.type === 'bar' ? undefined : undefined },
    y: { label: spec.yLabel || spec.y, grid: true },
    color: grouped ? { legend: true, range: cats } : undefined,
    marks, style: { background: 'transparent', color: text, fontSize: '12px', fontFamily: 'inherit', overflow: 'visible' },
  });
  void muted;
  return plot;
}
let mermaidReady = null, mermaidN = 0;
async function renderMermaid(src) {
  await loadLib('mermaid');
  if (!mermaidReady) {
    const dark = (() => { const m = getComputedStyle(document.body).backgroundColor.match(/\d+/g) || [255, 255, 255]; return (0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2]) < 128; })();
    window.mermaid.initialize({
      startOnLoad: false, securityLevel: 'strict', theme: 'base',
      themeVariables: {
        darkMode: dark, background: 'transparent', fontFamily: getComputedStyle(document.body).fontFamily,
        primaryColor: cssColor('--surface'), primaryTextColor: cssColor('--text'), primaryBorderColor: cssColor('--accent'),
        lineColor: cssColor('--muted'), secondaryColor: cssColor('--bg'), tertiaryColor: cssColor('--bg'), textColor: cssColor('--text'),
        edgeLabelBackground: cssColor('--surface'),
        noteBkgColor: cssColor('--bg'), noteTextColor: cssColor('--text'), noteBorderColor: cssColor('--border'),
        mainBkg: cssColor('--surface'), nodeBorder: cssColor('--accent'), clusterBkg: cssColor('--bg'), clusterBorder: cssColor('--border'),
        titleColor: cssColor('--text'), actorBkg: cssColor('--surface'), actorBorder: cssColor('--accent'), signalColor: cssColor('--muted'),
        cScale0: cssColor('--cat-0'), cScale1: cssColor('--cat-1'), cScale2: cssColor('--cat-2'), cScale3: cssColor('--cat-3'),
      },
    });
    mermaidReady = true;
  }
  const { svg } = await window.mermaid.render('mmd' + (++mermaidN), src);
  const box = el('div'); box.innerHTML = svg; return box.firstElementChild || box;
}

/* ---------------------------------------------------------------- blocks */
const CALLOUTS = { NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution' };
function calloutOf(tok) {
  if (tok.type !== 'blockquote') return null;
  const lines = tok.raw.replace(/\n+$/, '').split('\n').map((l) => l.replace(/^ {0,3}> ?/, ''));
  const m = (lines[0] || '').match(/^\[!([A-Za-z]+)\]\s*$/);
  if (!m || !CALLOUTS[m[1].toUpperCase()]) return null;
  return { type: m[1].toUpperCase(), body: lines.slice(1).join('\n') };
}
function renderStepBody(step, container) {
  const links = state.links;
  let batch = [];
  const flush = () => {
    if (!batch.length) return;
    batch.links = links;
    const div = el('div'); div.innerHTML = sanitize(marked.parser(batch)); batch = [];
    div.querySelectorAll('a[href^="http"]').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
    div.querySelectorAll('pre code[class*="language-"]').forEach((c) => {
      const lang = (c.className.match(/language-([\w+-]+)/) || [])[1];
      if (lang && window.hljs && hljs.getLanguage(lang)) hljs.highlightElement(c);
    });
    container.append(...div.childNodes);
  };
  for (const tok of step.tokens) {
    if (tok.type === 'code') {
      const info = fenceInfo(tok), sp = info.search(/\s/);
      const lang = (sp < 0 ? info : info.slice(0, sp)).toLowerCase(), rest = sp < 0 ? '' : info.slice(sp).trim();
      if (lang === 'diff' && rest) { flush(); container.append(renderExcerpt(parseRef(rest))); continue; }
      if (lang === 'mermaid' || lang === 'chart') {
        flush();
        const holder = el('div', { class: lang === 'chart' ? 'chart' : 'diagram' }, el('div', { class: 'pending', text: 'rendering…' }));
        container.append(holder);
        (lang === 'chart' ? renderChart(tok.text) : renderMermaid(tok.text))
          .then((n) => holder.replaceChildren(n))
          .catch((e) => holder.replaceChildren(errBox(lang === 'chart' ? 'Chart failed' : 'Mermaid failed', String(e && e.message || e), tok.text)));
        continue;
      }
    }
    const co = calloutOf(tok);
    if (co) {
      flush();
      const inner = el('div'); inner.innerHTML = sanitize(marked.parse(co.body));
      container.append(el('div', { class: 'callout ' + co.type.toLowerCase() }, el('div', { class: 'ct', text: CALLOUTS[co.type] }), inner));
      continue;
    }
    batch.push(tok);
  }
  flush();
}

/* ------------------------------------------------------------------- UI */
const state = { meta: {}, steps: [], links: undefined, files: null, commits: [], diffError: null, cur: 0, view: 'guide', format: 'line-by-line', fileSel: 0 };
let root;

function setHash() { try { history.replaceState(null, '', state.view === 'changes' ? '#changes' : '#s' + (state.cur + 1)); } catch (_) {} }
function readHash() {
  const m = location.hash.match(/^#s(\d+)$/);
  if (m) state.cur = Math.max(0, Math.min(state.steps.length - 1, +m[1] - 1));
  if (location.hash === '#changes') state.view = 'changes';
}
const stat = (f) => el('span', { class: 'stat' }, el('span', { class: 'a', text: '+' + f.add }), ' ', el('span', { class: 'd', text: '\u2212' + f.del }));

function build() {
  document.title = state.meta.title || 'Code review';
  root.replaceChildren();
  const shell = el('div', { class: 'shell' });
  const topbar = el('div', { class: 'topbar' },
    el('button', { class: 'navtoggle', 'aria-label': 'Toggle step list', onclick: () => shell.classList.toggle('nav-open'), text: '\u2630' }),
    el('h1', {}, state.meta.title || 'Code review'),
    el('div', { class: 'seg', role: 'group', 'aria-label': 'View' },
      el('button', { id: 'v-guide', onclick: () => setView('guide'), text: 'Guide' }),
      el('button', { id: 'v-changes', onclick: () => setView('changes'), text: 'Changes' })));
  const left = el('nav', { class: 'left', 'aria-label': 'Steps' });
  const centre = el('main', { class: 'centre' }, el('div', { class: 'centre-inner' }));
  const right = el('aside', { class: 'right' });
  shell.append(topbar, el('div', { class: 'panes' }, left, centre, right));
  root.append(shell);
  state.ui = { shell, left, centre: centre.firstChild, centreScroll: centre, right };
  renderRight();
  paint();
}
function setView(v) { state.view = v; state.ui.shell.classList.remove('nav-open'); paint(); }
function goto(i) {
  if (i < 0 || i >= state.steps.length) return;
  state.cur = i; state.view = 'guide'; state.ui.shell.classList.remove('nav-open'); paint();
}
function paint() {
  const { left, centre, shell, centreScroll } = state.ui;
  $('#v-guide').setAttribute('aria-pressed', state.view === 'guide');
  $('#v-changes').setAttribute('aria-pressed', state.view === 'changes');
  left.replaceChildren(); centre.replaceChildren();
  if (state.view === 'guide') paintGuide(left, centre); else paintChanges(left, centre);
  centreScroll.scrollTop = 0; if (window.scrollY) window.scrollTo(0, 0);
  setHash();
  void shell;
}
function paintGuide(left, centre) {
  left.append(el('h2', { class: 'pane-title', text: 'Guide' }),
    el('ol', { class: 'list' }, state.steps.map((s, i) =>
      el('li', {}, el('button', { 'aria-current': i === state.cur ? 'step' : null, onclick: () => goto(i) }, el('span', { class: 'num', text: i + 1 }), el('span', { text: s.title }))))));
  const step = state.steps[state.cur], n = state.steps.length;
  centre.append(
    el('div', { class: 'stepmeta' }, el('span', { text: `${state.cur + 1} of ${n}` }), el('div', { class: 'progress' }, el('i', { style: `width:${((state.cur + 1) / n) * 100}%` }))),
    el('h2', { class: 'step-title', text: step.title }));
  const prose = el('div', { class: 'prose' }); centre.append(prose);
  renderStepBody(step, prose);
  centre.append(el('div', { class: 'nav' },
    el('button', { class: 'btn', disabled: state.cur === 0, onclick: () => goto(state.cur - 1) }, '\u2190 Back'),
    el('span', { class: 'sp' }), el('span', { class: 'hint', html: null }, el('kbd', { text: 'k' }), ' / ', el('kbd', { text: 'j' }), ' or arrow keys'),
    el('button', { class: 'btn primary', disabled: state.cur === n - 1, onclick: () => goto(state.cur + 1) }, 'Next \u2192')));
}
function paintChanges(left, centre) {
  left.append(el('h2', { class: 'pane-title', text: 'Changed files' }));
  if (!state.files) { centre.append(errBox('No diff', state.diffError || 'changes.diff is not loaded.')); return; }
  if (!state.files.length) { centre.append(errBox('Nothing to show', 'changes.diff contains no files. Is it a unified diff?')); return; }
  const tot = state.files.reduce((a, f) => ({ add: a.add + f.add, del: a.del + f.del }), { add: 0, del: 0 });
  left.append(el('ul', { class: 'list' }, state.files.map((f) => el('li', {}, el('button', { onclick: () => { const t = document.getElementById('file-' + f.id); if (t) { t.open = true; t.scrollIntoView({ block: 'start' }); } state.ui.shell.classList.remove('nav-open'); } },
    el('span', { class: 'fname', text: f.path }), stat(f))))));
  const tools = el('div', { class: 'changes-tools' },
    el('span', { text: `${state.files.length} file(s) ` }), stat(tot), el('span', { class: 'sp', style: 'flex:1' }),
    el('div', { class: 'seg' },
      el('button', { 'aria-pressed': state.format === 'line-by-line', onclick: () => { state.format = 'line-by-line'; paint(); }, text: 'Unified' }),
      el('button', { 'aria-pressed': state.format === 'side-by-side', onclick: () => { state.format = 'side-by-side'; paint(); }, text: 'Split' })));
  centre.append(tools);
  let lastCommit = -2;
  state.files.forEach((f) => {
    if (state.commits.length > 1 && f.commit !== lastCommit) {
      const c = state.commits[f.commit]; lastCommit = f.commit;
      if (c) centre.append(el('div', { class: 'commit-sep' }, el('b', { text: c.subject }), ` \u00b7 ${(c.sha || '').slice(0, 7)}`));
    }
    const body = el('div', { class: 'diffbody' });
    const card = el('details', { class: 'filecard', id: 'file-' + f.id, open: true },
      el('summary', {}, el('span', { class: 'path', text: f.path }),
        f.isNew ? el('span', { class: 'badge new', text: 'new' }) : f.deleted ? el('span', { class: 'badge deleted', text: 'deleted' }) : f.a !== f.b ? el('span', { class: 'badge', text: 'renamed from ' + f.a }) : null,
        stat(f)), body);
    centre.append(card);
    try {
      if (!f.hunks.length) body.append(el('p', { class: 'loading', text: f.binary ? 'Binary file not shown.' : 'No textual changes (rename or mode change).' }));
      else drawDiff(body, allHunksText(f), state.format);
    } catch (e) { body.append(errBox('Could not render ' + f.path, String(e && e.message || e))); }
  });
}
function renderRight() {
  const r = state.ui.right; r.replaceChildren();
  r.append(el('h3', { text: 'Summary' }));
  const sum = el('div', { class: 'summary' });
  sum.innerHTML = state.meta.summary ? md(state.meta.summary) : '<p style="color:var(--faint)">No summary given.</p>';
  sum.querySelectorAll('a[href^="http"]').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
  r.append(sum);
  if (state.meta.source) {
    const s = state.meta.source;
    r.append(el('h3', { text: 'Source' }), /^https?:\/\//.test(s) ? el('a', { href: s, target: '_blank', rel: 'noopener noreferrer', text: s }) : el('div', { text: s }));
  }
  if (state.files && state.files.length) {
    const tot = state.files.reduce((a, f) => ({ add: a.add + f.add, del: a.del + f.del }), { add: 0, del: 0 });
    r.append(el('h3', { text: 'Scope' }), el('div', { class: 'stats' }, `${state.files.length} file(s) `, el('span', { class: 'a', text: '+' + tot.add }), ' ', el('span', { class: 'd', text: '\u2212' + tot.del })));
  }
  if (state.commits.length) {
    r.append(el('h3', { text: state.commits.length > 1 ? `Commits (${state.commits.length})` : 'Commit' }));
    for (const c of state.commits) {
      r.append(el('div', { class: 'commit' },
        el('div', { class: 'subj', text: c.subject || '(no subject)' }),
        el('div', { class: 'who' }, el('span', { class: 'sha', text: (c.sha || '').slice(0, 9) }), c.sha ? ' \u00b7 ' : '', c.author, c.date ? ' \u00b7 ' + c.date : ''),
        c.body ? el('pre', { text: c.body }) : null));
    }
  }
  if (state.files && state.files.length) {
    r.append(el('h3', { text: 'Files' }));
    for (const f of state.files) r.append(el('button', { class: 'filelink', onclick: () => { state.view = 'changes'; paint(); const t = document.getElementById('file-' + f.id); if (t) t.scrollIntoView(); } }, el('span', { class: 'fname', text: f.path }), stat(f)));
  }
}

function onKey(e) {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target; if (t && /^(input|textarea|select)$/i.test(t.tagName)) return;
  if (state.view === 'guide') {
    if (e.key === 'j' || e.key === 'ArrowRight') { goto(state.cur + 1); e.preventDefault(); }
    else if (e.key === 'k' || e.key === 'ArrowLeft') { goto(state.cur - 1); e.preventDefault(); }
  }
  if (e.key === 'c') setView(state.view === 'guide' ? 'changes' : 'guide');
}

/* ------------------------------------------------------------------ boot */
function fatal(title, msg) {
  root.replaceChildren(el('div', { class: 'fatal' }, el('div', { class: 'err', role: 'alert' }, el('b', { text: title }), el('p', { text: msg }))));
}
async function main() {
  root = $('#app');
  for (const g of ['marked', 'DOMPurify', 'hljs']) if (!window[g]) return fatal('Missing library', `${g} did not load; the vendor/ folder is missing or incomplete.`);
  let review;
  try { review = await getSource('review', './review.md', 'review.md'); }
  catch (e) { return fatal('Could not load the guide', e.message); }
  try {
    const diffText = await getSource('diff', './changes.diff', 'changes.diff');
    state.files = parseDiff(diffText);
    state.commits = parseCommits(diffText);
    // map each file to its commit (by position of its header in the text)
    const starts = [...diffText.matchAll(/^(?:From [0-9a-f]{7,40} .*|commit [0-9a-f]{40}.*)$/gm)].map((m) => m.index);
    const fstarts = [...diffText.matchAll(/^diff --git /gm)].map((m) => m.index);
    state.files.forEach((f, i) => { const p = fstarts[i] ?? 0; f.commit = Math.max(0, starts.filter((s) => s <= p).length - 1); });
  } catch (e) { state.files = null; state.diffError = e.message; }
  try {
    const fm = parseFrontmatter(review);
    if (!fm.meta) throw new Error('review.md has no frontmatter block. It must start with --- (title, summary, source) ---.');
    state.meta = fm.meta;
    const b = buildSteps(fm.body);
    state.steps = b.steps; state.links = b.links;
    if (!state.steps.length) throw new Error('review.md has no steps. Every "## Heading" starts one step.');
  } catch (e) { return fatal('Could not parse review.md', e.message); }
  readHash();
  build();
  document.addEventListener('keydown', onKey);
  addEventListener('hashchange', () => { const v = state.view, c = state.cur; state.view = 'guide'; readHash(); if (state.view !== v || state.cur !== c) paint(); });
}
main().catch((e) => { console.error(e); try { fatal('Unexpected error', String(e && e.message || e)); } catch (_) {} });
})();
