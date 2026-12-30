<?php
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    $list_id = (int)postParam('list_id');
    // (deletes for good: more than trashing an entry, which editors may)
    requireListRole($db, $list_id, LIST_ROLE_MANAGER);
    dbExec($db, "DELETE FROM todo WHERE deleted=1 AND list_id=?", array($list_id));
    touchLists($db, array($list_id));
    sendOk();
