{
  description = "HaNix registry-managed portal";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-24.11";
  outputs = { self, nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
    in {
      packages.${system}.default = pkgs.stdenvNoCC.mkDerivation {
        pname = "hanix-portal";
        version = "0.2.0";
        src = ./.;
        nativeBuildInputs = [ pkgs.bun ];
        buildPhase = ''
          bun build web/main.js --outdir dist --minify
        '';
        installPhase = ''
          mkdir -p $out/lib/hanix-portal $out/bin
          cp -r dist server package.json bun.lock $out/lib/hanix-portal/
          cp web/index.html web/theme.css $out/lib/hanix-portal/dist/
          cat > $out/bin/hanix-portal <<EOF
          #!${pkgs.bash}/bin/bash
          exec ${pkgs.bun}/bin/bun $out/lib/hanix-portal/server/server.js "\$@"
          EOF
          chmod +x $out/bin/hanix-portal
        '';
      };
      nixosModules.default = ./nix/module.nix;
      hanixApps.hanix-portal = {
        schemaVersion = 1;
        appId = "hanix.portal";
        instanceId = "hanix-portal";
        version = "0.2.0";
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
        dependencies = [ ];
        storage = [ "/srv/hanix/apps/hanix-portal" ];
      };
      checks.${system}.package = pkgs.runCommand "hanix-portal-package" { } ''
        test -e ${./server/server.js}
        test -e ${./bun.lock}
        touch $out
      '';
    };
}
