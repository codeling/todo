<?php
// config.php of the application under test (.github/workflows/tests.yml copies it, see tests/README.md): the
// database of the tests, no HTTPS (the PHP development server only speaks HTTP), and the OpenID Connect provider
// of the tests (tests/oidc-mock.js) over plain HTTP.
$db_host = "127.0.0.1"; $db_user = "root"; $db_password = "root"; $db_database = "todo";
$language = "en-US";
$require_https = false;
$oidc_issuer = "http://127.0.0.1:8001";
$oidc_client_id = "todo";
$oidc_client_secret = "test-secret";
$oidc_allow_http = true;
// (tests/login.test.js: users outside this group are refused, the group "admins" makes administrators)
$oidc_allowed_groups = "todo-users";
$oidc_admin_groups = "admins";
// (tests/sharing.test.js: lists can be shared with these groups)
$oidc_shareable_groups = "family, team-*";
# (the mock signs with RS256, and with ES384 or EdDSA when asked: tests/login.test.js)
$oidc_algorithms = "RS256, ES384";
