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
$owner = dbExec($db, "SELECT u.id, ".shareUserNameSql('u')." AS name, u.email FROM list l JOIN users u ON u.id=l.user_id WHERE l.id=?",
    array($listId))->get_result()->fetch_assoc();
$members = array();
$qResult = dbExec($db, "SELECT IF(s.user_id IS NULL, 'group', 'user') AS type, COALESCE(s.user_id, s.group_id) AS id, ".
    "IF(s.user_id IS NULL, g.name, ".shareUserNameSql('u').") AS name, u.email, s.role FROM list_share s ".
    "LEFT JOIN users u ON u.id=s.user_id LEFT JOIN oidc_groups g ON g.id=s.group_id WHERE s.list_id=? ".
    "ORDER BY s.user_id IS NULL, name, id", array($listId))->get_result();
while ($row = $qResult->fetch_assoc()) {
    $members[] = array('type' => $row['type'], 'id' => (int)$row['id'], 'name' => $row['name'],
        'email' => $row['type'] === 'user' ? $row['email'] : null, 'role' => LIST_ROLE_NAMES[(int)$row['role']]);
}
$invites = array();
$qResult = dbExec($db, "SELECT email, role FROM list_invite WHERE list_id=? ORDER BY email", array($listId))->get_result();
while ($row = $qResult->fetch_assoc()) {
    $invites[] = array('email' => $row['email'], 'role' => LIST_ROLE_NAMES[(int)$row['role']]);
}
$groups = array();
$qResult = dbExec($db, "SELECT g.name FROM oidc_groups g JOIN oidc_group_members m ON m.group_id=g.id WHERE m.user_id=? ORDER BY g.name",
    array(todoUserId()))->get_result();
while ($row = $qResult->fetch_row()) {
    if (isShareableGroup($row[0])) {
        $groups[] = $row[0];
    }
}
sendJson(json_encode(array(
    'me' => (int)todoUserId(),
    'role' => LIST_ROLE_NAMES[$role],
    'owner' => array('id' => (int)$owner['id'], 'name' => $owner['name'], 'email' => $owner['email']),
    'members' => $members,
    'invites' => $invites,
    'groups' => $groups,
    'groupSharing' => count(todoConfigList('oidc_shareable_groups')) > 0,
)));
