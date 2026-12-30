<?php
    // Ends a share of a single entry (managers and the owner of its list): type "user" or "group" with the id of the
    // user or the group, or "invite" with the e-mail address of an invitation
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("sharing.php");
    $id = (int)postParam('todo_id');
    $listId = requireTodoRole($db, $id, LIST_ROLE_MANAGER, true);
    removeShare($db, shareTarget('todo', $id), postParam('type'));
    touchLists($db, array($listId));
    sendOk();
