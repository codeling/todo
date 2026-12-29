<?php
// Sharing lists: the checks which list-share.php, list-unshare.php, list-leave.php and query-list-shares.php share.
// Include-only (needs db.php). Who may do what in a list: see LIST_ROLE_* in db.php.
require_once(__DIR__."/oidc.php");

// the number of members and invitations of a list: a number which no list needs, so that a request cannot add
// members without end
const MAX_SHARES_PER_LIST = 200;

// the role of a share from its name in the POST parameter ("viewer", "editor" or "manager"; a share never makes an
// owner); stops the request (422) if it is none of them
function shareRoleParam($name) {
    $role = array_search(postParam($name), LIST_ROLE_NAMES, true);
    if ($role === false || $role === LIST_ROLE_OWNER) {
        rejectRequest(422, "INVALID_ROLE");
    }
    return (int)$role;
}

// Whether lists may be shared with the group of the provider: $oidc_shareable_groups names those groups, and a name
// which ends with "*" all groups whose names start with the rest ("team-*"). None by default: the provider may
// have groups which the users should not see (they are shown in the dialog of a shared list).
function isShareableGroup($name) {
    foreach (todoConfigList('oidc_shareable_groups') as $pattern) {
        if (substr($pattern, -1) === '*') {
            $prefix = substr($pattern, 0, -1);
            if ($prefix !== '' && strncmp($name, $prefix, strlen($prefix)) === 0) {
                return true;
            }
        } elseif ($name === $pattern) {
            return true;
        }
    }
    return false;
}

// the name of a user to show: their name, or their e-mail address if they have none
function shareUserNameSql($alias) {
    return "IF(".$alias.".name <> '', ".$alias.".name, COALESCE(".$alias.".email, ''))";
}
