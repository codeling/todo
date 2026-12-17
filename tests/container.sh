#!/bin/sh
# Checks the container image (Dockerfile) with a throwaway MariaDB container: HTTPS and
# the login, hidden files, the database connection, the migration script. (The provider of the login is not
# reachable here: login.php is checked up to the point where it asks it.)
#   sh tests/container.sh [image]      (default: builds the image from this checkout as todo:test)
# Needs docker (or set DOCKER=podman).
set -eu
DOCKER=${DOCKER:-docker}
REPO=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${1:-}
# the database image of compose.yaml (pinned there by version and digest, which Dependabot updates)
DB_IMAGE=$(sed -n 's/^ *image: *\(mariadb:[0-9.]*@sha256:[0-9a-f]*\) *$/\1/p' "$REPO/compose.yaml")
[ -n "$DB_IMAGE" ] && [ "$(printf '%s\n' "$DB_IMAGE" | wc -l)" -eq 1 ] || { echo "no single pinned mariadb image in compose.yaml"; exit 1; }
ID=todo-test-$$
PORT=${CONTAINER_TEST_PORT:-8091}
FAIL=0
SECRET_DIR=$(mktemp -d)
cleanup() {
    $DOCKER rm -f $ID-db $ID-app $ID-untrusted $ID-secretfile >/dev/null 2>&1 || true; $DOCKER network rm $ID >/dev/null 2>&1 || true
    rm -rf "$SECRET_DIR"
}
trap cleanup EXIT

if [ -z "$IMAGE" ]; then
    IMAGE=todo:test
    $DOCKER build -q -t "$IMAGE" "$REPO" >/dev/null
fi

$DOCKER network create $ID >/dev/null
$DOCKER run -d --name $ID-db --network $ID \
    -e MARIADB_DATABASE=todo -e MARIADB_USER=todo -e MARIADB_PASSWORD=db-secret -e MARIADB_RANDOM_ROOT_PASSWORD=1 \
    -v "$REPO/sql/install.sql:/docker-entrypoint-initdb.d/install.sql:ro" "$DB_IMAGE" >/dev/null
# the init script runs on a temporary server first, so wait for the real one
for i in $(seq 1 60); do
    $DOCKER exec $ID-db healthcheck.sh --connect --innodb_initialized >/dev/null 2>&1 &&
        $DOCKER exec $ID-db mariadb -utodo -pdb-secret todo -e 'SELECT 1 FROM settings' >/dev/null 2>&1 && break
    sleep 2
done

# the settings of the readme: read-only root file system, no capabilities
run_app() { # name, port, extra arguments...
    name=$1; port=$2; shift 2
    $DOCKER run -d --name "$name" --network $ID -p 127.0.0.1:$port:8080 \
        --read-only --tmpfs /tmp \
        --cap-drop ALL --security-opt no-new-privileges:true \
        -e TODO_DB_HOST=$ID-db -e TODO_DB_PASSWORD=db-secret \
        -e TODO_OIDC_ISSUER=https://login.invalid -e TODO_OIDC_CLIENT_ID=todo \
        "$@" "$IMAGE" >/dev/null
    for i in $(seq 1 30); do
        curl -s -o /dev/null "http://127.0.0.1:$port/todo.css" && return 0
        sleep 1
    done
    echo "FAIL: $name did not start"; $DOCKER logs "$name"; exit 1
}
run_app $ID-app $PORT -e TODO_TRUST_FORWARDED_PROTO=true -e TODO_OIDC_CLIENT_SECRET='client-$ecret "x"' \
    -e TODO_OIDC_ALLOWED_GROUPS='todo-users' -e TODO_SESSION_MAX_AGE=3600
run_app $ID-untrusted $((PORT + 1)) -e TODO_OIDC_CLIENT_SECRET=x
# the client secret as a file (a Docker / Podman secret)
printf '%s' 'file-secret' > "$SECRET_DIR/oidc_client_secret" && chmod a+r "$SECRET_DIR" "$SECRET_DIR/oidc_client_secret"
run_app $ID-secretfile $((PORT + 2)) -v "$SECRET_DIR/oidc_client_secret:/run/secrets/oidc_client_secret:ro" \
    -e TODO_OIDC_CLIENT_SECRET_FILE=/run/secrets/oidc_client_secret

