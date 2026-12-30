<?php
// recurrenceMode is the unit (0 = no recurrence), recurrenceInterval the number of units
const RECURRENCE_UNITS = array(1 => 'DAY', 2 => 'WEEK', 3 => 'MONTH', 4 => 'YEAR');
const MAX_RECURRENCE_INTERVAL = 999;

// SQL expression: $baseExpr plus the recurrence interval of the todo row
function recurrenceNextSql($baseExpr)
{
    // a day (start and due date are dates; the base may be a date and time)
    $sql = "DATE(CASE recurrenceMode ";
    foreach (RECURRENCE_UNITS as $mode => $unit) {
        $sql .= "WHEN ".$mode." THEN DATE_ADD(".$baseExpr.", INTERVAL recurrenceInterval ".$unit.") ";
    }
    return $sql."END)";
}

// Copies the completed recurring entries which are due as new, not completed entries: those of the lists in which
// the user may change entries (own lists, lists shared with them as editor or manager, and entries shared with them as
// editor; recurringCopied makes sure that an entry is copied once when several members load the list at the same time). Would theoretically be enough to do once per day or so; called by
// reactivate-due.php (a POST request, as it modifies data).
function reactivateDue($db, $userId)
{
    $creationDate = dbQuery($db, "SELECT UTC_TIMESTAMP()")->fetch_array()[0];
    $lists = accessibleListIdsSql($db, $userId, LIST_ROLE_EDITOR);
    // due: the next occurrence is less than the duration of the entry (at least 4 days) away
    $due = "t.completed=1 AND t.recurrenceMode != 0 AND ((".
            "t.recurrenceAnchor = 0 AND ".
            "DATEDIFF(".recurrenceNextSql("t.completionDate").", UTC_DATE()) ".
                "< GREATEST(DATEDIFF(t.dueDate, t.startDate), 4) ".
            ") OR (".
            "t.recurrenceAnchor = 1 AND ".
            "DATEDIFF(".recurrenceNextSql("t.dueDate").", UTC_DATE()) ".
                "< GREATEST(DATEDIFF(t.dueDate, t.startDate), 4) ".
            ")) AND NOT EXISTS (SELECT 1 FROM recurringCopied r WHERE r.todo_id=t.id)";
    $ids = array();
    $qResult = dbExec($db, "SELECT t.id FROM todo t WHERE t.list_id IN (".$lists[0].") AND ".$due, $lists[1])->get_result();
    while ($row = $qResult->fetch_row()) {
        $ids[] = (int)$row[0];
    }
    // and the entries shared with the user one by one, as editor (a query of its own: the index of list_id stays
    // usable for the one above)
    $shared = sharedEntriesSql($db, $userId);
    $qResult = dbExec($db, "SELECT t.id FROM (".$shared[0].") se JOIN todo t ON t.id=se.todo_id WHERE se.role >= ? AND ".$due,
        array_merge($shared[1], array(LIST_ROLE_EDITOR)))->get_result();
    while ($row = $qResult->fetch_row()) {
        $ids[] = (int)$row[0];
    }
    foreach ($ids as $id) {
        copyRecurringEntry($db, $id, $creationDate);
    }
}

// Copies one completed recurring entry as new, not completed entry (the caller checks that it
// belongs to the user); false if that is not possible: it is not completed, not recurring or was
// copied already.
function reactivateOne($db, $id)
{
    $creationDate = dbQuery($db, "SELECT UTC_TIMESTAMP()")->fetch_array()[0];
    return copyRecurringEntry($db, $id, $creationDate);
}

// Copies the entry as new, not completed entry which was created at $creationDate, with its tags;
// false if it does not qualify (not completed, not recurring) or another request copied it first.
// All values are copied inside the database, so they never become part of an SQL string.
function copyRecurringEntry($db, $id, $creationDate)
{
    return withTransaction($db, function () use ($db, $id, $creationDate) {
        // claim the entry first: if several requests run at the same time,
        // only one of them gets to copy it
        $claimed = dbExec($db, "INSERT IGNORE INTO recurringCopied (todo_id, copiedDate) VALUES (?, ?)",
            array($id, $creationDate))->affected_rows;
        if ($claimed < 1) {
            $db->rollback();
            return false;
        }
        // (the list of the copy has a new entry: before inserting it, see touchLists())
        dbExec($db, "UPDATE list SET revision=revision+1 WHERE id=(SELECT list_id FROM todo WHERE id=?)", array((int)$id));
        // new due date: recurrence interval after completion (anchor 0) or after due date (anchor 1);
        // start date keeps its distance to the due date (or equals the due date if there is none)
        $nextDue = recurrenceNextSql("IF(recurrenceAnchor=0, completionDate, dueDate)");
        $copied = dbExec($db, "INSERT INTO todo ".
                "(creationDate, created_by, description, startDate, completed, ".
                "dueDate, dueFixed, effort, notes, version, recurrenceMode, recurrenceInterval, recurrenceAnchor, list_id) ".
            // (the next occurrence counts as created by the one who created the entry)
            "SELECT ?, created_by, description, ".
                "COALESCE(DATE_SUB(".$nextDue.", INTERVAL DATEDIFF(dueDate, startDate) DAY), ".$nextDue."), ".
                "0, ".   // completed
                $nextDue.", ".
                "dueFixed, ".
                "effort, ".
                "notes, ".
                "1, ".   // version
                "recurrenceMode, recurrenceInterval, recurrenceAnchor, list_id ".
            "FROM todo WHERE id=? AND completed=1 AND recurrenceMode != 0",
            array($creationDate, $id))->affected_rows;
        if ($copied < 1) {
            // (no longer) a completed recurring entry: it must not be marked as copied
            $db->rollback();
            return false;
        }
        $newId = $db->insert_id;
        dbExec($db, "INSERT INTO todo_tags(todo_id, tag_id) ".
                "SELECT ?, tag_id FROM todo_tags WHERE todo_id=?",
            array($newId, $id));
        // the next occurrence is shared like this one
        dbExec($db, "INSERT INTO todo_share (todo_id, user_id, group_id, role, created_by, created_at) ".
                "SELECT ?, user_id, group_id, role, created_by, created_at FROM todo_share WHERE todo_id=?",
            array($newId, $id));
        dbExec($db, "INSERT INTO todo_invite (todo_id, email, role, created_by, created_at) ".
                "SELECT ?, email, role, created_by, created_at FROM todo_invite WHERE todo_id=?",
            array($newId, $id));
        return true;
    });
}
