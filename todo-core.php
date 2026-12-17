<?php
class TodoConstants {
    const AppName = "Simple To Do List";
    const AppTitle = "To Do";
}
// PHP warnings and errors (which contain file paths) go to the log, not into the response;
// set before anything else is loaded, so that also a missing config.php or language file does not show them
ini_set('display_errors', '0');
header_remove('X-Powered-By');
require_once(__DIR__."/lang.php");
require_once(__DIR__."/session.php");
require_once(__DIR__."/webauth/webauth.php");
// URL of a local static file, with its modification time appended, so that
// browsers load the new version after an update instead of a cached one
// (for the ES modules of js/ only js/main.js gets it, the modules which it imports are
// checked by the browser each time because of the web server's Cache-Control: no-cache)
function assetUrl($file) {
    return $file."?v=".filemtime(__DIR__."/".$file);
}
// The icons are those of codeling/webicons (webicons/icons/*.svg, see webicons/README.md): shapes without colors,
// which a page shows as an inline SVG that uses the file (<use>), so that todo.css sets the color (also in the
// dark scheme). The version in the URL is the newest modification time of the files (one for all icons: js/html.js
// builds the same URLs with the number it gets from lang-js.php).
function iconVersion() {
    static $version = null;
    if ($version === null) {
        $version = 0;
        foreach (glob(__DIR__."/webicons/icons/*.svg") ?: array() as $file) {
            $version = max($version, (int)filemtime($file));
        }
    }
    return $version;
}
// an icon next to a text or inside a button which has a label of its own: hidden from assistive technology
function iconSvg($name, $class = '') {
    return '<svg class="icon icon-'.htmlspecialchars($name).($class !== '' ? ' '.htmlspecialchars($class) : '').
        '" viewBox="0 0 16 16" aria-hidden="true"><use href="webicons/icons/'.htmlspecialchars($name).'.svg?v='.iconVersion().'#i"/></svg>';
}
// a button with an icon; the label is its tooltip and its name for screen readers
function iconButton($id, $class, $icon, $label) {
    return '<button type="button" id="'.htmlspecialchars($id).'" class="iconButton '.htmlspecialchars($class).
        '" title="'.htmlspecialchars($label).'" aria-label="'.htmlspecialchars($label).'">'.iconSvg($icon).'</button>';
}
// The color scheme: the one of the system ("auto"), or the one which was chosen with the button of the pages
// ("light" or "dark"), kept in the cookie todo_theme (queries/theme.php sets it). The pages write the choice into
// the root element (data-theme), so they are drawn right from the start, also without a script.
const TODO_THEME_COOKIE = 'todo_theme';
const TODO_THEME_MODES = array('auto', 'light', 'dark');
// the background of the page in the two schemes, for the color of the browser's address bar on phones
// (the same as --page-bg in todo.css; tests/theme.test.js checks that)
const TODO_THEME_COLORS = array('light' => '#F8F8F8', 'dark' => '#1c1c1e');

