<?php
// User accounts (MULTIUSER-PLAN.md, stage 1): the users log in with OpenID Connect, and the lists,
// entries and tags belong to one user each. Until now there were no accounts: everyone who could log in
// at the web server saw all data (the lists had the user 0, which was never a real user).
//
// - The tables `users` (identified by the issuer and the subject of the OpenID Connect provider),
//   `oidc_groups` and `oidc_group_members` (the groups of the users, from their login) are created.
// - All existing lists and tags are handed over to ONE user, given to the runner:
//       php scripts/migrate.php --legacy-owner=alice@example.org
//       php scripts/migrate.php --legacy-owner='https://sso.example.org/realms/main|8f1b...'
//   (or TODO_MIGRATE_LEGACY_OWNER). With an e-mail address the user is created without a subject and
//   is linked to the account at the provider when somebody logs in with that e-mail address, verified
//   by the provider, for the first time; with ISSUER|SUBJECT it is that account. Without the option the
//   runner asks for the user (and stops without changes with --yes) if there are entries; if there are
//   none, the (empty) lists and the tags are removed instead, and every user starts with a new list.
//   `php scripts/migrate.php --status` shows what would be handed over.
// - The tags belong to a user (the one who owns the lists of their entries): a tag name is unique per
//   user, not for all of them.
// - Entries remember who created and who completed them (`created_by`, `completed_by`; empty for the
//   existing ones). `list_id` has no default (0) any more.
//
// The checks run first, so a missing or invalid owner stops the migration before anything is changed.
// The schema changes cannot be rolled back (MySQL commits each of them): if a later statement fails,
// restore the backup and start again.
$identityOf = function ($value) {
    if ($value === null || $value === '') {
        return null;
    }
    $separator = strrpos($value, '|');
    if ($separator !== false) {
        $issuer = substr($value, 0, $separator);
        $subject = substr($value, $separator + 1);
        if (!preg_match('#^https?://\S+$#', $issuer) || $subject === '' || strlen($issuer) > 255 || strlen($subject) > 255) {
            throw new RuntimeException("--legacy-owner: ISSUER|SUBJECT needs the URL of the issuer and the subject: ".$value);
        }
        return array('iss' => $issuer, 'sub' => $subject, 'email' => null);
    }
    if (filter_var($value, FILTER_VALIDATE_EMAIL) === false || strlen($value) > 320) {
        throw new RuntimeException("--legacy-owner: neither an e-mail address nor ISSUER|SUBJECT: ".$value);
    }
    return array('iss' => null, 'sub' => null, 'email' => $value);
};

$count = function ($db, $table) {
    return (int)$db->query("SELECT COUNT(*) FROM `".$table."`")->fetch_row()[0];
};

