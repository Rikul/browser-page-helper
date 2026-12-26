// Saved conversations: storage (chrome.storage.local) and the list UI.
// Each one is stored under its own key: { id, title, url, createdAt, updatedAt, messages }.

const PREFIX = "saved_";
const savedKey = (id) => PREFIX + id;

// Links a tab to the saved conversation it has open. Lives in storage.session,
// like the tab's history, because tab ids don't outlive the browser session.
const LINK_PREFIX = "savedId_";
const linkKey = (tabId) => LINK_PREFIX + tabId;

// ---------- Storage ----------

// Updates read a record and write it back, so they take turns. The lock is
// shared by the panels of all windows. Don't nest it: the inner call would
// wait forever.
const locked = (fn) => navigator.locks.request("saved-conversations", fn);

async function getSaved(id) {
    const key = savedKey(id);
    return (await chrome.storage.local.get(key))[key];
}

async function listSaved() {
    const all = await chrome.storage.local.get(null);
    return Object.entries(all)
        .filter(([key]) => key.startsWith(PREFIX))
        .map(([, saved]) => saved)
        .sort((a, b) => b.updatedAt - a.updatedAt);
}

// Call inside locked(), together with linking it to its tab.
function createSaved({ id, title, url, messages }) {
    const now = Date.now();
    const saved = { id, title, url, createdAt: now, updatedAt: now, messages };
    return chrome.storage.local.set({ [savedKey(id)]: saved });
}

// Does nothing if the conversation was deleted, so an update can't bring it back.
function updateSaved(id, changes) {
    return locked(async () => {
        const saved = await getSaved(id);
        if (saved) await chrome.storage.local.set({ [savedKey(id)]: { ...saved, ...changes } });
    });
}

// Tabs that have it open keep their chat, but as an unsaved one.
function deleteSaved(id) {
    return locked(async () => {
        const session = await chrome.storage.session.get(null);
        const links = Object.keys(session).filter((k) => k.startsWith(LINK_PREFIX) && session[k] === id);
        await chrome.storage.session.remove(links);
        await chrome.storage.local.remove(savedKey(id));
    });
}

// The open tab that has this conversation, if any.
async function findTabWithSaved(id) {
    const session = await chrome.storage.session.get(null);
    for (const [key, value] of Object.entries(session)) {
        if (!key.startsWith(LINK_PREFIX) || value !== id) continue;
        const tab = await chrome.tabs.get(Number(key.slice(LINK_PREFIX.length))).catch(() => null);
        if (tab) return tab;
    }
    return null;
}

// ---------- List UI ----------

const RENAME_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';
const DELETE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>';

function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
}

function iconButton(icon, label, onClick) {
    const btn = el("button", { type: "button", className: "icon", title: label, onclick: onClick });
    btn.setAttribute("aria-label", label);
    btn.innerHTML = icon; // static markup
    return btn;
}

function formatDate(time) {
    const date = new Date(time);
    const sameYear = date.getFullYear() === new Date().getFullYear();
    return date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        ...(sameYear ? {} : { year: "numeric" }),
    });
}

function metaLine(saved) {
    const meta = el("div", { className: "saved-meta" });
    if (/^https?:/.test(saved.url)) {
        meta.append(
            el("a", {
                href: saved.url,
                target: "_blank",
                rel: "noopener noreferrer",
                title: saved.url,
                textContent: new URL(saved.url).hostname,
            }),
            " · ",
        );
    }
    const count = saved.messages.length;
    meta.append(`${formatDate(saved.updatedAt)} · ${count} message${count === 1 ? "" : "s"}`);
    return meta;
}

// Draws the list into `container`.
// - currentId(): id of the conversation open in the current tab
// - beforeOpen(id): resolves to { refusal } if it can't be opened now, { question }
//   to confirm first, or {} to open right away
// - open(id): opens it in the current tab
function createSavedList(container, { currentId, beforeOpen, open }) {
    let latest = 0;
    let closeConfirm = null; // puts back the row that's asking something

    async function refresh() {
        const turn = ++latest;
        const all = await listSaved();
        // Skip if a newer refresh started, or a row is being renamed or is asking
        // something (both end in a refresh).
        if (turn !== latest || closeConfirm || container.querySelector("input")) return;
        container.replaceChildren(...all.map(row));
        if (!all.length) {
            container.append(el("li", {
                className: "saved-none",
                textContent: "Nothing saved yet. Use the bookmark button to save the chat in this tab.",
            }));
        }
    }

    function row(saved) {
        const li = el("li", { className: "saved-row" });
        const title = el("button", {
            type: "button",
            className: "saved-title",
            textContent: saved.title,
            title: saved.title,
            onclick: async () => {
                const { refusal, question } = await beforeOpen(saved.id);
                if (refusal) confirmIn(li, refusal);
                else if (question) confirmIn(li, question, "Replace", () => open(saved.id));
                else open(saved.id);
            },
        });
        if (saved.id === currentId()) li.setAttribute("aria-current", "true");
        li.append(
            el("div", { className: "saved-main" }, title, metaLine(saved)),
            iconButton(RENAME_ICON, "Rename", () => rename(title, saved)),
            iconButton(DELETE_ICON, "Delete", () =>
                confirmIn(li, `Delete “${saved.title}”?`, "Delete", async () => {
                    await deleteSaved(saved.id);
                    refresh();
                })),
        );
        return li;
    }

    // Asks inside the row, in place of its content. With no action, it only informs.
    function confirmIn(li, text, action, onConfirm) {
        cancelConfirm(); // one at a time
        const content = [...li.childNodes];
        closeConfirm = () => li.replaceChildren(...content);

        const buttons = el("div", { className: "row" });
        if (action) {
            buttons.append(el("button", {
                type: "button",
                className: "primary",
                textContent: action,
                onclick: () => {
                    cancelConfirm();
                    onConfirm();
                },
            }));
        }
        const cancel = el("button", {
            type: "button",
            className: "ghost",
            textContent: action ? "Cancel" : "OK",
            onclick: () => {
                cancelConfirm();
                refresh();
            },
        });
        buttons.append(cancel);
        li.replaceChildren(el("div", { className: "saved-confirm" }, el("p", { textContent: text }), buttons));
        cancel.focus();
    }

    function cancelConfirm() {
        closeConfirm?.();
        closeConfirm = null;
    }

    function rename(title, saved) {
        const input = el("input", { type: "text", value: saved.title, className: "saved-rename" });
        input.setAttribute("aria-label", "Name");
        let done = false;
        const finish = async (keep) => {
            if (done) return; // removing the input also fires blur
            done = true;
            const name = input.value.trim();
            input.replaceWith(title);
            if (keep && name) await updateSaved(saved.id, { title: name });
            refresh();
        };
        input.addEventListener("keydown", (e) => {
            if (e.isComposing) return;
            if (e.key === "Enter") finish(true);
            if (e.key === "Escape") {
                e.stopPropagation(); // Escape also closes the list
                finish(false);
            }
        });
        input.addEventListener("blur", () => finish(true));
        title.replaceWith(input);
        input.select();
    }

    return { refresh, cancelConfirm };
}

export {
    PREFIX as SAVED_PREFIX,
    LINK_PREFIX,
    linkKey,
    locked,
    getSaved,
    createSaved,
    updateSaved,
    findTabWithSaved,
    createSavedList,
};
