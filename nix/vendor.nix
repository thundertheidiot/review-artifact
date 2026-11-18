# Hash-locked vendored browser libraries (npm tarball files served by jsdelivr).
# To bump one: change the version in the path, set hash = "", build, paste the
# hash nix reports (or: nix store prefetch-file --json <url>).
{ pkgs }:
let
  cdn = "https://cdn.jsdelivr.net/npm";
  versions = ''
    diff2html       3.4.56   (ui-slim bundle + css; highlight.js supplied separately)
    highlight.js    11.12.0  (@highlightjs/cdn-assets, common languages)
    d3              7.9.2
    observable-plot 0.6.19
    mermaid         12.3.0   (lazy-loaded)
    marked          18.2.1
    dompurify       3.4.18
  '';
in
pkgs.linkFarm "review-artifact-vendor" ([
    {
      name = "diff2html-ui.js";
      path = pkgs.fetchurl {
        url = "${cdn}/diff2html@3.4.56/bundles/js/diff2html-ui-slim.min.js";
        hash = "sha256-e/jwsoiYa86fio9dRgjq3QKnFf+VE1ovoo0aEPytIxA=";
      };
    }
    {
      name = "diff2html.css";
      path = pkgs.fetchurl {
        url = "${cdn}/diff2html@3.4.56/bundles/css/diff2html.min.css";
        hash = "sha256-0+zA6bKx5chGbBneKb7QUv0IY0ddJYKezIWERu/e03I=";
      };
    }
    {
      name = "highlight.js";
      path = pkgs.fetchurl {
        url = "${cdn}/@highlightjs/cdn-assets@11.12.0/highlight.min.js";
        hash = "sha256-ircesJxR9QHl4lFX2c/xAORswpvL/HRNC3RtRR/Kf1M=";
      };
    }
    {
      name = "d3.js";
      path = pkgs.fetchurl {
        url = "${cdn}/d3@7.9.2/dist/d3.min.js";
        hash = "sha256-kSERCY6plQOm9JZzYdK73J2/WM+cZ4yOJ+WwLRoH8ME=";
      };
    }
    {
      name = "plot.js";
      path = pkgs.fetchurl {
        url = "${cdn}/@observablehq/plot@0.6.19/dist/plot.umd.min.js";
        hash = "sha256-DB8aDw6hPMj8FDvwFN0UypCruS0G+eIqKLt25CAA0TE=";
      };
    }
    {
      name = "mermaid.js";
      path = pkgs.fetchurl {
        url = "${cdn}/mermaid@12.3.0/dist/mermaid.min.js";
        hash = "sha256-M234A9h6OLcKAec25mbI92AdLOQvXkfI+v5dchB0uaM=";
      };
    }
    {
      name = "marked.js";
      path = pkgs.fetchurl {
        url = "${cdn}/marked@18.2.1/lib/marked.umd.js";
        hash = "sha256-u5XUwV8SifeEhuqs6/O7GGiEde1YoEDvdi7UkzcJBUI=";
      };
    }
    {
      name = "purify.js";
      path = pkgs.fetchurl {
        url = "${cdn}/dompurify@3.4.18/dist/purify.min.js";
        hash = "sha256-gFPuKmoJ+dUPf81vt/BwcvUsfz+pqhIUfKtP6vZe6XA=";
      };
    }
    {
      name = "VERSIONS.txt";
      path = pkgs.writeText "VERSIONS.txt" versions;
    }
  ])
