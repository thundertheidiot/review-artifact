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
/* body of a diff reference: `@ <locator>` lines start a guide note shown inside the
   excerpt, right above the first line the locator selects; text before the first
   marker is a caption. `\@` at line start is a literal `@`. (mirrors parse_annotations
   in review_check.py) */
const ANNO_RE = /^@(?:\s+(.*?))?\s*$/;
function parseAnnotations(body) {
  const res = { caption: '', notes: [], errors: [] };
  if (!body || !body.trim()) return res;
  let cur = null; const cap = [];
  const trim = (ls) => ls.join('\n').replace(/^\s*\n/, '').replace(/\s+$/, '');
  (body.replace(/\r\n?/g, '\n').split('\n')).forEach((line, i) => {
    const m = line.match(ANNO_RE);
    if (m) {
      const tok = (m[1] || '').trim(), loc = tok && !/\s/.test(tok) ? parseRange(tok) : null;
      cur = { tok, loc, lines: [], line: i + 1 }; res.notes.push(cur);
      if (!loc) res.errors.push(`line ${i + 1} of the block: \`@ ${tok}\` is not a line locator (use \`@ 12-18\`, \`@ 12\` or \`@ old:30-31\`)`);
      return;
    }
    const txt = line.replace(/^\\@/, '@');
    (cur ? cur.lines : cap).push(txt);
  });
  res.caption = trim(cap);
  res.notes = res.notes.filter((n) => n.loc).map((n) => ({ ...n, md: trim(n.lines) }));
  res.notes.forEach((n) => { if (!n.md) res.errors.push(`\`@ ${n.tok}\` has no text under it`); });
  res.notes = res.notes.filter((n) => n.md);
  return res;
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
    let o = h.os, n = h.ns, prevIn = false; const sel = []; let o0 = null, n0 = null;
    for (const [t, s] of h.lines) {
      if (t === '\\') { if (prevIn) sel.push([t, s, null, null]); continue; }
      const po = o, pn = n;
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
      if (inc) { if (o0 == null) { o0 = po; n0 = pn; } sel.push([t, s, lo, ln]); }
      prevIn = inc;
    }
    if (sel.some((x) => x[0] !== '\\')) out.push({ hi, lines: sel, o0, n0 });
  });
  return out;
}
function hunkText(f, slices) {
  const parts = [...f.head];
  for (const { lines, o0, n0 } of slices) {
    const real = lines.filter((l) => l[0] !== '\\');
    const oc = real.filter((l) => l[0] !== '+').length, nc = real.filter((l) => l[0] !== '-').length;
    // real start/count of the sliced range; a side with no lines starts at the line before (git convention)
    parts.push(`@@ -${oc ? o0 : Math.max(o0 - 1, 0)},${oc} +${nc ? n0 : Math.max(n0 - 1, 0)},${nc} @@`);
    for (const [t, s] of lines) parts.push(t + s);
  }
  return parts.join('\n') + '\n';
}
function numberedHunk(h) {
  let o = h.os, n = h.ns;
  return { o0: h.os, n0: h.ns, lines: h.lines.map(([t, s]) => {
    if (t === '\\') return [t, s, null, null];
    const r = [t, s, t === '+' ? null : o, t === '-' ? null : n];
    if (t !== '+') o++; if (t !== '-') n++; return r;
  }) };
}
function allHunksText(f) { return hunkText(f, f.hunks.map(numberedHunk)); }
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
const lineKey = (x) => `${x[0]}|${x[2]}|${x[3]}`;
const annoLabel = (loc) => (loc.side === 'old' ? 'old ' : '') + (loc.a === loc.b ? `L${loc.a}` : `L${loc.a}\u2013${loc.b}`);
function placeAnnotations(c, f, ann, used) {
  const shown = new Set(used.flatMap((s) => s.lines).filter((l) => l[0] !== '\\').map(lineKey));
  const rows = buildRows(c), bad = [];
  const rowFor = (l) => rows.find((r) => r.tr && r.old === l[2] && r.new === l[3]);
  for (const n of ann.notes) {
    const sel = selectLines(f, n.loc).flatMap((s) => s.lines).filter((l) => l[0] !== '\\');
    const inside = sel.filter((l) => shown.has(lineKey(l)));
    if (!sel.length || inside.length < sel.length) {
      bad.push(`\`@ ${n.tok}\` covers lines that are not in this excerpt; widen the excerpt's range or narrow the note`);
      continue;
    }
    const trs = inside.map(rowFor).filter(Boolean).map((r) => r.tr);
    if (!trs.length) continue;
    trs.forEach((tr) => tr.classList.add('anno-span'));
    trs[0].classList.add('anno-first'); trs[trs.length - 1].classList.add('anno-last');
    const text = el('div', { class: 'anno-text' }); text.innerHTML = md(n.md);
    text.querySelectorAll('a[href^="http"]').forEach((a) => { a.target = '_blank'; a.rel = 'noopener noreferrer'; });
    const card = el('div', { class: 'anno-card' }, el('span', { class: 'anno-where', text: annoLabel(n.loc) }), text);
    const focus = (on) => trs.forEach((tr) => tr.classList.toggle('anno-focus', on));
    card.addEventListener('mouseenter', () => focus(true)); card.addEventListener('mouseleave', () => focus(false));
    const row = el('tr', { class: 'anno-row' }, el('td', { class: 'anno-cell', colspan: 2 }, el('div', { class: 'note-wrap anno-wrap' }, card)));
    trs[0].before(row);
  }
  c._rows = null;
  return bad;
}
/* header button: hide guide notes, caption and reader notes to see just the code */
function notesToggle(scope) {
  const b = el('button', { class: 'notes-toggle', type: 'button', 'aria-pressed': false, title: 'Hide notes and comments to see just the code', text: 'Hide notes' });
  b.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation(); // inside <summary>: do not fold the card
    const off = scope.classList.toggle('notes-hidden');
    b.textContent = off ? 'Show notes' : 'Hide notes'; b.setAttribute('aria-pressed', String(off));
  });
  scope._notesToggle = b;
  return b;
}
function unhideNotes(node) {
  const s = node && node.closest && node.closest('.notes-hidden');
  if (s) { s.classList.remove('notes-hidden'); const b = s._notesToggle; if (b) { b.textContent = 'Hide notes'; b.setAttribute('aria-pressed', 'false'); } }
}
function renderExcerpt(ref, info, annoBody) {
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
  const used = slices || f.hunks.map(numberedHunk);
  const flat = used.flatMap((s) => s.lines.filter((l) => l[0] !== '\\'));
  const bs = span(flat, 2) || (used.length ? `(none, after L${Math.max(used[0].o0 - 1, 0)})` : null);
  const hs = span(flat, 3) || (used.length ? `(none, after L${Math.max(used[0].n0 - 1, 0)})` : null);
  const head = el('div', { class: 'excerpt-head' },
    el('span', { class: 'path', text: f.path }),
    el('span', { class: 'side base' }, el('b', { text: 'base' }), el('span', { text: f.isNew ? 'new file' : f.a + (bs ? ' ' + bs : '') })),
    el('span', { class: 'side head' }, el('b', { text: 'head' }), el('span', { text: f.deleted ? 'deleted' : f.b + (hs ? ' ' + hs : '') })));
  const ann = parseAnnotations(annoBody);
  const body = el('div', { class: 'diffbody' });
  const cap = ann.caption ? el('div', { class: 'excerpt-caption' }) : null;
  if (cap) cap.innerHTML = md(ann.caption);
  const errs = el('div', { class: 'excerpt-errs' });
  const card = el('figure', { class: 'excerpt', style: 'margin:1.2em 0' }, head, cap, errs, body);
  head.append(notesToggle(card));
  const showErrs = (list) => list.forEach((m) => errs.append(errBox('Bad diff note', m)));
  showErrs(ann.errors);
  try { drawDiff(body, text, 'line-by-line'); showErrs(placeAnnotations(body, f, ann, used)); registerDiff(body, f); }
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

/* ------------------------------------------------------------------ notes
   Line notes on any rendered diff. A note anchors to (path, side, start, end) with
   side = 'additions' (new-side numbers) or 'deletions' (old-side numbers, removed lines
   only), so it shows in the guide excerpts and the Changes view alike. Notes persist in
   localStorage keyed by a hash of changes.diff and go back to the agent as ONE message
   (same shape as albedo's own review notes). */
const nstate = { key: '', notes: [], comment: '', editing: null, status: '', open: false, last: null };
const GUTTER = 'td.d2h-code-linenumber, td.d2h-code-side-linenumber';
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
function cyrb53(s) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}
function loadNotes(diffText) {
  nstate.key = 'review-notes:' + cyrb53(diffText || '').toString(36);
  try { const d = JSON.parse(localStorage.getItem(nstate.key) || 'null'); if (d) { nstate.notes = d.notes || []; nstate.comment = d.comment || ''; } } catch (_) { /* storage blocked: in-memory only */ }
}
function saveNotes() { try { localStorage.setItem(nstate.key, JSON.stringify({ notes: nstate.notes, comment: nstate.comment })); } catch (_) { /* ignore */ } }

