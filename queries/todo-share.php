<?php
    // Shares a single entry (managers and the owner of its list), like list-share.php a list: with a user by e-mail
    // address (or an invitation), or a group, as "viewer" or "editor"; with "id", the role of an existing share is
    // changed. Answers with what it became: "user", "invite" or "group".
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("sharing.php");
    $id = (int)postParam('todo_id');
    $target = shareTarget('todo', $id);
    $role = shareRoleParam('role', $target);
    $listId = requireTodoRole($db, $id, LIST_ROLE_MANAGER, true);
    if (postParam('id') !== '') {
        changeShareRole($db, $target, postParam('type'), postParam('id'), $role);
        touchLists($db, array($listId));
        sendOk(array('type' => postParam('type')));
        exit;
    }
    list($type, $name) = shareNameParams();
    $owner = dbExec($db, "SELECT user_id FROM list WHERE id=?", array($listId))->get_result()->fetch_row();
    $result = shareWith($db, $target, $type, $name, $role, (int)$owner[0]);
    if (is_array($result)) {
        rejectRequest($result[0], $result[1]);
    }
    // (the members of the list see that it is shared, the user it is shared with gets it: see sharedEntriesRevision())
    touchLists($db, array($listId));
    sendOk(array('type' => $result));
