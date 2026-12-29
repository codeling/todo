<?php
    // A member leaves a list which was shared with them (their own share; a share with one of their groups stays,
    // only a manager can end it). The owner cannot leave their list.
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("sharing.php");
    $listId = (int)postParam('list_id');
    if (requireListRole($db, $listId, LIST_ROLE_VIEWER) === LIST_ROLE_OWNER) {
        rejectRequest(409, "OWNER_CANNOT_LEAVE");
    }
    $removed = dbExec($db, "DELETE FROM list_share WHERE list_id=? AND user_id=?", array($listId, todoUserId()))->affected_rows;
    if ($removed < 1) {
        rejectRequest(409, "LEAVE_GROUP_SHARE");
    }
    sendOk();
