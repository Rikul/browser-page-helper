// Side panel: chat UI + page context + OpenAI-compatible streaming request.
import { getActiveTab, getPageContext } from './helpers.js';
import { renderMarkdown } from './markdown.js';
import {
    SAVED_PREFIX, LINK_PREFIX, linkKey, locked,
    getSaved, createSaved, updateSaved, findTabWithSaved, createSavedList,
} from './saved.js';

const DEFAULTS = {
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "",
    model: "deepseek/deepseek-v4.1-flash",
};
const MAX_HISTORY = 100; // messages per tab (50 user/assistant pairs)

const $ = (id) => document.getElementById(id);
const els = {
    pageTitle: $("page-title"),
    pageHost: $("page-host"),
    settingsBtn: $("settings-btn"),
    saveBtn: $("save-btn"),
    savedBtn: $("saved-btn"),
    savedPanel: $("saved"),
    savedList: $("saved-list"),
    savedClose: $("saved-close"),
    clearBtn: $("clear-btn"),
    settings: $("settings"),
    baseUrl: $("base-url"),
    apiKey: $("api-key"),
    model: $("model"),
    settingsStatus: $("settings-status"),
    settingsCancel: $("settings-cancel"),
    emptyTpl: $("empty-tpl"),
    messages: $("messages"),
    includeShot: $("include-shot"),
    markdown: $("markdown"),
    input: $("input"),
    sendBtn: $("send-btn"),
    stopBtn: $("stop-btn"),
};

let settings = { ...DEFAULTS };

// Chat history for the active tab: [{role, content}] (text only).
let history = [];
let currentTabId = null;

// Loaded histories by tab id. Keeping one array per tab means a reply that
// finishes after you switch away and back is added to the chat you're seeing.
const convos = new Map();

// Saved conversation open in each tab, by tab id. Loaded together with convos.
const savedIds = new Map();

// Last failed save in each tab, by tab id. Kept so it still shows if you were
// on another tab when it failed. A save that works removes it.
const saveErrors = new Map();

// Replies still streaming, by tab id: { controller, userText, notices, reply, bubble, cleared }.
// Each tab can stream its own reply; switching tabs doesn't stop it.
const streams = new Map();

// ---------- Per-tab history ----------
// Stored in storage.session: tab ids are only valid until the browser restarts,
// so session storage (cleared on restart) matches their lifetime.

const historyKey = (tabId) => `history_${tabId}`;

async function loadHistory(tabId) {
    if (convos.has(tabId)) return convos.get(tabId);
    const key = historyKey(tabId);
    const stored = await chrome.storage.session.get([key, linkKey(tabId)]);
    // Another call may have filled the cache while this one waited.
    if (!convos.has(tabId)) {
        convos.set(tabId, stored[key] || []);
        if (stored[linkKey(tabId)]) savedIds.set(tabId, stored[linkKey(tabId)]);
    }
    return convos.get(tabId);
}

async function saveHistory(tabId, convo) {
    // Keep only the latest MAX_HISTORY messages (trims in place, so the live chat shrinks too).
    convo.splice(0, Math.max(0, convo.length - MAX_HISTORY));
    // Read before any await: the tab may open another conversation meanwhile.
    const savedId = savedIds.get(tabId);
    const messages = [...convo];
    await chrome.storage.session.set({ [historyKey(tabId)]: messages });
    if (savedId) await updateSaved(savedId, { messages, updatedAt: Date.now() });
    setSaveError(tabId, null);
}

function clearHistory(tabId) {
    convos.delete(tabId);
    savedIds.delete(tabId); // the saved copy itself is kept
    setSaveError(tabId, null);
    return chrome.storage.session.remove([historyKey(tabId), linkKey(tabId)]);
}

function renderHistory() {
    els.messages.replaceChildren(els.emptyTpl.content.cloneNode(true));
    for (const m of history) addMessage(m.role, m.content);
    renderSaveError();

    // A reply may still be streaming for this tab: show it and keep it updating here.
    const stream = streams.get(currentTabId);
    if (stream) {
        addMessage("user", stream.userText);
        for (const msg of stream.notices) addMessage("notice", msg);
        stream.bubble = addMessage("assistant", stream.reply, "pending");
    }
    setBusy(Boolean(stream));
    updateSaveState();
}

function stopStream(tabId, { discard = false } = {}) {
    const stream = streams.get(tabId);
    if (!stream) return;
    if (discard) {
        stream.cleared = true; // tells send() not to save the reply
        streams.delete(tabId); // and keeps it out of the chat from now on
    }
    stream.controller.abort();
}