/* what a note covers, as diff text with signs (albedo's quoteLines) */
function quoteLines(f, side, start, end) {
  const out = [];
  for (const h of f.hunks) {
    let o = h.os, n = h.ns;
    for (const [t, s] of h.lines) {
      if (t === '\\') continue;
      const oo = t === '+' ? null : o, nn = t === '-' ? null : n;
      if (t !== '+') o++; if (t !== '-') n++;
      const num = side === 'additions' ? nn : oo;
      if (num == null || num < start || num > end) continue;
      out.push((t === '+' ? '+' : t === '-' ? '-' : ' ') + s);
    }
  }
  return out.join('\n');
}
const fileOf = (path) => (state.files || []).find((f) => f.path === path);
const noteLines = (n) => (n.start === n.end ? `${n.start}` : `${n.start}-${n.end}`);
const noteLabel = (n) => `${n.path}:${noteLines(n)}${n.side === 'deletions' ? ' (removed lines)' : ''}`;
function sortedNotes(list) {
  const idx = (n) => { const f = fileOf(n.path); return f ? f.id : 1e9; };
  return [...list].sort((a, b) => idx(a) - idx(b) || a.start - b.start || a.end - b.end || (a.side === b.side ? 0 : a.side === 'additions' ? -1 : 1));
}
function composeNotes(list) {
  const parts = [`Review notes on ${state.meta.title || 'this change'}:`];
  if (nstate.comment.trim()) parts.push(nstate.comment.trim());
  for (const n of sortedNotes(list)) {
    const f = fileOf(n.path);
    parts.push(`${noteLabel(n)}\n\`\`\`diff\n${f ? quoteLines(f, n.side, n.start, n.end) : ''}\n\`\`\`\n${n.text.trim()}`);
  }
  return parts.join('\n\n');
}

