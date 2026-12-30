<?php
// The user accounts: who a login is (oidc-callback.php). Users are identified by the issuer and the subject of
// their OpenID Connect provider ("iss" and "sub" of the ID token), never by e-mail address or name, which can
// change. Include-only (needs db.php and oidc.php).

// limits of what a login brings along
const MAX_USER_NAME_LENGTH = 255;
const MAX_GROUPS_PER_USER = 200;

// the groups of the user, from the claim $oidc_groups_claim (default "groups"): a list of names, or one name
function todoClaimGroups($claims) {
    $claimName = todoConfig('oidc_groups_claim', 'groups');
    $value = is_string($claimName) && isset($claims[$claimName]) ? $claims[$claimName] : array();
    $groups = array();
    foreach (is_array($value) ? $value : array($value) as $group) {
        if (is_string($group) && $group !== '' && strlen($group) <= 255 && preg_match('//u', $group) === 1) {
            $groups[$group] = $group;
        }
    }
    return array_slice(array_values($groups), 0, MAX_GROUPS_PER_USER);
}

// a string claim (valid UTF-8, at most $maxLength characters, cut off), or null
function todoClaimString($claims, $name, $maxLength) {
    if (!isset($claims[$name]) || !is_string($claims[$name]) || $claims[$name] === '' || preg_match('//u', $claims[$name]) !== 1) {
        return null;
    }
    preg_match('/^.{0,'.(int)$maxLength.'}/us', $claims[$name], $m);
    return $m[0];
}

/**
 * The user of a login (the validated claims of the ID token and the userinfo endpoint): found by issuer and
 * subject, or the user who was created with the verified e-mail address of the login (scripts/users.php, or the
 * migration 018), or a new user. Updates name, e-mail, admin flag and groups, and makes sure the user has a list.
 *
 * @return array{user_id?: int, error?: string} the user's ID, or the language key of why the login is refused
 */
function todoLoginUser($db, $claims) {
    $groups = todoClaimGroups($claims);
    $allowedGroups = todoConfigList('oidc_allowed_groups');
    if (count($allowedGroups) > 0 && count(array_intersect($groups, $allowedGroups)) === 0) {
        return array('error' => 'LOGIN_NOT_ALLOWED');
    }
    $iss = $claims['iss'];
    $sub = $claims['sub'];
    $email = todoClaimString($claims, 'email', 320);
    if ($email !== null && filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
        $email = null;
    }
    // (some providers send the boolean as a string)
    $emailVerified = $email !== null && isset($claims['email_verified']) &&
        ($claims['email_verified'] === true || $claims['email_verified'] === 'true');
    $name = todoClaimString($claims, 'name', MAX_USER_NAME_LENGTH);
    if ($name === null) {
        $name = todoClaimString($claims, 'preferred_username', MAX_USER_NAME_LENGTH);
    }
    if ($name === null) {
        $name = $email !== null ? $email : '';
    }
    $adminGroups = todoConfigList('oidc_admin_groups');
    $isAdmin = count($adminGroups) > 0 ? (count(array_intersect($groups, $adminGroups)) > 0 ? 1 : 0) : null;

    $login = function () use ($db, $iss, $sub, $email, $emailVerified, $name, $isAdmin, $groups) {
        return withTransaction($db, function () use ($db, $iss, $sub, $email, $emailVerified, $name, $isAdmin, $groups) {
            $row = dbExec($db, "SELECT id, disabled FROM users WHERE iss=? AND sub=? FOR UPDATE", array($iss, $sub))
                ->get_result()->fetch_assoc();
            if ($row === null && $email !== null && $emailVerified) {
                // a user who was created with this e-mail address only: this login is that user from now on
                $row = dbExec($db, "SELECT id, disabled FROM users WHERE iss IS NULL AND sub IS NULL AND email=? ".
                    "ORDER BY id LIMIT 1 FOR UPDATE", array($email))->get_result()->fetch_assoc();
                if ($row !== null) {
                    dbExec($db, "UPDATE users SET iss=?, sub=? WHERE id=?", array($iss, $sub, $row['id']));
                }
            }
            if ($row === null) {
                dbExec($db, "INSERT INTO users (iss, sub, created_at) VALUES (?, ?, UTC_TIMESTAMP())", array($iss, $sub));
                $row = array('id' => $db->insert_id, 'disabled' => 0);
            }
            $userId = (int)$row['id'];
            if ((int)$row['disabled'] === 1) {
                $db->rollback();
                return array('error' => 'LOGIN_DISABLED');
            }
            dbExec($db, "UPDATE users SET email=?, email_verified=?, name=?, is_admin=COALESCE(?, is_admin), ".
                "last_login_at=UTC_TIMESTAMP() WHERE id=?", array($email, $emailVerified ? 1 : 0, $name, $isAdmin, $userId));
            todoSyncGroups($db, $userId, $groups);
            if ($email !== null && $emailVerified) {
                todoAcceptInvites($db, $userId, $email);
            }
            // every user has a list to start with
            todoFirstListId($db, $userId);
            return array('user_id' => $userId);
        });
    };
    try {
        return $login();
    } catch (mysqli_sql_exception $e) {
        // the first login of a user in two requests at the same time: the other one created the user
        if ($e->getCode() != 1062) {
            throw $e;
        }
        return $login();
    }
}

