<?php
// Who shares a single entry (for everyone who sees it): the current user's id and role for the entry, whether they
// may share it (managers and the owner of its list), the owner of its list, the users and groups it is shared with one
// by one (the members of its list see it as well, see query-list-shares.php), the pending invitations, and the
// shareable groups the current user is a member of.
// (makes failRequest() answer with JSON, see response.php)
const TODO_API_REQUEST = true;
require("db.php");
require("sharing.php");
$db = todoDb();
$id = (int)(isset($_GET["todo_id"]) ? $_GET["todo_id"] : 0);
$access = todoAccess($db, $id);
if ($access === null || $access['role'] === LIST_ROLE_NONE) {
    rejectRequest(403, "ACCESS_DENIED");
}
list($members, $invites) = shareMembers($db, shareTarget('todo', $id));
sendJson(json_encode(array(
    'me' => (int)todoUserId(),
    'role' => LIST_ROLE_NAMES[$access['role']],
    'manage' => $access['list_role'] >= LIST_ROLE_MANAGER,
    'owner' => shareOwner($db, $access['list_id']),
    'members' => $members,
    'invites' => $invites,
    'groups' => shareableGroupsOfUser($db),
    'groupSharing' => count(todoConfigList('oidc_shareable_groups')) > 0,
)));
