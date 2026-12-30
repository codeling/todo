<?php
    // Moves all entries of a list (open, completed and in the trash) to another list, and with delete=1 deletes the
    // list afterwards: two lists become one. Moving them out of a list needs the manager role (deleting it the
    // owner), moving them in the editor role, as for single entries. Entries which move to a list of another owner
    // get that owner's tags of the same names (the tags are the owner's, see updateTags()). Every moved entry gets a
    // new version, so that a page which still shows it in the old list cannot move it back by saving it.
    require(__DIR__."/endpoint.php");
    $db = todoDb();
    require("lists.php");
    require("tags.php");
    $id = (int)postParam('id');
    $targetId = (int)postParam('target_id');
    $delete = postParam('delete');
    if ($delete !== '' && $delete !== '0' && $delete !== '1') {
        rejectRequest(422, "INVALID_PARAMETERS");
    }
    if ($id === $targetId) {
        rejectRequest(422, "SAME_LIST");
    }
    requireListRole($db, $id, $delete === '1' ? LIST_ROLE_OWNER : LIST_ROLE_MANAGER);
    requireListRole($db, $targetId, LIST_ROLE_EDITOR);
    $userId = todoUserId();
    $result = withTransaction($db, function () use ($db, $userId, $id, $targetId, $delete) {
        // The two lists, and the user's own ones (to keep their last list), locked: no entry is entered into them
        // meanwhile; one which was entered before is moved, a later one waits, and then finds the list gone if it is
        // deleted. (one statement, in the order of the ids: two requests lock in the same order)
        $rows = dbExec($db, "SELECT id, user_id FROM list WHERE id IN (?, ?) OR user_id=? ORDER BY id FOR UPDATE",
            array($id, $targetId, $userId))->get_result()->fetch_all(MYSQLI_ASSOC);
        $owners = array();
        $ownLists = 0;
        foreach ($rows as $row) {
            $owners[(int)$row['id']] = (int)$row['user_id'];
            $ownLists += (int)$row['user_id'] === (int)$userId ? 1 : 0;
        }
        if (!isset($owners[$id]) || !isset($owners[$targetId])) {
            // (deleted meanwhile)
            $db->rollback();
            return array(403, "ACCESS_DENIED");
        }
        if ($delete === '1' && $ownLists < 2) {
            $db->rollback();
            return array(409, "LAST_LIST");
        }
        touchLists($db, array($id, $targetId));
        // (the shares of single entries stay behind, as when an entry is moved: see update.php)
        dropEntryShares($db, "todo_id IN (SELECT id FROM todo WHERE list_id=?)", array($id));
        $moved = dbExec($db, "UPDATE todo SET list_id=?, version=version+1 WHERE list_id=?", array($targetId, $id))->affected_rows;
        if ($owners[$id] !== $owners[$targetId]) {
            remapListTags($db, $targetId);
        }
        if ($delete === '1') {
            dbExec($db, "DELETE FROM list WHERE id=?", array($id));
        }
        return (int)$moved;
    });
    if (is_array($result)) {
        rejectRequest($result[0], $result[1]);
    }
    sendOk(array('moved' => $result, 'deleted' => $delete === '1'));
