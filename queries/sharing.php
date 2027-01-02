<?php
// Sharing lists and single entries: what list-share.php, list-unshare.php, list-leave.php, query-list-shares.php and
// their todo-* counterparts for entries share. Include-only (needs db.php). Who may do what: see LIST_ROLE_* in db.php.
require_once(__DIR__."/oidc.php");

// the number of members and invitations of a list or an entry: a number which none needs, so that a request cannot
// add members without end
const MAX_SHARES_PER_LIST = 200;
const MAX_SHARES_PER_ENTRY = 50;

// What is shared: a list or a single entry ($kind "list" or "todo"), as the tables of its shares and invitations, the
// highest role a share may give (an entry: editor), and its limit. (Only these fixed names become part of SQL.)
function shareTarget($kind, $id) {
    if ($kind === 'list') {
        return array('kind' => 'list', 'id' => (int)$id, 'shares' => 'list_share', 'invites' => 'list_invite',
            'column' => 'list_id', 'maxRole' => LIST_ROLE_MANAGER, 'max' => MAX_SHARES_PER_LIST);
    }
    return array('kind' => 'todo', 'id' => (int)$id, 'shares' => 'todo_share', 'invites' => 'todo_invite',
        'column' => 'todo_id', 'maxRole' => LIST_ROLE_EDITOR, 'max' => MAX_SHARES_PER_ENTRY);
}

// the message key of an error about the shares of the target: for an entry, its own text ("ENTRY_" before the key)
function shareError($target, $key) {
    return $target['kind'] === 'todo' ? "ENTRY_".$key : $key;
}

// the role of a share from its name in the POST parameter ("viewer", "editor" or "manager", up to the highest role a
// share of the target may give; a share never makes an owner); stops the request (422) if it is none of them
function shareRoleParam($name, $target) {
    $role = array_search(postParam($name), LIST_ROLE_NAMES, true);
    if ($role === false || $role === LIST_ROLE_OWNER || $role > $target['maxRole']) {
        rejectRequest(422, shareError($target, "INVALID_ROLE"));
    }
    return (int)$role;
}

// Whether lists may be shared with the group of the provider: $oidc_shareable_groups names those groups, and a name
// which ends with "*" all groups whose names start with the rest ("team-*"). None by default: the provider may
// have groups which the users should not see (they are shown in the dialog of a shared list).
function isShareableGroup($name) {
    foreach (todoConfigList('oidc_shareable_groups') as $pattern) {
        if (substr($pattern, -1) === '*') {
            $prefix = substr($pattern, 0, -1);
            if ($prefix !== '' && strncmp($name, $prefix, strlen($prefix)) === 0) {
                return true;
            }
        } elseif ($name === $pattern) {
            return true;
        }
    }
    return false;
}

// the name of a user to show: their name, or their e-mail address if they have none
function shareUserNameSql($alias) {
    return "IF(".$alias.".name <> '', ".$alias.".name, COALESCE(".$alias.".email, ''))";
}

// The type and name of a new share from the POST parameters (a user by e-mail address, or a group which may be
// shared with); stops the request (422) if they are not valid.
function shareNameParams() {
    $type = postParam('type');
    $name = trim(postParam('name'));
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
    return array($type, $name);
}

// Shares the target (see shareTarget()) with a user, named by their e-mail address, or a group, in $role; changes the
// role if it is shared with them already. An e-mail address which no user has (verified) becomes an invitation.
// $ownerId is the owner of the list (of the entry), who needs no share. Returns what it became ("user", "invite" or
// "group"), or array(status, message key) after a rollback. (It locks a row of the target first: requests which
// share it at the same time count one after the other.)
function shareWith($db, $target, $type, $name, $role, $ownerId) {
    $userId = todoUserId();
    return withTransaction($db, function () use ($db, $target, $type, $name, $role, $ownerId, $userId) {
        $lockSql = $target['kind'] === 'list' ? "SELECT 1 FROM list WHERE id=? FOR UPDATE" : "SELECT 1 FROM todo WHERE id=? FOR UPDATE";
        if (dbExec($db, $lockSql, array($target['id']))->get_result()->num_rows !== 1) {
            $db->rollback();
            return array(403, "ACCESS_DENIED");
        }
        $count = dbExec($db, "SELECT (SELECT COUNT(*) FROM ".$target['shares']." WHERE ".$target['column']."=?) + ".
            "(SELECT COUNT(*) FROM ".$target['invites']." WHERE ".$target['column']."=?)",
            array($target['id'], $target['id']))->get_result()->fetch_row();
        $values = "VALUES (?, ?, ?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE role=?";
        if ($type === 'group') {
            dbExec($db, "INSERT INTO oidc_groups (name) VALUES (?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)", array($name));
            $made = 'group';
            $inserted = dbExec($db, "INSERT INTO ".$target['shares']." (".$target['column'].", group_id, role, created_by, created_at) ".$values,
                array($target['id'], (int)$db->insert_id, $role, $userId, $role))->affected_rows;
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
                if ($memberId === (int)$ownerId) {
                    $db->rollback();
                    return array(422, shareError($target, "SHARE_WITH_OWNER"));
                }
                if ($memberId === (int)$userId) {
                    $db->rollback();
                    return array(422, "SHARE_WITH_SELF");
                }
                $made = 'user';
                $inserted = dbExec($db, "INSERT INTO ".$target['shares']." (".$target['column'].", user_id, role, created_by, created_at) ".$values,
                    array($target['id'], $memberId, $role, $userId, $role))->affected_rows;
            } else {
                $made = 'invite';
                $inserted = dbExec($db, "INSERT INTO ".$target['invites']." (".$target['column'].", email, role, created_by, created_at) ".$values,
                    array($target['id'], $name, $role, $userId, $role))->affected_rows;
            }
        }
        // (affected rows: 1 a new share, 2 or 0 the role of an existing one was changed or stayed)
        if ($inserted === 1 && (int)$count[0] >= $target['max']) {
            $db->rollback();
            return array(409, shareError($target, "TOO_MANY_SHARES"));
        }
        return $made;
    });
}

