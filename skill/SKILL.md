---
name: review-artifact
description: Explain or review a code change as a guided, step-by-step albedo artifact (review UI with real diff excerpts, diagrams and charts).
---

# review-artifact

Turns **two inputs** into an artifact with a Guide / Changes toggle:

- `changes.diff` — any unified diff (`git diff`, `git show`, `git format-patch --stdout`, a `.patch` file).
- `review.md` — the guide you write (markdown with frontmatter).

The page renders them as a step-by-step guide (step list on the left, current step in the center) plus a Changes view with the full diff. You only write the content. The page is `template.html` (published as `index.html`) with `review.css`, `review.js`, `theme.css`, and `vendor/` libraries. `vendor/` is filled in by the nix build, not the source tree; if publishing shows "Missing library", the skill was not built. Publishing uploads the whole skill directory, so you never copy these by hand.

Do not load CDN libraries while this skill is active.

This skill's directory (the one holding this file) is `SKILL_DIR` below; resolve it from
this file's location. `SKILL_DIR/bin/review-check` is the checker.

## Workflow

1. **Get the diff** of whatever is being explained, into `changes.diff` in a scratch dir:
   - your own uncommitted work: `git diff HEAD` (add `git add -N .` first so new files show up)
   - last commit: `git diff HEAD~1` or `git show HEAD` / `git format-patch -1 HEAD --stdout` (`show` and `format-patch` keep author and message for the commits pane; plain `git diff` shows only the summary)
   - a commit: `git show <sha>` or `git format-patch -1 <sha> --stdout`
   - a branch: `git diff main...branch` (or `git format-patch main..branch --stdout` for per-commit headers)
   - a downloaded `.patch`/`.diff`: copy it as is.
2. **Read the diff** (and the surrounding code where needed), then write `review.md`:
   - **Overview first**: what and why, in a few sentences; set the reader's mental model.
   - Order steps **for understanding, not file order**: the core idea first, then call sites, then tests.
   - **One claim per step**, pointing at exact lines with diff references; prose says what to notice, the diff shows it.
   - Diagrams (mermaid) and charts only where they genuinely help. Callouts for caveats.
   - Close with a **"Risks / what to check"** step.
   - Tone: for "what I changed" use first person and explain your decisions and what you were unsure about; for "what this commit does" write neutrally and describe, do not defend.
   - Use line numbers from the diff itself (see locators below).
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

## Page behavior

The user can attach line notes to the diff, as questions or feedback on the code. Notes survive edits to `review.md`; a new `changes.diff` starts with none. `#s3` in the URL opens step 3, `#changes` opens the Changes view.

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

A fenced block whose info string is `diff <path> [locator]` with an **empty body**:

    ```diff src/ratelimit.py 27-38
    ```

| locator | meaning |
|---|---|
| *(none)* | the whole file's diff, all hunks |
| `304-314` | new-side (head) line numbers 304 to 314; a single `304` also works; `new:304-314` is the explicit form |
| `-247-253` or `old:247-253` | old-side (base) line numbers |
| `hunk 2` | the 2nd `@@` hunk of that file (1-based) |

- The body may hold **guide notes** shown *inside* the excerpt (see below), otherwise leave it empty.
- `<path>` is the path in the diff (the new path for renames); a unique suffix such as `ratelimit.py` also matches.
- A range selects the diff lines in it: added/context lines by their new number, removed lines that sit right before a new line in the range. Pick ranges that cover the change you are discussing plus a little context. Take line numbers from the `@@ -a,b +c,d @@` headers and counting, or just from the file at head.
- A `diff` fence **without** a path and **with** a body is ordinary highlighted code.

#### Guide notes inside an excerpt

Instead of writing "X is on lines 284-290" above a diff, put the pointer in the block body, and it renders as a note row right above those lines:

    ```diff lisp/meow-ai.el 284-310
    Optional caption: text before the first marker shows above the diff.
    @ 284-290
    `meow/albedo` runs `albedo new <directory>` in a ghostel buffer.
    @ old:238-247
    The whole `agent-shell` package block goes.
    ```

- `@ <locator>` starts a note; the locator uses the same grammar as the fence (`12`, `12-18`, `old:30-31` / `-30-31`). Lines up to the next `@` line are the note, as short markdown (inline code, emphasis, links).
- The note sits above the **first** line its locator selects, so a note on a changed new line lands above the removed lines it replaces. The lines it covers get a gutter stripe; hovering the note highlights them.
- A note's lines must lie inside the excerpt's own range (checker ERROR otherwise). Write `\@` for a literal `@` at line start.
- Division of labour: the **step prose makes the claim**; notes point at where it shows. One idea per note, 1-3 lines. The checker warns when a note runs long, when it covers only context, and when a step with notes still says "lines N-M" in its prose.
- If one path appears in several commits (multi-commit format-patch), the first commit where the locator resolves wins.

### Other blocks

- ` ```mermaid ` — a Mermaid diagram (flowchart, sequence, class, state, ...).
- ` ```chart ` — JSON with required `type` (`bar` | `line` | `dot`), `data` (non-empty array of objects), and `x` / `y` (field names present in every row). Optional: `title`, `color` (a field name for one colour per series with a legend, or a CSS colour), `xLabel`, `yLabel`, `height`. `example/review.md` has a full spec. Keep data inline and small.
- ` ```ts `, ` ```python `, ... — ordinary code, highlighted (common highlight.js languages).
- GitHub callouts: `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]` on the first quote line, body on the following `> ` lines.

## Example

`example/review.md` + `example/changes.diff` is a complete, checker-clean sample using every block type. Copy its structure.