function hostOf(url) {
    try {
        const u = new URL(url);
        return u.protocol.startsWith("http") ? u.hostname : u.protocol.replace(":", "");
    } catch {
        return "";
    }
}

// Point the panel at the active tab: update the title and show that tab's chat.
async function syncToActiveTab() {
    const tab = await getActiveTab();
    const title = tab?.title || tab?.url || "No page";
    els.pageTitle.textContent = title;
    els.pageTitle.title = title;
    els.pageHost.textContent = hostOf(tab?.url);
    els.pageHost.title = tab?.url || "";

    if (!tab || tab.id === currentTabId) return;
    currentTabId = tab.id;
    const loaded = await loadHistory(tab.id);
    if (currentTabId !== tab.id) return; // user switched again while loading
    history = loaded;
    savedList.cancelConfirm(); // its question was about the previous tab
    renderHistory();
}

// Another window's panel can change a tab's history (tabs can move between
// windows). Keep this panel's cached copy in step, even mid-reply: send()
// adds a finished reply to whatever the cache holds by then.
chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "session") return;
    for (const [key, { newValue }] of Object.entries(changes)) {
        if (!key.startsWith(LINK_PREFIX)) continue;
        const tabId = Number(key.slice(LINK_PREFIX.length));
        if (!convos.has(tabId)) continue; // read when the tab's history is loaded
        if (newValue) savedIds.set(tabId, newValue);
        else savedIds.delete(tabId);
        if (tabId === currentTabId) updateSaveState();
    }
    for (const [key, { newValue }] of Object.entries(changes)) {
        if (!key.startsWith("history_")) continue;
        const tabId = Number(key.slice("history_".length));
        // Another panel cleared this tab's chat: don't save a reply this panel
        // is still streaming for it.
        if (newValue === undefined && streams.has(tabId)) streams.get(tabId).cleared = true;
        const cached = convos.get(tabId);
        const next = newValue || [];
        if (!cached) continue;
        if (JSON.stringify(cached) === JSON.stringify(next)) continue; // this panel's own save
        convos.set(tabId, next);
        if (tabId === currentTabId) {
            history = next;
            renderHistory();
        }
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    stopStream(tabId, { discard: true });
    clearHistory(tabId);
});

// ---------- Saved conversations ----------
// The first save is manual. After that, saveHistory() updates the saved copy
// whenever a reply finishes.

const REPLY_IN_PROGRESS = "Wait for the reply to finish, or stop it, before opening a saved chat.";

const savedList = createSavedList(els.savedList, {
    currentId: () => savedIds.get(currentTabId),
    beforeOpen: async (id) => {
        if (currentTabId == null || await findTabWithSaved(id)) return {}; // nothing gets replaced
        if (streams.has(currentTabId)) return { refusal: REPLY_IN_PROGRESS };
        const convo = await loadHistory(currentTabId);
        return convo.length && !savedIds.has(currentTabId)
            ? { question: "Replace the chat in this tab? It isn't saved." }
            : {};
    },
    open: openSaved,
});

// Record a failed save, or pass null once a save works.
function setSaveError(tabId, message) {
    if (message) saveErrors.set(tabId, message);
    else saveErrors.delete(tabId);
    if (tabId === currentTabId) renderSaveError();
}

// Show the current tab's failed save, if any, in a single notice.
function renderSaveError() {
    els.messages.querySelector(".save-error")?.remove();
    const message = saveErrors.get(currentTabId);
    if (message) addMessage("notice", message, "save-error");
}

function saveErrorText(what, err) {
    const hint = /quota/i.test(err.message) ? " Storage is full: delete some saved chats to make room." : "";
    return `Couldn't save ${what} (${err.message}).${hint}`;
}

function updateSaveState() {
    const saved = savedIds.has(currentTabId);
    const label = saved ? "Saved. New messages are saved automatically." : "Save chat";
    // Once saved, a click does nothing, but the button stays focusable so
    // keyboard and screen reader users can reach its label.
    els.saveBtn.disabled = !saved && (currentTabId == null || !history.length);
    els.saveBtn.setAttribute("aria-disabled", String(els.saveBtn.disabled || saved));
    els.saveBtn.classList.toggle("saved", saved);
    els.saveBtn.title = label;
    els.saveBtn.setAttribute("aria-label", label);
    if (!els.savedPanel.hidden) savedList.refresh();
}