// Changes the role of the existing share of a user or a group ($type), named by their id: the dialog names members
// by their id (a user may have no e-mail address). Stops the request if there is none.
function changeShareRole($db, $target, $type, $memberId, $role) {
    if (($type !== 'user' && $type !== 'group') || !ctype_digit($memberId)) {
        rejectRequest(422, "INVALID_PARAMETERS");
    }
    if ($type === 'user' && (int)$memberId === (int)todoUserId()) {
        rejectRequest(422, "SHARE_WITH_SELF");
    }
    $column = $type === 'user' ? 'user_id' : 'group_id';
    $where = " WHERE ".$target['column']."=? AND ".$column."=?";
    $found = dbExec($db, "SELECT 1 FROM ".$target['shares'].$where, array($target['id'], (int)$memberId))->get_result()->num_rows;
    if ($found !== 1) {
        rejectRequest(409, shareError($target, "SHARE_NOT_FOUND"));
    }
    dbExec($db, "UPDATE ".$target['shares']." SET role=?".$where, array($role, $target['id'], (int)$memberId));
}

// Ends a share: type "user" or "group" with the id of the user or the group (POST "id"), or "invite" with the e-mail
// address of an invitation (POST "email"); stops the request if there is none.
function removeShare($db, $target, $type) {
    if ($type === 'user' || $type === 'group') {
        $column = $type === 'user' ? 'user_id' : 'group_id';
        $removed = dbExec($db, "DELETE FROM ".$target['shares']." WHERE ".$target['column']."=? AND ".$column."=?",
            array($target['id'], (int)postParam('id')))->affected_rows;
    } elseif ($type === 'invite') {
        $removed = dbExec($db, "DELETE FROM ".$target['invites']." WHERE ".$target['column']."=? AND email=?",
            array($target['id'], trim(postParam('email'))))->affected_rows;
    } else {
        rejectRequest(422, "INVALID_PARAMETERS");
    }
    requireSingleRow($removed, shareError($target, "SHARE_NOT_FOUND"), shareError($target, "SHARE_NOT_FOUND"));
}

// The current user ends their own share (a share with one of their groups stays: only a manager can end it, 409).
function leaveShare($db, $target) {
    $removed = dbExec($db, "DELETE FROM ".$target['shares']." WHERE ".$target['column']."=? AND user_id=?",
        array($target['id'], todoUserId()))->affected_rows;
    if ($removed < 1) {
        rejectRequest(409, shareError($target, "LEAVE_GROUP_SHARE"));
    }
}

// The members of the target (users and groups, with their roles) and its pending invitations, for the dialog of
// sharing: array(members, invites).
function shareMembers($db, $target) {
    $members = array();
    $qResult = dbExec($db, "SELECT IF(s.user_id IS NULL, 'group', 'user') AS type, COALESCE(s.user_id, s.group_id) AS id, ".
        "IF(s.user_id IS NULL, g.name, ".shareUserNameSql('u').") AS name, u.email, s.role FROM ".$target['shares']." s ".
        "LEFT JOIN users u ON u.id=s.user_id LEFT JOIN oidc_groups g ON g.id=s.group_id WHERE s.".$target['column']."=? ".
        "ORDER BY s.user_id IS NULL, name, id", array($target['id']))->get_result();
    while ($row = $qResult->fetch_assoc()) {
        $members[] = array('type' => $row['type'], 'id' => (int)$row['id'], 'name' => $row['name'],
            'email' => $row['type'] === 'user' ? $row['email'] : null, 'role' => LIST_ROLE_NAMES[(int)$row['role']]);
    }
    $invites = array();
    $qResult = dbExec($db, "SELECT email, role FROM ".$target['invites']." WHERE ".$target['column']."=? ORDER BY email",
        array($target['id']))->get_result();
    while ($row = $qResult->fetch_assoc()) {
        $invites[] = array('email' => $row['email'], 'role' => LIST_ROLE_NAMES[(int)$row['role']]);
    }
    return array($members, $invites);
}

// the shareable groups the current user is a member of (to choose from when sharing)
function shareableGroupsOfUser($db) {
    $groups = array();
    $qResult = dbExec($db, "SELECT g.name FROM oidc_groups g JOIN oidc_group_members m ON m.group_id=g.id WHERE m.user_id=? ORDER BY g.name",
        array(todoUserId()))->get_result();
    while ($row = $qResult->fetch_row()) {
        if (isShareableGroup($row[0])) {
            $groups[] = $row[0];
        }
    }
    return $groups;
}

// the owner of the list (of an entry) for the dialog
function shareOwner($db, $listId) {
    $owner = dbExec($db, "SELECT u.id, ".shareUserNameSql('u')." AS name, u.email FROM list l JOIN users u ON u.id=l.user_id WHERE l.id=?",
        array((int)$listId))->get_result()->fetch_assoc();
    return array('id' => (int)$owner['id'], 'name' => $owner['name'], 'email' => $owner['email']);
}
