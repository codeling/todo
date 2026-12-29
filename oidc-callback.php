<?php
// The OpenID Connect provider sends the browser back here after the login (the redirect URI registered at the
// provider): the login is checked (WebAuth\Oidc), the user found or created (queries/accounts.php), and the
// browser sent on to the page it came from.
const TODO_PUBLIC_PAGE = true;
require_once(__DIR__."/todo-core.php");
require_once(__DIR__."/queries/db.php");
require_once(__DIR__."/queries/oidc.php");
require_once(__DIR__."/queries/accounts.php");

// (read only first: a request without a session cookie started no login here, and gets no session)
todoStartSession(true);
$pending = isset($_SESSION['oidc_login']) ? $_SESSION['oidc_login'] : null;
if ($pending !== null) {
    // the pending login is used once: the same answer of the provider a second time finds none
    todoStartSession(false);
    unset($_SESSION['oidc_login']);
    session_write_close();
}
$return = todoReturnPath(is_array($pending) && isset($pending['return']) ? $pending['return'] : null);
$again = todoBasePath().'/login.php?return='.rawurlencode($return);

try {
    // (the userinfo endpoint is asked as well: some providers only put e-mail address or groups there)
    $result = todoOidc()->handleCallback($_GET, $pending, todoConfig('oidc_userinfo', true) === true);
} catch (WebAuth\OidcException $e) {
    error_log("todo: login: ".$e->getMessage());
    $denied = $e->getProviderError() === 'access_denied';
    exitWithMessagePage($denied ? 403 : 400, TodoLang::_("LOGIN_FAILED"),
        TodoLang::_($denied ? "LOGIN_DENIED_BY_PROVIDER" : "LOGIN_FAILED_TEXT"), TodoLang::_("LOGIN_AGAIN"), $again);
}

$login = todoLoginUser(todoDb(), $result['claims']);
if (isset($login['error'])) {
    error_log("todo: login of ".$result['claims']['iss']." | ".$result['claims']['sub']." refused: ".$login['error']);
    exitWithMessagePage(403, TodoLang::_("LOGIN_FAILED"), TodoLang::_($login['error']), TodoLang::_("LOGOUT_AT_PROVIDER"),
        todoBasePath().'/logout.php?provider=1');
}
// (which algorithm the provider signs with, for $oidc_algorithms: see README.md)
error_log("todo: login of user ".$login['user_id']." (ID token signed with ".$result['algorithm'].")");
todoStartLogin($login['user_id'], $result['id_token']);
header('Location: '.$return, true, 302);