async function saveCurrentChat() {
    const tabId = currentTabId;
    if (tabId == null) return;
    const convo = await loadHistory(tabId);
    if (!convo.length || savedIds.has(tabId)) return;

    // Link the tab first, so a second click or a reply that finishes now
    // goes to this same saved copy.
    const id = crypto.randomUUID();
    savedIds.set(tabId, id);
    updateSaveState();
    try {
        const tab = await chrome.tabs.get(tabId);
        await locked(async () => {
            // Link first: if that fails, no copy is left behind for a retry to duplicate.
            // If the chat was cleared or the tab closed meanwhile, the copy is
            // still saved, as asked, but not linked.
            if (savedIds.get(tabId) === id) await chrome.storage.session.set({ [linkKey(tabId)]: id });
            await createSaved({
                id,
                title: tab.title || tab.url || "Untitled",
                url: tab.url || "",
                messages: [...convo],
            });
        });
        setSaveError(tabId, null);
    } catch (err) {
        if (savedIds.get(tabId) === id) {
            savedIds.delete(tabId);
            chrome.storage.session.remove(linkKey(tabId)).catch(() => {});
        }
        updateSaveState();
        setSaveError(tabId, saveErrorText("this chat", err));
    }
}

async function openSaved(id) {
    const tabId = currentTabId;
    if (tabId == null) return;

    // One tab at a time: two tabs adding to the same saved copy would
    // overwrite each other's messages. The lock covers the check and the link,
    // so two windows can't both open it.
    const openIn = await locked(async () => {
        const tab = await findTabWithSaved(id);
        if (!tab) await loadSaved(id, tabId);
        return tab;
    });
    if (openIn) {
        showSaved(false);
        if (openIn.id !== tabId) {
            await chrome.tabs.update(openIn.id, { active: true });
            await chrome.windows.update(openIn.windowId, { focused: true });
        }
    }
}

// Puts a saved conversation in the tab. Call inside locked().
async function loadSaved(id, tabId) {
    const saved = await getSaved(id);
    if (!saved || tabId !== currentTabId) return savedList.refresh();
    showSaved(false);
    if (streams.has(tabId)) {
        // The reply would be added to the conversation being opened. beforeOpen
        // checks this too; this catches a reply that started since.
        addMessage("notice", REPLY_IN_PROGRESS);
        return;
    }
    history = saved.messages;
    convos.set(tabId, history);
    savedIds.set(tabId, id);
    setSaveError(tabId, null);
    renderHistory();
    await chrome.storage.session.set({ [historyKey(tabId)]: history, [linkKey(tabId)]: id });
}

function showSaved(show) {
    if (show) showSettings(false);
    savedList.cancelConfirm();
    els.savedPanel.hidden = !show;
    els.savedBtn.setAttribute("aria-expanded", String(show));
    if (show) {
        savedList.refresh();
        els.savedClose.focus();
    }
}

els.saveBtn.addEventListener("click", saveCurrentChat);
els.savedBtn.addEventListener("click", () => showSaved(els.savedPanel.hidden));
els.savedClose.addEventListener("click", () => showSaved(false));
// On the document, because redrawing the list can drop focus from the drawer.
document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.isComposing || els.savedPanel.hidden) return;
    showSaved(false);
    els.savedBtn.focus();
});

// Another window's panel, or an automatic save, changed the list.
chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || els.savedPanel.hidden) return;
    if (Object.keys(changes).some((key) => key.startsWith(SAVED_PREFIX))) savedList.refresh();
});

// ---------- Settings ----------

async function loadSettings() {
    const stored = await chrome.storage.local.get(DEFAULTS);
    settings = { ...DEFAULTS, ...stored };
    els.baseUrl.value = settings.baseUrl;
    els.apiKey.value = settings.apiKey;
    els.model.value = settings.model;
    if (!settings.apiKey) showSettings(true);
}

function showSettings(show) {
    if (show) showSaved(false);
    els.settings.hidden = !show;
    els.settingsBtn.setAttribute("aria-expanded", String(show));
    if (show) els.baseUrl.focus();
}

els.settings.addEventListener("submit", async (e) => {
    e.preventDefault();
    settings = {
        baseUrl: els.baseUrl.value.trim().replace(/\/+$/, ""),
        apiKey: els.apiKey.value.trim(),
        model: els.model.value.trim(),
    };
    await chrome.storage.local.set(settings);
    els.baseUrl.value = settings.baseUrl;
    els.settingsStatus.textContent = "Saved.";
    setTimeout(() => {
        els.settingsStatus.textContent = "";
        showSettings(false);
    }, 1200);
});