/* logical rows of a rendered diff: one per source line, unified or split */
const numOf = (node) => { const t = (node && node.textContent || '').trim(); return /^\d+$/.test(t) ? +t : null; };
function buildRows(c) {
  if (c._rows) return c._rows;
  const rows = []; c._rows = rows; c._rowOf = new WeakMap();
  const body = (t) => [...t.querySelectorAll(':scope > tbody > tr')];
  c.querySelectorAll('.d2h-file-wrapper').forEach((wrap, wi) => {
    const tables = [...wrap.querySelectorAll('table.d2h-diff-table')];
    if (tables.length === 2) {
      const L = body(tables[0]), R = body(tables[1]);
      L.forEach((l, i) => {
        const r = R[i];
        const old = numOf(l.querySelector('.d2h-code-side-linenumber')), nw = numOf(r && r.querySelector('.d2h-code-side-linenumber'));
        if (old == null && nw == null) return;
        rows.push({ wi, split: true, l, r, old, new: nw, change: !!l.querySelector('td.d2h-del') && !!(r && r.querySelector('td.d2h-ins')) });
      });
    } else if (tables[0]) {
      body(tables[0]).forEach((tr) => {
        const g = tr.querySelector('.d2h-code-linenumber');
        const old = numOf(g && g.querySelector('.line-num1')), nw = numOf(g && g.querySelector('.line-num2'));
        if (old == null && nw == null) return;
        rows.push({ wi, tr, old, new: nw });
      });
    }
  });
  rows.forEach((r, i) => { r.i = i; for (const t of [r.tr, r.l, r.r]) if (t) c._rowOf.set(t, r); });
  return rows;
}
/* numbers a row stands for when picked from one gutter (split: left = old side, right = new side) */
function eff(row, g) {
  if (row.change) return g === 'l' ? { old: row.old, new: null } : { old: null, new: row.new };
  return { old: row.old, new: row.new };
}
function anchorOf(rows, g) {
  const es = rows.map((r) => eff(r, g));
  const news = es.map((e) => e.new).filter((x) => x != null), olds = es.map((e) => e.old).filter((x) => x != null);
  if (news.length) return { side: 'additions', start: Math.min(...news), end: Math.max(...news) };
  if (olds.length) return { side: 'deletions', start: Math.min(...olds), end: Math.max(...olds) };
  return null;
}
const tintTrs = (row, side) => (row.split
  ? (side === 'additions' ? [row.r, !row.change && row.old != null ? row.l : null] : [row.l, !row.change && row.new != null ? row.r : null])
  : [row.tr]).filter(Boolean);
