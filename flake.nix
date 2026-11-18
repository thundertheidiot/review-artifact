{
  description = "review-artifact: an albedo skill that turns a diff + review.md into a guided code-review artifact";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAll = f: nixpkgs.lib.genAttrs systems (s: f s nixpkgs.legacyPackages.${s});
    in
    {
      packages = forAll (system: pkgs:
        let
          vendor = import ./nix/vendor.nix { inherit pkgs; };
          skill = pkgs.stdenvNoCC.mkDerivation {
            pname = "review-artifact-skill";
            version = "0.1.0";
            src = self;
            nativeBuildInputs = [ pkgs.python3 ];
            dontConfigure = true;
            dontBuild = true;
            installPhase = ''
              mkdir -p $out/bin
              cp -r skill/. $out/
              cp -rL ${vendor} $out/vendor
              chmod -R u+w $out
              install -m755 scripts/review_check.py $out/bin/review-check
              patchShebangs $out/bin
            '';
          };
        in
        { default = skill; skill = skill; vendor = vendor; });

      apps = forAll (system: pkgs:
        let skill = self.packages.${system}.default; in
        {
          check = {
            type = "app";
            meta.description = "Validate review.md against changes.diff; --bundle writes a single-file page";
            program = "${pkgs.writeShellScript "review-check" ''
              exec ${skill}/bin/review-check "$@"
            ''}";
          };
        });

      checks = forAll (system: pkgs:
        let skill = self.packages.${system}.default; in
        {
          # The checker accepts the example, rejects a bad ref, and can bundle.
          example = pkgs.runCommand "review-artifact-example-check" { } ''
            ${skill}/bin/review-check ${skill}/example/review.md ${skill}/example/changes.diff \
              --bundle $TMPDIR/index.html
            test -s $TMPDIR/index.html
            grep -q 'id="review"' $TMPDIR/index.html
            sed 's#src/ratelimit.py#src/nope.py#' ${skill}/example/review.md > bad.md
            if ${skill}/bin/review-check bad.md ${skill}/example/changes.diff; then
              echo "checker should have failed on a bad ref"; exit 1
            fi
            # theme.css must be regenerated from the palette json (scripts/gen_theme.py)
            ${pkgs.python3}/bin/python3 ${./scripts/gen_theme.py} ${./nix/madoromi.json} | diff - ${skill}/theme.css
            test -s ${skill}/vendor/marked.js
            test -s ${skill}/vendor/mermaid.js
            touch $out
          '';
        });

      devShells = forAll (system: pkgs: {
        default = pkgs.mkShell {
          packages = [ pkgs.python3 pkgs.git ];
          shellHook = ''
            echo "review-artifact dev shell. Try: python3 scripts/review_check.py skill/example/review.md skill/example/changes.diff"
          '';
        };
      });
    };
}
