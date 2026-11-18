---
name: review-artifact
description: Explain or review a code change as a guided, step-by-step albedo artifact (Parable-style review UI with real diff excerpts, diagrams and charts). Use when the user asks to explain what you changed, or to explain/review a commit, branch, patch or PR, e.g. "walk me through this change", "explain this commit", "review this branch". Vendored libraries only, no CDN.
---

# review-artifact

Turns **two inputs** into an artifact with a Guide / Changes toggle:

- `changes.diff` — any unified diff (`git diff`, `git show`, `git format-patch --stdout`, a `.patch` file).
- `review.md` — the guide you write (Markdown with frontmatter; **never JSON**).

The page (`template.html` + `review.css` + `review.js` + `vendor/`) renders them:
numbered step list on the left, one step at a time in the centre (Back/Next,
`k`/`←` and `j`/`→`), summary + commits parsed from the diff headers on the right,
and a full diff2html view of the whole change under **Changes**. Colours come from `theme.css` (madoromi palette, light = aki-hiru, dark = haru-yoru, via prefers-color-scheme). Do not load CDN
libraries while this skill is active.

This skill's directory (the one holding this file) is `SKILL_DIR` below; resolve it from
this file's location. `SKILL_DIR/bin/review-check` is the checker.

## Workflow

1. **Get the diff** of whatever is being explained, into `changes.diff` in a scratch dir:
   - your own uncommitted work: `git diff HEAD` (add `git add -N .` first so new files show up)
   - last commit: `git diff HEAD~1` or `git show HEAD` / `git format-patch -1 HEAD --stdout` (the last two keep author/message for the commits pane)
   - a commit: `git show <sha>` or `git format-patch -1 <sha> --stdout`
   - a branch: `git diff main...branch` (or `git format-patch main..branch --stdout` for per-commit headers)
   - a downloaded `.patch`/`.diff`: copy it as is.
2. **Read the diff** (and the surrounding code where needed), then write `review.md`:
   - **Overview first**: what and why, in a few sentences; set the reader's mental model.
   - Order steps **for understanding, not file order**: the core idea first, then call sites, then tests.
   - **One claim per step**, pointing at exact lines with diff references; prose says what to notice, the diff shows it.
   - Diagrams (mermaid) and charts only where they genuinely help. Callouts for caveats.
   - Close with a **"Risks / what to check"** step. Optionally end with a step that shows every changed file so nothing is skipped.
   - Tone: for "what I changed" use first person and explain your decisions and what you were unsure about; for "what this commit does" write neutrally and describe, do not defend.
   - Use line numbers from the diff itself (see locators below). Run the checker to catch wrong ones.
3. **Check**: `SKILL_DIR/bin/review-check review.md changes.diff`. Fix every ERROR (bad file/line/hunk refs, bad chart JSON, missing frontmatter) and read the WARNs (changed files never referenced, ...). Exit status is nonzero on errors.
4. **Publish** (reads every page file in the skill dir, plus your two inputs):

       from pathlib import Path
       skill = Path("<SKILL_DIR>")          # the directory containing this SKILL.md
       work  = Path("<scratch dir with review.md and changes.diff>")
       tree = {}
       for p in sorted(skill.rglob("*")):
           rel = p.relative_to(skill).as_posix()
           if p.is_dir() or rel == "SKILL.md" or rel.startswith(("example/", "bin/")):
               continue
           tree["index.html" if rel == "template.html" else rel] = p.read_bytes()
       tree["review.md"]   = (work / "review.md").read_text()
       tree["changes.diff"] = (work / "changes.diff").read_text()
       art = await artifacts.create("Review: <title>", files=tree)

   Updating after edits changes **only the two inputs**:
   `await artifacts.update(art.id, files={"review.md": ..., "changes.diff": ...})`.
   Give the user the artifact id/link and one sentence on what the guide covers.

For a standalone file (works from `file://`, e.g. to mail around):
`SKILL_DIR/bin/review-check review.md changes.diff --bundle review.html`.

## review.md format

    ---
    title: Short title of the change
    summary: |
      Markdown shown in the right pane. What and why, 2-5 lines.
    source: optional link or label (a URL becomes a link)
    ---
    ## Step heading
    Markdown prose...

- Frontmatter: `title` (required), `summary`, `source`. `|` and `>` block scalars and quoted values work; nothing fancier (no nested YAML, no lists).
- Every `## Heading` starts a step; the heading text is its entry in the left list. Text before the first `##` becomes an implicit "Overview" step. Only `##` splits steps; use `###` inside a step.
- Markdown is GFM (tables, task lists, strikethrough, fenced code). Output is sanitized: raw HTML/scripts are stripped.

### Diff excerpts

A fenced block whose info string is `diff <path> [locator]` and whose **body is empty**:

    ```diff src/ratelimit.py 27-38
    ```

| locator | meaning |
|---|---|
| *(none)* | the whole file's diff, all hunks |
| `304-314` | new-side (head) line numbers 304 to 314; a single `304` also works; `new:304-314` is the explicit form |
| `-247-253` or `old:247-253` | old-side (base) line numbers |
| `hunk 2` | the 2nd `@@` hunk of that file (1-based) |

- `<path>` is the path in the diff (the new path for renames); a unique suffix such as `ratelimit.py` also matches.
- A range selects the diff lines in it: added/context lines by their new number, removed lines that sit right before a new line in the range. Pick ranges that cover the change you are discussing plus a little context. Take line numbers from the `@@ -a,b +c,d @@` headers and counting, or just from the file at head.
- Rendered line-by-line with word-level highlighting, with base and head paths and line ranges above it.
- A `diff` fence **without** a path and **with** a body is ordinary highlighted code.
- If one path appears in several commits (multi-commit format-patch), the first commit where the locator resolves wins.

### Other blocks

- ` ```mermaid ` — a Mermaid diagram (flowchart, sequence, class, state, ...). Mermaid is loaded lazily only if used.
- ` ```chart ` — JSON rendered with Observable Plot:

      {"type": "bar",            // bar | line | dot   (required)
       "data": [{"area": "api", "lines": 12}, ...],   // non-empty array of objects (required)
       "x": "area", "y": "lines",                      // field names present in every row (required)
       "title": "Lines changed per area",              // optional
       "color": "team",    // optional: a field name = one colour per series (with legend);
                           //           otherwise a CSS colour like "#d33"; default = accent
       "xLabel": "...", "yLabel": "...", "height": 280}  // optional

  Bars: `x` categorical (or numeric), `y` numeric. `line` adds point markers. Keep data inline and small.
- ` ```ts `, ` ```python `, ... — ordinary code, highlighted (common highlight.js languages).
- GitHub callouts: `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]` on the first quote line, body on the following `> ` lines.

### Commits pane

If `changes.diff` has git headers (`git show`, `git log -p`, `git format-patch`), the right pane lists each commit (sha, author, date, subject, message). Plain `git diff` output shows just the summary.

## Page behaviour (for debugging)

Loads `./review.md` and `./changes.diff` with `fetch`, or inline `<script type="text/markdown" id="review">` / `<script type="text/x-diff" id="diff">` (what `--bundle` writes). Bad refs, bad charts and parse failures are shown as red error boxes in the page rather than a blank screen. `#s3` in the URL opens step 3; `#changes` opens the Changes view.

## Example

`example/review.md` + `example/changes.diff` is a complete, checker-clean sample using every block type. Copy its structure.