els.settingsBtn.addEventListener("click", () => showSettings(els.settings.hidden));
els.settingsCancel.addEventListener("click", () => showSettings(false));
els.settings.addEventListener("keydown", (e) => {
    if (e.key === "Escape") showSettings(false);
});

// ---------- Send Screenshot / Render Markdown ----------
// Both remembered in storage.local, separately from the API settings. On by default.

// Options the user changed before the saved values loaded; those clicks win.
const touched = new Set();

async function loadOptionPrefs() {
    const { markdown = true, screenshot = true } =
        await chrome.storage.local.get(["markdown", "screenshot"]);
    if (!touched.has("markdown")) els.markdown.checked = markdown;
    if (!touched.has("screenshot")) els.includeShot.checked = screenshot;
    rerenderReplies();
}

els.markdown.addEventListener("change", () => {
    touched.add("markdown");
    chrome.storage.local.set({ markdown: els.markdown.checked });
    rerenderReplies();
});

els.includeShot.addEventListener("change", () => {
    touched.add("screenshot");
    chrome.storage.local.set({ screenshot: els.includeShot.checked });
});

// ---------- Current tab ----------

chrome.tabs.onActivated.addListener(syncToActiveTab);
chrome.tabs.onUpdated.addListener((_id, info, tab) => {
    if (tab.active && (info.title || info.url || info.status === "complete")) syncToActiveTab();
});
chrome.windows?.onFocusChanged?.addListener(syncToActiveTab);

function buildSystemPrompt(page) {
    let prompt =
        "You are a helpful assistant inside a browser side panel. " +
        "Answer the user's questions, using the web page below when relevant. " +
        "Be concise.";
    if (page) {
        prompt += `\n\n--- Current page ---\nTitle: ${page.title}\nURL: ${page.url}`;
        if (page.selection) prompt += `\n\nSelected text:\n${page.selection}`;
        prompt += `\n\nPage content:\n${page.text}`;
    }
    return prompt;
}

// ---------- Messages UI ----------

// Raw text of each assistant bubble, so it can be re-rendered or copied.
const replyText = new WeakMap();

function addMessage(role, text, extraClass = "") {
    els.messages.querySelector(".empty")?.remove();
    const div = document.createElement("div");
    div.className = `msg ${role} ${extraClass}`.trim();
    // Screen readers wait for a streaming reply to finish before reading it.
    if (extraClass.includes("pending")) div.setAttribute("aria-busy", "true");
    if (role === "assistant") {
        const content = document.createElement("div");
        content.className = "content";
        div.append(content, replyActions(div));
        renderReply(div, text);
    } else if (role === "user") {
        // Wrapped in a span so the highlight follows the text across lines.
        const mark = document.createElement("span");
        mark.className = "mark";
        mark.textContent = text;
        div.append(mark);
    } else {
        div.textContent = text;
    }
    els.messages.appendChild(div);
    scrollToBottom();
    return div;
}

// Render a reply as Markdown or plain text, depending on the toggle.
function renderReply(bubble, text) {
    replyText.set(bubble, text);
    const content = bubble.querySelector(".content");
    if (!content) return; // bubble was replaced by an error
    const md = els.markdown.checked;
    content.className = `content ${md ? "md" : "plain"}`;
    if (md) renderMarkdown(text, content);
    else content.textContent = text;
}

function rerenderReplies() {
    for (const bubble of els.messages.querySelectorAll(".msg.assistant")) {
        if (replyText.has(bubble)) renderReply(bubble, replyText.get(bubble));
    }
}

const COPY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

function replyActions(bubble) {
    const actions = document.createElement("div");
    actions.className = "actions";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.title = "Copy reply";
    copy.innerHTML = `${COPY_ICON}<span>Copy</span>`; // static markup, no model text
    copy.addEventListener("click", async () => {
        try {
            await navigator.clipboard.writeText(replyText.get(bubble) || "");
            copy.innerHTML = `${CHECK_ICON}<span>Copied</span>`;
        } catch {
            copy.lastChild.textContent = "Copy failed";
        }
        setTimeout(() => (copy.innerHTML = `${COPY_ICON}<span>Copy</span>`), 1500);
    });
    actions.append(copy);
    return actions;
}

// Grow the message box with its text, up to the CSS max-height.
function autosize() {
    els.input.style.height = "auto";
    els.input.style.height = `${els.input.scrollHeight}px`;
}

