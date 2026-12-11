#!/bin/sh
# Checks the access rules in .htaccess with a throwaway Apache instance
# (needs apache2; PHP is not executed, only access is checked).
set -eu
REPO=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
PORT=${APACHE_TEST_PORT:-8090}
MODS=/usr/lib/apache2/modules
trap 'apache2 -f "$WORK/httpd.conf" -k stop >/dev/null 2>&1 || true; rm -rf "$WORK"' EXIT

mkdir -p "$WORK/www"
cp -r "$REPO" "$WORK/www/todo"
touch "$WORK/www/todo/config.php"
# created in the checkout for compose.yaml (README.md), ignored by git
mkdir -p "$WORK/www/todo/secrets" && echo secret > "$WORK/www/todo/secrets/oidc_client_secret"
chmod -R a+rX "$WORK"
cat > "$WORK/httpd.conf" <<CONF
ServerRoot /etc/apache2
ServerName localhost
Listen 127.0.0.1:$PORT
PidFile $WORK/httpd.pid
ErrorLog $WORK/error.log
User www-data
Group www-data
LoadModule mpm_event_module $MODS/mod_mpm_event.so
LoadModule authz_core_module $MODS/mod_authz_core.so
LoadModule alias_module $MODS/mod_alias.so
LoadModule headers_module $MODS/mod_headers.so
LoadModule setenvif_module $MODS/mod_setenvif.so
LoadModule mime_module $MODS/mod_mime.so
TypesConfig /etc/mime.types
DocumentRoot $WORK/www
# stands in for TLS: a proxy which terminates it is trusted to set HTTPS (see .htaccess);
# the test server only speaks HTTP
SetEnvIfExpr "%{HTTP:X-Test-TLS} == 'on'" HTTPS=on
<Directory $WORK/www>
    AllowOverride All
    Require all granted
</Directory>
CONF
apache2 -f "$WORK/httpd.conf" -k start
sleep 1

URL=http://127.0.0.1:$PORT/todo
FAIL=0
# The files which must be denied are derived from the code (same rules as tests/deny-lists.test.js,
# which compares them with the lists in .htaccess and nginx.conf.sample), so a new helper is checked
# without changing this script:
# - endpoints = queries/<name>.php called by the client JavaScript (*.js in the root and in js/)
# - helpers = the other queries/*.php files
# - pages = index.php, the root .php files referenced by index.php with src="" or href="", and the root .php
#   files which define TODO_PUBLIC_PAGE (login, logout, ...)
# - include-only = the other root .php files, except config*.php
endpoints=$({
    find "$REPO" -maxdepth 1 -name '*.js' -exec grep -hoE 'queries/[A-Za-z0-9_-]+\.php' {} + || true
    if [ -d "$REPO/js" ]; then
        grep -rhoE --include='*.js' 'queries/[A-Za-z0-9_-]+\.php' "$REPO/js" || true
    fi
} | sed 's#^queries/##; s#\.php$##' | sort -u)
pages=$({
    echo index
    grep -Eo '(src|href)="[A-Za-z0-9_.-]+\.php["?#]' "$REPO/index.php" | sed 's/^[a-z]*="//; s/\.php["?#]$//' || true
    grep -lE '^const TODO_PUBLIC_PAGE\b' "$REPO"/*.php | xargs -r -n1 basename | sed 's/\.php$//' || true
} | sort -u)
helpers=
for f in "$REPO"/queries/*.php; do
    name=$(basename "$f" .php)
    echo "$endpoints" | grep -Fqx "$name" || helpers="$helpers $name"
done
include_only=
for f in "$REPO"/*.php; do
    name=$(basename "$f" .php)
    case "$name" in config*) continue ;; esac
    echo "$pages" | grep -Fqx "$name" || include_only="$include_only $name"
done
if [ -z "$endpoints" ] || [ "$pages" = index ]; then
    echo "FAIL no endpoints or pages found in the client JavaScript and index.php"
    FAIL=1
fi
# path, expected status (X-Test-TLS: on, see above)
check() {
    code=$(curl -s -H 'X-Test-TLS: on' -o /dev/null -w '%{http_code}' "$URL/$1")
    if [ "$code" = "$2" ]; then
        echo "ok   $1 ($code)"
    else
        echo "FAIL $1: got $code, expected $2"
        FAIL=1
    fi
}
for name in $pages; do
    check "$name.php" 200
done
for name in $endpoints; do
    check "queries/$name.php" 200
done
# the page was renamed from statistik.php: old bookmarks are redirected permanently by .htaccess (after the
# HTTPS check, like every request), not by a PHP file
check statistik.php 301
location=$(curl -s -H 'X-Test-TLS: on' -D - -o /dev/null "$URL/statistik.php" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
case "$location" in
    */todo/statistics.php) echo "ok   statistik.php redirects to $location" ;;
    *) echo "FAIL statistik.php: Location is '$location', expected one ending in /todo/statistics.php"; FAIL=1 ;;
