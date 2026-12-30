<?php
// (makes failRequest() answer with JSON, see response.php)
const TODO_API_REQUEST = true;
require("db.php");
$db = todoDb();
if (isset($_GET["view"]) && $_GET["view"] === 'shared') {
    // the tags of the entries shared with the user one by one (see query-todos.php; of the owners of their lists)
    $shared = sharedEntriesSql($db, todoUserId());
    sendJson(jsonQueryResults($db, "SELECT t.id, t.name, COUNT(r.todo_id) AS tagCount FROM tags t JOIN todo_tags r ON t.id=r.tag_id ".
        "JOIN todo i ON i.id=r.todo_id WHERE i.deleted=0 AND r.todo_id IN (SELECT se.todo_id FROM (".$shared[0].") se) ".
        "GROUP BY t.id ORDER BY tagCount DESC, t.name", $shared[1]));
    exit;
}
$list_id=(int)(isset($_GET["list_id"]) ? $_GET["list_id"] : 0);
requireListRole($db, $list_id, LIST_ROLE_VIEWER);
$sql = "SELECT id, name, COUNT(todo_id) AS tagCount FROM tags t ".
    "LEFT JOIN todo_tags r ON t.id=r.tag_id ".
	"WHERE EXISTS (SELECT 1 FROM todo i WHERE r.todo_id=i.id AND i.list_id=?)".
    "GROUP BY t.id ".
    "ORDER BY tagCount DESC, t.name";
sendJson(jsonQueryResults($db, $sql, array($list_id)));