function todoThemeMode() {
    $value = isset($_COOKIE[TODO_THEME_COOKIE]) ? $_COOKIE[TODO_THEME_COOKIE] : null;
    return (is_string($value) && in_array($value, TODO_THEME_MODES, true)) ? $value : 'auto';
}
// the attribute of the root element; nothing for "auto"
function themeHtmlAttribute() {
    $mode = todoThemeMode();
    return $mode === 'auto' ? '' : ' data-theme="'.$mode.'"';
}
// the elements of the head which tell the browser about the schemes: both are supported (so that form controls and
// scroll bars follow), and the color of the address bar for the scheme of the system; js/theme.js sets both
// colors to the chosen one if the visitor chose a scheme
function themeHeadHtml() {
    return '<meta name="color-scheme" content="light dark">'."\n".
        '    <meta name="theme-color" media="(prefers-color-scheme: light)" content="'.TODO_THEME_COLORS['light'].'">'."\n".
        '    <meta name="theme-color" media="(prefers-color-scheme: dark)" content="'.TODO_THEME_COLORS['dark'].'">';
}
// The button which changes the scheme: system, light, dark, and again. It has the icons of the three schemes, todo.css
// shows the one of the scheme in use, js/theme.js changes the choice (and the label, which says what is in use)
function themeButtonHtml() {
    $mode = todoThemeMode();
    $labels = array('auto' => TodoLang::_("THEME_AUTO"), 'light' => TodoLang::_("THEME_LIGHT"), 'dark' => TodoLang::_("THEME_DARK"));
    $attributes = '';
    foreach ($labels as $name => $label) {
        $attributes .= ' data-label-'.$name.'="'.htmlspecialchars($label).'"';
    }
    $icons = '';
    foreach (TODO_THEME_MODES as $name) {
        $icons .= iconSvg('theme-'.$name);
    }
    return '<button type="button" class="themeswitch" title="'.htmlspecialchars($labels[$mode]).'" aria-label="'.
        htmlspecialchars($labels[$mode]).'"'.$attributes.'>'.$icons.'</button>';
}
// The dialogs are <dialog> elements which are opened with showModal() (js/dialogs.js): the header has the title and
// the button to close it (js/dialogs.js closes the dialog of any element with data-dialog-close)
// (with $help, a toggle button before the close button shows the help texts of the fields, see formLineEndHtml())
function dialogHeaderHtml($titleId, $title, $help = false) {
    return '<div class="dialog_header"><h2 id="'.htmlspecialchars($titleId).'" class="dialog_title">'.htmlspecialchars($title).'</h2>'.
        ($help ? iconButton($titleId.'_help', 'toggleButton dialog_help', 'help', TodoLang::_("HELP_SHOW")) : '').
        '<button type="button" class="iconButton dialog_close" data-dialog-close title="'.htmlspecialchars(TodoLang::_("CLOSE")).
        '" aria-label="'.htmlspecialchars(TodoLang::_("CLOSE")).'">'.iconSvg('close').'</button></div>'.
        // (the messages which come while the dialog is open, see js/toast.js)
        '<div class="toasts dialog_toasts" aria-live="polite"></div>';
}
// A line of the form of a dialog: the label on the left, in front of the field(s), and the help text below them,
// which is only shown while the help button of the dialog is on (and as the tooltip of the line on hover):
//   formLineStartHtml(...) fields formLineEndHtml(...)
// The field with the ID $for is the one the label is for, and the help text is its description.
function formLineStartHtml($for, $label, $helpKey = null) {
    return '<div class="modify_line"'.($helpKey === null ? '' : ' title="'.htmlspecialchars(TodoLang::_($helpKey)).'"').'>'.
        '<label class="modify_desc" for="'.htmlspecialchars($for).'">'.htmlspecialchars($label).'</label><div class="modify_field">';
}
function formLineEndHtml($for, $helpKey = null) {
    return '</div>'.($helpKey === null ? '' :
        '<div class="modify_help" id="'.htmlspecialchars($for).'_help">'.htmlspecialchars(TodoLang::_($helpKey)).'</div>').'</div>';
}
// a button of the footer of a dialog: the label is its text, the icon is optional
function dialogButtonHtml($id, $class, $label, $icon = null) {
    return '<button type="button"'.($id === null ? '' : ' id="'.htmlspecialchars($id).'"').' class="dialogButton '.htmlspecialchars($class).'">'.
        ($icon === null ? '' : iconSvg($icon)).htmlspecialchars($label).'</button>';
}
// the button which closes the dialog without doing anything
function dialogCancelButtonHtml() {
    return '<button type="button" class="dialogButton" data-dialog-close>'.htmlspecialchars(TodoLang::_("CANCEL")).'</button>';
}
// The path of the application on the server, without a slash at the end ("" if it is at the root): the path of the
// requested script minus its path in the application (todo-core.php is in its root folder)
function todoBasePath() {
    $script = isset($_SERVER['SCRIPT_NAME']) && is_string($_SERVER['SCRIPT_NAME']) ? $_SERVER['SCRIPT_NAME'] : '/';
    $file = isset($_SERVER['SCRIPT_FILENAME']) && is_string($_SERVER['SCRIPT_FILENAME']) ? realpath($_SERVER['SCRIPT_FILENAME']) : false;
    $root = realpath(__DIR__);
    if ($file !== false && $root !== false && strpos($file, $root.DIRECTORY_SEPARATOR) === 0) {
        $inApp = str_replace(DIRECTORY_SEPARATOR, '/', substr($file, strlen($root)));
        if (substr($script, -strlen($inApp)) === $inApp) {
            return substr($script, 0, -strlen($inApp));
        }
    }
    return rtrim(dirname($script), '/');
}

