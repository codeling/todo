<?php
    // The entries of a list (list_id), or with view=shared those which others shared with the current user one by one
    // (not those of lists they see anyway): completed ones of the last "age" days, and with incomplete=true also those
    // which start later. In a list, an entry has "shared": true if it is shared one by one (or has invitations), and
    // "role" if the current user's role for it is higher than in the list (an entry shared with them as editor in a
    // list they view); in the shared view every entry has "role" and "owner" (the name of the owner of its list).
    // (makes failRequest() answer with JSON, see response.php)
    const TODO_API_REQUEST = true;
    require("db.php");
    $db = todoDb();
    require("todo-list-query.php");

    $incomplete = isset($_GET["incomplete"])? $_GET["incomplete"] === 'true': false;
    $age = isset($_GET["age"])? (int)$_GET["age"]: 0;
    $userId = (int)todoUserId();
    $sharedView = isset($_GET["view"]) && $_GET["view"] === 'shared';
    if ($sharedView) {
        // (what the page compares with sharedEntriesRevision() in query-lists.php: read before the entries, like the
        // revision of a list below)
        header("X-Todo-List-Revision: ".sharedEntriesRevision($db, $userId));
        $shared = sharedEntriesSql($db, $userId);
        $entriesSql = "todo.deleted = 0 AND todo.id IN (SELECT se.todo_id FROM (".$shared[0].") se)";
        $params = array_merge($shared[1], array($age));
    } else {
        $list_id = (int)(isset($_GET["list_id"]) ? $_GET["list_id"] : 0);
        $listRole = requireListRole($db, $list_id, LIST_ROLE_VIEWER);
        // the revision of the list (see touchLists() in db.php), read before the entries: a change after it is in a later
        // revision, which the page then sees in query-lists.php (js/load.js)
        $revision = dbExec($db, "SELECT revision FROM list WHERE id=?", array($list_id))->get_result()->fetch_row();
        header("X-Todo-List-Revision: ".(int)$revision[0]);
        $entriesSql = "todo.list_id = ?";
        $params = array($list_id, $age);
    }
    $todos = array();
    $qResult = dbExec($db, todoListQuery($incomplete, $entriesSql), $params)->get_result();
    while ($todo = $qResult->fetch_object())
    {
        // the tags are a JSON array, not a string which has to be split (and which would be cut
        // by group_concat_max_len)
        $todo->tags = array();
        $todos[$todo->id] = $todo;
    }
    $qResult = dbExec($db, todoTagsQuery($incomplete, $entriesSql), $params)->get_result();
    while ($tag = $qResult->fetch_object())
    {
        // (an entry which was created or moved between the two queries is not in the list)
        if (isset($todos[$tag->todo_id])) {
            $todos[$tag->todo_id]->tags[] = $tag->name;
        }
    }
    if ($sharedView) {
        // the role of the user and the owner of the list of each entry
        $qResult = dbExec($db, "SELECT se.todo_id, se.role, IF(u.name <> '', u.name, COALESCE(u.email, '')) AS owner FROM (".$shared[0].") se ".
            "JOIN todo t ON t.id=se.todo_id JOIN list l ON l.id=t.list_id JOIN users u ON u.id=l.user_id", $shared[1])->get_result();
        while ($row = $qResult->fetch_assoc()) {
            if (isset($todos[$row['todo_id']])) {
                $todos[$row['todo_id']]->role = LIST_ROLE_NAMES[(int)$row['role']];
                $todos[$row['todo_id']]->owner = $row['owner'];
            }
        }
    } else {
        // the entries of the list which are shared one by one (read from the shares: there are few, and the index of
        // their todo_id finds the entry)
        $qResult = dbExec($db, "SELECT s.todo_id FROM todo_share s JOIN todo t ON t.id=s.todo_id WHERE t.list_id=? ".
            "UNION SELECT i.todo_id FROM todo_invite i JOIN todo t ON t.id=i.todo_id WHERE t.list_id=?", array($list_id, $list_id))->get_result();
        while ($row = $qResult->fetch_row()) {
            if (isset($todos[$row[0]])) {
                $todos[$row[0]]->shared = true;
            }
        }
        // and those which are shared with a viewer of the list as editor
        if ($listRole < LIST_ROLE_EDITOR) {
            $qResult = dbExec($db, "SELECT t.id, ".todoShareRoleSql("t.id")." AS role FROM todo_share s JOIN todo t ON t.id=s.todo_id ".
                "WHERE t.list_id=? AND (s.user_id=? OR s.group_id IN (SELECT m.group_id FROM oidc_group_members m WHERE m.user_id=?))",
                array($userId, $userId, $list_id, $userId, $userId))->get_result();
            while ($row = $qResult->fetch_assoc()) {
                if (isset($todos[$row['id']]) && (int)$row['role'] > $listRole) {
                    $todos[$row['id']]->role = LIST_ROLE_NAMES[(int)$row['role']];
                }
            }
        }
    }
    sendJson(json_encode(array_values($todos)));