const rowMatches = (row, n) => { const v = n.side === 'additions' ? row.new : row.old; return v != null && v >= n.start && v <= n.end; };

/* note cards / editor */
function noteCard(n) {
  const card = el('div', { class: 'note-card' + (n.sent ? ' sent' : ''), 'data-note-id': n.id },
    el('div', { class: 'note-meta' },
      el('b', { text: 'Note' }), el('span', { class: 'where', text: ' ' + noteLabel(n) }),
      n.sent ? el('span', { class: 'badge', text: 'sent' }) : null,
      el('span', { class: 'sp' }),
      el('button', { class: 'lnk', onclick: () => openEditor({ ...n, edit: true }), text: 'Edit' }),
      el('button', { class: 'lnk danger', onclick: () => { nstate.notes = nstate.notes.filter((x) => x.id !== n.id); saveNotes(); refreshNotes(); }, text: 'Delete' })),
    el('div', { class: 'note-text', text: n.text }));
  return card;
}
function noteEditor(d) {
  const ta = el('textarea', { rows: 3, placeholder: 'Note for the agent\u2026', 'aria-label': 'Note text' });
  ta.value = d.text || '';
  const save = () => {
    const text = ta.value.trim(); if (!text) { ta.focus(); return; }
    if (d.id) { const n = nstate.notes.find((x) => x.id === d.id); if (n) { n.text = text; n.sent = false; } }
    else nstate.notes.push({ id: uid(), path: d.path, side: d.side, start: d.start, end: d.end, text, sent: false });
    nstate.editing = null; saveNotes(); refreshNotes();
  };
  const cancel = () => { nstate.editing = null; refreshNotes(); };
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
  });
  const card = el('div', { class: 'note-card editing', 'data-note-id': d.id || 'draft' },
    el('div', { class: 'note-meta' }, el('b', { text: d.id ? 'Edit note' : 'New note' }), el('span', { class: 'where', text: ' ' + noteLabel(d) })),
    ta,
    el('div', { class: 'note-actions' },
      el('button', { class: 'btn primary small', onclick: save, text: 'Save' }),
      el('button', { class: 'btn small', onclick: cancel, text: 'Cancel' }),
      el('span', { class: 'hint', text: 'Ctrl/\u2318+Enter saves \u00b7 Esc cancels' })));
  card._ta = ta;
  return card;
}
function placeCard(row, side, card) {
  const mk = (cls) => el('tr', { class: 'note-row ' + (cls || '') }, el('td', { class: 'note-cell', colspan: 2 }));
  const main = mk(); main.firstChild.append(el('div', { class: 'note-wrap' }, card));
  if (!row.split) { row.tr.after(main); return; }
  const mainTr = side === 'additions' ? row.r : row.l, otherTr = side === 'additions' ? row.l : row.r;
  (mainTr || row.l).after(main);
  if (otherTr) {
    const sp = mk('note-spacer'); otherTr.after(sp);
    const sync = () => { sp.firstChild.style.height = main.getBoundingClientRect().height + 'px'; };
    sync(); if (window.ResizeObserver) new ResizeObserver(sync).observe(main);
  }
}
function applyNotes(c) {
  const f = c._file; if (!f) return;
  const rows = buildRows(c);
  c.querySelectorAll('.note-row').forEach((n) => n.remove());
  c.querySelectorAll('.note-hit, .note-draft, .note-sel').forEach((t) => t.classList.remove('note-hit', 'note-draft', 'note-sel'));
  const items = nstate.notes.filter((n) => n.path === f.path).map((n) => ({ n, edit: false }));
  const ed = nstate.editing && nstate.editing.c === c ? nstate.editing : null;
  const list = items.filter((x) => !(ed && ed.id === x.n.id));
  const todo = list.map((x) => ({ n: x.n, card: () => noteCard(x.n), cls: 'note-hit' }));
  if (ed && ed.path === f.path) todo.push({ n: ed, card: () => noteEditor(ed), cls: ed.id ? 'note-hit' : 'note-draft', editor: true });
  for (const t of todo) {
    const hit = rows.filter((r) => rowMatches(r, t.n));
    if (!hit.length) continue;
    hit.forEach((r) => tintTrs(r, t.n.side).forEach((tr) => tr.classList.add(t.cls)));
    const card = t.card();
    placeCard(hit[hit.length - 1], t.n.side, card);
    if (t.editor && ed.fresh) { ed.fresh = false; requestAnimationFrame(() => { card._ta.focus(); card.scrollIntoView({ block: 'nearest' }); }); }
  }
}
const diffBodies = new Set();
function registerDiff(c, f) {
  c._file = f; c._rows = null; diffBodies.add(c);
  if (!c._wired) { c._wired = true; c.addEventListener('mousedown', (e) => onGutterDown(e, c)); }
  applyNotes(c);
}
function refreshNotes() {
  for (const c of [...diffBodies]) { if (!c.isConnected) diffBodies.delete(c); else applyNotes(c); }
  const btn = document.getElementById('notes-btn');
  if (btn) { const un = nstate.notes.filter((n) => !n.sent).length; btn.textContent = `Notes (${un})`; btn.classList.toggle('has', un > 0); }
  if (nstate.open) renderPanel();
}
function openEditor(d) {
  const c = d.c || (nstate.editing && nstate.editing.c);
  let cont = c;
  if (!cont) { // editing an existing note from its card: find the container showing it
    for (const b of diffBodies) if (b.isConnected && b._file && b._file.path === d.path && b.querySelector(`[data-note-id="${d.id}"]`)) { cont = b; break; }
  }
  unhideNotes(cont); // writing a note in a hidden card shows the notes again
  nstate.editing = { ...d, c: cont, fresh: true };
  refreshNotes();
}

