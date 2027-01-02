CREATE TABLE `users` (
	`id` int NOT NULL AUTO_INCREMENT,
	-- the identity: issuer and subject of the OpenID Connect provider (compared exactly, not ignoring case);
	-- both empty for a user who was created with an e-mail address only (see scripts/users.php), until
	-- the first login with that address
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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

-- the groups of the users, as the provider says at their login (the claim $oidc_groups_claim)
CREATE TABLE `oidc_groups` (
	`id` int NOT NULL AUTO_INCREMENT,
	`name` varchar(255) COLLATE utf8mb4_bin NOT NULL,
	PRIMARY KEY (`id`),
	UNIQUE KEY `oidc_groups_name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

CREATE TABLE `oidc_group_members` (
	`group_id` int NOT NULL,
	`user_id` int NOT NULL,
	PRIMARY KEY (`group_id`, `user_id`),
	KEY `oidc_group_members_user_id` (`user_id`),
	CONSTRAINT `oidc_group_members_group_id` FOREIGN KEY (`group_id`)
		REFERENCES `oidc_groups` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `oidc_group_members_user_id` FOREIGN KEY (`user_id`)
		REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

CREATE TABLE `list` (
	`id` int NOT NULL AUTO_INCREMENT,
	`name` varchar(255) NOT NULL,
	-- the owner
	`user_id` int NOT NULL,
	-- the order of the owner's lists (the tabs): the smallest first, then by id
	`position` int NOT NULL DEFAULT 0,
	-- counted up by every change of the entries of the list, which the pages of its members look for (js/load.js)
	`revision` int NOT NULL DEFAULT 0,
	PRIMARY KEY (`id`),
	KEY `list_user_id` (`user_id`),
	CONSTRAINT `list_user_id_users` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

-- the members of a list besides its owner (list.user_id): a user, or a group of the provider (the members of
-- the group as their last login said, see oidc_group_members). Exactly one of user_id and group_id is set (the
-- application makes sure of that: MySQL allows no CHECK on columns with a foreign key action).
-- role: 1 viewer (reads), 2 editor (also enters, changes, completes and trashes entries), 3 manager (also
-- shares the list, renames it and empties its trash); the owner may do everything, and only the owner deletes it.
CREATE TABLE `list_share` (
	`id` int NOT NULL AUTO_INCREMENT,
	`list_id` int NOT NULL,
	`user_id` int DEFAULT NULL,
	`group_id` int DEFAULT NULL,
	`role` tinyint NOT NULL,
	`created_by` int DEFAULT NULL,
	`created_at` datetime NOT NULL,
	PRIMARY KEY (`id`),
	UNIQUE KEY `list_share_user` (`list_id`, `user_id`),
	UNIQUE KEY `list_share_group` (`list_id`, `group_id`),
	KEY `list_share_user_id` (`user_id`),
	KEY `list_share_group_id` (`group_id`),
	KEY `list_share_created_by` (`created_by`),
	CONSTRAINT `list_share_check_role` CHECK (`role` IN (1, 2, 3)),
	CONSTRAINT `list_share_list_id` FOREIGN KEY (`list_id`)
		REFERENCES `list` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `list_share_user_id_users` FOREIGN KEY (`user_id`)
		REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `list_share_group_id_groups` FOREIGN KEY (`group_id`)
		REFERENCES `oidc_groups` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `list_share_created_by_users` FOREIGN KEY (`created_by`)
		REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

-- a list shared with an e-mail address which no user has yet: it becomes a share (list_share) of the user who
-- logs in with this address, if the provider says that it is verified
CREATE TABLE `list_invite` (
	`list_id` int NOT NULL,
	`email` varchar(320) NOT NULL,
	`role` tinyint NOT NULL,
	`created_by` int DEFAULT NULL,
	`created_at` datetime NOT NULL,
	PRIMARY KEY (`list_id`, `email`),
	KEY `list_invite_email` (`email`),
	KEY `list_invite_created_by` (`created_by`),
	CONSTRAINT `list_invite_check_role` CHECK (`role` IN (1, 2, 3)),
	CONSTRAINT `list_invite_list_id` FOREIGN KEY (`list_id`)
		REFERENCES `list` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `list_invite_created_by_users` FOREIGN KEY (`created_by`)
		REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

CREATE TABLE `todo` (
	`id` int NOT NULL AUTO_INCREMENT,
	`creationDate` datetime NOT NULL,
	`created_by` int DEFAULT NULL,
	`description` varchar(255) NOT NULL DEFAULT '',
	`effort` smallint unsigned NOT NULL DEFAULT 1,
	`completed` tinyint NOT NULL DEFAULT 0,
	`completionDate` datetime DEFAULT NULL,
	`completed_by` int DEFAULT NULL,
	`dueDate` date DEFAULT NULL,
	-- 0: the due date only orders the list; 1: a real deadline (sections "Overdue" and "Today")
	`dueFixed` tinyint NOT NULL DEFAULT 0,
	`startDate` date DEFAULT NULL,
	`notes` varchar(10000) DEFAULT '',
	`version` int NOT NULL DEFAULT 1,
	`recurrenceMode` tinyint NOT NULL DEFAULT 0,
	`recurrenceInterval` smallint unsigned NOT NULL DEFAULT 1,
	`recurrenceAnchor` tinyint NOT NULL DEFAULT 0,
	`deleted` tinyint NOT NULL DEFAULT 0,
	`list_id` int NOT NULL,
	PRIMARY KEY (`id`),
	-- the list query, reactivation and "empty trash" filter by list, completed and deleted:
	KEY `todo_list_state` (`list_id`, `completed`, `deleted`),
	-- statistics:
	KEY `todo_completionDate` (`completionDate`),
	KEY `todo_creationDate` (`creationDate`),
	KEY `todo_created_by` (`created_by`),
	KEY `todo_completed_by` (`completed_by`),
	CONSTRAINT `todo_list_list_id` FOREIGN KEY (`list_id`)
		REFERENCES `list` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `todo_created_by_users` FOREIGN KEY (`created_by`)
		REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
	CONSTRAINT `todo_completed_by_users` FOREIGN KEY (`completed_by`)
		REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE,
	CONSTRAINT `todo_check_completed` CHECK (`completed` IN (0, 1)),
	CONSTRAINT `todo_check_deleted` CHECK (`deleted` IN (0, 1)),
	CONSTRAINT `todo_check_recurrenceAnchor` CHECK (`recurrenceAnchor` IN (0, 1)),
	CONSTRAINT `todo_check_recurrenceMode` CHECK (`recurrenceMode` BETWEEN 0 AND 4),
	CONSTRAINT `todo_check_recurrenceInterval` CHECK (`recurrenceInterval` BETWEEN 1 AND 999),
	CONSTRAINT `todo_check_effort` CHECK (`effort` BETWEEN 0 AND 9999),
	CONSTRAINT `todo_check_dueFixed` CHECK (`dueFixed` IN (0, 1))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

-- entries shared one by one (besides the members of their list, who see all its entries): with a user, or a group
-- of the provider. Exactly one of user_id and group_id is set (made sure by the application, as for list_share).
-- role: 1 viewer (reads), 2 editor (also changes and completes it; moving, trashing and sharing it stay with the
-- members of its list). The shares go when the entry moves to another list.
CREATE TABLE `todo_share` (
	`id` int NOT NULL AUTO_INCREMENT,
	`todo_id` int NOT NULL,
	`user_id` int DEFAULT NULL,
	`group_id` int DEFAULT NULL,
	`role` tinyint NOT NULL,
	`created_by` int DEFAULT NULL,
	`created_at` datetime NOT NULL,
	PRIMARY KEY (`id`),
	UNIQUE KEY `todo_share_user` (`todo_id`, `user_id`),
	UNIQUE KEY `todo_share_group` (`todo_id`, `group_id`),
	KEY `todo_share_user_id` (`user_id`),
	KEY `todo_share_group_id` (`group_id`),
	KEY `todo_share_created_by` (`created_by`),
	CONSTRAINT `todo_share_check_role` CHECK (`role` IN (1, 2)),
	CONSTRAINT `todo_share_todo_id` FOREIGN KEY (`todo_id`)
		REFERENCES `todo` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `todo_share_user_id_users` FOREIGN KEY (`user_id`)
		REFERENCES `users` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `todo_share_group_id_groups` FOREIGN KEY (`group_id`)
		REFERENCES `oidc_groups` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `todo_share_created_by_users` FOREIGN KEY (`created_by`)
		REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

-- an entry shared with an e-mail address which no user has yet (as list_invite)
CREATE TABLE `todo_invite` (
	`todo_id` int NOT NULL,
	`email` varchar(320) NOT NULL,
	`role` tinyint NOT NULL,
	`created_by` int DEFAULT NULL,
	`created_at` datetime NOT NULL,
	PRIMARY KEY (`todo_id`, `email`),
	KEY `todo_invite_email` (`email`),
	KEY `todo_invite_created_by` (`created_by`),
	CONSTRAINT `todo_invite_check_role` CHECK (`role` IN (1, 2)),
	CONSTRAINT `todo_invite_todo_id` FOREIGN KEY (`todo_id`)
		REFERENCES `todo` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
	CONSTRAINT `todo_invite_created_by_users` FOREIGN KEY (`created_by`)
		REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

CREATE TABLE `recurringCopied` (
	`todo_id` int NOT NULL,
	`copiedDate` datetime NOT NULL,
	PRIMARY KEY (`todo_id`),
	CONSTRAINT `recurringCopied_todo_id` FOREIGN KEY (`todo_id`)
		REFERENCES `todo` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

CREATE TABLE `tags` (
	`id` int AUTO_INCREMENT NOT NULL,
	-- the owner: the tags of an entry are those of the owner of its list
	`user_id` int NOT NULL,
	`name` varchar(255) NOT NULL,
	PRIMARY KEY (`id`),
	-- per user; case-insensitive (collation), like the lookup by name always was:
	UNIQUE KEY `tags_user_name` (`user_id`, `name`),
	CONSTRAINT `tags_user_id_users` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)
		ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

CREATE TABLE `todo_tags` (
	`todo_id` int,
	`tag_id` int,
	PRIMARY KEY (`todo_id`, `tag_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

CREATE TABLE `settings` (
	`key` VARCHAR(32),
	`value` VARCHAR(255),
	PRIMARY KEY(`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_520_ci;

INSERT INTO `settings` (`key`, `value`) VALUES ("db.version", "22");

-- (the users and their first lists are created when they log in for the first time)

ALTER TABLE `todo_tags`
	ADD FOREIGN KEY `todo_tags_tag_id` (tag_id)
		REFERENCES `tags` (id)
	ON DELETE CASCADE
	ON UPDATE CASCADE;

ALTER TABLE `todo_tags`
	ADD FOREIGN KEY `todo_tags_todo_id` (todo_id)
		REFERENCEs `todo` (id)
	ON DELETE CASCADE
	ON UPDATE CASCADE;
