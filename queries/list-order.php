<?php
    // the order of the user's lists (the tabs): ids is the comma-separated list of all of them, the first one first
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("lists.php");
    $ids = listIdsParam('ids');
    $userId = todoUserId();
    $changed = withTransaction($db, function () use ($db, $userId, $ids) {
        $lists = lockUserLists($db, $userId);
        $sorted = $ids;
        sort($sorted);
        if ($sorted !== $lists) {
            // a list of another user, or not all lists: they were changed meanwhile (or the request is wrong)
            $db->rollback();
            return true;
        }
        foreach ($ids as $position => $id) {
            dbExec($db, "UPDATE list SET position=? WHERE id=?", array($position, $id));
        }
        return false;
    });
    if ($changed) {
        rejectRequest(409, "LISTS_CHANGED");
    }
    sendOk();
