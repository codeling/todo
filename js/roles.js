// The role of the user in a list (query-lists.php: "owner", "manager", "editor" or "viewer"), which decides what
// the page offers; the server checks it again for every request (requireListRole() of the server).
import { state } from './state.js';

const LEVELS = { viewer: 1, editor: 2, manager: 3, owner: 4 };

export function listById(id) {
    return (state.lists || []).find(function(list) { return list.id == id; });
}

// the role in the list (the current one by default); "owner" while the lists are not loaded yet: the page starts
// with the first own list of the user
export function listRole(id) {
    var list = listById(id === undefined ? state.reloadData.list_id : id);
    return list === undefined ? 'owner' : list.role;
}

// whether the role in the list (the current one by default) is at least the given one
export function mayInList(role, id) {
    return LEVELS[listRole(id)] >= LEVELS[role];
}

// the lists of the user (not those shared with them), in their order: they come first in state.lists
export function ownLists() {
    return (state.lists || []).filter(function(list) { return list.role === 'owner'; });
}
