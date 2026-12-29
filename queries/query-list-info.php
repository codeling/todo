<?php
// what the dialog of a list shows: the number of its entries (all of them: open, completed and in the trash, as
// list-delete.php deletes them) and of the open ones
// (makes failRequest() answer with JSON, see response.php)
const TODO_API_REQUEST = true;
require("db.php");
$db = todoDb();
$list_id = (int)(isset($_GET["list_id"]) ? $_GET["list_id"] : 0);
requireListRole($db, $list_id, LIST_ROLE_VIEWER);
$row = dbExec($db, "SELECT COUNT(*), COALESCE(SUM(completed=0 AND deleted=0), 0) FROM todo WHERE list_id=?",
    array($list_id))->get_result()->fetch_row();
sendJson(json_encode(array('entries' => (int)$row[0], 'open' => (int)$row[1])));
