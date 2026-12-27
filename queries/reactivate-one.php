<?php
    require(__DIR__."/endpoint.php");
    require("recurrence.php");
    $db = todoDb();
    $id = (int)postParam('id');
    requireTodoRole($db, $id, LIST_ROLE_EDITOR);
    if (!reactivateOne($db, $id)) {
        rejectRequest(409, "REACTIVATION_NOT_POSSIBLE");
    }
    sendOk(array('message' => TodoLang::_("REACTIVATED_ENTRY")));
