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
    leaveShare($db, shareTarget('list', $listId));
    sendOk();
