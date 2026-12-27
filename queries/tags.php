<?php
// limits of tags: the length of the database column, and a number which no list needs
// (every tag costs a few queries, a request must not be able to cause millions of them)
const MAX_TAG_LENGTH = 255;
const MAX_TAGS_PER_TODO = 50;

// whether the (trimmed) name can be used as tag name: tags are passed around as comma separated
// lists, so a comma would split the tag; the length is counted in characters of the plain text
function isValidTagName($name)
{
    return $name !== '' && strpos($name, ',') === false && charLength($name) <= MAX_TAG_LENGTH;
}

// "a, b,c,a" => array('a', 'b', 'c'): the names, without empty tags and duplicates;
// null if a tag or the number of tags is invalid
function parseTags($tagString)
{
    $tags = array();
    foreach (explode(",", $tagString) as $tag)
    {
        $trimmedTag = trim($tag);
        if (strcmp($trimmedTag, '') == 0) {
            // don't want to have empty tags in the database!
            continue;
        }
        if (!isValidTagName($trimmedTag)) {
            return null;
        }
        $tags[$trimmedTag] = $trimmedTag;
        if (count($tags) > MAX_TAGS_PER_TODO) {
            return null;
        }
    }
    return array_values($tags);
}

// $tagNames: result of parseTags()
// The tags are those of the owner of the list the entry is in (so all entries of a list use the same tags, also
// when it is shared later); an entry which moves to the list of another user gets the tags of that user with the same
// names. The caller runs this in a transaction (withTransaction): it deletes the old assignments first,
// which must not become visible without the new ones.
function updateTags($db, $todo_id, $tagNames)
{
    $todo_id = (int)$todo_id;
    dbExec($db, "DELETE FROM todo_tags WHERE todo_id=?", array($todo_id));
    if (count($tagNames) === 0) {
        return;
    }
    $owner = dbExec($db, "SELECT l.user_id FROM todo t JOIN list l ON l.id=t.list_id WHERE t.id=?",
        array($todo_id))->get_result()->fetch_row();
    if ($owner === null) {
        throw new RuntimeException("updateTags: entry ".$todo_id." not found");
    }
    foreach ($tagNames as $tagName)
    {
        // (user_id, name) is unique: an existing tag is found (and its id returned by insert_id) in
        // one statement, so two requests creating the same tag can not create it twice
        dbExec($db, "INSERT INTO tags (user_id, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)",
            array($owner[0], $tagName));
        $tag_id = $db->insert_id;
        dbExec($db, "INSERT IGNORE INTO todo_tags (todo_id, tag_id) VALUES (?, ?)", array($todo_id, $tag_id));
    }
}

// The entries of the list with tags of another user (they were moved there from a list of another owner, see
// list-move-entries.php): they get the tags of the owner of the list with the same names, which are created if
// the owner has none of that name. The caller runs this in a transaction, after moving the entries.
function remapListTags($db, $listId)
{
    $listId = (int)$listId;
    $owner = dbExec($db, "SELECT user_id FROM list WHERE id=?", array($listId))->get_result()->fetch_row();
    if ($owner === null) {
        throw new RuntimeException("remapListTags: list ".$listId." not found");
    }
    $owner = (int)$owner[0];
    $foreign = "FROM todo t JOIN todo_tags r ON r.todo_id=t.id JOIN tags g ON g.id=r.tag_id WHERE t.list_id=? AND g.user_id<>?";
    $names = dbExec($db, "SELECT DISTINCT g.name ".$foreign, array($listId, $owner))->get_result()->fetch_all(MYSQLI_NUM);
    foreach ($names as $name) {
        dbExec($db, "INSERT INTO tags (user_id, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE id=LAST_INSERT_ID(id)",
            array($owner, $name[0]));
        // (names are compared like the unique key does, ignoring case: a tag "Work" of the other user and "work" of
        // the owner are one tag)
        dbExec($db, "INSERT IGNORE INTO todo_tags (todo_id, tag_id) SELECT r.todo_id, ? ".$foreign." AND g.name=?",
            array((int)$db->insert_id, $listId, $owner, $name[0]));
    }
    dbExec($db, "DELETE r ".$foreign, array($listId, $owner));
}
