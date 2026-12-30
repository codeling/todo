<?php
// Who shares a list (for its members, also viewers): the current user's id and role, the owner, the members (users and groups) with their roles, the
// pending invitations, and the shareable groups the current user is a member of (to
// choose from when sharing; empty if lists cannot be shared with groups).
// (makes failRequest() answer with JSON, see response.php)
const TODO_API_REQUEST = true;
require("db.php");
require("sharing.php");
$db = todoDb();
$listId = (int)(isset($_GET["list_id"]) ? $_GET["list_id"] : 0);
$role = requireListRole($db, $listId, LIST_ROLE_VIEWER);
list($members, $invites) = shareMembers($db, shareTarget('list', $listId));
sendJson(json_encode(array(
    'me' => (int)todoUserId(),
    'role' => LIST_ROLE_NAMES[$role],
    'owner' => shareOwner($db, $listId),
    'members' => $members,
    'invites' => $invites,
    'groups' => shareableGroupsOfUser($db),
    'groupSharing' => count(todoConfigList('oidc_shareable_groups')) > 0,
)));
