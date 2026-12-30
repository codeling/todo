#!/bin/sh
# Prepares the configuration of the application from the environment, then starts Apache.
# Settings (see "Container" in README.md):
#   TODO_DB_HOST (db), TODO_DB_USER (todo), TODO_DB_PASSWORD, TODO_DB_NAME (todo), TODO_DB_SSL
#   TODO_LANGUAGE (en-US), TODO_TRUST_FORWARDED_PROTO
#   the login with OpenID Connect (see config.sample.php for each one):
#   TODO_OIDC_ISSUER and TODO_OIDC_CLIENT_ID (needed), TODO_OIDC_CLIENT_SECRET, TODO_OIDC_SCOPES,
#   TODO_OIDC_GROUPS_CLAIM, TODO_OIDC_ALLOWED_GROUPS, TODO_OIDC_ADMIN_GROUPS, TODO_OIDC_SHAREABLE_GROUPS, TODO_OIDC_ALGORITHMS, TODO_OIDC_REDIRECT_URI,
#   TODO_OIDC_POST_LOGOUT_REDIRECT_URI, TODO_SESSION_MAX_AGE (seconds)
# TODO_DB_PASSWORD and TODO_OIDC_CLIENT_SECRET can be replaced by TODO_DB_PASSWORD_FILE /
# TODO_OIDC_CLIENT_SECRET_FILE (Docker / Podman secrets). A file which replaces the settings above:
#   /etc/todo/config.php   used instead of the generated config.php (see config.sample.php)
# scripts/migrate.php reads TODO_MIGRATE_LEGACY_OWNER itself (the upgrade to version 18, see README.md).
set -eu
umask 077
mkdir -p /tmp/todo /tmp/apache2

# value of $1, or the content of the file named in $1_FILE
file_env() {
    name=$1
    eval "file=\${${name}_FILE:-}"
    eval "value=\${${name}:-}"
    if [ -n "$file" ]; then
        if [ -n "$value" ]; then
            echo "todo: set either $name or ${name}_FILE, not both" >&2
            exit 1
        fi
        [ -r "$file" ] || { echo "todo: cannot read $file" >&2; exit 1; }
        value=$(cat "$file")
    fi
    printf '%s' "$value"
}

if [ -f /etc/todo/config.php ]; then
    export TODO_CONFIG=/etc/todo/config.php
else
    case "${TODO_LANGUAGE:-en-US}" in
        *[!A-Za-z-]*) echo "todo: invalid TODO_LANGUAGE" >&2; exit 1 ;;
    esac
    TODO_DB_PASSWORD=$(file_env TODO_DB_PASSWORD)
    export TODO_DB_PASSWORD
    if [ -n "${TODO_OIDC_CLIENT_SECRET:-}" ] && [ -n "${TODO_OIDC_CLIENT_SECRET_FILE:-}" ]; then
        echo "todo: set either TODO_OIDC_CLIENT_SECRET or TODO_OIDC_CLIENT_SECRET_FILE, not both" >&2
        exit 1
    fi
    case "${TODO_SESSION_MAX_AGE:-}" in
        *[!0-9]*) echo "todo: TODO_SESSION_MAX_AGE must be a number of seconds" >&2; exit 1 ;;
    esac
    # var_export quotes the values, so that they cannot inject code
    php -r '
        $e = function ($name, $default) { $v = getenv($name); return $v === false || $v === "" ? $default : $v; };
        $bool = function ($name) use ($e) { return strtolower($e($name, "false")) === "true"; };
        echo "<?php\n";
        echo "\$db_host = ", var_export($e("TODO_DB_HOST", "db"), true), ";\n";
        echo "\$db_user = ", var_export($e("TODO_DB_USER", "todo"), true), ";\n";
        echo "\$db_password = ", var_export($e("TODO_DB_PASSWORD", ""), true), ";\n";
        echo "\$db_database = ", var_export($e("TODO_DB_NAME", "todo"), true), ";\n";
        echo "\$db_ssl = ", var_export($bool("TODO_DB_SSL"), true), ";\n";
        echo "\$language = ", var_export($e("TODO_LANGUAGE", "en-US"), true), ";\n";
        echo "\$trust_forwarded_proto = ", var_export($bool("TODO_TRUST_FORWARDED_PROTO"), true), ";\n";
        $settings = array("oidc_issuer" => "TODO_OIDC_ISSUER", "oidc_client_id" => "TODO_OIDC_CLIENT_ID",
            "oidc_client_secret" => "TODO_OIDC_CLIENT_SECRET",
            // (the file is read when needed: the secret is not copied into config.php)
            "oidc_client_secret_file" => "TODO_OIDC_CLIENT_SECRET_FILE",
            "oidc_scopes" => "TODO_OIDC_SCOPES", "oidc_groups_claim" => "TODO_OIDC_GROUPS_CLAIM",
            "oidc_allowed_groups" => "TODO_OIDC_ALLOWED_GROUPS", "oidc_admin_groups" => "TODO_OIDC_ADMIN_GROUPS",
            "oidc_shareable_groups" => "TODO_OIDC_SHAREABLE_GROUPS", "oidc_algorithms" => "TODO_OIDC_ALGORITHMS",
            "oidc_redirect_uri" => "TODO_OIDC_REDIRECT_URI",
            "oidc_post_logout_redirect_uri" => "TODO_OIDC_POST_LOGOUT_REDIRECT_URI");
        foreach ($settings as $setting => $name) {
            if ($e($name, null) !== null) {
                echo "\$", $setting, " = ", var_export($e($name, null), true), ";\n";
            }
        }
        if ($e("TODO_SESSION_MAX_AGE", null) !== null) {
            echo "\$session_max_age = ", (int)$e("TODO_SESSION_MAX_AGE", null), ";\n";
        }
    ' > /tmp/todo/config.php
    export TODO_CONFIG=/tmp/todo/config.php
fi

# only the web server needs the login (not e.g. "php scripts/migrate.php")
if [ "${1:-}" = apache2-foreground ] && [ ! -f /etc/todo/config.php ] &&
        { [ -z "${TODO_OIDC_ISSUER:-}" ] || [ -z "${TODO_OIDC_CLIENT_ID:-}" ]; }; then
    echo "todo: the users log in with OpenID Connect: set TODO_OIDC_ISSUER and TODO_OIDC_CLIENT_ID" >&2
    echo "todo: (and TODO_OIDC_CLIENT_SECRET or TODO_OIDC_CLIENT_SECRET_FILE), see README.md" >&2
    exit 1
fi
# the passwords are not needed any more: keep them out of the environment of Apache and PHP
unset TODO_DB_PASSWORD TODO_DB_PASSWORD_FILE TODO_OIDC_CLIENT_SECRET

exec docker-php-entrypoint "$@"
