{
  description = "Tcord development environment: Rust, Bun and (until the rewrite replaces it) Python";

  # Inputs are pinned by tack in ./.tack/pins.toml, so this flake declares none and has no
  # flake.lock. Update them with `tack update`.
  outputs =
    { self, ... }:

    let
      inputs = import ./.tack;

      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forEachSupportedSystem =
        f:
        inputs.nixpkgs.lib.genAttrs supportedSystems (
          system:
          f {
            inherit system;
            pkgs = import inputs.nixpkgs {
              inherit system;
              overlays = [ self.overlays.default ];
            };
          }
        );
    in
    {
      overlays.default = final: prev: {
        rustToolchain =
          with inputs.fenix.packages.${prev.stdenv.hostPlatform.system};
          combine (
            with stable;
            [
              clippy
              rustc
              cargo
              rustfmt
              rust-src
            ]
          );

        # The exact version the project targets; nixpkgs' own `bun` lags behind.
        bun = inputs.bun.packages.${prev.stdenv.hostPlatform.system}."1.5.0";
      };

      devShells = forEachSupportedSystem (
        { pkgs, system }:
        {
          default = pkgs.mkShell {
            packages = with pkgs; [
              rustToolchain
              bun
              openssl
              dbus # libdbus for the keyring secret-service backend
              pkg-config
              cargo-deny
              cargo-edit
              cargo-watch
              rust-analyzer
              uv
              ruff
              ty
              ccache # Compilation cache to speed up builds
              just # For better handling of project commands
              tack # Manages the pins in ./.tack
              self.formatter.${system}
            ];

            env = {
              # Required by rust-analyzer
              RUST_SRC_PATH = "${pkgs.rustToolchain}/lib/rustlib/src/rust/library";
              # keyring's Secret Service backend loads libdbus at runtime
              LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath [ pkgs.dbus ];
            };
          };
        }
      );

      formatter = forEachSupportedSystem ({ pkgs, ... }: pkgs.nixfmt);
    };
}
