<?php
// first: it hides PHP errors (also of loading config.php) and authenticates
require_once(__DIR__."/../todo-core.php");

// log details server-side only, don't leak them to the client; an endpoint (TODO_API_REQUEST is
// defined, see response.php) answers with a JSON error, a page (statistics.php) with plain text
/** @return never */
function failRequest($detail) {
    error_log("todo: ".$detail);
    if (defined('TODO_API_REQUEST')) {
        exitWithError(500, TodoLang::_("DATABASE_ERROR"));
    }
    if (!headers_sent()) {
        http_response_code(500);
    }
    echo TodoLang::_("DATABASE_ERROR");
    exit;
}

set_exception_handler(function($e) {
    failRequest(get_class($e).": ".$e->getMessage()." in ".$e->getFile().":".$e->getLine());
});

// make mysqli throw on errors (default since PHP 8.1, explicit for older versions):
mysqli_report(MYSQLI_REPORT_ERROR | MYSQLI_REPORT_STRICT);
require_once(__DIR__."/db-connect.php");
require_once(__DIR__."/limits.php");

// the database connection of this request, opened on first use (the pages and endpoints keep it
// in $db and pass it to the functions below)
function todoDb() {
    static $db = null;
    if ($db === null) {
        $db = todoDbConnect(todoConfig('db_host'), todoConfig('db_user'), todoConfig('db_password'),
            todoConfig('db_database'), todoConfig('db_ssl'));
    }
    return $db;
}

// number of characters (not bytes), as the database counts the length of a varchar
function charLength($str) {
    return preg_match_all('/./su', $str);
}

// POST parameter as string ('' if missing); text is stored as sent, so the request is refused if
// it is not valid UTF-8 (the database would refuse it, or cut it off with other settings)
function postParam($name) {
    if (!isset($_POST[$name]) || !is_string($_POST[$name])) {
        return '';
    }
    if (preg_match('//u', $_POST[$name]) !== 1) {
        rejectRequest(422, "INVALID_PARAMETERS");
    }
    return $_POST[$name];
}

// run a prepared statement; all parameters are bound as strings (NULL stays NULL)
function dbExec($db, $sql, $params = array()) {
    $stmt = $db->prepare($sql);
    if (count($params) > 0) {
        $stmt->bind_param(str_repeat("s", count($params)), ...$params);
    }
    $stmt->execute();
    return $stmt;
}

// only for static SQL without any parameters:
function dbQuery($db, $sql) {
    return $db->query($sql);
}

// runs $fn() in one transaction: commits and returns its result, or rolls back and rethrows if it
// throws (the exception handler then answers 500). The checks which can stop the request with
// rejectRequest() belong before it: that exit leaves the transaction open, and the database only
// rolls it back when the connection closes. $fn may call $db->rollback() itself to discard its
// changes without an error; the commit afterwards does nothing.
function withTransaction($db, $fn) {
    $db->begin_transaction();
    try {
        $result = $fn();
        $db->commit();
        return $result;
    } catch (Throwable $e) {
        $db->rollback();
        throw $e;
    }
}

// the rows of a query as JSON
function jsonQueryResults($db, $sql, $params = array())
{
    $qResult = dbExec($db, $sql, $params)->get_result();
    $allResults = array();
    while ($stuff = $qResult->fetch_object())
    {
        $allResults[] = $stuff;
    }
    return json_encode($allResults);
}

// stop with the (translated) message of a language key; for requests which are refused (the
// database error has its own function above). The status says why: 403 the data belongs to somebody
// else, 409 the request conflicts with the current state of the data, 422 the input is invalid.
/** @return never */
function rejectRequest($status, $langKey) {
    exitWithError($status, TodoLang::_($langKey));
}

// stop with an error message unless exactly one row was changed (the result of a statement
// which is meant to change one row); the messages are language keys. Both are conflicts with the
// current state of the data (409): the row was changed or deleted meanwhile, or there are too many.
function requireSingleRow($affectedRows, $noneKey, $manyKey) {
    if ($affectedRows < 1) {
        rejectRequest(409, $noneKey);
    }
    if ($affectedRows > 1) {
        rejectRequest(409, $manyKey);
    }
}

// The ID of the user who is logged in (the session, see session.php), once per request checked against the
// database: a user who was disabled or deleted (scripts/users.php) is logged out at the next request
function todoUserId() {
    static $userId = null;
    if ($userId !== null) {
        return $userId;
    }
    $sessionUserId = todoSessionUserId();
    $row = $sessionUserId === null ? null :
        dbExec(todoDb(), "SELECT id FROM users WHERE id=? AND disabled=0", array($sessionUserId))->get_result()->fetch_row();
    if ($row === null) {
        // (the user was disabled or deleted after the login)
        todoEndSession();
        todoExitToLogin();
    }
    return $userId = (int)$row[0];
}