// The lists which were shared with the e-mail address before a user had it (list_invite, see list-share.php) are
// shared with the user who logs in with it, verified by the provider: an invitation becomes a share (with the higher
// role, if the user has one already; not for the owner of the list). Part of the transaction of the login.
function todoAcceptInvites($db, $userId, $email) {
    $invites = dbExec($db, "SELECT i.list_id, i.role, i.created_by, i.created_at, l.user_id FROM list_invite i ".
        "JOIN list l ON l.id=i.list_id WHERE i.email=? FOR UPDATE", array($email))->get_result()->fetch_all(MYSQLI_ASSOC);
    foreach ($invites as $invite) {
        if ((int)$invite['user_id'] === (int)$userId) {
            continue;
        }
        dbExec($db, "INSERT INTO list_share (list_id, user_id, role, created_by, created_at) VALUES (?, ?, ?, ?, ?) ".
            "ON DUPLICATE KEY UPDATE role=GREATEST(role, ?)", array($invite['list_id'], $userId, $invite['role'],
            $invite['created_by'], $invite['created_at'], $invite['role']));
    }
    if (count($invites) > 0) {
        dbExec($db, "DELETE FROM list_invite WHERE email=?", array($email));
    }
    // and the invitations to single entries
    $invites = dbExec($db, "SELECT i.todo_id, i.role, i.created_by, i.created_at, l.user_id FROM todo_invite i ".
        "JOIN todo t ON t.id=i.todo_id JOIN list l ON l.id=t.list_id WHERE i.email=? FOR UPDATE", array($email))->get_result()->fetch_all(MYSQLI_ASSOC);
    foreach ($invites as $invite) {
        if ((int)$invite['user_id'] === (int)$userId) {
            continue;
        }
        dbExec($db, "INSERT INTO todo_share (todo_id, user_id, role, created_by, created_at) VALUES (?, ?, ?, ?, ?) ".
            "ON DUPLICATE KEY UPDATE role=GREATEST(role, ?)", array($invite['todo_id'], $userId, $invite['role'],
            $invite['created_by'], $invite['created_at'], $invite['role']));
    }
    if (count($invites) > 0) {
        dbExec($db, "DELETE FROM todo_invite WHERE email=?", array($email));
    }
}

// the user is a member of exactly these groups (the provider knows them; the database only keeps what the last
// login said)
function todoSyncGroups($db, $userId, $groups) {
    $groupIds = array();
    foreach ($groups as $group) {
        dbExec($db, "INSERT INTO oidc_groups (name) VALUES (?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)", array($group));
        $groupIds[] = (int)$db->insert_id;
    }
    if (count($groupIds) > 0) {
        dbExec($db, "DELETE FROM oidc_group_members WHERE user_id=? AND group_id NOT IN (".
            implode(',', array_fill(0, count($groupIds), '?')).")", array_merge(array($userId), $groupIds));
        foreach ($groupIds as $groupId) {
            dbExec($db, "INSERT IGNORE INTO oidc_group_members (group_id, user_id) VALUES (?, ?)", array($groupId, $userId));
        }
    } else {
        dbExec($db, "DELETE FROM oidc_group_members WHERE user_id=?", array($userId));
    }
}
