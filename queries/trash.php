<?php
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    $id = (int)postParam('id');
    // (only the members of its list: not someone it is shared with alone)
    $list_id = requireTodoRole($db, $id, LIST_ROLE_EDITOR, true);
    $trash = ((int)postParam('trash') == 1) ? 1 : 0;
    $version = (int)postParam('version');
    $stmt = dbExec($db, "UPDATE todo SET deleted=?, version=?+1 WHERE id=? AND version=?",
        array($trash, $version, $id, $version));
    requireSingleRow($stmt->affected_rows, "VERSION_CONFLICT", "MORE_THAN_ONE_ENTRY_CHANGED");
    touchLists($db, array($list_id));
    sendOk(array('version' => $version + 1));
