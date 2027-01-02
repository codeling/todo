// The state which the modules share. A module cannot assign to a binding it imported, so the
// state is one object and the modules replace its properties: state.itemList = ...
export const state = {
    // holds all items of the todo list (undefined until the first answer of the server)
    itemList: undefined,

    // holds all lists of current user
    lists: undefined,

    // what changes the entries which others shared with the user one by one ("<number>-<revision>", the header
    // X-Todo-Shared-Entries of query-lists.php): the tab "Shared with me" is there if the number is not 0
    sharedEntries: '0-0',

    // the tags of the current list with their counts (for the dialogs; the chips above the table are made from the entries)
    tagList: undefined,

    // the names of the tags which the table is filtered by (the chips above it): entries with any of them are
    // shown, all entries if there are none
    filterTags: [],

    // whether only the open entries of the sections "Overdue" and "Today" are shown (the toggle in the header)
    todayOnly: false,

    // whether the tag bar shows all its chips, or only the first rows of them (see updateTagBarOverflow())
    tagBarExpanded: false,

    // the Tagify instances (created in main.js): the tags in the dialog of a todo and the target of a
    // merge in the dialog of a tag
    modifyTagify: undefined,
    mergeTagify: undefined,

    // what is loaded: the age (in days) of the completed todos which are shown, the list, and
    // whether the incomplete ones are shown from all times
    reloadData: {
        age: 0,
        // the first list of the user (index.php writes it into the page)
        list_id: parseInt($('meta[name="todo-start-list"]').attr('content')) || 0,
        incomplete: false
    }
};

// screen width up to which the narrow layout of todo.css is used
export const narrowScreenQuery = '(max-width: 575px)';