return array(
    'describe' => function ($db, $options) use ($identityOf, $count) {
        $lists = $count($db, 'list');
        $entries = $count($db, 'todo');
        $tags = $count($db, 'tags');
        $owner = $identityOf($options['legacy_owner']);
        $what = $lists." list(s) with ".$entries." entries and ".$tags." tag(s)";
        if ($owner !== null) {
            return "hands over ".$what." to ".($owner['email'] !== null ? $owner['email'] : $owner['iss']." | ".$owner['sub']);
        }
        if ($entries > 0) {
            return "needs the user who gets ".$what.": --legacy-owner=E-MAIL or --legacy-owner='ISSUER|SUBJECT'";
        }
        return "removes ".$what." (no entries; or give a user with --legacy-owner who gets them)";
    },

    'apply' => function ($db, $options) use ($identityOf, $count) {
        $hasEntries = $count($db, 'todo') > 0;
        $value = $options['legacy_owner'];
        if ($value === null && $hasEntries && $options['ask'] !== null) {
            $value = $options['ask']("\nThe database becomes one with user accounts. Which user gets the existing lists, ".
                "entries and tags?\nE-mail address, or ISSUER|SUBJECT of the OpenID Connect provider: ");
        }
        $owner = $identityOf($value);
        if ($owner === null && $hasEntries) {
            throw new RuntimeException("the existing entries need an owner: run the migration with ".
                "--legacy-owner=E-MAIL or --legacy-owner='ISSUER|SUBJECT' (or TODO_MIGRATE_LEGACY_OWNER)");
        }

        $db->query("CREATE TABLE `users` (
            `id` int NOT NULL AUTO_INCREMENT,
            `iss` varchar(255) COLLATE utf8mb4_bin DEFAULT NULL,
            `sub` varchar(255) COLLATE utf8mb4_bin DEFAULT NULL,
            `email` varchar(320) DEFAULT NULL,
            `email_verified` tinyint NOT NULL DEFAULT 0,
            `name` varchar(255) NOT NULL DEFAULT '',
            `is_admin` tinyint NOT NULL DEFAULT 0,
            `disabled` tinyint NOT NULL DEFAULT 0,
            `created_at` datetime NOT NULL,
            `last_login_at` datetime DEFAULT NULL,
            PRIMARY KEY (`id`),
            UNIQUE KEY `users_identity` (`iss`, `sub`),
            KEY `users_email` (`email`),
            CONSTRAINT `users_check_email_verified` CHECK (`email_verified` IN (0, 1)),
            CONSTRAINT `users_check_is_admin` CHECK (`is_admin` IN (0, 1)),
            CONSTRAINT `users_check_disabled` CHECK (`disabled` IN (0, 1))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci");
        $db->query("CREATE TABLE `oidc_groups` (
            `id` int NOT NULL AUTO_INCREMENT,
            `name` varchar(255) COLLATE utf8mb4_bin NOT NULL,
            PRIMARY KEY (`id`),
            UNIQUE KEY `oidc_groups_name` (`name`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci");
        $db->query("CREATE TABLE `oidc_group_members` (
            `group_id` int NOT NULL,
            `user_id` int NOT NULL,
            PRIMARY KEY (`group_id`, `user_id`),
            KEY `oidc_group_members_user_id` (`user_id`),
            CONSTRAINT `oidc_group_members_group_id` FOREIGN KEY (`group_id`)
                REFERENCES `oidc_groups` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT `oidc_group_members_user_id` FOREIGN KEY (`user_id`)
                REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci");

        $ownerId = null;
        if ($owner !== null) {
            $stmt = $db->prepare("INSERT INTO `users` (`iss`, `sub`, `email`, `created_at`) VALUES (?, ?, ?, UTC_TIMESTAMP())");
            $stmt->bind_param("sss", $owner['iss'], $owner['sub'], $owner['email']);
            $stmt->execute();
            $ownerId = (int)$db->insert_id;
            $db->query("UPDATE `list` SET `user_id` = ".$ownerId);
        } else {
            // no entries: the lists are empty, the tags unused (the assignments go with the entries)
            $db->query("DELETE FROM `tags`");
            $db->query("DELETE FROM `list`");
        }

        $db->query("ALTER TABLE `list`
            ADD CONSTRAINT `list_user_id_users` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON UPDATE CASCADE");

        // the tags: user, unique name per user
        $db->query("ALTER TABLE `tags` ADD `user_id` int DEFAULT NULL AFTER `id`");
        if ($ownerId !== null) {
            $db->query("UPDATE `tags` SET `user_id` = ".$ownerId);
        }
        $db->query("ALTER TABLE `tags`
            MODIFY `user_id` int NOT NULL,
            DROP INDEX `tags_name`,
            ADD UNIQUE KEY `tags_user_name` (`user_id`, `name`),
            ADD CONSTRAINT `tags_user_id_users` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)
                ON DELETE CASCADE ON UPDATE CASCADE");

        // who created and completed the entries; no default list
        $db->query("ALTER TABLE `todo`
            ADD `created_by` int DEFAULT NULL AFTER `creationDate`,
            ADD `completed_by` int DEFAULT NULL AFTER `completionDate`,
            ALTER `list_id` DROP DEFAULT,
            ADD KEY `todo_created_by` (`created_by`),
            ADD KEY `todo_completed_by` (`completed_by`),
            ADD CONSTRAINT `todo_created_by_users` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`)
                ON DELETE SET NULL ON UPDATE CASCADE,
            ADD CONSTRAINT `todo_completed_by_users` FOREIGN KEY (`completed_by`) REFERENCES `users` (`id`)
                ON DELETE SET NULL ON UPDATE CASCADE");

        $db->query("UPDATE `settings` SET `value` = '18' WHERE `key` = 'db.version'");
    },
);