/* gutter: hover "+" (CSS), click = one line, shift-click / drag = a range */
let drag = null;
function rowAt(c, x, y) {
  const e = document.elementFromPoint(x, y); const tr = e && e.closest && e.closest('tr');
  return tr ? c._rowOf.get(tr) : null;
}
function previewSel(c, a, b, g) {
  c.querySelectorAll('.note-sel').forEach((t) => t.classList.remove('note-sel'));
  const rows = buildRows(c).filter((r) => r.wi === a.wi && r.i >= Math.min(a.i, b.i) && r.i <= Math.max(a.i, b.i));
  const an = anchorOf(rows, g); if (!an) return;
  rows.forEach((r) => { if (rowMatches(r, an)) tintTrs(r, an.side).forEach((tr) => tr.classList.add('note-sel')); });
}
function onGutterDown(e, c) {
  if (e.button !== 0) return;
  const gut = e.target.closest && e.target.closest(GUTTER); if (!gut) return;
  const rows = buildRows(c); const row = c._rowOf.get(gut.parentElement); if (!row) return;
  e.preventDefault();
  const g = row.split ? (gut.parentElement === row.l ? 'l' : 'r') : null;
  let start = row, sg = g;
  if (e.shiftKey && nstate.last && nstate.last.c === c && nstate.last.row.wi === row.wi) { start = nstate.last.row; sg = nstate.last.g; }
  drag = { c, start, g: sg, cur: row };
  previewSel(c, start, row, sg);
  const move = (ev) => { const r = rowAt(c, ev.clientX, ev.clientY); if (r && r.wi === drag.start.wi) { drag.cur = r; previewSel(c, drag.start, r, drag.g); } };
  const up = () => {
    document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up);
    const d = drag; drag = null; if (!d) return;
    d.c.querySelectorAll('.note-sel').forEach((t) => t.classList.remove('note-sel'));
    const sel = rows.filter((r) => r.wi === d.start.wi && r.i >= Math.min(d.start.i, d.cur.i) && r.i <= Math.max(d.start.i, d.cur.i));
    const an = anchorOf(sel, d.g); if (!an) return;
    nstate.last = { c: d.c, row: d.cur, g: d.g };
    openEditor({ c: d.c, path: d.c._file.path, ...an });
  };
  document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
}

