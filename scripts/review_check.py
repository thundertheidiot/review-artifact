#!/usr/bin/env python3
"""review-check: validate a review.md against a unified diff, and optionally
bundle everything into one self-contained index.html (works from file://).

    review-check review.md changes.diff [--bundle out.html] [--skill-dir DIR]

Exit status: 0 = ok (warnings allowed), 1 = errors found, 2 = usage / IO error.
Python standard library only. The parsing here mirrors review.js on purpose:
what passes here renders the same on the page.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

CHART_TYPES = ("bar", "line", "dot")
CALLOUTS = ("NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION")
FM_KEYS = ("title", "summary", "source")
HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$")
RANGE_RE = re.compile(r"^(?:(old|new):)?(-)?(\d+)(?:-(\d+))?$")


# ---------------------------------------------------------------- frontmatter
def parse_frontmatter(src: str):
    """Tiny YAML subset: `key: value`, quoted values, `|` and `>` block scalars."""
    src = src.lstrip("\ufeff")
    m = re.match(r"^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)", src)
    if not m:
        return None, src
    lines = m.group(1).split("\n")
    meta: dict[str, str] = {}
    i = 0
    while i < len(lines):
        km = re.match(r"^([A-Za-z_][\w-]*):[ \t]*(.*?)\s*$", lines[i])
        i += 1
        if not km:
            continue
        key, val = km.group(1), km.group(2)
        if re.match(r"^[|>][+-]?$", val):
            block = []
            while i < len(lines) and (lines[i].strip() == "" or re.match(r"^[ \t]+", lines[i])):
                block.append(lines[i])
                i += 1
            ind = min([len(b) - len(b.lstrip()) for b in block if b.strip()] or [0])
            block = [b[ind:] for b in block]
            while block and block[-1].strip() == "":
                block.pop()
            if val[0] == ">":
                out, para = [], []
                for b in block + [""]:
                    if b.strip() == "":
                        if para:
                            out.append(" ".join(para))
                            para = []
                    else:
                        para.append(b.strip())
                val = "\n\n".join(out)
            else:
                val = "\n".join(block)
        else:
            q = re.match(r'^(["\'])(.*)\1$', val)
            if q:
                val = q.group(2)
        meta[key] = val
    return meta, src[m.end():]


# ------------------------------------------------------------------- markdown
def split_steps(body: str):
    """-> steps: [{title, blocks:[{kind, info, body, line}]}] (line is 1-based in body)."""
    steps: list[dict] = []
    cur = None
    fence = None  # (char, length, info, start_line, lines)
    for no, line in enumerate(body.split("\n"), 1):
        if fence:
            ch, ln, info, start, buf = fence
            if re.match(r"^ {0,3}" + re.escape(ch) + "{" + str(ln) + r",}[ \t]*$", line):
                cur["blocks"].append({"kind": "fence", "info": info, "body": "\n".join(buf), "line": start})
                fence = None
            else:
                buf.append(line)
            continue
        fm = re.match(r"^ {0,3}(`{3,}|~{3,})[ \t]*(.*?)[ \t]*$", line)
        if fm and not (fm.group(1)[0] == "`" and "`" in fm.group(2)):
            if cur is None:
                cur = {"title": "Overview", "implicit": True, "blocks": [], "line": no}
                steps.append(cur)
            fence = (fm.group(1)[0], len(fm.group(1)), fm.group(2), no, [])
            continue
        hm = re.match(r"^ {0,3}##(?!#)[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$", line)
        if hm:
            title = re.sub(r"[`*_]", "", hm.group(1))
            cur = {"title": title, "blocks": [], "line": no}
            steps.append(cur)
            continue
        if cur is None:
            if line.strip() == "":
                continue
            cur = {"title": "Overview", "implicit": True, "blocks": [], "line": no}
            steps.append(cur)
        cur["blocks"].append({"kind": "text", "text": line, "line": no})
    if fence:  # unterminated fence runs to end of input (as in markdown)
        ch, ln, info, start, buf = fence
        cur["blocks"].append({"kind": "fence", "info": info, "body": "\n".join(buf), "line": start})
    return steps


def parse_range(tok: str):
    m = RANGE_RE.match(tok)
    if not m:
        return None
    side = "old" if (m.group(1) == "old" or m.group(2)) else "new"
    a = int(m.group(3))
    b = int(m.group(4)) if m.group(4) else a
    return {"kind": "range", "side": side, "a": a, "b": b}


ANNO_RE = re.compile(r"^@(?:\s+(.*?))?\s*$")
ANNO_MAX_LINES = 6
PROSE_LINES_RE = re.compile(r"\blines?\s+\d+\s*(?:-|–|to)\s*\d+", re.I)


def parse_annotations(body: str):
    """Body of a diff reference -> (caption, [note], [error]). Mirrors parseAnnotations in review.js:
    `@ <locator>` starts a guide note, text before the first marker is a caption, `\\@` escapes."""
    caption, notes, errors = [], [], []
    cur = None
    for i, line in enumerate(body.replace("\r\n", "\n").replace("\r", "\n").split("\n"), 1):
        m = ANNO_RE.match(line)
        if m:
            tok = (m.group(1) or "").strip()
            loc = parse_range(tok) if tok and not re.search(r"\s", tok) else None
            cur = {"tok": tok, "loc": loc, "lines": [], "line": i}
            notes.append(cur)
            if not loc:
                errors.append(f"line {i} of the block: '@ {tok}' is not a line locator (use '@ 12-18', '@ 12' or '@ old:30-31')")
            continue
        txt = "@" + line[2:] if line.startswith("\\@") else line
        (cur["lines"] if cur else caption).append(txt)

    def trim(ls):
        return re.sub(r"^\s*\n", "", "\n".join(ls)).rstrip()

    out = []
    for n in notes:
        if not n["loc"]:
            continue
        n["text"] = trim(n["lines"])
        if not n["text"]:
            errors.append(f"'@ {n['tok']}' has no text under it")
            continue
        out.append(n)
    return trim(caption), out, errors


def parse_ref(rest: str):
    parts = rest.split()
    loc = None
    if len(parts) >= 3 and parts[-2] == "hunk" and parts[-1].isdigit():
        loc = {"kind": "hunk", "n": int(parts[-1])}
        parts = parts[:-2]
    elif len(parts) >= 2:
        r = parse_range(parts[-1])
        if r:
            loc = r
            parts = parts[:-1]
    return " ".join(parts), loc


# ----------------------------------------------------------------------- diff
def parse_diff(text: str):
    lines = text.replace("\r\n", "\n").split("\n")
    files: list[dict] = []
    f = None
    i = 0
    n = len(lines)
    while i < n:
        ln = lines[i]
        m = re.match(r"^diff --git a/(.*) b/(.*)$", ln)
        if m:
            f = {"a": m.group(1), "b": m.group(2), "head": [ln], "hunks": [], "binary": False}
            files.append(f)
            i += 1
            continue
        if ln.startswith("--- ") and i + 1 < n and lines[i + 1].startswith("+++ "):
            if f is None or f["hunks"] or any(h.startswith("--- ") for h in f["head"]):
                f = {"a": None, "b": None, "head": [], "hunks": [], "binary": False}
                files.append(f)
            a = re.sub(r"\t.*$", "", ln[4:])
            b = re.sub(r"\t.*$", "", lines[i + 1][4:])
            f["head"] += [ln, lines[i + 1]]
            if a != "/dev/null":
                f["a"] = re.sub(r"^a/", "", a)
            if b != "/dev/null":
                f["b"] = re.sub(r"^b/", "", b)
            f["new"] = a == "/dev/null"
            f["deleted"] = b == "/dev/null"
            if f["a"] is None:
                f["a"] = f["b"]
            if f["b"] is None:
                f["b"] = f["a"]
            i += 2
            continue
        hm = HUNK_RE.match(ln)
        if hm and f is not None:
            oc = int(hm.group(2)) if hm.group(2) is not None else 1
            nc = int(hm.group(4)) if hm.group(4) is not None else 1
            h = {"os": int(hm.group(1)), "oc": oc, "ns": int(hm.group(3)), "nc": nc,
                 "ctx": hm.group(5), "lines": []}
            i += 1
            while i < n and (oc > 0 or nc > 0):
                l = lines[i]
                if l.startswith("diff --git ") or HUNK_RE.match(l):
                    break
                t = l[:1] if l else " "
                if t == " ":
                    oc -= 1; nc -= 1
                elif t == "-":
                    oc -= 1
                elif t == "+":
                    nc -= 1
                else:
                    break
                h["lines"].append((t, l[1:]))
                i += 1
            while i < n and lines[i].startswith("\\"):
                h["lines"].append(("\\", lines[i][1:]))
                i += 1
            f["hunks"].append(h)
            continue
        if f is not None and not f["hunks"]:
            if ln.startswith("new file mode"):
                f["new"] = True
            elif ln.startswith("deleted file mode"):
                f["deleted"] = True
            elif ln.startswith("rename from "):
                f["a"] = ln[12:]
            elif ln.startswith("rename to "):
                f["b"] = ln[10:]
            elif ln.startswith("Binary files") or ln.startswith("GIT binary patch"):
                f["binary"] = True
            if ln and not ln.startswith("--- "):
                f["head"].append(ln)
        i += 1
    for f in files:
        f["path"] = f["a"] if f.get("deleted") else f["b"]
        f["add"] = sum(1 for h in f["hunks"] for t, _ in h["lines"] if t == "+")
        f["del"] = sum(1 for h in f["hunks"] for t, _ in h["lines"] if t == "-")
    return files


def find_files(files, path: str):
    path = path.strip().removeprefix("./")
    exact = [f for f in files if path in (f["b"], f["a"])]
    if exact:
        return exact
    return [f for f in files if f["b"].endswith("/" + path) or f["a"].endswith("/" + path)]


def select_lines(f, loc):
    """Lines of file `f` chosen by locator -> list of (hunk_index, [(t, text, o, n)])."""
    out = []
    for hi, h in enumerate(f["hunks"], 1):
        if loc and loc["kind"] == "hunk" and loc["n"] != hi:
            continue
        o, n = h["os"], h["ns"]
        sel = []
        prev_in = False
        for t, s in h["lines"]:
            if t == "\\":
                if prev_in:
                    sel.append((t, s, None, None))
                continue
            if t == " ":
                lo, ln_, inc = o, n, True
                o += 1; n += 1
                key = None
            elif t == "-":
                lo, ln_ = o, None
                key = ("old", o, n)
                o += 1
            else:
                lo, ln_ = None, n
                key = ("new", n, o)
                n += 1
            if loc and loc["kind"] == "range":
                a, b, side = loc["a"], loc["b"], loc["side"]
                if t == " ":
                    v = lo if side == "old" else ln_
                elif side == "old":
                    v = lo if t == "-" else o  # '+': next old line number
                else:
                    v = ln_ if t == "+" else n  # '-': next new line number
                inc = a <= v <= b
            else:
                inc = True
            if inc:
                sel.append((t, s, lo, ln_))
            prev_in = inc
        if any(x[0] != "\\" for x in sel):
            out.append((hi, sel))
    return out


# -------------------------------------------------------------------- checks
class Report:
    def __init__(self):
        self.errors, self.warnings = [], []

    def err(self, msg):
        self.errors.append(msg)

    def warn(self, msg):
        self.warnings.append(msg)


def check_chart(spec_text: str, where: str, rep: Report):
    try:
        spec = json.loads(spec_text)
    except json.JSONDecodeError as e:
        rep.err(f"{where}: chart JSON invalid: {e}")
        return
    if not isinstance(spec, dict):
        rep.err(f"{where}: chart spec must be a JSON object")
        return
    t = spec.get("type")
    if t not in CHART_TYPES:
        rep.err(f"{where}: chart type must be one of {'|'.join(CHART_TYPES)} (got {t!r})")
    data = spec.get("data")
    if not isinstance(data, list) or not data or not all(isinstance(r, dict) for r in data):
        rep.err(f"{where}: chart 'data' must be a non-empty array of objects")
        data = []
    for k in ("x", "y"):
        v = spec.get(k)
        if not isinstance(v, str) or not v:
            rep.err(f"{where}: chart '{k}' must name a field of data")
        elif data and not all(v in r for r in data):
            rep.err(f"{where}: chart '{k}' = {v!r} is missing from some data rows")
    for k in ("title", "color", "xLabel", "yLabel"):
        if k in spec and not isinstance(spec[k], str):
            rep.err(f"{where}: chart '{k}' must be a string")
    known = {"type", "data", "x", "y", "title", "color", "xLabel", "yLabel", "height"}
    extra = sorted(set(spec) - known)
    if extra:
        rep.warn(f"{where}: unknown chart keys ignored: {', '.join(extra)}")


def check(review_text: str, diff_text: str, rep: Report):
    meta, body = parse_frontmatter(review_text)
    info = {"mermaid": False, "chart": False, "steps": 0, "refs": 0, "files": 0}
    if meta is None:
        rep.err("review.md: missing frontmatter (--- ... --- block with title/summary at the top)")
        meta = {}
    else:
        if not meta.get("title", "").strip():
            rep.err("frontmatter: 'title' is required")
        if not meta.get("summary", "").strip():
            rep.warn("frontmatter: 'summary' is empty; the right-hand pane will have nothing to show")
        for k in meta:
            if k not in FM_KEYS:
                rep.warn(f"frontmatter: unknown key {k!r} ignored")
    steps = split_steps(body)
    info["steps"] = len(steps)
    if not steps:
        rep.err("review.md: no steps; each '## Heading' starts one step")
    files = parse_diff(diff_text) if diff_text.strip() else []
    info["files"] = len(files)
    if not files:
        rep.warn("changes.diff: no files found (is it a unified diff?)")
    referenced: set[int] = set()
    for si, st in enumerate(steps, 1):
        label = f"step {si} '{st['title']}'"
        step_notes = False
        if not any((b["kind"] == "fence") or b["text"].strip() for b in st["blocks"]):
            rep.warn(f"{label}: step has no content")
        for b in st["blocks"]:
            if b["kind"] == "text":
                cm = re.match(r"^\s*>\s*\[!([A-Za-z]+)\]\s*$", b["text"])
                if cm and cm.group(1).upper() not in CALLOUTS:
                    rep.warn(f"{label} (line {b['line']}): unknown callout [!{cm.group(1)}] renders as a plain quote")
                continue
            parts = b["info"].split(None, 1)
            lang = parts[0].lower() if parts else ""
            rest = parts[1] if len(parts) > 1 else ""
            where = f"{label} (line {b['line']})"
            if lang == "mermaid":
                info["mermaid"] = True
                if not b["body"].strip():
                    rep.err(f"{where}: empty mermaid block")
            elif lang == "chart":
                info["chart"] = True
                check_chart(b["body"], where, rep)
            elif lang == "diff" and rest.strip():
                info["refs"] += 1
                path, loc = parse_ref(rest)
                caption, notes, aerrs = parse_annotations(b["body"]) if b["body"].strip() else ("", [], [])
                for m in aerrs:
                    rep.err(f"{where}: {m}")
                if notes:
                    step_notes = True
                if not path:
                    rep.err(f"{where}: diff reference has no file path")
                    continue
                cands = find_files(files, path)
                if not cands:
                    have = ", ".join(f["path"] for f in files) or "(none)"
                    rep.err(f"{where}: file {path!r} is not in changes.diff. Files in diff: {have}")
                    continue
                paths = {f["path"] for f in cands}
                if len(paths) > 1:
                    rep.err(f"{where}: {path!r} is ambiguous, matches {', '.join(sorted(paths))}; use a longer path")
                    continue
                hit = None
                for f in cands:
                    if loc is None:
                        hit = (f, None)
                        break
                    if loc["kind"] == "hunk" and not 1 <= loc["n"] <= len(f["hunks"]):
                        continue
                    sel = select_lines(f, loc)
                    if sel:
                        hit = (f, sel)
                        break
                if not hit:
                    f = cands[0]
                    if loc and loc["kind"] == "hunk":
                        rep.err(f"{where}: {f['path']} has {len(f['hunks'])} hunk(s); 'hunk {loc['n']}' does not exist")
                    else:
                        spans = []
                        for h in f["hunks"]:
                            spans.append(f"old {h['os']}-{h['os'] + max(h['oc'], 1) - 1} / new {h['ns']}-{h['ns'] + max(h['nc'], 1) - 1}")
                        rep.err(f"{where}: {path} {loc['side']}-side lines {loc['a']}-{loc['b']} are not in any hunk. "
                                f"Hunks: {'; '.join(spans) or '(none)'}")
                    continue
                f, sel = hit
                referenced.add(id(f))
                if loc and loc["kind"] == "range":
                    if not any(t in "+-" for _, ls in sel for t, *_ in ls):
                        rep.warn(f"{where}: range {loc['a']}-{loc['b']} covers only unchanged context lines")
                if not f["hunks"] and not f["binary"]:
                    rep.warn(f"{where}: {f['path']} has no hunks (pure rename/mode change?)")
                shown = {(t, o, n) for _, ls in (sel if sel is not None else select_lines(f, None))
                         for t, _s, o, n in ls if t != "\\"}
                for n in notes:
                    nw = f"{where}, note '@ {n['tok']}'"
                    nsel = [(t, o, nn) for _, ls in select_lines(f, n["loc"]) for t, _s, o, nn in ls if t != "\\"]
                    if not nsel:
                        rep.err(f"{nw}: selects no lines of {f['path']}")
                        continue
                    if any(x not in shown for x in nsel):
                        rep.err(f"{nw}: covers lines outside this excerpt; widen the excerpt's range or narrow the note")
                        continue
                    if not any(t in "+-" for t, _o, _n in nsel):
                        rep.warn(f"{nw}: covers only unchanged context lines")
                    body_lines = [l for l in n["text"].split("\n") if l.strip()]
                    if len(body_lines) > ANNO_MAX_LINES:
                        rep.warn(f"{nw}: {len(body_lines)} lines long; keep notes to a few lines and put the explanation in the step text")
            elif lang == "diff" and b["body"].strip() == "":
                rep.warn(f"{where}: empty diff block (give it a file path, or put a diff in the body)")
        if step_notes:
            for b in st["blocks"]:
                if b["kind"] == "text" and PROSE_LINES_RE.search(b["text"]):
                    rep.warn(f"{label} (line {b['line']}): prose points at '{PROSE_LINES_RE.search(b['text']).group(0)}'; "
                             "this step has diff notes, so put that pointer in an '@ <lines>' note instead")
    seen = set()
    for f in files:
        if id(f) not in referenced and f["path"] not in seen:
            # a path counts as referenced if any entry for it was referenced
            if not any(id(g) in referenced for g in files if g["path"] == f["path"]):
                rep.warn(f"changed file never referenced in the guide: {f['path']} (+{f['add']} -{f['del']})")
        seen.add(f["path"])
    return meta, steps, info


# -------------------------------------------------------------------- bundle
def js_safe(s: str) -> str:
    return s.replace("</script", "<\\/script").replace("<!--", "<\\!--")


def data_safe(s: str) -> str:
    return s.replace("</script", "<\\/script").replace("<!--", "<\\!--")


def find_skill_dir(arg):
    if arg:
        return Path(arg)
    here = Path(__file__).resolve().parent
    for cand in (here.parent, here.parent / "skill"):
        if (cand / "template.html").exists():
            return cand
    return here.parent


def bundle(skill: Path, review: str, diff: str, info: dict, out: Path):
    tpl = (skill / "template.html").read_text()
    vendor = skill / "vendor"

    def read_asset(rel: str) -> str:
        p = skill / rel
        if not p.exists():
            raise FileNotFoundError(f"{p} not found (build the skill with `nix build`; vendor/ is filled by nix)")
        return p.read_text()

    def link(m):
        return "<style>\n" + read_asset(m.group(1)) + "\n</style>"

    def script(m):
        return "<script>\n" + js_safe(read_asset(m.group(1))) + "\n</script>"

    tpl = re.sub(r'<link[^>]*rel="stylesheet"[^>]*href="\./([^"]+)"[^>]*/?>', link, tpl)
    tpl = re.sub(r'<script[^>]*src="\./([^"]+)"[^>]*></script>', script, tpl)
    inline = []
    lazy = []
    if info["mermaid"]:
        lazy.append("mermaid")
    if info["chart"]:
        lazy += ["d3", "plot"]
    for name in lazy:
        inline.append(f'<script type="text/plain" id="vendor-{name}">{js_safe(read_asset(f"vendor/{name}.js"))}</script>')
    inline.append(f'<script type="text/markdown" id="review">{data_safe(review)}</script>')
    inline.append(f'<script type="text/x-diff" id="diff">{data_safe(diff)}</script>')
    marker = "<!--REVIEW-DATA-->"
    if marker not in tpl:
        raise ValueError("template.html lacks the <!--REVIEW-DATA--> marker")
    # function replacement: the data must not be treated as a regex template
    html = tpl.replace(marker, "\n".join(inline))
    out.write_text(html)
    return len(html)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="review-check", description=__doc__.split("\n\n")[0])
    ap.add_argument("review", help="review.md")
    ap.add_argument("diff", help="changes.diff (any unified diff)")
    ap.add_argument("--bundle", metavar="OUT.html", help="also write a single-file page with everything inlined")
    ap.add_argument("--skill-dir", help="skill directory (default: found relative to this script)")
    a = ap.parse_args(argv)
    try:
        review = Path(a.review).read_text(encoding="utf-8")
        diff = Path(a.diff).read_text(encoding="utf-8", errors="replace")
    except OSError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2
    rep = Report()
    meta, steps, info = check(review, diff, rep)
    for w in rep.warnings:
        print(f"WARN  {w}")
    for e in rep.errors:
        print(f"ERROR {e}")
    print(f"{info['steps']} step(s), {info['refs']} diff reference(s), {info['files']} changed file(s); "
          f"{len(rep.errors)} error(s), {len(rep.warnings)} warning(s)")
    if rep.errors:
        return 1
    if a.bundle:
        try:
            size = bundle(find_skill_dir(a.skill_dir), review, diff, info, Path(a.bundle))
        except (OSError, ValueError) as e:
            print(f"error: bundle failed: {e}", file=sys.stderr)
            return 2
        print(f"bundle: {a.bundle} ({size // 1024} KiB)")
    print("ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
