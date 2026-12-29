<?php
    // Ends a share of a list (managers and the owner): type "user" or "group" with the id of the user or the group,
    // or "invite" with the e-mail address of an invitation
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("sharing.php");
    $listId = (int)postParam('list_id');
    $type = postParam('type');
    requireListRole($db, $listId, LIST_ROLE_MANAGER);
    if ($type === 'user' || $type === 'group') {
        $column = $type === 'user' ? 'user_id' : 'group_id';
        $removed = dbExec($db, "DELETE FROM list_share WHERE list_id=? AND ".$column."=?",
            array($listId, (int)postParam('id')))->affected_rows;
    } elseif ($type === 'invite') {
        $removed = dbExec($db, "DELETE FROM list_invite WHERE list_id=? AND email=?",
            array($listId, trim(postParam('email'))))->affected_rows;
    } else {
        rejectRequest(422, "INVALID_PARAMETERS");
    }
    requireSingleRow($removed, "SHARE_NOT_FOUND", "SHARE_NOT_FOUND");
    sendOk();
