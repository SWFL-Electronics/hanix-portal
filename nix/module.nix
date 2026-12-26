{ config, lib, pkgs, ... }:
let settings = config.services.hanix.hanixapp.hanix-portal;
in {
  options.services.hanix.hanixapp.hanix-portal = {
    package = lib.mkOption { type = lib.types.package; default = null; };
    tokenFile = lib.mkOption { type = lib.types.nullOr lib.types.path; default = "/run/secrets/hanix-portal-token"; };
    host = lib.mkOption { type = lib.types.str; default = "0.0.0.0"; };
    endpoints = lib.mkOption { type = lib.types.listOf lib.types.str; default = [ "127.0.0.1" ]; };
    legacyDatabasePath = lib.mkOption { type = lib.types.str; default = "/srv/hanix/apps/hanix-portal/portal.db"; description = "Read-only SQLite source for the one-time PostgreSQL import."; };
    databaseHost = lib.mkOption { type = lib.types.str; default = "192.168.2.206"; };
    databaseName = lib.mkOption { type = lib.types.str; default = "hanix_portal"; };
    databasePasswordFile = lib.mkOption { type = lib.types.nullOr lib.types.path; default = null; };
    grafanaOrigins = lib.mkOption { type = lib.types.listOf lib.types.str; default = [ ]; description = "HTTPS origins explicitly approved for workspace Grafana frames."; };
    user = lib.mkOption { type = lib.types.str; default = "hanix-portal"; };
    group = lib.mkOption { type = lib.types.str; default = "hanix-portal"; };
    oidcSecretFile = lib.mkOption { type = lib.types.nullOr lib.types.path; default = "/run/secrets/hanix-portal-oidc-client-secret"; };
    publicOrigin = lib.mkOption { type = lib.types.nullOr lib.types.str; default = "https://hanix.mossmsp.com"; description = "Trusted public origin used for reverse-proxy request validation."; };
    bootstrap = lib.mkOption { type = lib.types.bool; default = false; description = "Create the initial portal administrator from a protected password credential."; };
    bootstrapPasswordFile = lib.mkOption { type = lib.types.nullOr lib.types.path; default = null; description = "Protected password file used only when creating the initial portal administrator."; };
  };
  config = lib.mkIf settings.enabled {
    users.groups.${settings.group} = { gid = 992; };
    users.users.${settings.user} = { isSystemUser = true; uid = 992; group = settings.group; };
    systemd.services.hanix-portal = {
      description = "HaNix portal";
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      unitConfig.RequiresMountsFor = [ settings.legacyDatabasePath ];
      serviceConfig = {
        ExecStart = lib.concatStringsSep " " ([ "${settings.package}/bin/hanix-portal" "--host" settings.host "--port" (toString settings.port) ] ++ lib.concatMap (endpoint: [ "--endpoint" endpoint ]) settings.endpoints);
        EnvironmentFile = settings.tokenFile;
        Environment = [
          "HANIX_PORTAL_HOST=${settings.host}"
          "HANIX_PORTAL_PORT=${toString settings.port}"
          "HANIX_PORTAL_ENDPOINTS=${lib.concatStringsSep "," settings.endpoints}"
          "HANIX_PORTAL_LEGACY_DB=${settings.legacyDatabasePath}"
          "HANIX_PORTAL_DATABASE_HOST=${settings.databaseHost}"
          "HANIX_PORTAL_DATABASE_NAME=${settings.databaseName}"
          "HANIX_PORTAL_GRAFANA_ORIGINS=${lib.concatStringsSep "," settings.grafanaOrigins}"
          "HANIX_PORTAL_BOOTSTRAP=${if settings.bootstrap then "true" else "false"}"
        ] ++ lib.optional (settings.publicOrigin != null) "HANIX_PORTAL_PUBLIC_ORIGIN=${settings.publicOrigin}";
        User = settings.user;
        Group = settings.group;
        Restart = "on-failure";
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        ReadOnlyPaths = [ (builtins.dirOf settings.legacyDatabasePath) ];
        LoadCredential = lib.optionals (settings.oidcSecretFile != null) [ "hanix-oidc:${settings.oidcSecretFile}" ]
          ++ lib.optionals (settings.bootstrapPasswordFile != null) [ "hanix-bootstrap-password:${settings.bootstrapPasswordFile}" ]
          ++ lib.optionals (settings.databasePasswordFile != null) [ "hanix-portal-db-password:${settings.databasePasswordFile}" ];
      };
    };
    assertions = [
      { assertion = !settings.enabled || settings.package != null; message = "enabled HaNix Portal requires its package"; }
      { assertion = !settings.enabled || settings.tokenFile != null; message = "enabled HaNix Portal requires its token file"; }
      { assertion = !settings.bootstrap || settings.bootstrapPasswordFile != null; message = "portal bootstrap requires a protected password file"; }
      { assertion = !settings.enabled || settings.databasePasswordFile != null; message = "enabled HaNix Portal requires a PostgreSQL password credential"; }
    ];
  };
}