function scrollToBottom() {
    els.messages.scrollTop = els.messages.scrollHeight;
}

function setBusy(busy) {
    els.sendBtn.hidden = busy;
    els.stopBtn.hidden = !busy;
    els.input.disabled = busy;
}

// Starter prompts in the empty chat.
els.messages.addEventListener("click", (e) => {
    const btn = e.target.closest(".suggestion");
    if (!btn) return;
    // Keep anything already typed (such as a quoted selection) and add the prompt below it.
    const draft = els.input.value.trimEnd();
    els.input.value = draft ? `${draft}\n\n${btn.textContent}` : btn.textContent;
    send();
});

els.clearBtn.addEventListener("click", () => {
    stopStream(currentTabId, { discard: true });
    history = [];
    if (currentTabId != null) {
        clearHistory(currentTabId);
        convos.set(currentTabId, history);
    }
    renderHistory();
});

// ---------- Sending ----------

async function send() {
    // Don't send until the saved options and the active tab are known, so a
    // quick first message uses the saved Send Screenshot choice and is saved
    // to the right tab.
    await ready;
    const text = els.input.value.trim();
    if (!text || streams.has(currentTabId)) return;
    if (!settings.apiKey || !settings.baseUrl || !settings.model) {
        showSettings(true);
        addMessage("notice", "Set the base URL, API key and model first.");
        return;
    }

    // Pin the tab now, so the reply is saved to the right tab even if the user
    // switches tabs while the page is read or the reply streams.
    const tabId = currentTabId;
    const stream = {
        controller: new AbortController(),
        userText: text,
        notices: [],
        reply: "",
        bubble: null,
        cleared: false,
        frame: 0,
    };
    streams.set(tabId, stream);

    els.input.value = "";
    autosize();
    addMessage("user", text, "fresh");
    stream.bubble = addMessage("assistant", "", "pending");
    setBusy(true);

    // Notices go above the reply bubble. They're kept on the stream too, so
    // renderHistory() can show them if the user switches away and back.
    const notice = (msg) => {
        stream.notices.push(msg);
        const div = document.createElement("div");
        div.className = "msg notice";
        div.textContent = msg;
        stream.bubble.before(div);
    };

    // Get this tab's conversation by id. `history` can still be the previous
    // tab's if the panel is loading this tab's history right after a switch.
    const convo = tabId == null ? history : await loadHistory(tabId);

    // Read the tab this question belongs to, which may no longer be the active one.
    const tab = tabId == null
        ? await getActiveTab()
        : await chrome.tabs.get(tabId).catch(() => null);
    let page = null;
    let screenshot = null;

    if (tab) {
        try {
            page = await getPageContext(tab);
        } catch (err) {
            notice(`Can't read this page (${err.message}). Answering without it.`);
        }
    }
    if (els.includeShot.checked && tab && !tab.active) {
        // captureVisibleTab can only see the active tab.
        notice("Skipped the screenshot because you switched tabs.");
    } else if (els.includeShot.checked && tab) {
        try {
            screenshot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
        } catch (err) {
            notice(`Screenshot failed (${err.message}).`);
        }
    }

    const buildMessages = (withScreenshot) => [
        { role: "system", content: buildSystemPrompt(page) },
        ...convo,
        {
            role: "user",
            content: withScreenshot
                ? [
                    { type: "text", text },
                    { type: "image_url", image_url: { url: screenshot } },
                ]
                : text,
        },
    ];

    // Re-render the Markdown at most once per frame while chunks arrive.
    const render = () => {
        cancelAnimationFrame(stream.frame);
        stream.frame = 0;
        renderReply(stream.bubble, stream.reply);
        if (stream.bubble.isConnected) scrollToBottom();
    };

    // Add the exchange to the tab's latest history, not the array captured at
    // the start: another window's panel may have saved newer messages since.
    let saved = null;
    const record = () => {
        if (stream.cleared) return;
        saved = convos.get(tabId) ?? convo;
        saved.push({ role: "user", content: text }, { role: "assistant", content: stream.reply });
    };

    const onDelta = (delta) => {
        stream.reply += delta;
        if (!stream.frame) stream.frame = requestAnimationFrame(render);
    };

    try {
        try {
            await streamChat(buildMessages(Boolean(screenshot)), stream.controller.signal, onDelta);
        } catch (err) {
            // Many models don't take images and reject the whole request.
            // Ask again with the page text only, and say why.
            if (!screenshot || stream.reply || !rejectsInput(err)) throw err;
            notice("This model doesn't accept screenshots, so it answered from the page text only. Uncheck Send Screenshot to skip this.");
            await streamChat(buildMessages(false), stream.controller.signal, onDelta);
        }
        render();
        record();
    } catch (err) {
        if (err.name === "AbortError") {
            render();
            const stopped = document.createElement("div");
            stopped.className = "stopped";
            stopped.textContent = "(stopped)";
            stream.bubble.querySelector(".actions").before(stopped);
            if (stream.reply) record();
        } else {
            cancelAnimationFrame(stream.frame);
            stream.bubble.className = "msg error";
            stream.bubble.textContent = err.message;
        }
    } finally {
        stream.bubble.classList.remove("pending");
        stream.bubble.removeAttribute("aria-busy");
        if (streams.get(tabId) === stream) streams.delete(tabId);
        if (tabId === currentTabId && !streams.has(tabId)) {
            setBusy(false);
            els.input.focus();
        }
    }
    if (tabId != null && saved) {
        if (tabId === currentTabId) updateSaveState();
        try {
            await saveHistory(tabId, saved);
        } catch (err) {
            setSaveError(tabId, saveErrorText("the latest messages", err));
        }
    }
}

