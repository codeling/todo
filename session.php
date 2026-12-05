<?php
// The session: who is logged in (see login.php and oidc-callback.php), and the CSRF token of the pages.
require_once(__DIR__."/webauth/webauth.php");
require_once(__DIR__."/queries/db-connect.php");
require_once(__DIR__."/queries/response.php");

// whether the HTTPS checks believe X-Forwarded-Proto: it is set by the client
// unless a proxy overwrites it, so it is only believed if $trust_forwarded_proto
// is set in config.php (only do that if the web server can only be reached through
// the proxy which terminates TLS)
function todoTrustsForwardedProto() {
    return todoConfig('trust_forwarded_proto') === true;
}

// seconds a login is valid ($session_max_age, default 7 days); afterwards the user is sent to the provider
// again (usually without having to enter anything, the provider still knows the user)
function todoSessionMaxAge() {
    $maxAge = todoConfig('session_max_age', 7 * 86400);
    return is_int($maxAge) && $maxAge > 0 ? $maxAge : 7 * 86400;
}

function todoStartSession($readOnly) {
    if (session_status() === PHP_SESSION_ACTIVE) {
        return;
    }
    session_name("todo_session");
    // a request without session cookie has no login and cannot carry a valid token: don't create a session for it
    if ($readOnly && !isset($_COOKIE[session_name()])) {
        return;
    }
    // never accept a session ID which the server did not create
    ini_set('session.use_strict_mode', '1');
    // the session files must be kept as long as the login is valid (PHP's default is 24 minutes)
    ini_set('session.gc_maxlifetime', (string)todoSessionMaxAge());
    // keep the Cache-Control header of todo-core.php, PHP would replace it when the session starts
    session_cache_limiter('');
    // The cookie is kept as long as the login is valid (also when the browser, or the app on the home screen of a
    // phone, is closed). SameSite=Lax, not Strict: the provider sends the browser back from another site
    // (oidc-callback.php), and the browser would leave a Strict cookie out of that request and of the redirect after
    // it. Lax cookies are sent with top-level navigations only; every request which changes data needs the CSRF token.
    session_set_cookie_params(WebAuth\Session::cookieParams($_SERVER, todoSessionMaxAge(), 'Lax', todoTrustsForwardedProto()));
    session_start($readOnly ? array('read_and_close' => true) : array());
}

// The ID of the user who is logged in, from the session (null if nobody is, or the login expired). Only the
// session is checked: todoUserId() in queries/db.php also checks that the user exists and is not disabled.
function todoSessionUserId() {
    static $userId = false;
    if ($userId !== false) {
        return $userId;
    }
    todoStartSession(true);
    $userId = null;
    if (isset($_SESSION['user_id'], $_SESSION['login_at']) && is_int($_SESSION['user_id']) && is_int($_SESSION['login_at'])
        && time() - $_SESSION['login_at'] < todoSessionMaxAge()) {
        $userId = $_SESSION['user_id'];
    }
    return $userId;
}

// After a login: a new session ID (against session fixation), the user, and a new CSRF token. The ID token
// is kept for the logout at the provider (logout.php). The pending login (login.php) is dropped.
function todoStartLogin($userId, $idToken) {
    todoStartSession(false);
    session_regenerate_id(true);
    $_SESSION = array(
        'user_id' => (int)$userId,
        'login_at' => time(),
        'id_token' => $idToken,
        'csrf' => WebAuth\Csrf::newToken(),
    );
    session_write_close();
}

// Ends the session (logout, or a user who may not log in any more); returns the ID token of the login (null if there
// was none)
function todoEndSession() {
    todoStartSession(false);
    $idToken = isset($_SESSION['id_token']) && is_string($_SESSION['id_token']) ? $_SESSION['id_token'] : null;
    $_SESSION = array();
    $params = session_get_cookie_params();
    session_destroy();
    if (!headers_sent()) {
        setcookie(session_name(), '', array('expires' => 1, 'path' => $params['path'], 'secure' => $params['secure'],
            'httponly' => $params['httponly'], 'samesite' => $params['samesite']));
    }
    return $idToken;
}

// token for the page, created on first use
function csrfToken() {
    todoStartSession(false);
    if (empty($_SESSION['csrf'])) {
        $_SESSION['csrf'] = WebAuth\Csrf::newToken();
    }
    $token = $_SESSION['csrf'];
    session_write_close();
    return $token;
}

// whether the request carries the token of the session (header X-CSRF-Token)
function todoHasValidCsrfToken() {
    todoStartSession(true);
    $token = isset($_SERVER['HTTP_X_CSRF_TOKEN']) ? $_SERVER['HTTP_X_CSRF_TOKEN'] : '';
    return WebAuth\Csrf::isValid(isset($_SESSION['csrf']) ? $_SESSION['csrf'] : null, $token);
}

// for requests that modify data: must be POST and carry the page's token; refused with a
// JSON error (405 or 403) like the endpoints do it
function requirePostWithCsrf() {
    if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
        header('Allow: POST');
        require_once(__DIR__."/lang.php");
        exitWithError(405, TodoLang::_("METHOD_NOT_ALLOWED"));
    }
    if (!todoHasValidCsrfToken()) {
        require_once(__DIR__."/lang.php");
        exitWithError(403, TodoLang::_("INVALID_CSRF_TOKEN"));
    }
}