/* "Note selection": select text in a diff, then use the floating button */
let selBtn = null;
function hideSelBtn() { if (selBtn) { selBtn.remove(); selBtn = null; } }
function checkSelection() {
  hideSelBtn();
  const s = getSelection(); if (!s || s.isCollapsed || !s.rangeCount) return;
  const r = s.getRangeAt(0);
  const up = (n) => (n && n.nodeType === 1 ? n : n && n.parentElement);
  const a = up(r.startContainer), z = up(r.endContainer);
  const ca = a && a.closest('.diffbody'), cz = z && z.closest('.diffbody');
  if (!ca || ca !== cz || !ca._file || a.closest('.note-row, .anno-row') || z.closest('.note-row, .anno-row')) return;
  buildRows(ca);
  const ra = ca._rowOf.get(a.closest('tr')), rz = ca._rowOf.get(z.closest('tr'));
  if (!ra || !rz || ra.wi !== rz.wi) return;
  const g = ra.split ? (a.closest('tr') === ra.l ? 'l' : 'r') : null;
  const sel = buildRows(ca).filter((q) => q.wi === ra.wi && q.i >= Math.min(ra.i, rz.i) && q.i <= Math.max(ra.i, rz.i));
  const an = anchorOf(sel, g); if (!an) return;
  const rect = r.getBoundingClientRect();
  selBtn = el('button', { class: 'btn primary small selbtn', text: 'Note selection',
    style: `left:${Math.max(8, Math.min(innerWidth - 130, rect.right - 60))}px;top:${Math.min(innerHeight - 40, rect.bottom + 6)}px`,
    onmousedown: (e) => e.preventDefault(),
    onclick: () => { getSelection().removeAllRanges(); hideSelBtn(); nstate.last = { c: ca, row: rz, g }; openEditor({ c: ca, path: ca._file.path, ...an }); } });
  document.body.append(selBtn);
}