// The list the page starts with: the user's first list (the first tab). A user without lists (they were all handed
// over to another user with scripts/users.php) gets a new one, so there is always a list to enter entries into.
function todoFirstListId($db, $userId) {
    $row = dbExec($db, "SELECT id FROM list WHERE user_id=? ORDER BY position, id LIMIT 1", array((int)$userId))->get_result()->fetch_row();
    if ($row !== null) {
        return (int)$row[0];
    }
    dbExec($db, "INSERT INTO list (name, user_id) VALUES (?, ?)", array(TodoLang::_("DEFAULT_LIST_NAME"), (int)$userId));
    return (int)$db->insert_id;
}

// The role of a user in a list: the owner (list.user_id) may do everything; the others are members with the role of
// their share (list_share), directly or through a group of the provider; with several shares the highest one counts.
const LIST_ROLE_NONE = 0;
const LIST_ROLE_VIEWER = 1;
const LIST_ROLE_EDITOR = 2;
const LIST_ROLE_MANAGER = 3;
const LIST_ROLE_OWNER = 4;
// the names in the requests and answers of the endpoints (the owner is no role of a share)
const LIST_ROLE_NAMES = array(LIST_ROLE_VIEWER => 'viewer', LIST_ROLE_EDITOR => 'editor',
    LIST_ROLE_MANAGER => 'manager', LIST_ROLE_OWNER => 'owner');

// SQL: the highest role of the shares of the list $listExpr (a column or "?") for the user "?" (directly, and as a
// member of a group; NULL if there is none). Parameters: the user's ID, twice.
function listShareRoleSql($listExpr) {
    return "(SELECT MAX(s.role) FROM list_share s WHERE s.list_id=".$listExpr." AND ".
        "(s.user_id=? OR s.group_id IN (SELECT m.group_id FROM oidc_group_members m WHERE m.user_id=?)))";
}

// The lists in which the user has at least the role $minRole (own lists and shared ones), for "list_id IN (...)":
// the SQL of the list of their IDs and its parameters ("NULL" if there are none, which matches nothing). The IDs
// are read first, in a query of their own, and the queries of the entries get them as values: with a subquery
// instead, MySQL 8 reads all entries of the table (it does not make a semi-join of it once shares are part of it),
// MariaDB does not; with values, both read the entries of these lists by the index of list_id.
function accessibleListIdsSql($db, $userId, $minRole = LIST_ROLE_VIEWER) {
    $userId = (int)$userId;
    $sql = "SELECT id FROM list WHERE user_id=?";
    $params = array($userId);
    if ((int)$minRole < LIST_ROLE_OWNER) {
        $sql .= " UNION SELECT s.list_id FROM list_share s WHERE s.role>=? AND ".
            "(s.user_id=? OR s.group_id IN (SELECT m.group_id FROM oidc_group_members m WHERE m.user_id=?))";
        array_push($params, (int)$minRole, $userId, $userId);
    }
    $ids = array();
    foreach (dbExec($db, $sql, $params)->get_result()->fetch_all(MYSQLI_NUM) as $row) {
        $ids[] = (int)$row[0];
    }
    if (count($ids) === 0) {
        return array("NULL", array());
    }
    return array(implode(',', array_fill(0, count($ids), '?')), $ids);
}

// the role of the current user in the list (LIST_ROLE_NONE if the list does not exist or is not shared with them)
function listRole($db, $listId) {
    $userId = (int)todoUserId();
    $row = dbExec($db, "SELECT l.user_id, ".listShareRoleSql("l.id")." FROM list l WHERE l.id=?",
        array($userId, $userId, (int)$listId))->get_result()->fetch_row();
    if ($row === null) {
        return LIST_ROLE_NONE;
    }
    if ((int)$row[0] === $userId) {
        return LIST_ROLE_OWNER;
    }
    return $row[1] === null ? LIST_ROLE_NONE : (int)$row[1];
}

// Stops the request unless the current user has at least the role $minRole in the list: 403 "access denied" if the
// list is not theirs and not shared with them (which does not say whether it exists), 403 "your role does not allow
// this" if their role is too low. Returns the role.
function requireListRole($db, $listId, $minRole) {
    $role = listRole($db, $listId);
    if ($role === LIST_ROLE_NONE) {
        rejectRequest(403, "ACCESS_DENIED");
    }
    if ($role < (int)$minRole) {
        rejectRequest(403, "LIST_ROLE_TOO_LOW");
    }
    return $role;
}

// A change of the entries of the lists (or of their tags): their revision is counted up, which the pages of their
// members compare with the one of the entries they show (query-lists.php, query-todos.php, js/load.js). In a
// transaction, call it before the change: the row of the list is locked then for the rest of it, so that two
// transactions which insert into the same list (whose foreign key check locks the list row for reading) do not
// deadlock when they both want to write it afterwards.
function touchLists($db, $listIds) {
    $ids = array_values(array_unique(array_map('intval', $listIds)));
    if (count($ids) > 0) {
        dbExec($db, "UPDATE list SET revision=revision+1 WHERE id IN (".implode(',', array_fill(0, count($ids), '?')).")", $ids);
    }
}

