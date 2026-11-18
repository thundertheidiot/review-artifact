# review-artifact

An [albedo](https://albedo.dev) skill that turns **a diff plus a hand-written guide** into a
Parable-style code-review artifact: step list, one step at a time with real
diff excerpts (diff2html, word-level highlighting), mermaid diagrams, small charts,
a commits pane, and a full Changes view. Everything is vendored; nothing loads from a CDN.

    skill/            the skill source (SKILL.md, template.html, review.css, review.js, example/)
    scripts/          review_check.py - stdlib-only checker / bundler
    nix/madoromi.json palette (source of truth for skill/theme.css; regenerate with scripts/gen_theme.py)
    nix/vendor.nix    hash-pinned third-party libraries (filled into vendor/ by nix, not committed)
    flake.nix         package, apps.check, checks, devShell

## Build and install

    nix build                      # ./result is the complete skill directory
    ln -s $(nix build --print-out-paths) ~/.albedo/skills/review-artifact

The symlink points at a **store path**: after changing anything, `nix build` again and
re-link (`ln -sfn $(nix build --print-out-paths) ~/.albedo/skills/review-artifact`).
The installed directory name must stay `review-artifact` (it equals the `name:` in SKILL.md).

## Check a review

    nix run .#check -- review.md changes.diff [--bundle out.html]

Exit status is nonzero when a diff reference does not resolve (missing file, line range
or hunk not in the diff), the frontmatter is missing, or a chart spec is invalid.
`--bundle` writes a single self-contained `index.html` (works from `file://`).

    nix flake check               # runs the checker on the example, a bad-ref negative test and a bundle build

## Develop

    nix develop
    python3 scripts/review_check.py skill/example/review.md skill/example/changes.diff

To preview the page, serve a folder containing `index.html` (= `template.html`),
`review.css`, `review.js`, `vendor/` (from `result/vendor`), `review.md` and `changes.diff`.

## Pinned libraries (nix/vendor.nix)

diff2html 3.4.56 (ui-slim + css), highlight.js 11.12.0, d3 7.9.2, Observable Plot 0.6.19,
mermaid 12.3.0 (lazy), marked 18.2.1, DOMPurify 3.4.18. Files come from the npm
packages via jsDelivr and are verified by hash at build time.

See `skill/SKILL.md` for the workflow and the full review.md format.
