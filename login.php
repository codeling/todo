<?php
// Starts the login: sends the browser to the OpenID Connect provider, which sends it back to oidc-callback.php.
// ?return= is the page to show afterwards (a path of this application), ?login_hint= is passed on to the provider.
const TODO_PUBLIC_PAGE = true;
require_once(__DIR__."/todo-core.php");
require_once(__DIR__."/queries/oidc.php");

$return = todoReturnPath(isset($_GET['return']) ? $_GET['return'] : null);
if (todoSessionUserId() !== null) {
    header('Location: '.$return, true, 302);
    exit;
}
$parameters = array();
if (isset($_GET['login_hint']) && is_string($_GET['login_hint']) && strlen($_GET['login_hint']) <= 320) {
    $parameters['login_hint'] = $_GET['login_hint'];
}
try {
    $request = todoOidc()->authorizationRequest($parameters);
} catch (Exception $e) {
    error_log("todo: login: ".$e->getMessage());
    exitWithMessagePage(503, TodoLang::_("LOGIN_FAILED"), TodoLang::_("LOGIN_PROVIDER_UNAVAILABLE"),
        TodoLang::_("LOGIN_AGAIN"), todoBasePath().'/login.php?return='.rawurlencode($return));
}
// the pending login is kept in the session until the provider sends the browser back
todoStartSession(false);
$_SESSION['oidc_login'] = $request['pending'] + array('return' => $return);
session_write_close();
header('Location: '.$request['url'], true, 302);