URL=http://127.0.0.1:$PORT
check() { # description, expected status, curl arguments...
    desc=$1; expected=$2; shift 2
    code=$(curl -s -o /dev/null -w '%{http_code}' "$@")
    if [ "$code" = "$expected" ]; then echo "ok   $desc ($code)"; else echo "FAIL $desc: got $code, expected $expected"; FAIL=1; fi
}
TLS='X-Forwarded-Proto: https'
check "plain HTTP is rejected" 403 "$URL/index.php"
check "plain HTTP: no login" 403 "$URL/login.php"
check "HTTPS without login: sent to the login" 302 -H "$TLS" "$URL/index.php"
location=$(curl -s -H "$TLS" -D - -o /dev/null "$URL/index.php" | tr -d '\r' | sed -n 's/^[Ll]ocation: //p')
if [ "$location" = /login.php?return=%2Findex.php ]; then echo "ok   the login comes back to the page"; else echo "FAIL Location: $location"; FAIL=1; fi
check "data query without login" 401 -H "$TLS" "$URL/queries/query-lists.php"
# (the provider of the configuration does not exist: a page which says so)
check "login.php asks the provider" 503 -H "$TLS" "$URL/login.php"
check "logged-out.php" 200 -H "$TLS" "$URL/logged-out.php"
check "static file" 200 -H "$TLS" "$URL/vendor/jquery/jquery.min.js"
check "client module" 200 -H "$TLS" "$URL/js/main.js"
# (a module is only run if it is served as JavaScript; no-cache: see .htaccess)
module_headers=$(curl -s -H "$TLS" -D - -o /dev/null "$URL/js/main.js" | tr -d '\r')
if echo "$module_headers" | grep -qi '^Content-Type: *\(text\|application\)/javascript' &&
        echo "$module_headers" | grep -qi '^Cache-Control: no-cache$'; then
    echo "ok   client module is JavaScript and not cached without asking"
else
    echo "FAIL client module: wrong Content-Type or no Cache-Control: no-cache"; FAIL=1
fi
for hidden in scripts/migrate.php tests/lib.js docker/entrypoint.sh; do
    check "$hidden is not served" 404 -H "$TLS" "$URL/$hidden"
done
for denied in sql/install.sql config.php config.sample.php package.json queries/db.php session.php .htaccess README.md webauth/webauth.php webauth/src/ServerAuth.php; do
    check "$denied is not served" 403 -H "$TLS" "$URL/$denied"
done
check "X-Forwarded-Proto is not believed without TODO_TRUST_FORWARDED_PROTO" 403 \
    -H "$TLS" "http://127.0.0.1:$((PORT + 1))/index.php"

if [ "$($DOCKER exec $ID-app id -u)" != 0 ]; then echo "ok   runs as an unprivileged user"; else echo "FAIL runs as root"; FAIL=1; fi
# (docker exec shows the environment the container was created with, not the one of the server)
if $DOCKER exec $ID-app cat /proc/1/environ | tr '\0' '\n' | grep -q 'db-secret\|client-\$ecret'; then echo "FAIL passwords in the environment"; FAIL=1; else echo "ok   no passwords in the environment"; fi
config=$($DOCKER exec $ID-app cat /tmp/todo/config.php)
if echo "$config" | grep -q 'db-secret' && echo "$config" | grep -qF "\$oidc_issuer = 'https://login.invalid';" &&
        echo "$config" | grep -qF "\$oidc_client_secret = 'client-\$ecret \"x\"';" &&
        echo "$config" | grep -qF "\$oidc_allowed_groups = 'todo-users';" && echo "$config" | grep -qF '$session_max_age = 3600;' &&
        $DOCKER exec $ID-app php -l /tmp/todo/config.php >/dev/null; then
    echo "ok   config.php generated"
else
    echo "FAIL config.php"; echo "$config"; FAIL=1
fi
# the secret file is read when needed, not copied
config=$($DOCKER exec $ID-secretfile cat /tmp/todo/config.php)
if echo "$config" | grep -qF "\$oidc_client_secret_file = '/run/secrets/oidc_client_secret';" && ! echo "$config" | grep -q 'file-secret'; then
    echo "ok   config.php names the client secret file"
else
    echo "FAIL config.php with TODO_OIDC_CLIENT_SECRET_FILE"; echo "$config"; FAIL=1
fi

# one-off commands do not need the web interface user
if $DOCKER run --rm --network $ID --read-only --tmpfs /tmp -e TODO_DB_HOST=$ID-db -e TODO_DB_PASSWORD=db-secret "$IMAGE" \
        php scripts/migrate.php --status | grep -qi 'up to date\|no pending\|version'; then
    echo "ok   migrate.php --status"
else
    echo "FAIL migrate.php --status"; FAIL=1
fi
# no login configured
if $DOCKER run --rm --read-only --tmpfs /tmp "$IMAGE" >/dev/null 2>&1; then echo "FAIL started without OpenID Connect settings"; FAIL=1; else echo "ok   refuses to start without OpenID Connect settings"; fi
if $DOCKER run --rm --read-only --tmpfs /tmp -e TODO_OIDC_ISSUER=https://login.invalid -e TODO_OIDC_CLIENT_ID=todo \
        -e TODO_SESSION_MAX_AGE='1; system("id")' "$IMAGE" >/dev/null 2>&1; then
    echo "FAIL started with an invalid TODO_SESSION_MAX_AGE"; FAIL=1
else
    echo "ok   refuses an invalid TODO_SESSION_MAX_AGE"
fi
exit $FAIL
