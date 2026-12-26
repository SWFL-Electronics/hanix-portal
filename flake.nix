{
  description = "HaNix registry-managed portal";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-24.11";
  outputs = { self, nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      postgresModule = builtins.fetchTarball {
        url = "https://registry.npmjs.org/postgres/-/postgres-4.3.0.tgz";
        sha256 = "1lk4fyn8cka3gi7fywmg30hav95gf5lgcjwzl765avqgj377175p";
      };
    in {
      packages.${system}.default = pkgs.stdenvNoCC.mkDerivation {
        pname = "hanix-portal";
        version = "0.3.3";
        src = ./.;
        nativeBuildInputs = [ pkgs.bun ];
        buildPhase = ''
          mkdir -p node_modules/postgres
          cp -r ${postgresModule}/. node_modules/postgres/
          bun build web/main.js --outdir dist --minify
          bun build server/server.js --target=bun --packages=bundle --outfile dist/server.js
        '';
        installPhase = ''
          mkdir -p $out/lib/hanix-portal/dist $out/bin
          cp -r dist $out/lib/hanix-portal/
          cp web/index.html web/theme.css $out/lib/hanix-portal/dist/
          cat > $out/bin/hanix-portal <<EOF
          #!${pkgs.bash}/bin/bash
          exec ${pkgs.bun}/bin/bun $out/lib/hanix-portal/dist/server.js "\$@"
          EOF
          chmod +x $out/bin/hanix-portal
        '';
      };
      nixosModules.default = ./nix/module.nix;
      hanixApps.hanix-portal = {
        schemaVersion = 1;
        appId = "hanix.portal";
        instanceId = "hanix-portal";
        version = "0.3.3";
        systems = [ "x86_64-linux" ];
        capabilities = { web = true; sso = false; storage = true; vip = true; };
        module = self.nixosModules.default;
        package = self.packages.x86_64-linux.default;
        units = [ "hanix-portal.service" ];
        mainUnit = "hanix-portal.service";
        port = 8080;
        readiness = "http";
        readinessPath = "/health";
        startupTimeout = 30;
        shutdownTimeout = 30;
        resources = { cpuShares = 100; memoryBytes = 134217728; };
        dependencies = [ "postgresql" ];
        storage = [ "/srv/hanix/apps/hanix-portal" ];
      };
      checks.${system}.package = pkgs.runCommand "hanix-portal-package" { } ''
        test -x ${self.packages.${system}.default}/bin/hanix-portal
        test -s ${self.packages.${system}.default}/lib/hanix-portal/dist/server.js
        test -s ${self.packages.${system}.default}/lib/hanix-portal/dist/main.js
        touch $out
      '';
    };
}
