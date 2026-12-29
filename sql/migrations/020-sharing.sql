-- Stage 3 of MULTIUSER-PLAN.md: lists are shared with other users (also by e-mail address, before their first
-- login) and with groups of the OpenID Connect provider. Only new tables: nothing existing changes.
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

UPDATE `settings` SET `value` = "20" WHERE `key` = "db.version";