/* notes panel + sending */
function jumpTo(n) {
  const find = () => document.querySelector(`[data-note-id="${n.id}"]`);
  let t = find();
  if (!t) { state.view = 'changes'; paint(); t = find(); }
  if (t) { const d = t.closest('details'); if (d) d.open = true; t.scrollIntoView({ block: 'center' }); t.classList.add('flash'); setTimeout(() => t.classList.remove('flash'), 1200); }
  nstate.open = false; renderPanel();
}
const canSend = () => !!(window.albedo && typeof window.albedo.send === 'function');
async function sendOrCopy() {
  const unsent = nstate.notes.filter((n) => !n.sent); if (!unsent.length) return;
  const text = composeNotes(unsent);
  if (canSend()) {
    let p;
    try { p = Promise.resolve(window.albedo.send(text)); } catch (e) { nstate.status = 'Not sent: ' + (e && e.message || e); renderPanel(); return; }
    nstate.status = 'Sending\u2026'; renderPanel();
    try {
      const r = await p;
      if (r && r.sent) { unsent.forEach((n) => { n.sent = true; }); nstate.comment = ''; nstate.status = `Sent ${unsent.length} note${unsent.length > 1 ? 's' : ''}.`; saveNotes(); refreshNotes(); }
      else nstate.status = 'Not sent' + (r && r.reason ? ': ' + r.reason : '.');
    } catch (e) { nstate.status = 'Not sent: ' + (e && e.message || e); }
    renderPanel();
  } else {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (_) {
      const ta = el('textarea', { style: 'position:fixed;opacity:0' }); ta.value = text; document.body.append(ta); ta.select();
      try { ok = document.execCommand('copy'); } catch (_e) { ok = false; } ta.remove();
    }
    nstate.status = ok ? `Copied ${unsent.length} note${unsent.length > 1 ? 's' : ''} to the clipboard.` : 'Copy failed; select the text in "Preview message" and copy it.';
    renderPanel();
  }
}
function renderPanel() {
  const p = document.getElementById('notes-panel'); if (!p) return;
  p.hidden = !nstate.open; document.body.classList.toggle('notes-open', nstate.open);
  if (!nstate.open) return;
  const keepFocus = document.activeElement && document.activeElement.id === 'notes-comment';
  const unsent = nstate.notes.filter((n) => !n.sent), sent = nstate.notes.length - unsent.length;
  const preview = el('pre', { class: 'preview', id: 'notes-preview', text: unsent.length ? composeNotes(unsent) : '(no unsent notes)' });
  const comment = el('textarea', { id: 'notes-comment', rows: 3, placeholder: 'Overall comment (optional)', 'aria-label': 'Overall comment' });
  comment.value = nstate.comment;
  comment.addEventListener('input', () => { nstate.comment = comment.value; saveNotes(); preview.textContent = unsent.length ? composeNotes(unsent) : '(no unsent notes)'; });
  p.replaceChildren(
    el('div', { class: 'panel-head' }, el('h2', { text: 'Notes' }), el('button', { class: 'btn small', 'aria-label': 'Close notes', onclick: () => { nstate.open = false; renderPanel(); }, text: '\u2715' })),
    el('div', { class: 'panel-body' },
      nstate.notes.length ? el('ul', { class: 'note-list' }, sortedNotes(nstate.notes).map((n) => {
        const f = fileOf(n.path); const q = f ? quoteLines(f, n.side, n.start, n.end).split('\n').slice(0, 3).join('\n') : '';
        return el('li', {}, el('button', { class: 'note-item' + (n.sent ? ' sent' : ''), onclick: () => jumpTo(n) },
          el('span', { class: 'ni-where' }, noteLabel(n), n.sent ? el('span', { class: 'badge', text: 'sent' }) : null),
          q ? el('code', { class: 'ni-quote', text: q }) : null,
          el('span', { class: 'ni-text', text: n.text })));
      })) : el('p', { class: 'empty', text: 'No notes yet. Hover a line number in any diff and click +, shift-click or drag for a range, or select text and use \u201cNote selection\u201d.' }),
      sent ? el('button', { class: 'lnk', onclick: () => { nstate.notes = nstate.notes.filter((n) => !n.sent); saveNotes(); refreshNotes(); }, text: `Clear sent (${sent})` }) : null,
      comment,
      el('details', { class: 'previewbox' }, el('summary', { text: 'Preview message' }), preview)),
    el('div', { class: 'panel-foot' },
      el('div', { class: 'status', id: 'notes-status', role: 'status', text: nstate.status }),
      el('button', { class: 'btn primary', id: 'notes-send', disabled: !unsent.length, onclick: sendOrCopy, text: canSend() ? `Send notes (${unsent.length})` : `Copy notes (${unsent.length})` })));
  if (keepFocus) document.getElementById('notes-comment').focus();
}
document.addEventListener('mouseup', () => setTimeout(checkSelection, 0));
document.addEventListener('keyup', (e) => { if (e.shiftKey || e.key.startsWith('Arrow')) checkSelection(); });
document.addEventListener('mousedown', (e) => { if (selBtn && !selBtn.contains(e.target)) hideSelBtn(); });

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
      if (lang === 'diff' && rest) { flush(); container.append(renderExcerpt(parseRef(rest), null, tok.text)); continue; }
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
    el('button', { id: 'notes-btn', class: 'notesbtn', 'aria-label': 'Notes', onclick: () => { nstate.open = !nstate.open; renderPanel(); }, text: 'Notes (0)' }),
    el('div', { class: 'seg', role: 'group', 'aria-label': 'View' },
      el('button', { id: 'v-guide', onclick: () => setView('guide'), text: 'Guide' }),
      el('button', { id: 'v-changes', onclick: () => setView('changes'), text: 'Changes' })));
  const left = el('nav', { class: 'left', 'aria-label': 'Steps' });
  const centre = el('main', { class: 'centre' }, el('div', { class: 'centre-inner' }));
  const right = el('aside', { class: 'right' });
  shell.append(topbar, el('div', { class: 'panes' }, left, centre, right), el('aside', { id: 'notes-panel', class: 'notes-panel', hidden: true, 'aria-label': 'Notes' }));
  root.append(shell);
  state.ui = { shell, left, centre: centre.firstChild, centreScroll: centre, right };
  renderRight();
  paint();
  refreshNotes();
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
    card.firstChild.append(notesToggle(card));
    centre.append(card);
    try {
      if (!f.hunks.length) body.append(el('p', { class: 'loading', text: f.binary ? 'Binary file not shown.' : 'No textual changes (rename or mode change).' }));
      else { drawDiff(body, allHunksText(f), state.format); registerDiff(body, f); }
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
  if (e.key === 'Escape' && nstate.open) { nstate.open = false; renderPanel(); return; }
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
    loadNotes(diffText);
    // map each file to its commit (by position of its header in the text)
    const starts = [...diffText.matchAll(/^(?:From [0-9a-f]{7,40} .*|commit [0-9a-f]{40}.*)$/gm)].map((m) => m.index);
    const fstarts = [...diffText.matchAll(/^diff --git /gm)].map((m) => m.index);
    state.files.forEach((f, i) => { const p = fstarts[i] ?? 0; f.commit = Math.max(0, starts.filter((s) => s <= p).length - 1); });
  } catch (e) { state.files = null; state.diffError = e.message; loadNotes(''); }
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