// The address of a page of the application, e.g. todoAppUrl('oidc-callback.php'): scheme and host of the request (https
// unless $require_https is off and the request came over http)
function todoAppUrl($page) {
    $https = todoConfig('require_https') !== false || WebAuth\Https::isRequest($_SERVER, todoTrustsForwardedProto());
    $host = isset($_SERVER['HTTP_HOST']) && is_string($_SERVER['HTTP_HOST']) ? $_SERVER['HTTP_HOST'] : 'localhost';
    return ($https ? 'https' : 'http').'://'.$host.todoBasePath().'/'.$page;
}

// The page to show after the login: the path the user asked for, if it is one of this application (no other host,
// no "//"), else the start page
function todoReturnPath($path) {
    $base = todoBasePath().'/';
    if (is_string($path) && strpos($path, $base) === 0 && strpos($path, '//') === false && strpos($path, '\\') === false
        && preg_match('/[\x00-\x1f]/', $path) !== 1) {
        return $path;
    }
    return $base;
}

// Stops a request without a valid login: a page is sent to the login (login.php, which comes back to it),
// an endpoint (TODO_API_REQUEST) answers 401 with {"error": ..., "login": <address of login.php>}
function todoRequireLogin() {
    if (todoSessionUserId() === null) {
        todoExitToLogin();
    }
}

// Stops the request because there is no (valid) login, see todoRequireLogin()
/** @return never */
function todoExitToLogin() {
    if (defined('TODO_API_REQUEST')) {
        if (!headers_sent()) {
            http_response_code(401);
            header('Content-Type: application/json; charset=utf-8');
        }
        echo json_encode(array('error' => TodoLang::_("LOGIN_REQUIRED"), 'login' => todoBasePath().'/login.php'));
        exit;
    }
    $requested = isset($_SERVER['REQUEST_URI']) && is_string($_SERVER['REQUEST_URI']) ? $_SERVER['REQUEST_URI'] : '';
    header('Location: '.todoBasePath().'/login.php?return='.rawurlencode(todoReturnPath($requested)), true, 302);
    exit;
}

// A small page with a message and a link, for the login pages (login failed, not allowed, logged out)
/** @return never */
function exitWithMessagePage($status, $title, $message, $linkText = null, $linkHref = null) {
    if (!headers_sent()) {
        http_response_code($status);
        header('Content-Type: text/html; charset=utf-8');
    }
    echo '<!DOCTYPE html>'."\n".'<html lang="'.htmlspecialchars(todoConfig('language', 'en-US')).'"'.themeHtmlAttribute().'>'.
        '<head><meta charset="UTF-8">'.themeHeadHtml().'<title>'.htmlspecialchars($title.' - '.TodoConstants::AppName).'</title>'.
        '<meta name="viewport" content="width=device-width, initial-scale=1">'.
        '<link rel="stylesheet" type="text/css" href="'.htmlspecialchars(assetUrl("todo.css")).'">'.
        '<link rel="icon" href="todo.svg" type="image/svg+xml"></head>'.
        '<body><main class="todo_page messagePage"><h1>'.htmlspecialchars($title).'</h1><p>'.htmlspecialchars($message).'</p>'.
        ($linkText === null ? '' : '<p><a class="dialogButton" href="'.htmlspecialchars($linkHref).'">'.htmlspecialchars($linkText).'</a></p>').
        '</main></body></html>';
    exit;
}

// pages and data of the application (and the CSRF token) must not be kept by browsers or proxies
header("Cache-Control: private, no-store");
// neither inline scripts nor inline styles (style attributes and <style> elements): the statistics
// charts are SVG with attributes, jQuery UI and Tagify set styles with JavaScript (allowed)
header("Content-Security-Policy: default-src 'self'; style-src 'self'; ".
    "img-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
header("X-Content-Type-Options: nosniff");
header("X-Frame-Options: DENY");
header("Referrer-Policy: same-origin");

// Only over HTTPS: refuse to run if the request did not come over it (the session cookie would travel in
// cleartext), also if the web server setting which redirects to HTTPS is missing or ignored.
WebAuth\ServerAuth::guard(array(
    'require_https' => todoConfig('require_https') !== false,
    'require_auth' => false,
    'trust_forwarded_proto' => todoTrustsForwardedProto(),
    'log_prefix' => 'todo',
    'messages' => array(
        'https' => TodoLang::_("HTTPS_REQUIRED"),
    ),
));
// The users log in with OpenID Connect (login.php). Every page and endpoint needs the login, except the pages of
// the login itself, which define TODO_PUBLIC_PAGE.
if (!defined('TODO_PUBLIC_PAGE')) {
    todoRequireLogin();
}
