// The role of the user in a list (query-lists.php: "owner", "manager", "editor" or "viewer"), which decides what
// the page offers; the server checks it again for every request (requireListRole() of the server).
import { state } from './state.js';

const LEVELS = { none: 0, viewer: 1, editor: 2, manager: 3, owner: 4 };

// the view "Shared with me" instead of a list (state.reloadData.list_id): the entries which others shared with the
// user one by one, of lists the user does not see (query-todos.php?view=shared)
export const SHARED_VIEW = 'shared';

export function isSharedView(id) {
    return (id === undefined ? state.reloadData.list_id : id) === SHARED_VIEW;
}

export function listById(id) {
    return (state.lists || []).find(function(list) { return list.id == id; });
}

// the role in the list (the current one by default); "owner" while the lists are not loaded yet: the page starts
// with the first own list of the user. In the view "Shared with me" nothing is entered: as for a viewer (what
// each entry allows is its role, see entryRole()).
export function listRole(id) {
    if (isSharedView(id)) {
        return 'viewer';
    }
    var list = listById(id === undefined ? state.reloadData.list_id : id);
    return list === undefined ? 'owner' : list.role;
}

// whether the role in the list (the current one by default) is at least the given one
export function mayInList(role, id) {
    return LEVELS[listRole(id)] >= LEVELS[role];
}

// the role for an entry (query-todos.php): its own one (an entry shared with the user, or one which they may
// change in a list they only read), else the one in its list
export function entryRole(item) {
    var inList = listRoleOfEntry(item);
    return item.role !== undefined && item.role !== null && LEVELS[item.role] > LEVELS[inList] ? item.role : inList;
}

// whether the role for the entry is at least the given one: viewers read it, editors change and complete it
export function mayOnEntry(role, item) {
    return LEVELS[entryRole(item)] >= LEVELS[role];
}

// the role in the list of the entry, which moving, trashing and sharing it need: "none" for an entry of a list
// which the user does not see (one shared with them alone); "owner" while the lists are not loaded yet
function listRoleOfEntry(item) {
    if (state.lists === undefined) {
        return 'owner';
    }
    var list = listById(item.list_id);
    return list === undefined ? 'none' : list.role;
}

export function mayInListOfEntry(role, item) {
    return LEVELS[listRoleOfEntry(item)] >= LEVELS[role];
}

// the lists of the user (not those shared with them), in their order: they come first in state.lists
export function ownLists() {
    return (state.lists || []).filter(function(list) { return list.role === 'owner'; });
}
