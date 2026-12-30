<?php
// The lists of the user (the tabs): their own ones in their order, then those which others shared with them (by
// owner and name). For each: the user's role ("owner", "manager", "editor" or "viewer"), the name of the owner (null
// for their own lists), whether it is shared (has members or pending invitations), and its revision (counted up by
// every change of its entries: the page loads them again when it changed, see js/load.js). The header
// X-Todo-Shared-Entries says what changes the entries shared with the user one by one ("<number>-<revision>", see
// sharedEntriesRevision() in db.php; "0-0" if there are none).
// (makes failRequest() answer with JSON, see response.php)
const TODO_API_REQUEST = true;
require("db.php");
$db = todoDb();
$userId = (int)todoUserId();
header("X-Todo-Shared-Entries: ".sharedEntriesRevision($db, $userId));
$accessible = accessibleListIdsSql($db, $userId);
$sql = "SELECT l.id, l.name, l.revision, l.user_id, IF(u.name <> '', u.name, COALESCE(u.email, '')) AS owner_name, ".
    listShareRoleSql("l.id")." AS share_role, ".
    "(EXISTS (SELECT 1 FROM list_share s2 WHERE s2.list_id=l.id) OR EXISTS (SELECT 1 FROM list_invite i WHERE i.list_id=l.id)) AS shared ".
    "FROM list l JOIN users u ON u.id=l.user_id WHERE l.id IN (".$accessible[0].") ".
    "ORDER BY l.user_id<>?, IF(l.user_id=?, l.position, 0), IF(l.user_id=?, l.id, 0), owner_name, l.name, l.id";
$params = array_merge(array($userId, $userId), $accessible[1], array($userId, $userId, $userId));
$lists = array();
$qResult = dbExec($db, $sql, $params)->get_result();
while ($row = $qResult->fetch_assoc()) {
    $own = (int)$row['user_id'] === $userId;
    $lists[] = array(
        'id' => (int)$row['id'],
        'name' => $row['name'],
        'role' => LIST_ROLE_NAMES[$own ? LIST_ROLE_OWNER : (int)$row['share_role']],
        'owner' => $own ? null : $row['owner_name'],
        'shared' => (bool)$row['shared'],
        'revision' => (int)$row['revision'],
    );
}
sendJson(json_encode($lists));