esac
check vendor/jquery/jquery.min.js 200
check todo.css 200
# the icons are used by the pages, the rest of webicons/ (check.js, the preview page) is not
check webicons/icons/home.svg 200
# The client is made of ES modules: the browser refuses a module which is not served as JavaScript, and,
# as only the URL of js/main.js has a version, has to ask the server each time whether a module
# changed (Cache-Control: no-cache; the answer is 304 without the file if not), see .htaccess.
for f in "$REPO"/js/*.js; do
    module=js/$(basename "$f")
    check "$module" 200
    headers=$(curl -s -H 'X-Test-TLS: on' -D - -o /dev/null "$URL/$module" | tr -d '\r')
    echo "$headers" | grep -qi '^Content-Type: *\(text\|application\)/javascript' || { echo "FAIL $module: not served as JavaScript"; FAIL=1; }
    echo "$headers" | grep -qi '^Cache-Control: no-cache$' || { echo "FAIL $module: missing Cache-Control: no-cache"; FAIL=1; }
done
# (a browser stores the headers of a 304 answer too)
modified=$(curl -s -H 'X-Test-TLS: on' -D - -o /dev/null "$URL/js/main.js" | tr -d '\r' | sed -n 's/^[Ll]ast-[Mm]odified: //p')
headers=$(curl -s -H 'X-Test-TLS: on' -H "If-Modified-Since: $modified" -D - -o /dev/null "$URL/js/main.js" | tr -d '\r')
echo "$headers" | head -n 1 | grep -q ' 304 ' || { echo "FAIL js/main.js: not answered with 304 if unchanged"; FAIL=1; }
echo "$headers" | grep -qi '^Cache-Control: no-cache$' || { echo "FAIL js/main.js: the 304 answer has no Cache-Control: no-cache"; FAIL=1; }
# the other static files are versioned by their URL (assetUrl()) and not affected
if curl -s -H 'X-Test-TLS: on' -D - -o /dev/null "$URL/todo.css" | grep -qi '^Cache-Control: no-cache'; then
    echo "FAIL todo.css: Cache-Control: no-cache is only meant for js/"; FAIL=1
fi
for denied in sql/install.sql lang/en-US.ini config.php config.sample.php package.json \
        package-lock.json scripts/vendor.sh webauth/webauth.php webauth/src/ServerAuth.php webauth/README.md webauth/samples/htaccess.sample webauth/composer.json webauth/tests/ServerAuthTest.php \
        config.php/x .htaccess nginx.conf.sample README.md phpstan.neon; do
    check "$denied" 403
done
# the helpers of queries/ and the include-only files of the root, also with a trailing path
# (FilesMatch applies to it too, see .htaccess)
for name in $helpers; do
    check "queries/$name.php" 403
    check "queries/$name.php/x" 403
done
for name in $include_only; do
    check "$name.php" 403
    check "$name.php/x" 403
done
for hidden in webicons/check.js webicons/preview.html webicons/preview.css webicons/preview.js webicons/LICENSE scripts/migrate.php secrets/oidc_client_secret secrets .git/HEAD node_modules/jquery/dist/jquery.js tests/lib.js; do
    check "$hidden" 404
done
# migrations written in PHP: sql/ is hidden as a whole, not by the extension (.sql files are denied by it)
for f in "$REPO"/sql/migrations/*.php; do
    check "sql/migrations/$(basename "$f")" 404
done
# plain HTTP is refused (403), also if the client claims that a proxy terminated TLS (any client can send that
# header): the session cookie must never be sent in cleartext
for header in "" "-H X-Forwarded-Proto:https"; do
    for page in index.php login.php oidc-callback.php; do
        code=$(curl -s $header -o /dev/null -w '%{http_code}' "$URL/$page")
        if [ "$code" = 403 ]; then echo "ok   plain HTTP $page ($code) $header"; else echo "FAIL plain HTTP $page: got $code, expected 403 ($header)"; FAIL=1; fi
    done
done
headers=$(curl -s -H 'X-Test-TLS: on' -D - -o /dev/null "$URL/todo.css")
echo "$headers" | grep -qi '^X-Frame-Options: DENY' || { echo "FAIL missing X-Frame-Options"; FAIL=1; }
echo "$headers" | grep -qi '^X-Content-Type-Options: nosniff' || { echo "FAIL missing nosniff"; FAIL=1; }
echo "$headers" | grep -qi '^Strict-Transport-Security: ' || { echo "FAIL missing Strict-Transport-Security"; FAIL=1; }
exit $FAIL
