<?php
    // Someone an entry was shared with removes it from their entries shared with them (their own share; a share with
    // one of their groups stays, only a manager of its list can end it).
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("sharing.php");
    $id = (int)postParam('todo_id');
    $listId = requireTodoRole($db, $id, LIST_ROLE_VIEWER);
    leaveShare($db, shareTarget('todo', $id));
    touchLists($db, array($listId));
    sendOk();
