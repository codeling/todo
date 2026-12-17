<?php
// The logout: POST (with the CSRF token of the page) ends the session and answers with the address where the
// page sends the browser, the logout at the provider (which then sends it to logged-out.php), or logged-out.php.
// GET (?provider=1, the link of a refused login) only ends the session at the provider: the page of the
// refusal has no CSRF token, and there is no session of the application to end.
const TODO_PUBLIC_PAGE = true;
const TODO_API_REQUEST = true;
require_once(__DIR__."/todo-core.php");
require_once(__DIR__."/queries/oidc.php");

// the logout at the provider, or logged-out.php if it does not offer that (or cannot be reached)
function todoLogoutUrl($idToken) {
    try {
        $url = todoOidc()->logoutUrl($idToken, todoPostLogoutRedirectUri());
    } catch (Exception $e) {
        error_log("todo: logout: ".$e->getMessage());
        $url = null;
    }
    return $url !== null ? $url : todoBasePath().'/logged-out.php';
}

if ($_SERVER['REQUEST_METHOD'] === 'GET' && isset($_GET['provider'])) {
    header('Location: '.todoLogoutUrl(null), true, 302);
    exit;
}
// with a login, the request needs the token; without one (expired) there is nothing to protect
if (todoSessionUserId() !== null) {
    requirePostWithCsrf();
} elseif ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    header('Allow: POST');
    exitWithError(405, TodoLang::_("METHOD_NOT_ALLOWED"));
}
$idToken = todoEndSession();
sendOk(array('redirect' => todoLogoutUrl($idToken)));