// the same for the lists with entries which have the tag
function touchListsOfTag($db, $tagId) {
    dbExec($db, "UPDATE list SET revision=revision+1 WHERE id IN ".
        "(SELECT t.list_id FROM todo t JOIN todo_tags r ON r.todo_id=t.id WHERE r.tag_id=?)", array((int)$tagId));
}

// SQL: the highest role of the shares of the single entry $todoExpr (a column or "?") for the user "?" (directly, and as
// a member of a group; NULL if there is none): LIST_ROLE_VIEWER or LIST_ROLE_EDITOR. Parameters: the user's ID, twice.
function todoShareRoleSql($todoExpr) {
    return "(SELECT MAX(ts.role) FROM todo_share ts WHERE ts.todo_id=".$todoExpr." AND ".
        "(ts.user_id=? OR ts.group_id IN (SELECT tm.group_id FROM oidc_group_members tm WHERE tm.user_id=?)))";
}

// What the current user may do with an entry: null if it does not exist, else its list ("list_id"), their role in
// that list ("list_role", LIST_ROLE_NONE if it is not shared with them) and their role for the entry ("role": the
// higher one of the list's and of a share of the entry itself).
function todoAccess($db, $todoId) {
    $userId = (int)todoUserId();
    $row = dbExec($db, "SELECT t.list_id, l.user_id, ".listShareRoleSql("t.list_id").", ".todoShareRoleSql("t.id")." ".
        "FROM todo t JOIN list l ON l.id=t.list_id WHERE t.id=?",
        array($userId, $userId, $userId, $userId, (int)$todoId))->get_result()->fetch_row();
    if ($row === null) {
        return null;
    }
    $listRole = (int)$row[1] === $userId ? LIST_ROLE_OWNER : (int)$row[2];
    return array('list_id' => (int)$row[0], 'list_role' => $listRole, 'role' => max($listRole, (int)$row[3]));
}

// The same for an entry: its role (see todoAccess()), or with $listRole the role in its list only, for what only the
// members of its list may do (move, trash and share it): someone it is shared with alone gets 403 "your role does not
// allow this". Returns the ID of the entry's list.
function requireTodoRole($db, $todoId, $minRole, $listRole = false) {
    $access = todoAccess($db, $todoId);
    if ($access === null || $access['role'] === LIST_ROLE_NONE) {
        rejectRequest(403, "ACCESS_DENIED");
    }
    if (($listRole ? $access['list_role'] : $access['role']) < (int)$minRole) {
        // (someone who is no member of its list has a role for the entry only)
        rejectRequest(403, $access['list_role'] === LIST_ROLE_NONE ? "ENTRY_ROLE_TOO_LOW" : "LIST_ROLE_TOO_LOW");
    }
    return $access['list_id'];
}

// The shares and invitations of the entries which $where (SQL about todo_id, with $params) selects are removed (when
// they move to another list).
function dropEntryShares($db, $where, $params) {
    dbExec($db, "DELETE FROM todo_share WHERE ".$where, $params);
    dbExec($db, "DELETE FROM todo_invite WHERE ".$where, $params);
}

// The entries shared one by one with the user (directly or with one of their groups; none of their lists, own or
// shared, which they see anyway), with their role for them: the SQL of "SELECT todo_id, role" and its parameters.
function sharedEntriesSql($db, $userId) {
    $lists = accessibleListIdsSql($db, $userId);
    return array("SELECT ts.todo_id, MAX(ts.role) AS role FROM todo_share ts JOIN todo st ON st.id=ts.todo_id ".
        "WHERE (ts.user_id=? OR ts.group_id IN (SELECT tm.group_id FROM oidc_group_members tm WHERE tm.user_id=?)) ".
        "AND st.list_id NOT IN (".$lists[0].") GROUP BY ts.todo_id",
        array_merge(array((int)$userId, (int)$userId), $lists[1]));
}

// What changes the entries shared one by one with the user: their number and the revisions of their lists (each
// change of them, and of their shares, counts up the revision of the list, see touchLists()), as a string which the
// page compares (query-lists.php, query-todos.php?view=shared).
function sharedEntriesRevision($db, $userId) {
    $shared = sharedEntriesSql($db, $userId);
    $row = dbExec($db, "SELECT COUNT(*), COALESCE(SUM(l.revision), 0) FROM (".$shared[0].") se ".
        "JOIN todo t ON t.id=se.todo_id JOIN list l ON l.id=t.list_id WHERE t.deleted=0", $shared[1])->get_result()->fetch_row();
    return (int)$row[0].'-'.(int)$row[1];
}

// stop with an error message unless the given tag belongs to the current user (the tags of an entry are those of
// the owner of its list, see updateTags())
function requireOwnTag($db, $tag_id) {
    $qResult = dbExec($db, "SELECT 1 FROM tags WHERE id=? AND user_id=?", array((int)$tag_id, (int)todoUserId()))->get_result();
    if ($qResult->num_rows < 1) {
        rejectRequest(403, "ACCESS_DENIED");
    }
}
