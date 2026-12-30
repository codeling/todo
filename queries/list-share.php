<?php
    // Shares a list (managers and the owner): with a user, named by their e-mail address, or with a group of the
    // provider (only those which $oidc_shareable_groups allows, see sharing.php), in a role. If the list is shared
    // with them already, the role is changed. An e-mail address which no user has yet (or only one who has not
    // verified it) becomes an invitation: the user who logs in with it, verified by the provider, gets the share
    // (see todoAcceptInvites() in accounts.php). Answers with what it became: "user", "invite" or "group".
    // With "id" instead of "name": the role of the existing share of that user or group is changed (the dialog
    // names members by their id: a user may have no e-mail address).
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("sharing.php");
    $listId = (int)postParam('list_id');
    $target = shareTarget('list', $listId);
    $role = shareRoleParam('role', $target);
    requireListRole($db, $listId, LIST_ROLE_MANAGER);
    if (postParam('id') !== '') {
        changeShareRole($db, $target, postParam('type'), postParam('id'), $role);
        sendOk(array('type' => postParam('type')));
        exit;
    }
    list($type, $name) = shareNameParams();
    $owner = dbExec($db, "SELECT user_id FROM list WHERE id=?", array($listId))->get_result()->fetch_row();
    $result = shareWith($db, $target, $type, $name, $role, (int)$owner[0]);
    if (is_array($result)) {
        rejectRequest($result[0], $result[1]);
    }
    sendOk(array('type' => $result));
