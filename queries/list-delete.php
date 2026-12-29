<?php
    // Deletes a list with all its entries (open, completed and in the trash; their tags stay, they are the
    // owner's) and its shares. The request names the number of entries which the user agreed to delete (the dialog shows it,
    // from query-list-info.php): if there are others by now, nothing is deleted. The last list of a user is kept,
    // so that there is always one to enter entries into.
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("lists.php");
    $id = (int)postParam('id');
    $entries = postParam('entries');
    if (!ctype_digit($entries)) {
        rejectRequest(422, "INVALID_PARAMETERS");
    }
    // (only the owner: the members lose it as well)
    requireListRole($db, $id, LIST_ROLE_OWNER);
    $userId = todoUserId();
    $refused = withTransaction($db, function () use ($db, $userId, $id, $entries) {
        $lists = lockUserLists($db, $userId);
        if (!in_array($id, $lists, true)) {
            // (it was handed over to another user meanwhile, see scripts/users.php)
            $db->rollback();
            return array(403, "ACCESS_DENIED");
        }
        if (count($lists) < 2) {
            $db->rollback();
            return array(409, "LAST_LIST");
        }
        // (with the lock, an entry which was entered before is committed and counted, a later one waits and then
        // fails: its list is gone)
        $count = dbExec($db, "SELECT COUNT(*) FROM todo WHERE list_id=?", array($id))->get_result()->fetch_row();
        if ((int)$count[0] !== (int)$entries) {
            $db->rollback();
            return array(409, "LIST_CHANGED");
        }
        // (the entries, their tag assignments and recurringCopied go with it: the foreign keys cascade)
        dbExec($db, "DELETE FROM list WHERE id=?", array($id));
        return null;
    });
    if ($refused !== null) {
        rejectRequest($refused[0], $refused[1]);
    }
    sendOk(array('deleted' => (int)$entries));