// Request errors that can mean "this model can't take this input" (an image),
// as opposed to auth, rate limit or server errors, which a retry won't fix.
const INPUT_REJECTED = new Set([400, 404, 413, 415, 422]);

function rejectsInput(err) {
    return INPUT_REJECTED.has(err.status);
}

// POST {baseUrl}/chat/completions with stream: true and parse the SSE stream.
// Calls onDelta(text) per chunk; resolves with the full reply.
async function streamChat(messages, signal, onDelta) {
    const res = await fetch(`${settings.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${settings.apiKey}`,
        },
        body: JSON.stringify({ model: settings.model, messages, stream: true }),
        signal,
    });

    if (!res.ok) {
        const body = await res.text().catch(() => "");
        const err = new Error(`HTTP ${res.status} ${res.statusText}\n${body}`.trim());
        err.status = res.status;
        throw err;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let full = "";

    for (; ;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop(); // keep the partial last line

        for (const raw of lines) {
            const line = raw.trim();
            if (!line.startsWith("data:")) continue; // skip comments / keep-alives
            const data = line.slice(5).trim();
            if (data === "[DONE]") return full;
            let json;
            try {
                json = JSON.parse(data);
            } catch {
                continue;
            }
            if (json.error) {
                const err = new Error(json.error.message || JSON.stringify(json.error));
                err.status = Number(json.error.code) || undefined;
                throw err;
            }
            const delta = json.choices?.[0]?.delta?.content;
            if (delta) {
                full += delta;
                onDelta(delta);
            }
        }
    }
    return full;
}

els.sendBtn.addEventListener("click", send);
els.stopBtn.addEventListener("click", () => stopStream(currentTabId));
els.input.addEventListener("input", autosize);
els.input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        send();
    }
});

// ---------- Right-click "Ask Page Helper about this" ----------
// background.js stores the selection in storage.session as pendingAsk_<windowId>.
// The panel for that window quotes it in the input, ready for a question.

const PENDING_MAX_AGE = 60_000; // ignore a hand-off left over from earlier
const pendingKey = chrome.windows.getCurrent().then((win) => `pendingAsk_${win.id}`);

async function takePendingAsk() {
    const key = await pendingKey;
    const { [key]: pendingAsk } = await chrome.storage.session.get(key);
    if (!pendingAsk) return;
    await chrome.storage.session.remove(key);
    if (Date.now() - pendingAsk.at > PENDING_MAX_AGE) return;

    const text = pendingAsk.text.trim();
    if (!text) return;
    const quote = text.split("\n").map((line) => `> ${line}`).join("\n");
    // Keep anything already typed, and add the quote below it.
    const draft = els.input.value.trimEnd();
    els.input.value = draft ? `${draft}\n\n${quote}\n\n` : `${quote}\n\n`;
    els.input.focus();
    els.input.setSelectionRange(els.input.value.length, els.input.value.length);
    autosize();
    els.input.scrollTop = els.input.scrollHeight;
}

chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "session") return;
    const added = Object.entries(changes).some(([k, c]) => k.startsWith("pendingAsk_") && c.newValue);
    if (added) takePendingAsk();
});

renderHistory();
loadSettings();
const ready = Promise.all([loadOptionPrefs(), syncToActiveTab()]).catch(() => {});
takePendingAsk();
