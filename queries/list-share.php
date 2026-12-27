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
    $type = postParam('type');
    $name = trim(postParam('name'));
    $role = shareRoleParam('role');
    requireListRole($db, $listId, LIST_ROLE_MANAGER);
    $memberId = postParam('id');
    if ($memberId !== '') {
        if (($type !== 'user' && $type !== 'group') || !ctype_digit($memberId)) {
            rejectRequest(422, "INVALID_PARAMETERS");
        }
        if ($type === 'user' && (int)$memberId === (int)todoUserId()) {
            rejectRequest(422, "SHARE_WITH_SELF");
        }
        $column = $type === 'user' ? 'user_id' : 'group_id';
        $found = dbExec($db, "SELECT 1 FROM list_share WHERE list_id=? AND ".$column."=?",
            array($listId, (int)$memberId))->get_result()->num_rows;
        if ($found !== 1) {
            rejectRequest(409, "SHARE_NOT_FOUND");
        }
        dbExec($db, "UPDATE list_share SET role=? WHERE list_id=? AND ".$column."=?", array($role, $listId, (int)$memberId));
        sendOk(array('type' => $type));
        exit;
    }
    if ($type === 'user') {
        if (charLength($name) > 320 || filter_var($name, FILTER_VALIDATE_EMAIL) === false) {
            rejectRequest(422, "INVALID_EMAIL");
        }
    } elseif ($type === 'group') {
        if ($name === '' || charLength($name) > 255 || !isShareableGroup($name)) {
            rejectRequest(422, "GROUP_NOT_SHAREABLE");
        }
    } else {
        rejectRequest(422, "INVALID_PARAMETERS");
    }
    $userId = todoUserId();
    $result = withTransaction($db, function () use ($db, $listId, $type, $name, $role, $userId) {
        // (the list locked: requests which share it at the same time count one after the other)
        $list = dbExec($db, "SELECT user_id FROM list WHERE id=? FOR UPDATE", array($listId))->get_result()->fetch_row();
        if ($list === null) {
            $db->rollback();
            return array(403, "ACCESS_DENIED");
        }
        $count = dbExec($db, "SELECT (SELECT COUNT(*) FROM list_share WHERE list_id=?) + (SELECT COUNT(*) FROM list_invite WHERE list_id=?)",
            array($listId, $listId))->get_result()->fetch_row();
        $values = "VALUES (?, ?, ?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE role=?";
        if ($type === 'group') {
            dbExec($db, "INSERT INTO oidc_groups (name) VALUES (?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)", array($name));
            $groupId = (int)$db->insert_id;
            $made = 'group';
            $inserted = dbExec($db, "INSERT INTO list_share (list_id, group_id, role, created_by, created_at) ".$values,
                array($listId, $groupId, $role, $userId, $role))->affected_rows;
        } else {
            // the users with this e-mail address: verified by the provider, or created with it (scripts/users.php),
            // who are bound to the first login with it verified; never one who only claims it
            $users = dbExec($db, "SELECT id FROM users WHERE email=? AND (email_verified=1 OR (iss IS NULL AND sub IS NULL)) ORDER BY id",
                array($name))->get_result()->fetch_all(MYSQLI_NUM);
            if (count($users) > 1) {
                $db->rollback();
                return array(409, "SHARE_EMAIL_AMBIGUOUS");
            }
            if (count($users) === 1) {
                $memberId = (int)$users[0][0];
                if ($memberId === (int)$list[0]) {
                    $db->rollback();
                    return array(422, "SHARE_WITH_OWNER");
                }
                if ($memberId === (int)$userId) {
                    $db->rollback();
                    return array(422, "SHARE_WITH_SELF");
                }
                $made = 'user';
                $inserted = dbExec($db, "INSERT INTO list_share (list_id, user_id, role, created_by, created_at) ".$values,
                    array($listId, $memberId, $role, $userId, $role))->affected_rows;
            } else {
                $made = 'invite';
                $inserted = dbExec($db, "INSERT INTO list_invite (list_id, email, role, created_by, created_at) ".$values,
                    array($listId, $name, $role, $userId, $role))->affected_rows;
            }
        }
        // (affected rows: 1 a new share, 2 or 0 the role of an existing one was changed or stayed)
        if ($inserted === 1 && (int)$count[0] >= MAX_SHARES_PER_LIST) {
            $db->rollback();
            return array(409, "TOO_MANY_SHARES");
        }
        return $made;
    });
    if (is_array($result)) {
        rejectRequest($result[0], $result[1]);
    }
    sendOk(array('type' => $result));
