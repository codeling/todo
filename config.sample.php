<?php
# This is an example configuration file
# for Simple Todo List
#
# It lists all the available settings,
# with descriptions and exemplary values.
#
# For the actual program to work, a file
# named config.php is required with the
# configuration values required for your
# setup.
#
# Please note that you need to adapt
# these values to your specific setup
#
# Security: the users log in with OpenID
# Connect (see "Login" below), and the
# application only runs over HTTPS, see
# .htaccess (Apache) or nginx.conf.sample.
# Keep this file outside
# of the web root if your setup allows it: set
# the environment variable TODO_CONFIG to its
# path (SetEnv in Apache, env[TODO_CONFIG] in
# the php-fpm pool, fastcgi_param in nginx).
# See README.md for more on deployment.
#
########################################
# database connection settings:

# the database connection host.
$db_host     = "localhost";
# the database user
$db_user     = "todo";
# the database password
$db_password = "";
# the database name
$db_database = "todo";

# TLS for the connection: only needed if the database is on
# another host (not on this machine). true uses the defaults
# of the client library, or list the files and options:
# $db_ssl = true;
# $db_ssl = array(
#     'ca' => '/etc/ssl/certs/db-ca.pem',  # certificate authority of the server
#     # 'cert' => '...', 'key' => '...',   # client certificate, if the server asks for it
#     # 'verify_server_cert' => false,     # default true; false is not secure!
# );

########################################
# language settings:
# the preferred language:
$language    = "en-US";
# note: the file with the name $language.ini from lang
# folder will be used to translate all strings

########################################
# Login with OpenID Connect (Keycloak, Authentik, Authelia,
# Pocket ID, ...; see README.md). Register the application
# at the provider as a confidential client of the
# authorization code flow, with
#   redirect URI:             https://<host>/<path>/oidc-callback.php
#   post logout redirect URI: https://<host>/<path>/logged-out.php
# and the scopes below.
#
# the issuer, exactly as in the provider's discovery
# document (mind a slash at the end):
$oidc_issuer = "https://sso.example.org/realms/main";
$oidc_client_id = "todo";
# the secret of the client; or the path of a file which
# contains it ($oidc_client_secret_file, preferred):
$oidc_client_secret = "";
# $oidc_client_secret_file = "/etc/todo/oidc_client_secret";
#
# the scopes ("openid" is always requested); add the one of
# the groups claim, if the provider needs one (e.g. "groups"):
# $oidc_scopes = array("openid", "profile", "email");
#
# the claim with the groups of the user, from the ID token or
# the userinfo endpoint (which is asked at each login unless
# $oidc_userinfo = false):
# $oidc_groups_claim = "groups";
# only members of these groups may log in (empty: everyone the
# provider logs in gets an account):
# $oidc_allowed_groups = array("todo-users");
# members of these groups are administrators (empty: the
# flag set by scripts/users.php is kept):
# $oidc_admin_groups = array("todo-admins");
# the groups lists may be shared with (none by default: the
# names of these groups are shown to the users); a name
# which ends with * stands for all groups starting with it:
# $oidc_shareable_groups = array("family", "team-*");
#
# the algorithms of ID tokens which are accepted (default: all
# of RS256, RS384, RS512, ES256, ES384, ES512, EdDSA); the
# provider must sign the tokens of this client with one of them
# (each login logs the one it used; see README.md):
# $oidc_algorithms = array("RS256", "ES384");
#
# the redirect URIs, if the ones derived from the request
# are wrong (e.g. behind a proxy which changes the host):
# $oidc_redirect_uri = "https://todo.example.org/oidc-callback.php";
# $oidc_post_logout_redirect_uri = "https://todo.example.org/logged-out.php";
#
# seconds a login is valid (default 7 days); afterwards the
# provider is asked again (usually without a question):
# $session_max_age = 604800;
#
# only for tests with a provider on this machine (tests/oidc-mock.js),
# never on a server: allow an http:// issuer
# $oidc_allow_http = true;

########################################
# HTTPS check (see webauth/README.md):
# requests which did not arrive over HTTPS are rejected.
# only set this to false for local development or tests,
# never on a public server:
# $require_https = false;

########################################
# TLS-terminating proxy:
# only set this to true if the web server can only
# be reached through a proxy which terminates TLS and
# always overwrites the X-Forwarded-Proto header. Then
# it counts as HTTPS (see $require_https above) and the
# session cookie gets the "Secure" attribute.
# Otherwise clients could send the header themselves.
# $trust_forwarded_proto = true;
