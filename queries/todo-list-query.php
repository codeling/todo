<?php
// parameters: those of $entriesSql (the entries: by default those of the list "?"), age (days completed entries are
// still shown)
function todoListWhere($incomplete, $entriesSql = "todo.list_id = ?")
{
    return $entriesSql." AND (".
            "(todo.completed = 1 AND DATEDIFF(UTC_TIMESTAMP(), todo.completionDate) <= ?) OR ".
            "(todo.completed = 0 AND DATEDIFF(todo.startDate, UTC_TIMESTAMP()) <= 0) ".
            ($incomplete? " OR (todo.completed = 0) ":"").
        ")";
}

function todoListQuery($incomplete = true, $entriesSql = "todo.list_id = ?")
{
    return "SELECT todo.id, description as todo, dueDate as due, dueFixed, startDate as start, effort, ".
        "completed, notes, version, recurrenceMode, recurrenceInterval, recurrenceAnchor, completionDate, ".
        "creationDate, deleted, list_id ".
        "FROM todo WHERE ".todoListWhere($incomplete, $entriesSql);
}

// the tags of the same entries (same parameters): the rows (todo_id, name), ordered by name
function todoTagsQuery($incomplete = true, $entriesSql = "todo.list_id = ?")
{
    return "SELECT todo_tags.todo_id, tags.name FROM todo ".
        "JOIN todo_tags ON todo.id = todo_tags.todo_id ".
        "JOIN tags ON todo_tags.tag_id = tags.id ".
        "WHERE ".todoListWhere($incomplete, $entriesSql)." ORDER BY tags.name";
}
?>
