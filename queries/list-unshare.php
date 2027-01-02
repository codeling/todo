<?php
    // Ends a share of a list (managers and the owner): type "user" or "group" with the id of the user or the group,
    // or "invite" with the e-mail address of an invitation
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("sharing.php");
    $listId = (int)postParam('list_id');
    requireListRole($db, $listId, LIST_ROLE_MANAGER);
    removeShare($db, shareTarget('list', $listId), postParam('type'));
    sendOk();
