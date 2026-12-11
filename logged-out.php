<?php
// The page after the logout (the provider sends the browser here: $oidc_post_logout_redirect_uri)
const TODO_PUBLIC_PAGE = true;
require_once(__DIR__."/todo-core.php");
exitWithMessagePage(200, TodoLang::_("LOGGED_OUT"), TodoLang::_("LOGGED_OUT_TEXT"), TodoLang::_("LOGIN_AGAIN"),
    todoBasePath().'/login.php');
