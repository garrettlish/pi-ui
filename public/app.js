/* pi-ui frontend: talks to the local server (server.js), which hosts the pi
 * SDK in-process. No framework, no build step today (see AGENTS.md: a build is
 * allowed when it earns its place, it is not forbidden). */
"use strict";

// ---------------------------------------------------------------------------
// tiny helpers
// ---------------------------------------------------------------------------
const $ = (sel) => document.querySelector(sel);
/** The quiet legend beside Send. It replaces the paragraph that used to live in
 *  the placeholder ("type / for commands & skills, attach or drop files, Enter
 *  to send…"), which was re-read after every send, clipped at narrow widths and
 *  competed with the draft for attention. */
const HINT_IDLE = "/ commands · ⇧⏎ new line";
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** parse a trusted static markup string into DOM nodes. DOMParser documents
 *  are inert — scripts never run — and every current caller passes either
 *  pre-escaped content (renderMarkdown) or hardcoded SVG markup (DIR_ICON). */
function htmlFragment(markup) {
  return [...new DOMParser().parseFromString(markup, "text/html").body.childNodes];
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "html") node.replaceChildren(...htmlFragment(v));
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null) continue;
    node.append(c.nodeType ? c : document.createTextNode(c));
  }
  return node;
}

/** Cached formatters. `toLocaleTimeString`/`toLocaleString` construct a new
 *  Intl object on every call, and both are called once per transcript item —
 *  a 3,260-item session built ~3,450 timestamps during one render (measured:
 *  124 ms for 5,000 fmtTime calls, 134 ms for fmtDate). One reused
 *  Intl.DateTimeFormat per shape costs 2.5 ms for the same 5,000. The options
 *  are constant, so the formatter only has to be built once. */
const TIME_FMT = new Intl.DateTimeFormat([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const DATE_FMT = new Intl.DateTimeFormat([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function fmtTime(ms) {
  if (!ms) return "";
  return TIME_FMT.format(ms);
}
function fmtDate(ms) {
  if (!ms) return "";
  return DATE_FMT.format(ms);
}
function fmtDuration(d) {
  if (d == null) return "";
  return d >= 1000 ? `${(d / 1000).toFixed(1)}s` : `${Math.round(d)}ms`;
}
function fmtCost(c) {
  if (!c) return "$0";
  return c >= 0.01 ? `$${c.toFixed(2)}` : `$${c.toFixed(4)}`;
}
function fmtTokens(n) {
  if (n == null) return "—";
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
/** exact token counts for the header/context popover: 60000 -> "60,000" */
function fmtNum(n) {
  if (n == null || isNaN(n)) return "—";
  return Math.round(n).toLocaleString("en-US");
}
/** compact k-unit counts for the ctx pill: 60000 -> "60k", 1000000 -> "1,000k" */
function fmtK(n) {
  if (n == null || isNaN(n)) return "—";
  if (n < 1000) return Math.round(n).toLocaleString("en-US");
  const k = n / 1000;
  return `${Number.isInteger(k) ? k.toLocaleString("en-US") : k.toFixed(1)}k`;
}

function toast(message, type = "info", ms = 5000) {
  const t = el("div", { class: `toast ${type}`, text: message });
  $("#toasts").append(t);
  setTimeout(() => t.remove(), ms);
}

/** keydown handler that activates an element with Enter/Space (for focusable rows) */
function onActivate(fn) {
  return (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      fn();
    }
  };
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------
const TAB_KEY = "piweb-sidebar-tab";
const SIDEBAR_TABS = ["recent", "workspaces", "followups"];
/** which follow-up tag groups the user folded shut in the sidebar tree */
const FOLLOWUP_TAGS_CLOSED_KEY = "piweb-followup-tags-closed";
const SIDEBAR_COLLAPSED_KEY = "piweb-sidebar-collapsed";
/** thinking blocks the reader opened, keyed by sessionFile + block identity, so
 *  a re-render (a tool result attaching, a replay) does not re-fold what they
 *  just expanded — see thinkingBlockKey() */
const THINKING_OPEN_KEY = "piweb-thinking-open";
const THINKING_OPEN_MAX = 400;
/** the header toggle: render every thinking block expanded */
const THINKING_ALL_KEY = "piweb-thinking-expand-all";
/** the exact problem set the reader dismissed; keyed on the messages so a new
 *  warning is not hidden behind an older acknowledgement */
const PROBLEMS_DISMISSED_KEY = "piweb-problems-dismissed";

/** The problem set the reader already dismissed, or "" when none was. */
function dismissedProblems() {
  try {
    return localStorage.getItem(PROBLEMS_DISMISSED_KEY) || "";
  } catch {
    return "";
  }
}

/** Remember a dismissal. Cleared implicitly: a different problem set produces a
 *  different signature, so an old dismissal never hides a new problem. */
function saveDismissedProblems(signature) {
  try {
    localStorage.setItem(PROBLEMS_DISMISSED_KEY, signature);
  } catch {
    // private mode / quota: the banner simply comes back next load
  }
}
const PROMPT_HISTORY_KEY = "piweb-prompt-history";
const PROMPT_HISTORY_MAX = 200;
/** how many leftover processes the composer dock lists before deferring to the
 *  resources panel; the dock is a prompt-adjacent reminder, not a process table */
const PROCESS_ROWS_MAX = 3;

const state = {
  items: [], // transcript items (ordered, active branch + live)
  executions: new Map(), // toolCallId -> { status, updates[], result, isError, durationMs }
  isStreaming: false,
  isCompacting: false,
  /** Date.now() of the last sign of life from the current run: the prompt going
   *  out, or any event arriving for it. `null` when no run is in flight. The
   *  status bar derives "waiting for a reply" from this, so a provider that
   *  accepts the request and then sends nothing becomes visible instead of
   *  looking like a slow model. */
  lastActivityAt: null,
  /** Set while the server has looked at the connection and found it healthy, so
   *  the status line can say "the model is thinking" instead of implying a
   *  fault. Cleared by the next real event. */
  waitingNote: "",
  sessionFile: null,
  sessionId: null,
  sessionName: null,
  leafId: null, // active-branch leaf from get_entries
  model: null,
  /** Date.now() of the last user-initiated model pick; guards against stale
   *  get_state snapshots (issued before the pick) resetting the selection */
  modelPickedAt: 0,
  models: [],
  commands: [], // discoverable slash commands (extension commands, prompt templates, skills)
  mcps: null, // { servers, errors } from /api/mcp; null = not fetched yet
  mcpsAt: 0, // when that snapshot was taken
  /** tools pi can call, from `get_tools`: name, description, exposure,
   *  namespace and outputSchema. null = not fetched yet */
  tools: null,
  /** Problems the SDK reported while this session was being built: a broken
   *  models.json, an extension that threw while loading, a restored model that
   *  no longer exists. Pushed as `server`/`session_problems` and replayed on
   *  attach. Shown as a banner because the failure they describe is otherwise
   *  invisible — an empty model picker or a missing extension looks like a
   *  working session that simply does nothing. */
  problems: [],
  /** the problem signature the reader dismissed, mirrored to localStorage so
   *  the same warning does not reappear on the next load */
  problemsDismissed: dismissedProblems(),
  /** background processes this session's bash calls left running (pid, command,
   *  cwd, port, since); the server pushes updates, so this is a mirror */
  processes: [],
  /** how many of `processes` the resources badge has already been answered for */
  processesAcked: 0,
  thinkingLevel: null,
  thinkingLevels: [],
  stats: null,
  queued: { steering: /** @type {string[]} */ ([]), followUp: /** @type {string[]} */ ([]) },
  sessions: [],
  /** saved follow-ups (summaries kept out of their session), newest first */
  followups: [],
  /** open follow-up in the main column, or null; while set, the transcript is
   *  not shown and no pi process is involved */
  openFollowup: null,
  /** true while the open follow-up is being edited in place (title + body) */
  followupEditing: false,
  /** true when the open follow-up was opened from the library page, so Back
   *  returns to the list instead of the transcript */
  followupFromLibrary: false,
  cwd: null,
  /** selected workspace cwd; null = workspace list view; undefined = not yet initialized */
  workspace: undefined,
  /** saved follow-ups whose tag group is collapsed in the sidebar, by tag name;
   *  a tree whose branches forgot their state would re-open on every render */
  followupTagsClosed: closedFollowupTags(),
  /** sidebar view: "recent" = flat list across all workspaces, "workspaces" = two-level,
   *  "followups" = saved summaries, grouped by tag */
  sidebarTab: SIDEBAR_TABS.includes(localStorage.getItem(TAB_KEY)) ? localStorage.getItem(TAB_KEY) : "recent",
  /** true = every thinking block renders expanded (the header toggle). The
   *  per-block set below is still what decides for a block the reader touched,
   *  so flipping the global switch never discards their individual choices. */
  thinkingExpandAll: localStorage.getItem(THINKING_ALL_KEY) === "1",
  /** per-block explicit choice, keyed by thinkingBlockKey(); a key absent from
   *  this map follows thinkingExpandAll */
  thinkingChoice: openThinkingKeys(),
};

// ---------------------------------------------------------------------------
// sidebar collapse / expand
// ---------------------------------------------------------------------------
function sidebarCollapsed() {
  return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
}

function applySidebarCollapsed(collapsed) {
  document.body.classList.toggle("sidebar-collapsed", collapsed);
  document.getElementById("btn-sidebar-expand").classList.toggle("hidden", !collapsed);
}

function toggleSidebar() {
  // The class is the truth, not the stored preference: below the drawer
  // threshold the panel starts closed without anything having been written to
  // storage, so deriving the next state from the saved value would leave the
  // first tap with nothing to do. Toggling the class makes the button work in
  // both directions.
  const collapsed = !document.body.classList.contains("sidebar-collapsed");
  if (collapsed) localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
  else localStorage.removeItem(SIDEBAR_COLLAPSED_KEY);
  applySidebarCollapsed(collapsed);
}

document.getElementById("btn-sidebar-collapse").addEventListener("click", toggleSidebar);
document.getElementById("btn-sidebar-expand").addEventListener("click", toggleSidebar);
/** The narrow-window drawer threshold, mirrored from the media query in
 *  style.css that turns the sidebar into an off-canvas panel. Kept as a named
 *  constant because `applySidebarCollapsed(sidebarCollapsed())` below needs to
 *  know whether "not collapsed" still means "on screen". The smoke test pins
 *  the two files to the same number — change both, or neither. */
const NARROW_WINDOW = 1000;
applySidebarCollapsed(sidebarCollapsed() || window.innerWidth <= NARROW_WINDOW);
// A window can be resized across the threshold after boot (a desktop window
// dragged narrow, a tablet rotated). The drawer state follows the width, so a
// wide window that becomes narrow closes the panel instead of leaving a
// full-height column taking half the screen — and vice versa.
let wasNarrow = window.innerWidth <= NARROW_WINDOW;
window.addEventListener("resize", () => {
  const isNarrow = window.innerWidth <= NARROW_WINDOW;
  if (isNarrow === wasNarrow) return;
  wasNarrow = isNarrow;
  // Crossing back to a wide window restores the reader's own preference; the
  // inline width is cleared so the CSS (or a fresh drag) owns it again.
  if (!isNarrow) {
    $("#sidebar").style.width = "";
    $("#sidebar").style.minWidth = "";
    applySidebarCollapsed(sidebarCollapsed());
  } else {
    applySidebarCollapsed(true);
  }
});
// A tap on the scrim closes the drawer. It only receives pointer events while
// the drawer is open (see style.css), so this handler is inert on desktop.
$("#sidebar-scrim").addEventListener("click", () => {
  applySidebarCollapsed(true);
  localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
});
// Escape closes the drawer too. It is checked before the global Esc handlers
// (abort a run) would act on it, and only when the drawer is actually open, so
// on a wide window Esc keeps its existing meaning.
window.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape") return;
    if (window.innerWidth > NARROW_WINDOW) return;
    if (document.body.classList.contains("sidebar-collapsed")) return;
    applySidebarCollapsed(true);
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
  },
  true // capture: the drawer owns Esc while it is open
);

// ---------------------------------------------------------------------------
// server bridge
// ---------------------------------------------------------------------------
// One client id per browser tab: each tab attaches to its own pi session
// process on the server, so tabs run independent sessions in parallel.
const CLIENT_ID = crypto.randomUUID();

async function api(path, opts) {
  let res;
  try {
    res = await fetch(path, opts);
  } catch (err) {
    // A transport failure is not a per-request error: the server is gone or
    // hung, which breaks every other command too. Record it once, then rethrow
    // so each caller still reports its own context.
    if (isTransportError(err)) markServerUnreachable("no response from the server");
    throw err;
  }
  // The server answered at all, which is what "reachable" means; an HTTP error
  // below is a real per-request failure and must not be reported as a dead server.
  markServerReachable();
  if (!res.ok) {
    // Surface the server's own message: a bare status code leaves the user with
    // no way to tell a stale session link from a real failure.
    let detail = "";
    try {
      const body = await res.json();
      if (body && typeof body.error === "string") detail = body.error;
    } catch {
      // a non-JSON error body (a proxy page) has nothing useful to add
    }
    throw new Error(detail ? `${path}: ${detail}` : `${path}: HTTP ${res.status}`);
  }
  return res.json();
}

async function cmd(type, extra = {}) {
  let res;
  try {
    res = await fetch("/api/cmd", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client: CLIENT_ID, type, ...extra }),
    });
  } catch (err) {
    if (isTransportError(err)) markServerUnreachable("no response from the server");
    throw err;
  }
  markServerReachable();
  const body = await res.json();
  if (body && body.success === false) {
    /** @type {Error & { response?: unknown }} */
    const err = new Error(body.error || `${type} failed`);
    err.response = body;
    throw err;
  }
  return body;
}

// ---------------------------------------------------------------------------
// markdown (small subset, all input pre-escaped)
// ---------------------------------------------------------------------------
function inlineMd(s) {
  return s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|\W)\*([^*\s][^*]*)\*/g, "$1<em>$2</em>")
    // http(s) opens in a new tab; file: cannot, because Chrome refuses to
    // navigate an http page to a local path ("Not allowed to load local
    // resource"). It is still rendered as a link — a silent, unclickable one
    // would be worse — and the click handler below turns it into the one thing
    // the reader can act on: the path on the clipboard.
    .replace(/\[([^\]]+)\]\(((?:https?|file):\/\/[^)\s]+)\)/g, (match, text, href) =>
      href.startsWith("file:")
        ? `<a class="local-link" href="${href}" title="A browser page cannot open a local file — clicking copies the path">${text}</a>`
        : `<a href="${href}" target="_blank" rel="noopener">${text}</a>`
    );
}

/** pi expands a skill invocation into a user message whose text is its own
 *  `<skill name="…" location="…">` block wrapping the whole SKILL.md, plus the
 *  arguments the user typed after it. Rendering that raw turns a one-line
 *  request into thousands of words of instruction text that is not part of the
 *  conversation. Parse it so the transcript can show the invocation and the
 *  prompt, and keep the body behind a disclosure. Format and the
 *  close-then-blank-line-then-prompt shape are pi's own (see parseSkillBlock in
 *  pi's agent-session.ts), so a change there fails loudly as a normal message
 *  rather than mis-rendering. */
function parseSkillBlock(text) {
  const match = String(text || "").match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
  if (!match) return null;
  return { name: match[1], location: match[2], content: match[3], userMessage: match[4] ? match[4].trim() : "" };
}

/** true for a markdown table separator row, e.g. "| --- | :---: |" */
function isTableSep(line) {
  const t = line.trim();
  if (!t.includes("|") || !t.includes("-")) return false;
  const cells = t.replace(/^\|/, "").replace(/\|$/, "").split("|");
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c.trim()));
}

/** true when line i is a table header row (contains | and next line is a separator) */
function isTableStart(lines, i) {
  return lines[i].includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1]);
}

// ---------------------------------------------------------------------------
// Slack mrkdwn
// ---------------------------------------------------------------------------
// Slack is not a document: pasting a summary's Markdown into a message shows
// the Markdown itself, because Slack's dialect differs — *bold* not **bold**,
// <url|label> not [label](url), no headings, no tables. The copy button for a
// document keeps the rich flavour; this is the text a message needs.

/** Escape the three characters Slack reads as control syntax. `&` must go
 *  first, or the entities this function writes would be escaped again. */
function slackEsc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Display width of a table cell: a CJK glyph occupies two columns, so padding
 *  by length alone leaves a Chinese summary's table visibly ragged. */
function cellWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += /[\u1100-\u115f\u2e80-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return w;
}

/** A table cell as plain text, for a code block where nothing is markup. */
function slackCellText(cell) {
  return cell
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/(^|\W)\*([^*\s][^*]*)\*/g, "$1$2")
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1 ($2)");
}

/** One line of inline Markdown as Slack mrkdwn.
 *
 *  Delimiters are lifted out as sentinels in the order Slack would misread
 *  them: inline code first (its content must stay byte-for-byte literal — a
 *  `*` inside `code` is not emphasis and a `<` in code is not an escape), then
 *  bold, whose `*bold*` would otherwise be rewritten as `_bold_` by the italic
 *  rule below it. Everything left is escaped before the link rule, because
 *  Slack reads `<` and `<url|label>` as its own syntax. */
function slackInline(raw) {
  const held = [];
  const hold = (text) => `\u0000${held.push(text) - 1}\u0000`;
  let s = String(raw).replace(/`([^`]+)`/g, (m, code) => hold(`\`${code}\``));
  s = slackEsc(s);
  s = s.replace(/\[([^\]]+)\]\(((?:https?|file):\/\/[^)\s]+)\)/g, (m, label, href) => `<${href}|${label}>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, (m, bold) => hold(`*${bold}*`));
  s = s.replace(/(^|[^\w*])\*([^*\s][^*]*)\*/g, "$1_$2_");
  s = s.replace(/~~([^~]+)~~/g, "~$1~");
  // a held span can hold another (bold around code), so restore until settled
  for (let prev = ""; prev !== s; ) {
    prev = s;
    s = s.replace(/\u0000(\d+)\u0000/g, (m, n) => held[Number(n)]);
  }
  return s;
}

/** Whole Markdown document as Slack mrkdwn. A fenced block loses its info
 *  string — Slack would print the language as the first line of code — and a
 *  table becomes a code block, the only monospaced surface Slack has. */
function slackMrkdwn(text) {
  const lines = String(text ?? "").split("\n");
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^```(\S*)\s*$/);
    if (fence) {
      const buf = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) buf.push(lines[i++]);
      i++; // closing fence
      // A Slack code block renders its content literally: escaping here would
      // paste "&lt;" where the code said "<".
      out.push("```\n" + buf.join("\n") + "\n```");
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)/);
    if (h) {
      // Slack has no headings and no nested formatting: bold is the only
      // emphasis it honours, so the heading's own emphasis is dropped rather
      // than pasted as a literal `*Title _here_*`.
      const text = h[2]
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/(^|\W)\*([^*\s][^*]*)\*/g, "$1$2");
      out.push(`*${slackInline(text).trim()}*`);
      i++;
      continue;
    }
    const li = line.match(/^(\s*)([-*]|\d+\.)\s+(.*)$/);
    if (li) {
      out.push(`${li[1]}${/\d/.test(li[2]) ? li[2] : "•"} ${slackInline(li[3])}`);
      i++;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(`> ${slackInline(lines[i].replace(/^\s*>\s?/, ""))}`);
        i++;
      }
      out.push(buf.join("\n"));
      continue;
    }
    if (isTableStart(lines, i)) {
      const splitRow = (row) => {
        let t = row.trim();
        if (t.startsWith("|")) t = t.slice(1);
        if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
        return t.split(/(?<!\\)\|/).map((c) => slackCellText(c.trim().replace(/\\\|/g, "|")));
      };
      const head = splitRow(lines[i]);
      i += 2; // header + separator row
      const rows = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
      const widths = head.map((c, k) => Math.max(cellWidth(c), ...rows.map((r) => cellWidth(r[k] ?? ""))));
      const row = (cells) =>
        cells
          .map((c, k) => c + " ".repeat(Math.max(0, widths[k] - cellWidth(c))))
          .join(" | ")
          .replace(/\s+$/, "");
      out.push("```\n" + [head, ...rows].map(row).join("\n") + "\n```");
      continue;
    }
    if (line.trim() === "") {
      out.push("");
      i++;
      continue;
    }
    // A paragraph keeps its own line breaks: Slack shows them, and collapsing
    // them would reflow text the writer deliberately broke.
    out.push(slackInline(line));
    i++;
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** One contiguous run of list lines, as nested `<ul>`/`<ol>`.
 *
 *  Indentation is the only nesting signal Markdown gives, and flattening it
 *  loses real structure: a transcript's "rule, then its two sub-rules" rendered
 *  as three sibling bullets reads as three peers. The original flat renderer did
 *  exactly that for the 22 nested items found across the saved sessions.
 *
 *  A run ends at the first non-list line, blank lines included — a looser list
 *  (blank lines between items) still renders as several lists, which is what it
 *  did before and keeps this a rendering fix rather than a parser rewrite. */
function renderList(lines, start) {
  const items = [];
  let i = start;
  while (i < lines.length) {
    const m = lines[i].match(/^(\s*)([-*]|(\d+)\.)\s+(.*)$/);
    if (!m) break;
    items.push({ indent: m[1].length, ordered: m[3] !== undefined, num: m[3], text: m[4] });
    i++;
  }
  const openTag = (item) => {
    // a list that starts at 3 must keep its numbering: dropping it renumbers the
    // reader's steps 1,2,3. Only the first item's number can start a list.
    const startAt = item.ordered && item.num !== "1" ? ` start="${item.num}"` : "";
    return `<${item.ordered ? "ol" : "ul"}${startAt}><li>`;
  };
  const stack = []; // { indent, tag }: the lists currently open, outermost first
  let html = "";
  for (const item of items) {
    const tag = item.ordered ? "ol" : "ul";
    // dedent: every list opened below this item's indent has to close first
    while (stack.length && item.indent < stack[stack.length - 1].indent) {
      html += `</li></${stack.pop().tag}>`;
    }
    const top = stack[stack.length - 1];
    if (!top) {
      html += openTag(item);
      stack.push({ indent: item.indent, tag });
    } else if (item.indent > top.indent) {
      html += openTag(item);
      stack.push({ indent: item.indent, tag });
    } else {
      html += "</li>";
      // same depth, different marker: a sibling list, not a new item
      if (top.tag !== tag) {
        html += `</${stack.pop().tag}><${tag}>`;
        stack.push({ indent: item.indent, tag });
      }
      html += "<li>";
    }
    html += inlineMd(item.text);
  }
  while (stack.length) html += `</li></${stack.pop().tag}>`;
  return { html, next: i };
}

/** Prism grammar for a fence's info string, or null when there is nothing to
 *  highlight. `text`/`txt`/`plain` are Prism's no-op grammars, and a fence with
 *  no info string would need guessing — a bash session's code is mostly shell,
 *  but guessing wrong colors identifiers as strings and reads worse than plain. */
function prismGrammar(lang) {
  if (!lang || !prism()) return null;
  const name = FENCE_LANGS[lang.toLowerCase()] || lang.toLowerCase();
  const grammar = prism()?.languages[name];
  return grammar && name !== "plain" && name !== "text" ? { name, grammar } : null;
}
/** Fence info strings that name a Mermaid diagram rather than a code block.
 *  "mermaid" is the documented one; "mmd" is what some people type. */
function isMermaidFence(lang) {
  const name = String(lang || "").toLowerCase();
  return name === "mermaid" || name === "mmd";
}

/** The vendored Mermaid API, or null while the script is still absent.
 *
 *  NOT named `mermaid`: app.js is a classic script, so a top-level function
 *  declaration here lands on the global object — and so does the bundle's own
 *  `globalThis["mermaid"] = …`. A helper called `mermaid()` therefore made
 *  `window.mermaid` truthy before the vendor file had ever been fetched, so the
 *  "already loaded?" check passed, the script was never injected, and every
 *  diagram fell through to its source with `render is not a function`.
 *
 *  The shape check matters for the same reason: it accepts only the API object,
 *  so any other global that happens to be called `mermaid` cannot be mistaken
 *  for a loaded bundle. */
function mermaidApi() {
  const g = /** @type {any} */ (window).mermaid;
  return typeof g?.render === "function" && typeof g?.initialize === "function" ? g : null;
}

/** Mermaid's theme, read from the live palette.
 *
 *  Mermaid bakes its colors into the SVG, and none of its stock themes is
 *  this page: "default" is a lavender that clashes with every palette, and
 *  "dark" is not the same ink as `violet`. The `base` theme exists to be
 *  overridden, so the values come from the same custom properties the prose
 *  around the diagram uses — one definition of the palette, not two. */
function mermaidConfig() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => (cs.getPropertyValue(name) || "").trim() || fallback;
  const surface = v("--surface", "#ffffff");
  const text = v("--text", "#1a1a1a");
  const border = v("--border-strong", "#c9c9cf");
  return {
    startOnLoad: false,
    theme: "base",
    themeVariables: {
      background: v("--page", surface),
      mainBkg: surface,
      // nodes take the accent tint so a diagram reads as one unit against the
      // page, and cluster labels stay ink-colored rather than accent-colored
      primaryColor: v("--accent-tint", surface),
      primaryTextColor: text,
      primaryBorderColor: v("--accent", border),
      secondaryColor: surface,
      tertiaryColor: surface,
      lineColor: border,
      textColor: text,
      nodeBorder: border,
      clusterBkg: surface,
      clusterBorder: border,
      edgeLabelBackground: surface,
      titleColor: text,
    },
    securityLevel: "strict",
    // A syntax error is normal here — every diagram passes through a
    // half-written state while its turn streams. mermaid's default is to
    // inject a red error graphic wherever it happens to be mounted, which
    // would appear at the end of the document rather than in the fence.
    suppressErrorRendering: true,
    fontFamily: "inherit",
    flowchart: { htmlLabels: false, useMaxWidth: true },
    sequence: { useMaxWidth: true },
  };
}

/** Load public/vendor/mermaid.min.js once, on first diagram.
 *
 *  It is 3.4 MB of source (~1 MB gzipped) and no ordinary page needs it, so it
 *  is injected here rather than linked from index.html: a transcript with no
 *  ```mermaid fence never fetches it. The promise is memoised — every diagram on
 *  the page awaits the same script element, and a failed load is remembered too
 *  so a broken file does not retry once per fence.
 *  @type {Promise<boolean> | null} */
let mermaidLoad = null;
function loadMermaid() {
  if (mermaidApi()) return Promise.resolve(true);
  if (mermaidLoad) return mermaidLoad;
  mermaidLoad = new Promise((resolve) => {
    const tag = document.createElement("script");
    tag.src = "/vendor/mermaid.min.js";
    tag.async = true;
    // One flag for the whole page: mermaid's parser errors must not be thrown
    // into the console of a reader who only opened a session.
    tag.onload = () => {
      const m = mermaidApi();
      if (!m) return resolve(false);
      try {
        m.initialize(mermaidConfig());
      } catch {
        return resolve(false);
      }
      resolve(true);
    };
    tag.onerror = () => resolve(false);
    document.head.append(tag);
  });
  return mermaidLoad;
}

/** Draw one `.md-mermaid` placeholder: its source becomes an SVG, or it keeps
 *  the source and says why.
 *
 *  Mermaid throws on a syntax error, and a half-written diagram while a run is
 *  streaming is *expected* to fail — so a failure is not an error state, it is
 *  the source block it already had plus a note. Nothing is retried on an
 *  already-rendered node, so re-rendering a transcript is cheap.
 *
 *  Renders are queued globally, not just per root: Mermaid keeps its theme and
 *  layout config in module state, so two overlapping draws (a transcript
 *  hydration and a palette redraw, say) can otherwise interleave and produce a
 *  diagram laid out against the wrong config. */
let mermaidQueue = Promise.resolve();
function renderMermaidIn(root) {
  const run = mermaidQueue.then(() => drawMermaid(root));
  mermaidQueue = run.catch(() => {});
  return run;
}

async function drawMermaid(root) {
  const nodes = [...root.querySelectorAll(".md-mermaid:not([data-done])")];
  if (!nodes.length) return;
  const loaded = await loadMermaid();
  if (!loaded) {
    for (const node of nodes) {
      node.dataset.done = "failed";
      node.append(el("div", { class: "md-mermaid-note", text: "diagram library unavailable — showing the source" }));
    }
    return;
  }
  const m = mermaidApi();
  if (!m) return;
  for (const node of nodes) {
    const src = node.getAttribute("data-mermaid") || "";
    if (!src.trim()) continue;
    node.dataset.done = "1";
    const id = `mmd-${nextMermaidId()}`;
    try {
      // The id is load-bearing, not a label: Mermaid scopes its whole inline
      // stylesheet on it (`#mmd-3 .node rect{…}`), so inserting the SVG without
      // it drops every rule and the diagram renders as black boxes. It must
      // also be unique per call — Mermaid throws on a duplicate — and it is
      // passed in rather than derived, so a redraw starts a fresh scope.
      const { svg } = await m.render(id, src);
      node.replaceChildren(...htmlFragment(svg));
      node.classList.add("rendered");
    } catch {
      // keep the source that is already there; a note explains the blank
      node.append(el("div", { class: "md-mermaid-note", text: "diagram could not be drawn — showing the source" }));
    }
  }
}

let mermaidSeq = 0;
function nextMermaidId() {
  return `${++mermaidSeq}`;
}

/** Repaint every drawn diagram in the current palette.
 *
 *  Mermaid writes colors into the SVG it returns, so a palette switch would
 *  otherwise leave diagrams in the old theme while all the prose around them
 *  changed — the same reason a code block re-highlights. Each node still
 *  carries its source in `data-mermaid`, so the redraw restores the source
 *  block and lets the normal hydration path draw it again.
 *
 *  A redraw is skipped entirely when nothing has been drawn: most pages never
 *  load Mermaid, and a theme switch on one of those must not fetch it. */
let mermaidRepaintPending = false;
async function redrawMermaid() {
  const m = mermaidApi();
  if (!m || mermaidRepaintPending) return;
  mermaidRepaintPending = true;
  try {
    m.initialize(mermaidConfig());
    // `querySelectorAll` is typed to Element, which has no `dataset`. The nodes
    // here are always the divs renderMarkdown emits, so the cast states what the
    // selector already guarantees instead of widening the check.
    const nodes = /** @type {HTMLElement[]} */ ([...document.querySelectorAll(".md-mermaid")]);
    for (const node of nodes) {
      node.classList.remove("rendered");
      delete node.dataset.done;
      node.replaceChildren(el("pre", { class: "mermaid-src" }, el("code", { text: node.getAttribute("data-mermaid") || "" })));
    }
    await renderMermaidIn(document);
  } catch {
    // a redraw is cosmetic; the source block above is already a readable fallback
  } finally {
    mermaidRepaintPending = false;
  }
}

/** The vendored Prism global, or undefined on a page where the script is absent.
 *  Declared here so the typecheck knows its shape: Prism ships no types and the
 *  globals it registers are not part of lib.dom. */
function prism() {
  return /** @type {{ languages: Record<string, unknown>, highlight: (code: string, grammar: unknown, lang: string) => string } | undefined} */ (
    /** @type {any} */ (window).Prism
  );
}
/** Fence info strings that differ from Prism's grammar name, plus the aliases
 *  Prism itself does not register. Anything else is looked up verbatim, so a
 *  grammar added to the vendored bundle needs no entry here. */
const FENCE_LANGS = {
  js: "javascript", mjs: "javascript", cjs: "javascript", node: "javascript",
  ts: "typescript", tsx: "typescript", jsx: "javascript",
  sh: "bash", shell: "bash", zsh: "bash", console: "bash",
  md: "markdown", yml: "yaml", py: "python",
  html: "markup", xml: "markup", svg: "markup",
};
/** Verbatim HTML for one fenced block, or "" when it stays plain.
 *
 *  Two limits keep this from becoming a scroll-jank source: a block over
 *  MAX_HIGHLIGHT_CHARS is shown plain (Prism is ~3.5 MB/s, so 200 KB would be a
 *  ~57 ms synchronous stall inside a render), and a grammar that throws falls
 *  back to the escaped text rather than losing the block. */
const MAX_HIGHLIGHT_CHARS = 200000;
function highlightCode(raw, lang) {
  const pick = prismGrammar(lang);
  const engine = prism();
  if (!pick || !engine || raw.length > MAX_HIGHLIGHT_CHARS) return "";
  try {
    return engine.highlight(raw, pick.grammar, pick.name);
  } catch {
    return "";
  }
}

function renderMarkdown(text) {
  const out = [];
  const lines = esc(text).split("\n");
  // esc() escapes characters, never newlines, so these line arrays are the same
  // length and share indices. Prism needs the *raw* text (it escapes entities
  // itself, so feeding it pre-escaped code would double-encode `&lt;`).
  const rawLines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^```(\S*)\s*$/);
    if (fence) {
      const buf = [];
      i++;
      const bodyStart = i;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) buf.push(lines[i++]);
      const raw = rawLines.slice(bodyStart, i).join("\n");
      i++; // closing fence
      if (isMermaidFence(fence[1])) {
        // Mermaid is rendered by a script that is not loaded yet, and loading it
        // is asynchronous — but renderMarkdown is a pure string function called
        // from six places, several of them inside a loop over a whole session.
        // So the fence becomes a placeholder carrying its source, and
        // hydrateMermaid() paints it after the nodes are in the document. The
        // source is escaped but not highlighted: a Mermaid author reads the
        // diagram, and the source is the fallback when it cannot be drawn.
        out.push(
          `<div class="md-mermaid" data-mermaid="${esc(raw)}"><pre class="mermaid-src"><code>${buf.join("\n")}</code></pre></div>`
        );
        continue;
      }
      const lang = fence[1] ? `<span class="code-lang">${esc(fence[1])}</span>` : "";
      // buf is already HTML-escaped (renderMarkdown escapes up front), which also
      // makes it attribute-safe; dataset.code decodes it back to the raw text
      out.push(
        `<div class="code-block"><div class="code-head">${lang}<button class="code-copy" type="button" data-code="${buf.join("\n")}">copy</button></div><pre><code>${highlightCode(raw, fence[1]) || buf.join("\n")}</code></pre></div>`
      );
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)/);
    if (h) {
      // `#` -> h2, so the page's own h1 stays the only h1. The cap used to be 4,
      // which mapped `###` and `####` onto the same tag: a four-level document
      // rendered as three levels, with two different headings looking identical.
      const level = Math.min(h[1].length + 1, 5);
      out.push(`<h${level}>${inlineMd(h[2])}</h${level}>`);
      i++;
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const list = renderList(lines, i);
      out.push(list.html);
      i = list.next;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(inlineMd(lines[i].replace(/^\s*>\s?/, "")));
        i++;
      }
      out.push(`<blockquote>${buf.join("<br>")}</blockquote>`);
      continue;
    }
    // table: | header | ... | followed by a | --- | ... | separator row
    if (isTableStart(lines, i)) {
      const splitRow = (row) => {
        let t = row.trim();
        if (t.startsWith("|")) t = t.slice(1);
        if (t.endsWith("|") && !t.endsWith("\\|")) t = t.slice(0, -1);
        return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
      };
      const head = splitRow(lines[i]);
      // column alignment from the separator row: :--- / :---: / ---:
      const aligns = splitRow(lines[i + 1]).map((c) =>
        /^:-+:$/.test(c) ? "center" : /-+:$/.test(c) ? "right" : /^:-+/.test(c) ? "left" : null
      );
      i += 2; // skip header + separator
      const rows = [];
      while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
      const cell = (text, tag, k) =>
        `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ""}>${inlineMd(text)}</${tag}>`;
      const thead = `<thead><tr>${head.map((c, k) => cell(c, "th", k)).join("")}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${r.map((c, k) => cell(c, "td", k)).join("")}</tr>`).join("")}</tbody>`;
      out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }
    if (line.trim() === "") {
      i++;
      continue;
    }
    // paragraph: gather until blank line
    const buf = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^(```|#{1,4}\s|\s*([-*]|\d+\.)\s|\s*>\s?)/.test(lines[i]) &&
      !isTableStart(lines, i)
    ) {
      buf.push(inlineMd(lines[i]));
      i++;
    }
    // A line can match the fence prefix without being a fence: an inline triple
    // backtick mid-sentence ("```foo = 1```, so …") fails the closing-fence
    // regex above, and the paragraph loop excludes it by the same prefix. Both
    // branches decline it, `i` never advances, and renderMarkdown spins forever
    // — which froze the whole tab on a session that contained one such line.
    // Nothing left to try means take the line literally and move on.
    if (!buf.length) buf.push(inlineMd(lines[i++]));
    out.push(`<p>${buf.join("<br>")}</p>`);
  }
  return out.join("");
}

/** Inline styles for the clipboard HTML. Pasting a summary into an email client
 *  or a document only keeps what the HTML carries: classes and external CSS are
 *  dropped, so headings collapse into paragraphs, tables lose their borders and
 *  every cell runs together. These are the same rules as the transcript, written
 *  inline and in plain pixels so no editor has to understand a stylesheet. */
const EMAIL_INLINE = {
  p: "margin:0 0 10px",
  h2: "margin:18px 0 8px;font-size:20px;font-weight:600;line-height:1.3",
  h3: "margin:16px 0 8px;font-size:17px;font-weight:600;line-height:1.3",
  h4: "margin:14px 0 6px;font-size:15px;font-weight:600;line-height:1.3",
  ul: "margin:0 0 10px;padding-left:24px",
  ol: "margin:0 0 10px;padding-left:24px",
  li: "margin:3px 0",
  blockquote: "margin:10px 0;padding-left:12px;border-left:3px solid #c8c8cd;color:#55555c",
  a: "color:#1a6fd4",
  table: "border-collapse:collapse;width:100%;margin:0 0 12px;font-size:13px",
  th: "padding:7px 12px;text-align:left;vertical-align:top;border:1px solid #d6d6db;background:#f0f0f3;font-weight:600",
  td: "padding:7px 12px;text-align:left;vertical-align:top;border:1px solid #d6d6db",
  pre: "margin:0 0 12px;padding:10px 14px;background:#f5f5f7;border:1px solid #d6d6db;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.55;white-space:pre-wrap;word-break:break-word",
  code: "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;background:#f0f0f3;padding:1px 4px;border-radius:3px",
};

/** The transcript's Markdown, as one self-contained HTML block for the
 *  clipboard. It reuses renderMarkdown — the single parser — then rewrites the
 *  few wrapper elements (code cards, table cards, copy buttons) that mean
 *  nothing outside this page. */
function emailHtml(text) {
  const holder = el("div", { class: "assistant-text" });
  holder.replaceChildren(...htmlFragment(renderMarkdown(text || "")));
  for (const btn of holder.querySelectorAll("button")) btn.remove();
  for (const card of [...holder.querySelectorAll(".code-block")]) {
    const code = card.querySelector("code");
    const pre = el("pre", { text: code ? code.textContent : "" });
    card.replaceWith(pre);
  }
  for (const wrap of [...holder.querySelectorAll(".md-table-wrap")]) {
    const table = wrap.querySelector("table");
    if (table) wrap.replaceWith(table);
    else wrap.remove();
  }
  // A ```mermaid fence is a placeholder here: its SVG only exists on the page,
  // and mail clients strip SVG anyway. Export the source as a preformatted
  // block so the recipient gets something readable instead of a stray <div>
  // carrying a megabyte of data-mermaid.
  for (const node of [...holder.querySelectorAll(".md-mermaid")]) {
    const code = node.querySelector(".mermaid-src code");
    node.replaceWith(el("pre", { text: code ? code.textContent : node.getAttribute("data-mermaid") || "" }));
  }
  const apply = (node) => {
    const style = EMAIL_INLINE[node.tagName.toLowerCase()];
    if (!style) return;
    // a cell may already carry an alignment from the Markdown separator row;
    // that one must survive, and must not be duplicated
    const align = node.style.textAlign;
    node.setAttribute("style", align ? `${style};text-align:${align}` : style);
  };
  apply(holder);
  for (const node of holder.querySelectorAll(Object.keys(EMAIL_INLINE).join(","))) apply(node);
  // a code sample inside a <pre> already sits on the block's own fill; the
  // inline chip style there would double it up
  for (const code of holder.querySelectorAll("pre code")) {
    code.setAttribute("style", "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;background:none;padding:0");
  }
  holder.setAttribute(
    "style",
    "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.55;color:#1c1c1e"
  );
  return holder.outerHTML;
}

/** Copy Markdown as both flavours: rich HTML so a mail client keeps headings,
 *  lists, tables and code, and the Markdown source for anything that only takes
 *  plain text. Falls back to plain text where the async clipboard is missing. */
async function copyRichText(source) {
  const plain = String(source ?? "");
  try {
    if (navigator.clipboard?.write && window.ClipboardItem) {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/html": new Blob([emailHtml(plain)], { type: "text/html" }),
          "text/plain": new Blob([plain], { type: "text/plain" }),
        }),
      ]);
      return true;
    }
    throw new Error("rich clipboard unavailable");
  } catch {
    try {
      await navigator.clipboard.writeText(plain);
      return true;
    } catch {
      return false;
    }
  }
}

/** Copy a document as Slack mrkdwn text. Plain text only on purpose: Slack
 *  reads text/plain, and handing it the rich HTML flavour pastes the rendered
 *  document instead of mrkdwn, which is what this button exists to avoid. */
async function copySlackText(source) {
  try {
    await navigator.clipboard.writeText(slackMrkdwn(source));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// transcript item model
// ---------------------------------------------------------------------------

function blocksOf(message) {
  // Normalize message content into our block list.
  if (!message) return [];
  if (typeof message.content === "string") {
    return message.role === "assistant" ? [] : [{ type: "text", text: message.content }];
  }
  const blocks = [];
  for (const b of message.content || []) {
    if (b.type === "text") blocks.push({ type: "text", text: b.text });
    else if (b.type === "thinking") blocks.push({ type: "thinking", thinking: b.thinking || "", redacted: b.redacted });
    else if (b.type === "toolCall")
      blocks.push({ type: "toolcall", call: { id: b.id, name: b.name, arguments: b.arguments || {} } });
    else if (b.type === "image") blocks.push({ type: "image", data: b.data, mimeType: b.mimeType, imageId: b.imageId, imageOmitted: b.imageOmitted });
  }
  return blocks;
}

/** Attach a toolResult message to the toolCall block that issued it, in place.
 *  Live events deliver a result as its own message pair; the transcript renders
 *  results inside their call's block, so both the start and the end of that
 *  pair resolve it here instead of creating a row. Returns false when no block
 *  claims the call — a result left over from a branch the view no longer shows,
 *  which is the only case that deserves an orphan row. */
function attachToolResult(m) {
  const toolCallId = m?.toolCallId;
  if (!toolCallId) return false;
  for (let i = state.items.length - 1; i >= 0; i--) {
    const item = state.items[i];
    if (item.kind !== "assistant") continue;
    const block = item.blocks.find((b) => b.type === "toolcall" && b.call.id === toolCallId);
    if (!block) continue;
    block.result = { content: m.content, details: m.details, isError: m.isError, usage: m.usage, ts: m.timestamp };
    item.dirty = true;
    return true;
  }
  return false;
}

/** A transcript item. The union covers every `kind` `renderItem` switches on;
 *  the fields with no per-kind meaning (`node`, `dirty`, `_live`, `enter`,
 *  `_stream`, `_rawMessage`) are the view's own bookkeeping and exist on all of
 *  them.
 *
 *  @typedef {{ kind: string, text?: string, title?: string, message?: any,
 *              ts?: number, data?: any, entry?: any, images?: any[], files?: any[],
 *              blocks?: any[], meta?: any, streaming?: boolean,
 *              node?: Node, dirty?: boolean, _live?: boolean, enter?: boolean,
 *              _rawMessage?: any, _stream?: Map<number, any>, [k: string]: any }} Item */

/** Build transcript items from ordered session entries (active branch).
 *  @param {any[]} entries
 *  @returns {Item[]} */
function buildItemsFromEntries(entries) {
  /** @type {Item[]} */
  const items = [];
  // toolCallId -> {item, blockIdx}. Written as calls are built and read when the
  // matching result arrives, which used to be a backward scan of every assistant
  // item per result — quadratic across a long session (a 350-call transcript did
  // 350 scans of up to 350 items).
  const callIndex = new Map();

  const findCall = (toolCallId) => callIndex.get(toolCallId) || null;

  for (const entry of entries) {
    if (entry.type !== "message") {
      if (entry.type === "compaction") {
        items.push({
          kind: "summary",
          title: `Compaction (${fmtTokens(entry.tokensBefore)} tokens summarized)`,
          text: entry.summary,
        });
      } else if (entry.type === "branch_summary") {
        items.push({ kind: "summary", title: "Branch summary", text: entry.summary });
      } else if (entry.type === "model_change") {
        items.push({ kind: "notice", text: `model → ${entry.provider}/${entry.modelId}` });
      } else if (entry.type === "thinking_level_change") {
        items.push({ kind: "notice", text: `thinking level → ${entry.thinkingLevel}` });
      } else if (entry.type === "usage") {
        items.push({
          kind: "notice",
          text: `usage [${entry.kind}] ${entry.model || entry.provider || ""} ${fmtTokens(entry.usage?.totalTokens)} tok · ${fmtCost(entry.usage?.cost?.total)}`,
        });
      } else if (entry.type === "label") {
        items.push({ kind: "notice", text: `label: ${entry.label}` });
      } else if (entry.type === "session_info") {
        // shown in header
      } else if (entry.type === "custom_message") {
        // A message an extension injected into the context. pi persists it under
        // its own entry type, so it is not the `role: "custom"` message the live
        // event carries, and its body lives on the entry rather than a message.
        const text =
          typeof entry.content === "string"
            ? entry.content
            : (entry.content || []).map((b) => b?.text || "[image]").join("\n");
        if (SUBAGENT_NOTICES.has(entry.customType)) {
          items.push({ kind: "subagentNotice", message: { ...entry, role: "custom" }, text, ts: entry.timestamp });
        } else {
          items.push({ kind: "summary", title: `custom [${entry.customType}]`, text, data: entry, ts: entry.timestamp });
        }
      } else if (entry.type === "custom") {
        items.push({ kind: "notice", text: `custom entry [${entry.customType}]`, data: entry, trace: true });
      } else if (entry.type === "context_edit") {
        items.push({ kind: "notice", text: "context edit", data: entry, trace: true });
      }
      continue;
    }

    const m = entry.message;
    const ts = m?.timestamp;
    switch (m?.role) {
      case "system": {
        const text = typeof m.content === "string" ? m.content : (m.content || []).map((b) => b.text).join("\n");
        items.push({ kind: "system", text, entry });
        break;
      }
      case "user": {
        const images = [];
        let text = "";
        if (typeof m.content === "string") text = m.content;
        else
          for (const b of m.content || []) {
            if (b.type === "text") text += (text ? "\n" : "") + b.text;
            else if (b.type === "image") images.push(b);
          }
        // a prompt the composer sent with a document carries its text in a
        // block of ours; the transcript shows a chip for it, not the body
        const { text: typed, files } = splitAttachedFiles(text);
        items.push({ kind: "user", text: typed, images, files, ts, entry });
        break;
      }
      case "assistant": {
        items.push({
          kind: "assistant",
          blocks: blocksOf(m),
          meta: assistantMeta(m),
          streaming: false,
          ts,
          entry,
        });
        const it = items[items.length - 1];
        it.blocks.forEach((b, bi) => {
          if (b.type === "toolcall") callIndex.set(b.call.id, { item: it, blockIdx: bi });
        });
        break;
      }
      case "toolResult": {
        const found = findCall(m.toolCallId);
        if (found) {
          found.item.blocks[found.blockIdx].result = {
            content: m.content,
            details: m.details,
            isError: m.isError,
            usage: m.usage,
            ts,
          };
        } else {
          items.push({ kind: "toolResultOrphan", message: m, ts, entry });
        }
        break;
      }
      case "bashExecution": {
        items.push({ kind: "bash", message: m, ts, entry });
        break;
      }
      case "custom": {
        const text = typeof m.content === "string" ? m.content : (m.content || []).map((b) => b.text || "[image]").join("\n");
        // A background subagent reporting in is the extension talking to the
        // parent, not a note the reader has to decode from "custom [..]".
        if (SUBAGENT_NOTICES.has(m.customType)) {
          items.push({ kind: "subagentNotice", message: m, text, ts });
          break;
        }
        items.push({ kind: "summary", title: `custom [${m.customType}]`, text, data: m });
        break;
      }
      case "branchSummary": {
        items.push({ kind: "summary", title: "Branch summary", text: m.summary, ts });
        break;
      }
      case "compactionSummary": {
        items.push({
          kind: "summary",
          title: `Compaction summary (${fmtTokens(m.tokensBefore)} tokens before)`,
          text: m.summary,
          ts,
        });
        break;
      }
      default:
        items.push({ kind: "notice", text: `message [${m?.role}]`, data: m, trace: true });
    }
  }
  return items;
}

function assistantMeta(m) {
  if (!m || m.role !== "assistant") return null;
  const u = m.usage || {};
  return {
    model: m.model,
    provider: m.provider,
    usage: u,
    stopReason: m.stopReason,
    errorMessage: m.errorMessage,
    ts: m.timestamp,
  };
}

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

function argsSummary(call) {
  const a = call.arguments || {};
  if (typeof a.command === "string") return a.command;
  if (typeof a.path === "string") return a.path + (a.command ? `  ${a.command}` : "");
  if (typeof a.file_path === "string") return a.file_path;
  if (typeof a.query === "string") return a.query;
  if (typeof a.pattern === "string") return a.pattern;
  if (typeof a.url === "string") return a.url;
  const keys = Object.keys(a);
  if (keys.length) return keys.map((k) => `${k}=${JSON.stringify(a[k]).slice(0, 40)}`).join(" ");
  return "";
}

/** Tool glyphs for the transcript rows, one shape per kind. They are drawn in
 *  `currentColor`, so the hue is set by the `.kind-*` class on the wrapper
 *  (style.css) and every palette supplies it; no icon carries a color of its
 *  own. Stroke shapes survive at 13px because each one is a single idea — a
 *  page, a glass, a prompt, a pencil, a fan-out — rather than a detailed pictogram. */
const TOOL_ICONS = {
  read: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v5h4"/><path d="M9 13h6"/><path d="M9 17h6"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.5" cy="10.5" r="6"/><path d="M15.2 15.2 21 21"/></svg>',
  exec: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="15" rx="3"/><path d="M7 9.5l3.5 3L7 15.5"/><path d="M12.5 15.5H17"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20l4.2-.9L19.6 7.7a2.1 2.1 0 0 0-3-3L5.2 16.1z"/><path d="M14.6 6.7l2.9 2.9"/></svg>',
  subagent: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.2"/><circle cx="18" cy="6" r="2.2"/><circle cx="18" cy="18" r="2.2"/><path d="M8.1 11.1l7.8-3.8"/><path d="M8.1 12.9l7.8 3.8"/></svg>',
  generic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M9 7h8v8"/></svg>',
};
/** Tool name -> kind. Names are split on camelCase and punctuation first, so
 *  `read_file`, `readFile` and `Read` classify alike. Order matters: `write_file`
 *  is an edit rather than a read, and `web_search` is a search rather than a
 *  page fetch. Anything unrecognized keeps the arrow and the muted hue — a wrong
 *  color is worse than no color.
 *  @type {Array<[string, RegExp]>} */
const TOOL_KIND_RULES = [
  ["edit", /(^|_)(edit|write|patch|apply|replace|create|delete|remove|rename|move|mkdir)(_|$)/],
  ["search", /(^|_)(grep|search|find|glob|query|lookup|fetch|browse|web)(_|$)/],
  ["exec", /(^|_)(bash|shell|sh|zsh|exec|run|command|terminal|process|kill|spawn)(_|$)/],
  ["read", /(^|_)(read|cat|view|open|file|files|ls|list|dir|tree|stat|inspect)(_|$)/],
];
function toolKind(name) {
  const n = String(name || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
  if (n === "subagent" || n.startsWith("subagent_")) return "subagent";
  for (const [kind, re] of TOOL_KIND_RULES) if (re.test(n)) return kind;
  return "generic";
}
/** Parsed-icon cache: a session can hold hundreds of tool rows, and each one
 *  would otherwise re-parse the same SVG markup. Each row still gets its own
 *  element (a clone), and the markup is the static table above — never text
 *  from a session or a tool result — which is why parsing it as SVG is safe.
 *  `DOMParser` rather than `innerHTML`: same trusted input, but it does not hand
 *  the HTML parser a string it could be tricked into running script from. */
const TOOL_ICON_CACHE = new Map();
function toolIcon(name) {
  const kind = toolKind(name);
  const markup = TOOL_ICONS[kind] || TOOL_ICONS.generic;
  let node = TOOL_ICON_CACHE.get(markup);
  if (!node) {
    const doc = new DOMParser().parseFromString(markup, "image/svg+xml");
    node = doc.documentElement;
    TOOL_ICON_CACHE.set(markup, node);
  }
  const span = el("span", { class: `tc-icon kind-${kind}`, "aria-hidden": "true" });
  span.append(document.importNode(node, true));
  return span;
}

function resultText(content) {
  if (!content) return "";
  return content
    .map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : JSON.stringify(b)))
    .join("\n");
}

function jsonBlock(obj, cls = "tc-json") {
  return el("pre", { class: cls, text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) });
}

/** true when a tool response contains a unified diff body (hunk headers) */
function looksLikeDiff(text) {
  let hunks = 0, changes = 0;
  for (const line of text.split("\n")) {
    if (/^@@ -\d+(,\d+)? \+\d+(,\d+)? @@/.test(line)) hunks++;
    else if (line.startsWith("+") || line.startsWith("-")) changes++;
    if (hunks > 0 && changes > 0) return true;
  }
  return false;
}

/** One diff row: sign gutter, old/new line-number gutters, then the body.
 *
 *  @param {{ sign?: string, oldNum?: number | string, newNum?: number | string,
 *            text?: string, cls?: string }} row */
function diffRow({ sign = "", oldNum = "", newNum = "", text = "", cls = "" }) {
  const row = el("div", { class: `dline${cls ? ` ${cls}` : ""}` });
  row.append(
    el("span", { class: "dsign", text: sign || " " }),
    el("span", { class: "dnum", text: String(oldNum) }),
    el("span", { class: "dnum", text: String(newNum) }),
    el("span", { class: "dbody", text: text || " " })
  );
  return row;
}

/** colored side-by-side-numbered diff view, GitHub style: green additions,
 *  red deletions, blue hunk/file headers, gray skipped-context markers.
 *  Accepts two shapes:
 *  - pi edit diffs: rows like "+12 body" / "-  5 body" (sign, space-padded
 *    line number, body), " 12 body" for context and "     ..." skip markers —
 *    these never carry `@@` hunk headers
 *  - unified diffs: `@@` hunk headers, ---/+++ file headers, +/-/space rows —
 *    any preamble before the first hunk stays plain */
function diffBlock(text) {
  const wrap = el("div", { class: "tc-text tc-diff" });
  const lines = String(text ?? "").split("\n");
  // @@ hunk headers only appear in unified diffs; without one, rows are
  // pi-edit rows, so a stat line like "+9 -6" is never colored
  const isUnified = lines.some((l) => /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(l));
  let inUnified = false;
  let oldNum = 0, newNum = 0;
  for (const line of lines) {
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
      // unified hunk header: seed the counters so +/-/context rows track both
      // sides from here on
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldNum = m ? parseInt(m[1], 10) : 0;
      newNum = m ? parseInt(m[2], 10) : 0;
      inUnified = true;
      wrap.append(diffRow({ cls: "dhunk", text: line }));
      continue;
    }
    if (inUnified) {
      if (/^(---|\+\+\+) /.test(line)) {
        wrap.append(diffRow({ cls: "dfile", text: line }));
      } else if (/^\\ No newline/.test(line)) {
        wrap.append(diffRow({ cls: "dmeta", text: line }));
      } else if (line.startsWith("+")) {
        wrap.append(diffRow({ cls: "dadd", sign: "+", newNum: newNum++, text: line.slice(1) }));
      } else if (line.startsWith("-")) {
        wrap.append(diffRow({ cls: "ddel", sign: "-", oldNum: oldNum++, text: line.slice(1) }));
      } else {
        wrap.append(diffRow({ oldNum: oldNum++, newNum: newNum++, text: line.slice(1) }));
      }
      continue;
    }
    if (!isUnified) {
      // pi edit diff row: sign, space-padded line number, body
      if (/^ *\.{3}$/.test(line)) {
        wrap.append(diffRow({ cls: "dskip", text: line.trim() }));
      } else {
        const m = line.match(/^([+-]?)\s*(\d+)\s(.*)$/);
        if (m) {
          const num = parseInt(m[2], 10);
          if (m[1] === "+") {
            wrap.append(diffRow({ cls: "dadd", sign: "+", newNum: num, text: m[3] }));
          } else if (m[1] === "-") {
            wrap.append(diffRow({ cls: "ddel", sign: "-", oldNum: num, text: m[3] }));
          } else {
            wrap.append(diffRow({ oldNum: num, newNum: num, text: m[3] }));
          }
        } else {
          // headers or plain preamble — no coloring
          wrap.append(diffRow({ text: line }));
        }
      }
      continue;
    }
    wrap.append(diffRow({ text: line }));
  }
  return wrap;
}

/** added/deleted line counts for a pi edit diff (lines look like "+12 text"
 *  / "-  5 text" — sign, space-padded line number, then the line body) */
function editDiffStats(diffText) {
  let added = 0, deleted = 0;
  for (const line of String(diffText ?? "").split("\n")) {
    if (/^\+\s*\d+\s/.test(line)) added++;
    else if (/^-\s*\d+\s/.test(line)) deleted++;
  }
  return { added, deleted };
}

/** Cursor reports an edit as activity text, not as a pi edit result: the
 *  response starts with "edit <path>", then its own "+N -M" count, then a
 *  unified diff. Recover the same { path, added, deleted } the edit tool
 *  carries so both tools share one transcript header. Returns null for every
 *  other activity of that tool (readLints diagnostics, subagent fan-out, ...).
 *
 *  The count is taken while the change is still streaming too: arguments
 *  already name the file and the activity, so the row does not switch shape
 *  when the result lands. */
function cursorEditInfo(call, result) {
  if (call?.name !== "cursor") return null;
  const lines = result ? resultText(result.content).trimStart().split("\n") : [];
  const head = lines[0] || "";
  const args = call.arguments || {};
  // "Cursor edit" is what the tool sets for a write to the workspace; the
  // result's first line is the authoritative form once it exists
  const path = head.startsWith("edit ")
    ? head.slice(5).trim()
    : /^cursor edit$/i.test(String(args.activityTitle || "")) ? String(args.path || "") : "";
  if (!path) return null;

  let added = null;
  let deleted = null;
  for (const line of lines.slice(1, 6)) {
    const m = line.trim().match(/^\+(\d+) -(\d+)$/);
    if (m) {
      added = Number(m[1]);
      deleted = Number(m[2]);
      break;
    }
  }
  if (added == null) {
    // fallback for a report that omitted its count: count the body, skipping
    // the ---/+++ file headers. A truncated diff undercounts, which is why the
    // tool's own numbers are preferred above.
    let seenHunk = false;
    let a = 0;
    let d = 0;
    for (const line of lines) {
      if (line.startsWith("@@")) seenHunk = true;
      else if (!seenHunk || /^(---|\+\+\+) /.test(line)) continue;
      else if (line.startsWith("+")) a++;
      else if (line.startsWith("-")) d++;
    }
    if (seenHunk) {
      added = a;
      deleted = d;
    }
  }
  return { path, added, deleted };
}

/** derive the live view state for one tool call block (shared by the row and
 *  the popup, so both agree on status, result and duration) */
function toolcallState(block) {
  const call = block.call;
  const ex = state.executions.get(call.id);
  const result = block.result || (ex && ex.result != null ? { content: ex.result.content, isError: ex.isError, details: ex.result.details } : null);
  const exec = ex || { status: block.result ? "done" : "pending", updates: [] };
  if (block.result) exec.status = block.result.isError ? "error" : "ok";
  const statusText = exec.status === "running" ? "running" : exec.status === "pending" ? "queued" : result?.isError || exec.isError ? "error" : "done";
  return { call, ex, result, exec, statusText };
}

/** How long a still-running call has been running, or null when it is not running.
 *
 *  This exists because a hung child process is the one failure the transcript
 *  could not show: `durationMs` is only set when `tool_execution_end` arrives,
 *  so a bash call whose command never returns sat on screen reading "queued" or
 *  "running" forever with nothing to distinguish "started 2s ago" from "stuck
 *  for 43 minutes". That is what made a hung Chrome look like a dead UI.
 *
 *  Elapsed time is derived at render, not stored, so no timer is needed: the run
 *  already repaints on every progress tick, and STALL_REPAINT_MS keeps the clock
 *  moving even when a silent command produces no ticks at all. */
function runningFor(exec) {
  if (!exec || exec.status !== "running" || !exec.startedAt) return null;
  return Date.now() - exec.startedAt;
}

/** A running call this long without finishing is reported as possibly stalled.
 *  Two minutes is deliberately conservative: a legitimate `npm test` or a build
 *  can exceed it, so the row says "slow or stuck" and points at Stop rather than
 *  claiming the run is dead. */
const STALL_AFTER_MS = 120_000;
/** A run that has asked the model for a reply and received nothing at all for
 *  this long is reported in the status bar. This covers a failure mode the tool
 *  deadline above cannot see: no tool is running, so `slowestRunningCall()` is
 *  empty and the bar read a flat "pi is working…" while a turn sat for twelve
 *  minutes waiting on a provider that had silently dropped the connection.
 *  A reply can legitimately take a while (long reasoning, a cold provider), so
 *  this only annotates the line; it never claims the run is dead. */
const STALL_FIRST_TOKEN_MS = 60_000;
/** Server events that are *about* a silence rather than a sign of life. They
 *  must not advance `lastActivityAt`, or the clock they describe would keep
 *  being reset by its own report. */
const STALL_NOTICE_EVENTS = new Set(["run_waiting", "run_stalled", "run_retrying", "run_retry_failed"]);
/** Repaint cadence while a call is running, so its elapsed time keeps counting
 *  even when the command emits no output (the hung case). */
const STALL_REPAINT_MS = 5_000;

// Tool output is unbounded (a grep over a repo, a full file read). The popup
// scrolls, so text is shown in full up to this cap instead of being clipped
// behind a "show all" toggle.
const MAX_TOOL_TEXT = 200000;
function capText(t) {
  const s = String(t ?? "");
  return s.length > MAX_TOOL_TEXT ? `${s.slice(0, MAX_TOOL_TEXT)}\n… truncated (${s.length} chars total)` : s;
}

/** Absolute path for an image a tool named, or null when it cannot be made one.
 *
 *  A Cursor session's `read` args are display paths — pi-cursor-sdk rewrites
 *  them relative to the workspace (`docs/architecture/system-overview.jpg`),
 *  even when the tool read the absolute path. `/api/image` takes absolute paths
 *  only, deliberately (a relative one must not be resolved against whatever cwd
 *  the server happens to have), so a relative target is joined onto the
 *  session's own cwd — the directory that relative path is relative to. */
function absoluteImagePath(target) {
  if (target.startsWith("/")) return target;
  if (!state.cwd) return null;
  const base = state.cwd.replace(/\/+$/, "");
  // A display path is `relative(cwd, abs)`, so it never climbs out; a target
  // that does is not a path this popup was handed, and is not resolved.
  const parts = [];
  for (const seg of target.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.length ? `${base}/${parts.join("/")}` : null;
}

/** The JSON object a text starts with, or null.
 *
 *  `pi-cursor-sdk` renders a read's metadata stub and then, when `totalLines`
 *  exceeds its display limit, appends "[N more lines in file. Use offset=…]".
 *  The appended notice is not JSON, so a plain `JSON.parse` of the whole text
 *  throws and the picture is missed — which is the shape seen in real Cursor
 *  sessions (`{content:"", totalLines:302, fileSize:16387}` plus the notice). */
function leadingJsonObject(text) {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** Why a `read` of a picture produced no image block, if it did not.
 *
 *  A picture normally comes back as an image block and renders from its bytes.
 *  When it does not, the popup still knows the path the call named, and the
 *  server can serve those bytes — but only for a result that genuinely read a
 *  picture. Three text-only shapes qualify, and each says why there is no block:
 *
 *  - `metadata`  the tool reported only `{content: "", fileSize: N}` (a Cursor
 *                read of a binary file reports `{content:"", totalLines, fileSize}`)
 *  - `truncated` the file was treated as text and its first line blew the byte
 *                limit, so the tool refused to read it at all
 *  - `omitted`   the tool saw the picture but could not inline it (too large to
 *                resize, or an animated/unsupported variant)
 *
 *  Restricted to those shapes on purpose: a text result that merely sits next
 *  to a path must never turn into an unrequested file fetch, and a `read` that
 *  returned the file's actual text is not a picture to show.
 *
 *  Observed 2026-11-15: a `.jpg` whose bytes were base64 text hit `truncated`
 *  and showed no image at all, which read as "JPEGs do not display" — the
 *  format was never the variable, the *shape* of the result was.
 *
 *  Observed 2026-11-17: every Cursor `read` fell through here, because the args
 *  are relative and this demanded a leading "/". A `.jpg` therefore opened as a
 *  bare `{content:"", totalLines:0, fileSize:396061}` with no picture. */
function imageBlockAbsence(call, result) {
  if (!result || result.isError) return null;
  const content = result.content || [];
  if (content.some((b) => b && b.type === "image")) return null;
  const target = call.arguments?.path ?? call.arguments?.file_path ?? call.arguments?.file;
  if (typeof target !== "string" || !target) return null;
  // the extension is the only hint here: nothing was sniffed, or it would have
  // come back as a block
  if (!/\.(png|jpe?g|gif|webp)$/i.test(target)) return null;
  const imagePath = absoluteImagePath(target);
  if (!imagePath) return null;
  const text = content.map((b) => (b && b.type === "text" ? b.text : "")).join("\n").trim();
  if (!text) return null;
  const meta = leadingJsonObject(text);
  if (meta && typeof meta === "object" && typeof meta.fileSize === "number" && meta.content === "") {
    return { path: imagePath, reason: "metadata" };
  }
  if (result.details?.truncation && /^\[Line \d+ is /.test(text)) return { path: imagePath, reason: "truncated" };
  if (/^(Read image file \[|\[Image omitted:)/.test(text)) return { path: imagePath, reason: "omitted" };
  return null;
}

/** Full-window image viewer. Clicking a picture inside a tool popup must not
 *  replace that popup: openPopup() swaps the modal's whole body, which is why
 *  the request/response disappeared. And the modal is only 860px wide, so a
 *  "zoomed" image there renders no bigger than the thumbnail. This overlay
 *  sits above the modal and sizes the picture against the window instead. */
function openImageViewer(src, alt = "tool result image") {
  const img = $("#image-overlay-img");
  img.src = src;
  img.alt = alt;
  $("#image-overlay").classList.remove("hidden");
}
function closeImageViewer() {
  const overlay = $("#image-overlay");
  if (overlay.classList.contains("hidden")) return;
  overlay.classList.add("hidden");
  $("#image-overlay-img").removeAttribute("src");
}
// click anywhere (the image included) dismisses it — the cursor says zoom-out
$("#image-overlay").addEventListener("click", closeImageViewer);

/** clickable image that enlarges into the viewer above. A failed fetch (the
 *  file is gone, or the server refuses it) is reported in place: a broken-image
 *  icon in the middle of a tool popup says nothing about why. */
/** Resolve an image block's bytes. A historical image arrives as a placeholder
 *  carrying only `imageId` (the server keeps the base64 out of the transcript, so
 *  a session full of screenshots does not become a 30 MB response); the bytes are
 *  fetched when the image is actually on screen. Any other block already has its
 *  data inline and needs no request. */
const imageBlockCache = new Map(); // imageId -> data URL

function imageSrcOf(block) {
  if (!block) return null;
  if (block.imageId) {
    const cached = imageBlockCache.get(block.imageId);
    if (cached) return cached;
    return null;
  }
  // `data: ""` is an offloaded-but-unresolved placeholder, not inline bytes:
  // `data:image/png;base64,` is a valid-looking URL that decodes to nothing, so
  // it has to be reported as missing instead of rendered as a broken image.
  if (block.data) return `data:${block.mimeType};base64,${block.data}`;
  return null;
}

/** Fetch one offloaded image once, sharing the in-flight request between every
 *  block that references the same id (a session can show the same screenshot in
 *  a prompt and in the tool call that produced it). */
const imageBlockPending = new Map(); // imageId -> Promise<string>

function loadImageBlock(block) {
  const id = block.imageId;
  const done = imageBlockCache.get(id);
  if (done) return Promise.resolve(done);
  const inflight = imageBlockPending.get(id);
  if (inflight) return inflight;
  const req = fetch(`/api/image-block?id=${encodeURIComponent(id)}`)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error("image no longer available"))))
    .then((body) => {
      const dataUrl = `data:${block.mimeType};base64,${body.data}`;
      imageBlockCache.set(id, dataUrl);
      return dataUrl;
    })
    .finally(() => imageBlockPending.delete(id));
  imageBlockPending.set(id, req);
  return req;
}

/** Insert an image block, filling it in from the server if its bytes were
 *  offloaded. Falls back to a note when a placeholder can no longer be resolved
 *  (an old image the server has since dropped from its cache). */
function appendImageBlock(parent, block, style = "max-width:320px;border-radius:6px") {
  const src = imageSrcOf(block);
  if (src) {
    parent.append(imageEl(src));
    return;
  }
  if (!block.imageId) {
    parent.append(
      el("div", { class: "tc-text dim", text: block.imageOmitted === "unsupported" ? "image omitted (unsupported format)" : "image data unavailable" })
    );
    return;
  }
  const holder = el("div", { class: "tc-text dim", text: "loading image…" });
  parent.append(holder);
  loadImageBlock(block)
    .then((dataUrl) => {
      const img = imageEl(dataUrl);
      if (style) img.querySelector("img").style.cssText = style;
      holder.replaceWith(img);
    })
    .catch((err) => {
      holder.textContent = err.message || "image could not be loaded";
    });
}

function imageEl(src) {
  const img = el("img", { src, alt: "tool result image", title: "Click to enlarge", onclick: () => openImageViewer(src) });
  img.addEventListener("error", () => {
    img.replaceWith(el("div", { class: "tc-text dim", text: `image could not be loaded: ${src.startsWith("data:") ? "inline image data is invalid" : decodeURIComponent(src)}` }));
  });
  return el("div", { class: "tc-image-wrap" }, img);
}

/** image section for a tool result, from an inline block or a served path */
function imageResultSection(title, blocks) {
  const sec = el("div", { class: "tc-section" }, el("div", { class: "tc-label", text: title }));
  for (const src of blocks) sec.append(imageEl(src));
  return sec;
}

// ---------------------------------------------------------------------------
// subagent runs
// ---------------------------------------------------------------------------
// The subagents extension reports a run through the generic tool channel: a
// `subagent` call whose result carries `details.results[]` (one row per child)
// plus a `progress` snapshot that is re-sent whole on every
// tool_execution_update. A workflow reports its fan-out a second way, in
// `details.workflowChildren.children[]`, before (and while) any child result
// exists. Everything below reads only those documented shapes — unknown fields
// are ignored, so a newer extension version degrades to the generic tool view
// instead of breaking the transcript.
const SUBAGENT_TOOL = "subagent";
/** custom_message types the subagents extension injects into the parent: a
 *  background run's completion, and one workflow child settling mid-run. Both
 *  carry `details` this module renders as a card instead of a generic notice. */
const SUBAGENT_NOTICES = new Set(["subagent-notify", "subagent-incremental-child-notify"]);
/** children listed under the card head; the inspector holds the rest */
const SUBAGENT_INLINE_MAX = 6;
const REDACTED_TASK = "[prompt redacted]";
/** the four shapes the extension launches: one child, a parallel fan-out, a
 *  sequential chain, or a workflow script that may do either. The label is
 *  what the head shows, because "subagent" alone says nothing about whether
 *  one reviewer or eight lanes are at work. */
const SUBAGENT_MODES = {
  single: { label: "single", hint: "one child agent" },
  parallel: { label: "parallel", hint: "children run side by side" },
  chain: { label: "chain", hint: "children run one after another" },
  workflow: { label: "workflow", hint: "a workflow script orchestrates the children" },
};

/** Child task texts from the call arguments, in launch order. The results
 *  themselves redact `task`, so the request is the only place the prompt the
 *  user actually saw still exists. */
function subagentTasks(call) {
  const a = call?.arguments || {};
  const out = [];
  const push = (agent, task) =>
    out.push({ agent: typeof agent === "string" && agent ? agent : null, task: typeof task === "string" ? task : "" });
  if (Array.isArray(a.tasks)) for (const t of a.tasks) push(t?.agent, t?.task);
  if (a.args && Array.isArray(a.args.tasks)) for (const t of a.args.tasks) push(t?.agent, t?.task);
  if (Array.isArray(a.chain)) {
    for (const step of a.chain) {
      if (Array.isArray(step?.parallel)) for (const t of step.parallel) push(t?.agent, t?.task);
      else push(step?.agent, step?.task);
    }
  }
  if (!out.length && (a.agent || a.task)) push(a.agent, a.task);
  return out;
}

/** Most recent streamed details snapshot of a running subagent call. */
function liveSubagentDetails(exec) {
  const updates = exec?.updates || [];
  for (let i = updates.length - 1; i >= 0; i--) {
    const d = updates[i]?.details;
    if (d && (Array.isArray(d.results) || d.workflowChildren)) return d;
  }
  return null;
}

function subagentStatus(progressStatus, exitCode, error) {
  if (["pending", "running", "detached", "completed", "failed", "stopped", "paused", "rejected"].includes(progressStatus)) {
    return progressStatus;
  }
  if (exitCode != null) return exitCode === 0 ? "completed" : "failed";
  return error ? "failed" : "completed";
}

/** css tone for a child state: "running" | "ok" | "error" | "" */
function subagentTone(status) {
  if (status === "running" || status === "pending" || status === "detached") return "running";
  if (status === "failed" || status === "rejected") return "error";
  if (status === "completed") return "ok";
  return "";
}

function subagentStatusText(status) {
  return (
    {
      pending: "queued",
      running: "running",
      completed: "done",
      failed: "error",
      detached: "detached",
      stopped: "stopped",
      paused: "paused",
      rejected: "rejected",
    }[status] ||
    status ||
    ""
  );
}

/** how one child's token usage adds up, from either a live progress snapshot
 *  or a final usage block. Cache reads and writes are reported separately by
 *  the extension, so the total has to include them or a cached run reads as
 *  almost free. */
function subagentUsage(usage) {
  if (!usage) return null;
  const input = Number(usage.input ?? usage.inputTokens ?? 0) || 0;
  const output = Number(usage.output ?? usage.outputTokens ?? 0) || 0;
  const cacheRead = Number(usage.cacheRead ?? 0) || 0;
  const total = input + output + cacheRead;
  if (!total) return null;
  return { input, output, cacheRead, total };
}

/** one child's acceptance verdict, flattened to the two things a reader acts
 *  on: did the child attest its result, and how many required criteria it
 *  reported as satisfied. Null when the run carried no acceptance ledger. */
function subagentAcceptance(acceptance) {
  if (!acceptance || typeof acceptance !== "object") return null;
  const status = typeof acceptance.status === "string" ? acceptance.status : null;
  const evidence = typeof acceptance.evidenceStatus === "string" ? acceptance.evidenceStatus : null;
  const criteria = Array.isArray(acceptance.criteria) ? acceptance.criteria : [];
  const satisfied = Array.isArray(acceptance.childReport?.criteriaSatisfied)
    ? acceptance.childReport.criteriaSatisfied.filter((c) => c && c.status === "satisfied").length
    : null;
  if (!status && !criteria.length) return null;
  return {
    status,
    evidence,
    required: criteria.filter((c) => c.severity !== "recommended").length || criteria.length,
    satisfied,
    ok: status === "verified" || status === "checked" || status === "attested",
  };
}

/** Normalize one `subagent` call + its result into the view both the card and
 *  the inspector render from, so the two never disagree about state. Reads the
 *  three places the extension reports a fan-out, in order of authority:
 *  `results[]` (a child that finished or is streaming), `workflowChildren`
 *  (a workflow that has not produced results yet), and the call arguments
 *  (children that were asked for but have not started). */
function subagentView(call, exec, result) {
  const finalDetails = result?.details && (Array.isArray(result.details.results) || result.details.workflowChildren) ? result.details : null;
  const live = liveSubagentDetails(exec);
  const details = finalDetails || live;
  const tasks = subagentTasks(call);

  const progressByIndex = new Map();
  for (const p of [...(details?.progress || []), ...(live?.progress || [])]) {
    if (p && Number.isInteger(p.index)) progressByIndex.set(p.index, p);
  }

  const rows = (details?.results || []).map((raw, i) => {
    const index = Number.isInteger(raw.index) ? raw.index : i;
    const liveRow = Array.isArray(live?.results) ? live.results[i] : null;
    const progress = raw.progress || liveRow?.progress || progressByIndex.get(index) || raw.progressSummary || null;
    const usage = subagentUsage(raw.usage) || subagentUsage(progress);
    const task = tasks[index];
    const taskText = [task?.task, progress?.task]
      .find((t) => typeof t === "string" && t.trim() && t !== REDACTED_TASK) || "";
    const toolCalls = Array.isArray(raw.toolCalls)
      ? raw.toolCalls.map((t) => (typeof t === "string" ? { text: t, expandedText: t } : { text: String(t?.text || ""), expandedText: String(t?.expandedText || t?.text || "") }))
      : [];
    return {
      agent: raw.agent || progress?.agent || task?.agent || "subagent",
      name: raw.sessionName || progress?.sessionName || null,
      task: taskText,
      status: subagentStatus(progress?.status, raw.exitCode, raw.error),
      model: progress?.model || raw.model || raw.requestedModel || null,
      thinking: progress?.thinking || raw.thinking || null,
      context: raw.context || null,
      currentTool: progress?.currentTool || null,
      currentToolArgs: progress?.currentToolArgs || null,
      currentToolStartedAt: progress?.currentToolStartedAt || null,
      activityState: progress?.activityState || null,
      progressText: progress?.progressText || null,
      failedTool: progress?.failedTool || null,
      recentTools: Array.isArray(progress?.recentTools) ? progress.recentTools.slice(-4) : [],
      recentOutput: Array.isArray(progress?.recentOutput) ? progress.recentOutput.slice(-8) : [],
      toolCalls,
      usage,
      tokens: usage?.total || null,
      cost: raw.usage?.cost?.total || raw.usage?.cost || null,
      turns: raw.usage?.turns || progress?.turnCount || null,
      // 0 is "not measured yet" for a queued child, not an instant run
      durationMs: progress?.durationMs || raw.progressSummary?.durationMs || null,
      toolCount: progress?.toolCount ?? raw.progressSummary?.toolCount ?? (toolCalls.length || null),
      error: raw.error || progress?.error || null,
      output: typeof raw.finalOutput === "string" ? raw.finalOutput : "",
      outputPartial: !!raw.outputPartial,
      outputState: raw.outputState || null,
      sessionFile: raw.sessionFile || null,
      acceptance: subagentAcceptance(raw.acceptance),
      structured: raw.structuredOutput !== undefined ? raw.structuredOutput : null,
    };
  });

  // A workflow's children exist before their results do. Anything `results[]`
  // already covers is skipped, so the two sources never double-list a child.
  const seen = new Set(rows.map((r) => r.name).filter(Boolean));
  const wf = details?.workflowChildren;
  if (wf && Array.isArray(wf.children)) {
    for (const child of wf.children) {
      if (!child || (child.sessionName && seen.has(child.sessionName))) continue;
      const activity = child.activity || null;
      const status = subagentStatus(child.state, null, null);
      rows.push({
        agent: child.agent || child.childId || "subagent",
        name: child.sessionName || null,
        key: child.workflowKey || child.childId || null,
        task: "",
        status,
        model: child.model || activity?.model || null,
        thinking: child.thinking || null,
        context: null,
        currentTool: activity?.currentTool || null,
        currentToolArgs: null,
        currentToolStartedAt: activity?.currentToolStartedAt || null,
        activityState: null,
        progressText: null,
        failedTool: null,
        recentTools: [],
        recentOutput: [],
        toolCalls: [],
        usage: null,
        tokens: activity?.tokens || null,
        cost: null,
        turns: activity?.turnCount || null,
        durationMs: activity?.durationMs || null,
        toolCount: activity?.toolCount || null,
        error: null,
        output: "",
        outputPartial: false,
        outputState: null,
        sessionFile: null,
        acceptance: null,
        structured: null,
        planned: true,
      });
    }
  }

  // Nothing reported yet, but the call asked for children: show what was asked
  // for instead of an empty card, so a queued run is legible before its first
  // progress tick.
  if (!rows.length && tasks.length) {
    for (const t of tasks) {
      rows.push({
        agent: t.agent || "subagent",
        name: null,
        task: t.task,
        status: "pending",
        model: null,
        thinking: null,
        context: null,
        currentTool: null,
        currentToolArgs: null,
        currentToolStartedAt: null,
        activityState: null,
        progressText: null,
        failedTool: null,
        recentTools: [],
        recentOutput: [],
        toolCalls: [],
        usage: null,
        tokens: null,
        cost: null,
        turns: null,
        durationMs: null,
        toolCount: null,
        error: null,
        output: "",
        outputPartial: false,
        outputState: null,
        sessionFile: null,
        acceptance: null,
        structured: null,
        planned: true,
      });
    }
  }

  const graph = details?.workflowGraph || null;
  const mode = details?.mode || (graph ? "workflow" : null);
  return {
    mode,
    // "workflow" mode is the transport; the run inside it can still be a single
    // child, so the head names the transport and the shape separately.
    shape: details?.mode || null,
    runId: details?.runId || null,
    /** A background launch answers immediately with no child rows: the run is
     *  detached and its result arrives later as a completion message. */
    asyncId: details?.asyncId || null,
    background: !!details?.background || !!details?.asyncId,
    // The head has to tell "a workflow with no children yet" apart from "a
    // background run whose children never reach this window".
    inventoryComplete: wf ? wf.inventoryComplete !== false : null,
    workflowState: wf?.workflowState || null,
    graph,
    workflowResource: details?.workflow?.resource || null,
    preflight: details?.preflight || null,
    rows,
    running: rows.filter((r) => r.status === "running" || r.status === "pending" || r.status === "detached").length,
    failed: rows.filter((r) => r.status === "failed" || r.status === "rejected").length,
    tokens: rows.reduce((sum, r) => sum + (r.tokens || 0), 0) || null,
    cost: rows.reduce((sum, r) => sum + (r.cost || 0), 0) || null,
    durationMs: rows.reduce((max, r) => Math.max(max, r.durationMs || 0), 0) || null,
    tools: rows.reduce((sum, r) => sum + (r.toolCount || 0), 0) || null,
  };
}

/** true when the tool result is a subagent run this module can render richly.
 *  Management calls (`status`, `stop`, agent CRUD) answer with the same envelope
 *  but are not runs, so they keep the generic tool view. */
function isSubagentRun(call, exec, result) {
  if (call?.name !== SUBAGENT_TOOL) return false;
  // `action` is management/control only (status, stop, guide, agent CRUD): those
  // calls answer with a run's envelope but never start one, so they keep the
  // generic tool view. The envelope's own `mode` cannot tell them apart — a
  // status query reports the queried run's mode.
  if (typeof call.arguments?.action === "string" && call.arguments.action) return false;
  const live = liveSubagentDetails(exec);
  const details = result?.details && (Array.isArray(result.details.results) || result.details.workflowChildren)
    ? result.details
    : live;
  if (!details || details.mode === "management") return false;
  if (details.workflowChildren) return true;
  return (details.results?.length || 0) > 0 || details.mode === "single" || !!details.asyncId || !!live;
}

/** A workflow answer that only says how it was launched is quiet about what to
 *  do next, so the background note leads with the one action that matters. */
function subagentHeadline(view) {
  if (!view.rows.length) {
    if (view.background || view.asyncId) return view.workflowState ? `background workflow · ${view.workflowState}` : "background run · detached";
    return view.mode ? `${view.mode} run` : "starting…";
  }
  const agents = view.rows.map((r) => r.agent);
  const unique = [...new Set(agents)];
  if (view.rows.length === 1) {
    const one = view.rows[0];
    return one.task ? `${one.agent} · ${truncate(one.task, 90)}` : one.agent;
  }
  // "2 × reviewer" reads better than "2 agents · reviewer, reviewer"
  const who = unique.length === 1 ? `${view.rows.length} × ${unique[0]}` : unique.join(", ");
  return truncate(who, 90);
}

/** the run's shape as one word: parallel / chain / single / workflow */
function subagentModeLabel(view) {
  const mode = view.mode && SUBAGENT_MODES[view.mode] ? SUBAGENT_MODES[view.mode] : null;
  if (mode) return mode.label;
  return view.rows.length > 1 ? "parallel" : "single";
}

/** one line of live activity for a child row */
function subagentActivity(row) {
  if (row.status === "failed" && row.error) return truncate(row.error, 160);
  if (row.activityState === "needs_attention") return "waiting on you — check the inspector";
  if (row.currentTool) {
    const args = row.currentToolArgs ? ` ${truncate(String(row.currentToolArgs), 80)}` : "";
    return `${row.currentTool}${args}`;
  }
  const lastOutput = row.recentOutput[row.recentOutput.length - 1];
  if (lastOutput) return truncate(lastOutput.trim(), 160);
  if (row.status === "pending") return "queued";
  if (row.status === "detached") return "detached — result arrives later";
  if (row.status === "running") return "working…";
  // A finished row is identified by what it was asked to do, not by a tool count
  if (row.task) return truncate(row.task, 160);
  if (row.status === "completed") return "done";
  return "";
}

function subagentMeta(row) {
  const parts = [];
  if (row.toolCount) parts.push(`${row.toolCount} tool${row.toolCount === 1 ? "" : "s"}`);
  if (row.durationMs) parts.push(fmtDuration(row.durationMs));
  if (row.tokens) parts.push(`${fmtTokens(row.tokens)} tok`);
  return parts.join(" · ");
}

/** a small worded badge. Every state carries its word, so a colorblind reader
 *  and a grayscale screenshot both survive. */
function saBadge(text, tone = "", title = "") {
  return el("span", { class: `sa-badge ${tone}`, text, title: title || text });
}

/** inline card: the run on one head line, its children as compact rows. A
 *  subagent's children are the part worth seeing without opening the popup, so
 *  they stay in the transcript; everything deeper is one click away. */
function renderSubagentCard(call, block) {
  const { result, exec, statusText } = toolcallState(block);
  const view = subagentView(call, exec, result);
  const done = view.rows.length - view.running - view.failed;
  // A run with one failed child is not itself a failure: pi still returned a
  // usable result. Only an all-failed run (or a failed tool result) gets the
  // error accent; a partial failure gets the warning one.
  const allFailed = view.rows.length > 0 && view.failed === view.rows.length;
  const accent = statusText === "error" || allFailed ? "error" : view.failed ? "partial" : "";
  // `ok` lets the kind icon take the success hue once the run has settled;
  // queued/running/error already have a class of their own.
  const settled = statusText === "done" && !view.running && !accent ? "ok" : "";
  const mode = subagentModeLabel(view);
  const card = el("div", {
    class: `toolcall subagent ${exec.status === "running" || view.running ? "running" : ""} ${accent} ${settled}`,
    "data-call-id": call.id,
  });

  const open = () => openSubagent(call, block);
  const headOpts = {
    class: "tc-head",
    role: "button",
    tabindex: "0",
    title: "Open the run inspector",
    "aria-haspopup": "dialog",
    onclick: open,
    onkeydown: onActivate(open),
  };
  card.append(
    el(
      "div",
      headOpts,
      toolIcon("subagent"),
      el("span", { class: "tc-name", text: "subagent" }),
      saBadge(mode, `mode ${mode}`),
      el("span", { class: "tc-summary", text: subagentHeadline(view) }),
      view.running ? el("span", { class: "sa-count running", text: `${view.running} running` }) : null,
      view.failed ? el("span", { class: "sa-count error", text: `${view.failed} failed` }) : null,
      done > 0 && view.running ? el("span", { class: "sa-count", text: `${done} done` }) : null,
      view.durationMs != null ? el("span", { class: "tc-duration", text: fmtDuration(view.durationMs) }) : null,
      view.tokens != null ? el("span", { class: "tc-duration", text: `${fmtTokens(view.tokens)} tok` }) : null,
      el("span", { class: `tc-status ${statusText}`, text: statusText })
    )
  );

  if (view.rows.length) {
    const rows = el("div", { class: "sa-rows" });
    for (const row of view.rows.slice(0, SUBAGENT_INLINE_MAX)) rows.append(subagentChildRow(row, open));
    if (view.rows.length > SUBAGENT_INLINE_MAX) {
      rows.append(
        el("div", {
          class: "sa-more",
          role: "button",
          tabindex: "0",
          text: `+${view.rows.length - SUBAGENT_INLINE_MAX} more — open the run`,
          onclick: open,
          onkeydown: onActivate(open),
        })
      );
    }
    card.append(rows);
  }
  return card;
}

function subagentChildRow(row, open) {
  const tone = subagentTone(row.status);
  return el(
    "div",
    {
      class: `sa-child ${tone}`,
      role: "button",
      tabindex: "0",
      title: row.task || row.name || row.agent,
      onclick: open,
      onkeydown: onActivate(open),
    },
    el("span", { class: `sa-dot ${tone}` }),
    el("span", { class: "sa-agent", text: row.agent }),
    el("span", { class: "sa-what", text: subagentActivity(row) }),
    el("span", { class: "sa-meta", text: subagentMeta(row) })
  );
}

/** one value for the child list: the number a reader compares between rows.
 *  Tokens and turn counts live in the panel head, where there is room to say
 *  what they mean. */
function subagentListMeta(row) {
  if (row.durationMs) return fmtDuration(row.durationMs);
  if (row.toolCount) return `${row.toolCount}·`;
  return "";
}

/** Rich popup body for one subagent run: a summary strip, then a
 *  master/detail inspector — one row per child on the left, the selected
 *  child's task, live activity, tools, output and acceptance on the right.
 *  A single child skips the list: there is nothing to choose between. */
let subagentRequestOpen = false;
/** which child the inspector is showing, by index; -1 means the run overview */
let subagentSelected = -1;
function buildSubagentBody(call, exec, result) {
  const view = subagentView(call, exec, result);
  const body = el("div", { class: "sa-body" });

  const strip = el("div", { class: "sa-strip" });
  const chip = (text, tone = "") => el("span", { class: `sa-chip ${tone}`, text });
  const mode = subagentModeLabel(view);
  strip.append(chip(`${mode}${view.background ? " · background" : ""}`, "mode"));
  if (view.mode && view.mode !== mode) strip.append(chip(`transport: ${view.mode}`));
  if (view.workflowResource?.name) strip.append(chip(`workflow: ${view.workflowResource.name}`));
  if (view.preflight?.lanes?.length) strip.append(chip(`${view.preflight.lanes.length} lanes`));
  strip.append(chip(`${view.rows.length} child${view.rows.length === 1 ? "" : "ren"}`));
  if (view.running) strip.append(chip(`${view.running} running`, "running"));
  if (view.failed) strip.append(chip(`${view.failed} failed`, "error"));
  if (view.durationMs != null) strip.append(chip(`wall ${fmtDuration(view.durationMs)}`));
  if (view.tokens != null) strip.append(chip(`${fmtTokens(view.tokens)} tok`));
  if (view.tools) strip.append(chip(`${view.tools} tools`));
  if (view.cost) strip.append(chip(fmtCost(view.cost)));
  if (view.runId) {
    const run = chip(`run ${view.runId.slice(0, 8)}`);
    run.title = `${view.runId}\nClick to copy`;
    run.style.cursor = "pointer";
    run.addEventListener("click", () =>
      navigator.clipboard.writeText(view.runId).then(() => toast("run id copied"), () => toast("copy failed", "error"))
    );
    strip.append(run);
  }
  body.append(strip);

  if (!view.rows.length) {
    const text = resultText(result?.content).trim();
    const note = view.background || view.asyncId
      ? el("div", { class: "sa-note" }, el("span", { text: "This run continues in the background. " }),
          el("span", { text: "Its result arrives as a completion message; the child rows appear once the run reports them." }))
      : null;
    if (note) body.append(note);
    body.append(el("div", { class: "tc-text", text: capText(text || "(no child results reported yet)") }));
  } else if (view.rows.length === 1) {
    body.append(subagentPanel(view.rows[0], 0, view, false));
  } else {
    body.append(subagentInspector(view));
  }

  // The workflow launch answered with "detached, return control now" — that is
  // traffic control, not the run's content, so it stays out of the summary and
  // behind the same disclosure the raw request uses.
  const request = el("details", { class: "sa-request" });
  // A running run repaints this body on every progress tick; remember whether
  // the reader expanded the request so the repaint does not collapse it.
  request.open = subagentRequestOpen;
  request.addEventListener("toggle", () => {
    subagentRequestOpen = request.open;
  });
  request.append(el("summary", { text: "request · arguments" }), jsonBlock(call.arguments ?? call.argsRaw ?? {}));
  body.append(request);
  return body;
}

/** master/detail: a child list on the left, one selected child's panel on the
 *  right. Selecting a row repaints only the detail pane, so the list keeps its
 *  scroll position while a run is still ticking. */
function subagentInspector(view) {
  const list = el("div", { class: "sa-list", role: "listbox", "aria-label": "children" });
  const detail = el("div", { class: "sa-detail" });
  // Keep the selection on a child that still exists; a run that loses a row
  // (a workflow re-inventory) must not point the pane at nothing.
  let selected = subagentSelected >= 0 && subagentSelected < view.rows.length ? subagentSelected : 0;

  const paintDetail = () => {
    detail.replaceChildren(subagentPanel(view.rows[selected], selected, view, false));
    for (const [i, node] of [...list.children].entries()) {
      node.classList.toggle("selected", i === selected);
      node.setAttribute("aria-selected", i === selected ? "true" : "false");
    }
  };

  // A parallel fan-out routinely runs the same agent several times, so a bare
  // "reviewer" three times is not a list a reader can navigate: the ordinal
  // names the lane.
  const agentCount = new Map();
  for (const row of view.rows) agentCount.set(row.agent, (agentCount.get(row.agent) || 0) + 1);

  view.rows.forEach((row, i) => {
    const tone = subagentTone(row.status);
    const repeated = (agentCount.get(row.agent) || 0) > 1;
    const item = el(
      "div",
      {
        class: `sa-list-row ${tone}`,
        role: "option",
        tabindex: "0",
        title: row.task || row.name || row.agent,
        onclick: () => {
          selected = i;
          subagentSelected = i;
          paintDetail();
        },
        onkeydown: onActivate(() => {
          selected = i;
          subagentSelected = i;
          paintDetail();
        }),
      },
      el("span", { class: `sa-dot ${tone}` }),
      el("span", { class: "sa-list-main" },
        el("span", { class: "sa-list-agent", text: repeated ? `${row.agent} ${i + 1}` : row.agent, title: row.name || row.agent }),
        el("span", { class: "sa-list-what", text: subagentActivity(row) })
      ),
      el("span", { class: "sa-list-meta", text: subagentListMeta(row) })
    );
    list.append(item);
  });

  paintDetail();
  return el("div", { class: "sa-inspector" }, list, detail);
}

/** open one child's full panel in its own popup, so a long output can use the
 *  whole dialog instead of a scrolling column */
function openChildPopup(row, index, view) {
  const title = row.name ? `child: ${row.agent}` : `child ${index + 1}: ${row.agent}`;
  openPopup(title, {
    paint: () => el("div", { class: "sa-body" }, subagentPanel(row, index, view, true)),
    payload: () => ({ child: row, runId: view.runId, mode: view.mode }),
  });
}

/** one child's panel: state, task, live activity, tools, output, acceptance and
 *  the session file it left behind. `standalone` drops the height caps that
 *  exist only to keep the master/detail pane from taking over the dialog. */
function subagentPanel(row, index, view, standalone) {
  const tone = subagentTone(row.status);
  const panel = el("div", { class: `sa-panel ${tone}${standalone ? " standalone" : ""}` });

  // Two head lines, because one cannot hold a model name and four counts in a
  // 530px column without truncating all of them: state and the compact counts
  // stay on the first line, everything descriptive on the second.
  const head = el(
    "div",
    { class: "sa-panel-head" },
    el("span", { class: `sa-dot ${tone}` }),
    el("span", { class: "sa-agent", text: row.agent }),
    el("span", { class: `sa-state ${tone}`, text: subagentStatusText(row.status) }),
    row.outputPartial ? saBadge("partial output", "warn", "The child stopped early; this text is what it had produced") : null,
    el("span", { class: "sa-panel-fill" }),
    el(
      "span",
      { class: "sa-readouts" },
      row.toolCount ? el("span", { class: "sa-dim", text: `${row.toolCount} tool${row.toolCount === 1 ? "" : "s"}` }) : null,
      row.turns ? el("span", { class: "sa-dim", text: `${row.turns} turn${row.turns === 1 ? "" : "s"}` }) : null,
      row.tokens ? el("span", { class: "sa-dim", text: `${fmtTokens(row.tokens)} tok` }) : null,
      row.durationMs ? el("span", { class: "sa-dim", text: fmtDuration(row.durationMs) }) : null
    )
  );
  const facts = [
    // the child's session name is an identifier; the model and thinking level
    // are values, so only the name is set in the mono face
    row.name && row.name !== row.agent ? { text: row.name, mono: true } : null,
    row.model ? { text: row.model } : null,
    row.thinking ? { text: `think: ${row.thinking}` } : null,
    row.context ? { text: `${row.context} context` } : null,
  ].filter(Boolean);
  if (facts.length || row.acceptance) {
    head.append(
      el(
        "div",
        { class: "sa-panel-sub" },
        ...facts.map((f) => el("span", { class: f.mono ? "sa-fact-mono" : null, text: f.text })),
        row.acceptance
          ? saBadge(
              `acceptance: ${row.acceptance.status}`,
              row.acceptance.ok ? "ok" : "warn",
              `${row.acceptance.satisfied ?? "?"}/${row.acceptance.required ?? "?"} criteria satisfied · evidence: ${row.acceptance.evidence || "unknown"}`
            )
          : null
      )
    );
  }
  panel.append(head);

  const content = el("div", { class: "sa-panel-body" });
  if (row.task) content.append(el("div", { class: "sa-task", text: row.task }));

  if (row.progressText) {
    content.append(el("div", { class: "tc-label", text: "report" }), el("div", { class: "sa-report", text: row.progressText }));
  }

  if (row.currentTool) {
    const tool = el("div", { class: "sa-tool current" });
    tool.append(
      el("span", { class: "sa-tool-name", text: row.currentTool }),
      el("span", { class: "sa-tool-args", text: truncate(String(row.currentToolArgs || "running…"), 200) })
    );
    if (row.currentToolStartedAt) {
      const secs = Math.max(0, Math.round((Date.now() - Number(row.currentToolStartedAt)) / 1000));
      if (secs > 0) tool.append(el("span", { class: "sa-tool-elapsed", text: `${secs}s` }));
    }
    content.append(el("div", { class: "tc-label", text: "now" }), tool);
  }
  if (row.failedTool) {
    content.append(el("div", { class: "sa-failed-tool", text: `last failure: ${row.failedTool}` }));
  }

  if (row.recentTools.length) {
    const list = el("div", { class: "sa-tools" });
    for (const t of row.recentTools) {
      const line = el("div", { class: "sa-tool" });
      line.append(
        el("span", { class: "sa-tool-name", text: t.tool || "tool" }),
        el("span", { class: "sa-tool-args", text: truncate(String(t.args || ""), 160) })
      );
      list.append(line);
    }
    content.append(el("div", { class: "tc-label", text: "recent tools" }), list);
  }

  if (row.recentOutput.length) {
    content.append(
      el("div", { class: "tc-label", text: "recent output" }),
      el("pre", { class: "sa-log", text: capText(row.recentOutput.join("\n")) })
    );
  }

  if (row.toolCalls.length) {
    const list = el("div", { class: "sa-tools sa-toolcalls" });
    for (const t of row.toolCalls.slice(standalone ? -60 : -12)) {
      list.append(el("div", { class: "sa-tool", title: t.expandedText || t.text }, el("span", { class: "sa-tool-args", text: truncate(t.text || "", 240) })));
    }
    content.append(
      el("div", { class: "tc-label", text: `tool calls (${row.toolCalls.length})` }),
      list
    );
  }

  if (row.error) {
    content.append(el("div", { class: "tc-label", text: "error" }), el("div", { class: "tc-text sa-error", text: row.error }));
  }

  if (row.output.trim()) {
    const out = el("div", { class: "sa-output assistant-text" });
    out.replaceChildren(...htmlFragment(renderMarkdown(row.output)));
    hydrateMermaid(out);
    const label = el("div", { class: "tc-label sa-output-label" },
      el("span", { text: row.outputPartial ? "output (partial)" : "output" }),
      el("button", {
        class: "ghost sa-copy",
        text: "copy",
        title: "Copy this child's output",
        onclick: () =>
          navigator.clipboard.writeText(row.output).then(() => toast("output copied"), () => toast("copy failed", "error")),
      })
    );
    content.append(label, out);
  }

  if (row.structured != null) {
    content.append(el("div", { class: "tc-label", text: "structured output" }), jsonBlock(row.structured));
  }

  if (row.sessionFile) {
    const foot = el("div", { class: "sa-session" });
    const open = el("button", {
      class: "ghost sa-open",
      text: "open transcript",
      title: `${row.sessionFile}\nSwitches this tab to the child's own session`,
      onclick: () => openChildSession(row.sessionFile),
    });
    foot.append(open, el("span", { class: "sa-session-path", text: row.sessionFile, title: row.sessionFile }));
    content.append(foot);
  }

  if (view.rows.length > 1 && !standalone) {
    const expand = el("button", {
      class: "ghost sa-expand",
      text: "open in full",
      onclick: () => openChildPopup(row, index, view),
    });
    content.append(el("div", { class: "sa-panel-foot" }, expand));
  }

  panel.append(content);
  return panel;
}

/** Open a finished child's own session in this tab. Switching spawns a pi
 *  process for that file, exactly like any other session switch. */
async function openChildSession(file) {
  if (!file) return;
  closeModal();
  const meta = state.sessions.find((s) => s.file === file);
  await switchSession(file, meta?.cwd || state.cwd);
}

function openSubagent(call, block) {
  const { exec, result } = toolcallState(block);
  const view = subagentView(call, exec, result);
  subagentRequestOpen = false;
  subagentSelected = -1;
  const label = view.rows.length === 1 ? `: ${view.rows[0].agent}` : view.rows.length > 1 ? `: ${view.rows.length} children` : "";
  openPopup(`subagent · ${subagentModeLabel(view)}${label}`, {
    paint: () => {
      const st = toolcallState(block);
      return buildSubagentBody(st.call, st.exec, st.result);
    },
    payload: () => {
      const st = toolcallState(block);
      return { toolCall: st.call, execution: st.exec || null, toolResult: st.result };
    },
  });
}

// ---------------------------------------------------------------------------
// background subagent completion notices
// ---------------------------------------------------------------------------
// A background run cannot report into a tool call — the call already answered
// "detached" and control went back to the reader. The extension reports later
// through a custom message: `subagent-notify` for a finished run, and
// `subagent-incremental-child-notify` for one workflow child settling while the
// run continues. Both carry their structure in `details`; the content string is
// the same information formatted for the model, so it is only the fallback.

/** one notice's runs: `details.runs[]` for a completion, a single flat record
 *  for an incremental child settlement. Unknown shapes yield an empty list so
 *  the card degrades to its content text instead of printing "[object]". */
function subagentNoticeRuns(message) {
  const d = message?.details || {};
  const runs = Array.isArray(d.runs) ? d.runs : [];
  if (!runs.length && (d.childKey || d.outcome)) {
    // An incremental child settlement reports a flat record, not a run list:
    // the run id lives in the content text, the identity in `childKey`.
    const id = String(message?.content || "").match(/Workflow run: ([0-9a-f-]{8,})/i)?.[1] || null;
    runs.push({ agent: d.childKey, status: d.outcome, workflowRunId: id });
  }
  return runs.filter((r) => r && typeof r === "object").map((r) => ({
    agent: typeof r.agent === "string" && r.agent ? r.agent : "subagent",
    status: typeof r.status === "string" ? r.status : d.outcome || null,
    runId: typeof r.runId === "string" ? r.runId : null,
    durationMs: typeof r.durationMs === "number" ? r.durationMs : null,
    session: typeof r.sessionValue === "string" ? r.sessionValue : null,
    sessionLabel: typeof r.sessionLabel === "string" ? r.sessionLabel : null,
    workflowRunId: typeof r.workflowRunId === "string" ? r.workflowRunId : null,
    childRuns: Array.isArray(r.childRuns) ? r.childRuns : [],
    childOutputs: Array.isArray(r.childOutputs) ? r.childOutputs : [],
  }));
}

/** The card's one-word verdict. "completed" is success, "failed"/"stopped"/
 *  "paused" are not, and a notice with no runs at all (an older extension, or a
 *  child-settlement message) falls back to the entry's own outcome. */
function subagentNoticeTone(runs, fallback) {
  const statuses = runs.map((r) => r.status).filter(Boolean);
  if (fallback) statuses.push(fallback);
  if (!statuses.length) return { word: "notice", tone: "" };
  if (statuses.every((s) => s === "completed")) return { word: "completed", tone: "ok" };
  if (statuses.some((s) => s === "failed" || s === "rejected")) return { word: "failed", tone: "error" };
  if (statuses.some((s) => s === "stopped")) return { word: "stopped", tone: "warn" };
  if (statuses.some((s) => s === "paused")) return { word: "paused", tone: "warn" };
  if (statuses.some((s) => s === "detached")) return { word: "detached", tone: "running" };
  return { word: statuses[0], tone: "" };
}

/** the notice's prose minus the "Parent action: …" trailer. That line is an
 *  instruction to the model, not something the reader needs above the result. */
function subagentNoticeBody(text) {
  const cut = String(text || "").split(/\n\nParent action:/)[0];
  return cut.trim();
}

/** transcript card for one background notice: the verdict, the runs it covers
 *  and, per run, the child outputs the extension kept. The full content and the
 *  raw details stay one click away in a popup — the same popup every other
 *  structured item opens, so nothing is lost by summarizing here. */
function renderSubagentNotice(item) {
  const message = item.message || {};
  const runs = subagentNoticeRuns(message);
  const verdict = subagentNoticeTone(runs, message.details?.outcome);
  const accent = verdict.tone === "error" ? "error" : verdict.tone === "warn" ? "partial" : "";
  const incremental = message.customType === "subagent-incremental-child-notify";
  const body = subagentNoticeBody(item.text);

  const open = () =>
    openRawTool(
      incremental ? "workflow child settled" : "background subagent",
      () => subagentNoticePopup(message, body, runs),
      message
    );

  const card = el("div", {
    class: `toolcall subagent-notice ${accent}`,
    role: "button",
    tabindex: "0",
    title: "Open the completion notice",
    "aria-haspopup": "dialog",
    onclick: open,
    onkeydown: onActivate(open),
  });
  card.append(
    el(
      "div",
      { class: "tc-head" },
      toolIcon("subagent"),
      el("span", { class: "tc-name", text: incremental ? "child settled" : "subagent" }),
      saBadge(incremental ? "workflow child" : "background run", "mode"),
      el("span", { class: "tc-summary", text: runs.length ? runs.map((r) => r.agent).join(", ") : (body.split("\n")[0] || "background run") }),
      runs.length > 1 ? el("span", { class: "sa-count", text: `${runs.length} runs` }) : null,
      el("span", { class: `sa-badge ${verdict.tone}`, text: verdict.word, title: "Outcome reported by the background run" })
    )
  );

  if (runs.length) card.append(subagentNoticeRows(runs, body));
  return el("div", { class: "item" }, card);
}

/** the notice's rows: one per child a completion lists, one per run when the
 *  notice carries no child detail. */
function subagentNoticeRows(runs, body) {
  const rows = el("div", { class: "sa-rows" });
  for (const run of runs) {
    for (const child of run.childOutputs.length ? run.childOutputs : [null]) {
      const tone = subagentTone(subagentStatus(child?.status || run.status, null, null));
      rows.append(
        el(
          "div",
          { class: "sa-child" },
          el("span", { class: `sa-dot ${tone}` }),
          el("span", { class: "sa-agent", text: child?.agent || child?.workflowKey || run.agent }),
          el("span", { class: "sa-what", text: subagentNoticeChildLine(child, body) }),
          el("span", { class: "sa-meta", text: [child?.status, run.durationMs ? fmtDuration(run.durationMs) : null].filter(Boolean).join(" · ") })
        )
      );
    }
  }
  return rows;
}

/** the notice's popup: its Markdown, each run's retained child output, and the
 *  raw details. Built on demand so a transcript full of notices holds no more
 *  than the cards. */
function subagentNoticePopup(message, body, runs) {
  const wrap = el("div", { class: "tc-body" });
  if (body) {
    // The notice is written in Markdown for the model, so it is rendered the
    // same way here rather than shown with its "**" markers intact.
    wrap.append(el("div", { class: "tc-section" }, el("div", { class: "tc-label", text: "message" }), markdownBlock(body)));
  }
  for (const run of runs) {
    const facts = [run.status, run.durationMs ? fmtDuration(run.durationMs) : null, run.runId ? `run ${run.runId.slice(0, 8)}` : null].filter(Boolean);
    const sec = el("div", { class: "tc-section" }, el("div", { class: "tc-label", text: `${run.agent}${facts.length ? ` · ${facts.join(" · ")}` : ""}` }));
    for (const child of run.childOutputs) {
      const tone = subagentTone(subagentStatus(child.status, null, null));
      sec.append(
        el(
          "div",
          { class: "sa-tool" },
          el("span", { class: `sa-dot ${tone}` }),
          el("span", { class: "sa-tool-name", text: child.workflowKey || child.agent || "child" }),
          el("span", { class: "sa-tool-args", text: child.error ? truncate(plainNoticeText(child.error), 160) : (child.status || "") })
        )
      );
      if (child.preview) sec.append(markdownBlock(child.preview));
      if (child.savedOutputPath) sec.append(el("div", { class: "sa-session-path", text: child.savedOutputPath, title: child.savedOutputPath }));
    }
    if (!run.childOutputs.length) sec.append(el("div", { class: "dim", text: "no child output reported" }));
    wrap.append(sec);
  }
  wrap.append(el("div", { class: "tc-section" }, el("div", { class: "tc-label", text: "details" }), jsonBlock(message.details ?? {})));
  return wrap;
}

/** Markdown written by a child or an extension, rendered as prose in a frame
 *  that matches a child's output in the run inspector. */
function markdownBlock(text) {
  const block = el("div", { class: "sa-output assistant-text" });
  block.replaceChildren(...htmlFragment(renderMarkdown(String(text || ""))));
  hydrateMermaid(block);
  return block;
}

/** The one line a notice row can afford. A structured child gives its own
 *  error or output preview; a bare notice has to be read, so the first line that
 *  carries something — not the title, not a path — wins. */
function subagentNoticeChildLine(child, fallback) {
  if (child) {
    if (child.error) return truncate(plainNoticeText(child.error), 160);
    const preview = String(child.preview || "").split("\n").map((l) => l.trim()).find(Boolean);
    if (preview) return truncate(plainNoticeText(preview), 160);
    if (child.savedOutputPath) return `output saved: ${child.savedOutputPath.split("/").pop()}`;
    return child.status ? subagentStatusText(subagentStatus(child.status, null, null)) : "";
  }
  return truncate(plainNoticeText(noticeSummaryLine(fallback)), 160);
}

/** markdown emphasis and heading marks do not belong in a one-line row */
function plainNoticeText(text) {
  return String(text || "").replace(/\*\*/g, "").replace(/^#+\s*/, "").trim();
}

/** The most informative line of a notice body: its error, else its first
 *  sentence that is not the title, a correlation line or a path. */
const NOTICE_NOISE = /^(Workflow run|Child run|Child runs|Status|Output|Workflow receipt|Retention-managed async directory|Session file):/i;
function noticeSummaryLine(text) {
  const lines = String(text || "").split("\n").map((l) => l.trim()).filter(Boolean);
  // "Error: none" is how a clean settlement says there was nothing to report
  const error = lines.map((l) => l.match(/^Error:\s*(.+)$/i)?.[1]?.trim()).find((v) => v && !/^(none|n\/?a|-)$/i.test(v));
  if (error) return error;
  // a bare "delegate:" heading names the child, not what happened to it
  const useful = (l) => !NOTICE_NOISE.test(l) && !/^[\w.\- ]{1,40}:$/.test(l) && !/^Error:\s*(none|n\/?a|-)$/i.test(l);
  return lines.find((l, i) => i > 0 && useful(l)) || lines[0] || "";
}

/** Split a Cursor activity response into its prose preamble and its unified
 *  diff. Cursor sends both in one text block ("edit <path>\n\n+1 -0\n\n---
 *  a/x\n+++ b/x\n@@ …"), which lets the popup lead with the colored diff
 *  while the preamble stays as plain text. Null when there is no hunk. */
function splitCursorDiff(text) {
  const lines = String(text ?? "").split("\n");
  const hunk = lines.findIndex((l) => /^@@ -\d/.test(l));
  if (hunk < 0) return null;
  let start = hunk;
  while (start > 0 && /^(---|\+\+\+) /.test(lines[start - 1])) start--;
  return { preamble: lines.slice(0, start).join("\n").trim(), diff: lines.slice(start).join("\n") };
}

/** The change an edit reports, from wherever that tool keeps it: pi's `edit`
 *  carries it in details.diff, Cursor's activity sends the whole report
 *  ("edit <path>\n\n+1 -0\n\n--- a/x …") as response text and, in newer
 *  sessions, repeats the patch in details. Null for every other tool, so their
 *  popups keep the shape they had. */
function editDiffOf(call, result) {
  if (!result) return null;
  if (call?.name === "edit") return typeof result.details?.diff === "string" ? result.details.diff : null;
  if (call?.name !== "cursor" || !cursorEditInfo(call, result)) return null;
  const fromDetails = typeof result.details?.diff === "string" ? result.details.diff : null;
  return fromDetails || splitCursorDiff(resultText(result.content))?.diff || null;
}

/** rich body for one tool call: arguments, live execution updates, response.
 *  Rendered inside the popup — never inline, so it cannot shove the rest of
 *  the transcript off screen. */
function buildToolcallBody(call, exec, result) {
  if (isSubagentRun(call, exec, result)) return buildSubagentBody(call, exec, result);
  const body = el("div", { class: "tc-body" });
  const diff = editDiffOf(call, result);
  // A tool that read a picture but could not inline it is the common case
  // worth leading with: show the image itself, above the JSON. The note says
  // which shape it was, so "no image block" never reads as "not a picture".
  const missing = imageBlockAbsence(call, result);
  if (missing) {
    body.append(
      imageResultSection(
        missing.reason === "omitted" ? "image (not inlined by the tool)" : "image (served from its path)",
        [`/api/image?path=${encodeURIComponent(missing.path)}`]
      )
    );
  }

  // edit calls lead with the colored diff — seeing what changed is the point
  // of the popup; the raw request/response follow below. A Cursor edit takes
  // this same branch, so both tools' popups open on the patch.
  if (diff) {
    body.append(
      el("div", { class: "tc-section tc-diff-section" }, el("div", { class: "tc-label", text: "diff" }), diffBlock(diff))
    );
  }

  // request
  const reqPre = el("div", { class: "tc-section" }, el("div", { class: "tc-label", text: "request · arguments" }));
  try {
    reqPre.append(jsonBlock(call.arguments ?? call.argsRaw ?? {}));
  } catch {
    reqPre.append(jsonBlock(capText(call.argsRaw)));
  }
  body.append(reqPre);

  // execution updates (live partial results)
  if (exec.updates && exec.updates.length) {
    const sec = el("div", { class: "tc-section" }, el("div", { class: "tc-label", text: `execution updates (${exec.updates.length})` }));
    const last = exec.updates[exec.updates.length - 1];
    const txt = resultText(last?.content) || JSON.stringify(last);
    sec.append(el("div", { class: "tc-text", text: capText(txt) }));
    body.append(sec);
  }

  // response
  if (result) {
    const sec = el("div", { class: `tc-section tc-result ${result.isError ? "is-error" : ""}` }, el("div", { class: "tc-label", text: `response ${result.isError ? "· ERROR" : ""}` }));
    for (const b of result.content || []) {
      if (b.type === "text") {
        // a Cursor edit's text block is "edit <path>", the counts and the
        // patch; the patch is the diff section above, so only the preamble is
        // left to print — the same role pi's "edited" text plays below its diff
        const rest = call.name === "cursor" && diff ? splitCursorDiff(b.text || "") : null;
        if (rest) {
          if (rest.preamble) sec.append(el("div", { class: "tc-text", text: capText(rest.preamble) }));
          continue;
        }
        const txt = capText(b.text || "");
        sec.append(looksLikeDiff(txt) ? diffBlock(txt) : el("div", { class: "tc-text", text: txt }));
      } else if (b.type === "image") {
        appendImageBlock(sec, b);
      }
    }
    if (result.details != null && !diff) {
      // A popup that led with the diff has nothing left to say here: pi's edit
      // details carry the patch, and Cursor's carry a second copy of it plus
      // the counts the row already shows. The raw JSON keeps both.
      sec.append(el("div", { class: "tc-label", text: "details" }), jsonBlock(result.details));
    }
    body.append(sec);
  }
  return body;
}

/** one tool call row: a single line in the transcript. Clicking it opens the
 *  full request/response in the popup — expanding in place pushed everything
 *  after the card (notably the assistant's summary) below the fold. */
function renderToolcall(_item, block) {
  const { call, result, exec, statusText } = toolcallState(block);

  // A subagent call is a fan-out, not a single request/response: its children
  // get their own rows so progress is readable without opening anything.
  if (isSubagentRun(call, exec, result)) return renderSubagentCard(call, block);

  const card = el("div", {
    class: `toolcall ${exec.status === "running" ? "running" : ""} ${statusText === "error" ? "error" : ""}`,
    "data-call-id": call.id,
  });

  const open = () => openToolcall(call, block);
  const headOpts = {
    class: "tc-head",
    role: "button",
    tabindex: "0",
    title: "Open request / response",
    "aria-haspopup": "dialog",
    onclick: open,
    onkeydown: onActivate(open),
  };

  // edit calls get the compact pi-style header: pencil, file name, +/- counts.
  // A Cursor edit is reported as `cursor` activity rather than as an `edit`
  // result, but its response carries the same "+N -M" numbers plus a unified
  // diff, so it renders through this same branch. Clicking still opens the
  // full request/response popup shared by all tools.
  const cursorEdit = call.name === "edit" ? null : cursorEditInfo(call, result);
  if (call.name === "edit" || cursorEdit) {
    const filePath = cursorEdit
      ? cursorEdit.path
      : String(call.arguments?.path || call.arguments?.file_path || "");
    const base = filePath.split(/[\\/]/).pop() || filePath;
    const stats = cursorEdit
      ? cursorEdit.added == null
        ? null
        : { added: cursorEdit.added, deleted: cursorEdit.deleted }
      : result?.details?.diff != null
        ? editDiffStats(result.details.diff)
        : null;
    card.append(
      el(
        "div",
        headOpts,
        toolIcon("edit"),
        el("span", { class: "tc-name", text: "edit" }),
        el("span", { class: "tc-summary", text: base, title: filePath }),
        stats ? el("span", { class: "tc-stat add", text: `+${stats.added}` }) : null,
        stats ? el("span", { class: "tc-stat del", text: `−${stats.deleted}` }) : null,
        statusText !== "done" ? el("span", { class: `tc-status ${statusText}`, text: statusText }) : null
      )
    );
    return card;
  }

  const summary = argsSummary(call) || JSON.stringify(call.arguments || {}).slice(0, 80);
  // A running call shows how long it has been running, in place of the duration
  // that only a finished call has. Past STALL_AFTER_MS it is flagged, because
  // "running" alone cannot tell a fast command from a hung one.
  const elapsed = runningFor(exec);
  const stalled = elapsed != null && elapsed >= STALL_AFTER_MS;
  const head = el(
    "div",
    headOpts,
    toolIcon(call.name),
    el("span", { class: "tc-name", text: call.name }),
    el("span", { class: "tc-summary", text: summary }),
    exec.durationMs != null
      ? el("span", { class: "tc-duration", text: fmtDuration(exec.durationMs) })
      : elapsed != null
        ? el("span", { class: `tc-duration${stalled ? " stalled" : ""}`, text: fmtElapsed(elapsed), title: stalled ? "Still running — this may be a stuck command; Stop aborts it" : "Elapsed so far" })
        : null,
    el("span", { class: `tc-status ${statusText}`, text: statusText })
  );
  card.append(head);
  return card;
}

function renderAssistantMeta(meta) {
  if (!meta) return null;
  const u = meta.usage || {};
  const c = u.cost || {};
  const parts = [];
  if (meta.model) parts.push(`${meta.provider || ""}/${meta.model}`);
  if (u.totalTokens) parts.push(`${fmtTokens(u.input)}→ in · ${fmtTokens(u.output)} out${u.cacheRead ? ` · ${fmtTokens(u.cacheRead)} cache` : ""}`);
  if (c.total) parts.push(fmtCost(c.total));
  if (meta.stopReason) parts.push(`stop: ${meta.stopReason}`);
  if (meta.ts) parts.push(fmtTime(meta.ts));
  const line = el(
    "div",
    { class: "assistant-meta", title: "Click for full message JSON" },
    meta.errorMessage ? el("span", { class: "stop-error", text: `error: ${meta.errorMessage}` }) : null,
    ...parts.map((p) => el("span", { text: p }))
  );
  line.addEventListener("click", () => openJson("assistant message", meta._raw || meta));
  return line;
}

/** An inline prompt image in a user turn: a thumbnail that opens the popup,
 *  then the full-window viewer.
 *
 *  A prompt sent in this tab arrives with its base64 inline, but a prompt read
 *  back from a session file arrives as an `imageId` placeholder — the server
 *  keeps the bytes out of the transcript (see sdk/images.js), so reading `data`
 *  directly here rendered `data:image/png;base64,` and left a broken image that
 *  could not be enlarged. Both shapes go through the same loader now. */
function promptImage(img) {
  const src = imageSrcOf(img);
  if (src) return promptImageEl(src);
  if (!img.imageId) return el("div", { class: "tc-text dim", text: "image data unavailable" });
  const holder = el("div", { class: "tc-text dim", text: "loading image…" });
  loadImageBlock(img)
    .then((dataUrl) => holder.replaceWith(promptImageEl(dataUrl)))
    .catch((err) => {
      holder.textContent = err.message || "image could not be loaded";
    });
  return holder;
}

function promptImageEl(src) {
  return el("img", { src, alt: "prompt image", title: "Click to enlarge", onclick: () => openImagePopup(src, "prompt image") });
}

/** A document the prompt carried, shown as a chip with its name and page count.
 *  The text itself stays out of the way — it is what the model read, not what
 *  the reader typed — and opens in a popup on click, laid out like a tool
 *  result's text body. */
function attachedDocChip(doc) {
  // the badge already names the format, so the meta line carries only what is
  // not visible: how big the document is and whether it was cut short
  const meta = [];
  if (doc.pages) meta.push(`${doc.pages} page${doc.pages === 1 ? "" : "s"}`);
  meta.push(`${fmtTokens(doc.body.length)} chars`);
  if (doc.truncated) meta.push("truncated");
  const chip = el(
    "div",
    {
      class: "prompt-file",
      role: "button",
      tabindex: "0",
      title: "Open the text this prompt attached",
    },
    el("span", { class: "attachment-ext", text: fileExt(doc.name) }),
    el(
      "span",
      { class: "attachment-file-text" },
      el("span", { class: "attachment-name", text: doc.name }),
      el("span", { class: "attachment-meta", text: meta.join(" · ") })
    ),
    el("span", { class: "tc-open-icon", text: "↗" })
  );
  const open = () =>
    openPopup(`attachment: ${doc.name}`, {
      paint: () => el("pre", { class: "tc-text doc-body", text: doc.body }),
      payload: () => doc,
    });
  chip.addEventListener("click", open);
  chip.addEventListener("keydown", onActivate(open));
  return chip;
}

/** the visible part of a skill invocation: a chip naming the skill, the prompt
 *  the user typed after it, and the expanded SKILL.md folded away. The chip is
 *  the highlight — a skill call is an event in the run, and the definition it
 *  pulled in is not conversation. */
function renderSkillInvocation(skill) {
  const name = skill.name.replace(/^skill:/, "");
  const body = el(
    "div",
    { class: "skill-invoke" },
    el("span", { class: "skill-tag", text: "skill" }),
    el("span", { class: "skill-name", text: name, title: skill.location || "" })
  );
  if (skill.userMessage) {
    const prompt = el("div", { class: "skill-prompt" });
    prompt.style.whiteSpace = "pre-wrap";
    prompt.textContent = skill.userMessage;
    body.append(prompt);
  }
  const def = el("details", { class: "skill-def" });
  def.append(
    el("summary", { text: `definition · ${skill.content.split("\n").length} lines` }),
    el("div", { class: "skill-def-body", text: skill.content })
  );
  body.append(def);
  return body;
}

/** The answer text of one assistant turn: its text blocks, joined. This is what
 *  the turn actions copy and what a saved follow-up keeps — thinking and tool
 *  cards are not the answer. */
function answerTextOf(item) {
  return (item.blocks || [])
    .filter((b) => b.type === "text" && (b.text || "").trim())
    .map((b) => b.text.trim())
    .join("\n\n");
}

/** True when this turn is the summary of its run: the last assistant turn of
 *  the current run, settled and carrying answer text. The prompt outline's
 *  summary jump and the search's summary scope name the same turn, so a
 *  mid-loop answer is never offered as a summary to keep. */
function isRunSummaryItem(item) {
  if (item.kind !== "assistant" || item.streaming || !answerTextOf(item)) return false;
  if (!isRunSettled(item)) return false;
  const at = state.items.indexOf(item);
  if (at < 0) return false;
  for (let i = at + 1; i < state.items.length; i++) {
    const it = state.items[i];
    if (it.kind === "user") return true;
    if (it.kind === "assistant") return false;
  }
  return true;
}

/** The user prompt that opened this run, for a follow-up's title. */
function promptOfRun(item) {
  const at = state.items.indexOf(item);
  for (let i = at - 1; i >= 0; i--) {
    if (state.items[i].kind === "user") return state.items[i];
  }
  return null;
}

/** The actions a reader wants on an assistant turn: copy its answer as rich
 *  text always, and keep it as a follow-up when the turn is the run's summary —
 *  a mid-loop answer is not what "the summary" names. */
function renderTurnActions(item, { followup = false } = {}) {
  const row = el("div", { class: "turn-actions" });
  // A turn that already kept its answer offers the same control in its pressed
  // state, so the second press can take it back. It stays on screen even if the
  // turn later stops being the run's summary, or the saved copy could no longer
  // be un-kept from where it was made.
  const saved = savedFollowupOf(item);
  if (followup || saved) {
    row.append(
      el(
        "button",
        {
          class: `turn-action followup-toggle${saved ? " kept" : ""}`,
          "aria-pressed": String(!!saved),
          title: saved
            ? "Saved to Follow-ups — press again to remove it"
            : "Save this summary to Follow-ups — readable later without loading the session",
          onclick: () => toggleFollowup(item),
        },
        el("span", { class: "turn-action-icon", html: FOLLOWUP_ICON }),
        el("span", { text: "Follow-up" })
      )
    );
  }
  row.append(
    el(
      "button",
      { class: "turn-action", title: "Copy the answer as rich text (Markdown on the clipboard too)", onclick: () => copyTurn(item) },
      el("span", { class: "turn-action-icon", html: COPY_ICON }),
      el("span", { text: "Copy" })
    ),
    el(
      "button",
      {
        class: "turn-action",
        title: "Copy the answer as Slack mrkdwn — paste straight into a message",
        onclick: () => copyTurnAsSlack(item),
      },
      el("span", { class: "turn-action-icon", html: SLACK_ICON }),
      el("span", { text: "Slack" })
    )
  );
  return row;
}

/** Copy one turn's answer as rich text, plus its Markdown source. */
async function copyTurn(item) {
  const text = answerTextOf(item);
  if (!text) return;
  toast((await copyRichText(text)) ? "copied as rich text" : "copy failed", "info");
}

/** Copy one turn's answer as Slack mrkdwn. */
async function copyTurnAsSlack(item) {
  const text = answerTextOf(item);
  if (!text) return;
  toast((await copySlackText(text)) ? "copied as Slack text" : "copy failed", "info");
}

// ---------------------------------------------------------------------------
// thinking blocks
//
// A thinking block used to be a <details> whose open state lived only in the
// DOM. Any re-render rebuilt the element and folded it again — measured: the
// reader expands two blocks, one unrelated item goes dirty, and one of the two
// closes; a full refresh (switching away and back) closes both. Since thinking
// is the part people re-open to check *why* an answer went the way it did, the
// state has to survive the render that rebuilds it.
//
// Identity is the session file plus the message timestamp plus the block index:
// the block has no id of its own, but a persisted turn keeps its timestamp
// across refreshes, and the index disambiguates two blocks in one turn. A live
// turn has no stable timestamp yet, so it is keyed by nothing and simply starts
// closed — it is about to be replaced at message_end anyway.
// ---------------------------------------------------------------------------
function thinkingBlockKey(item, bi) {
  const file = state.sessionFile;
  const ts = item.ts || item.entry?.message?.timestamp || item.meta?.ts;
  if (!file || !ts) return null;
  return `${file}#${ts}#${bi}`;
}

function openThinkingKeys() {
  try {
    const raw = JSON.parse(localStorage.getItem(THINKING_OPEN_KEY) || "{}");
    /** @type {Record<string, boolean>} */
    const out = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) if (k && typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function persistOpenThinking() {
  // Bounded: this is a convenience, not a record. A conversation is read
  // forwards, so the oldest keys are the ones worth dropping.
  const entries = Object.entries(state.thinkingChoice);
  const trimmed = entries.slice(Math.max(0, entries.length - THINKING_OPEN_MAX));
  state.thinkingChoice = Object.fromEntries(trimmed);
  try {
    localStorage.setItem(THINKING_OPEN_KEY, JSON.stringify(state.thinkingChoice));
  } catch {}
}

/** Record the reader's explicit choice for one block, then persist. */
function setThinkingOpen(key, open) {
  if (!key) return;
  if (state.thinkingChoice[key] === open) return;
  state.thinkingChoice[key] = open;
  persistOpenThinking();
}

/** Harvest any thinking block whose state differs from the current default.
 *
 *  `toggle`/click handling is asynchronous, so a block the reader just expanded
 *  may not have reported itself when the next render starts — and that render is
 *  exactly what would discard the state. Reading the DOM first closes the window.
 *
 *  Only *deviations* are recorded: with expand-all off, an open block is the
 *  reader's choice; with it on, a closed one is. Anything matching the default
 *  is left unrecorded, which is what lets the global toggle fold everything back
 *  and keeps the stored map from filling up with 3,451 copies of the default. */
function captureThinkingState() {
  for (const d of transcriptEl.querySelectorAll("details.item-thinking[data-thinking-key]")) {
    const key = d.dataset.thinkingKey;
    if (!key) continue;
    if (d.open === state.thinkingExpandAll) continue;
    setThinkingOpen(key, d.open);
  }
}

/** Is this block expanded? An explicit per-block choice wins either way; with no
 *  choice recorded, the global toggle decides. */
function thinkingIsOpen(key) {
  if (key && typeof state.thinkingChoice[key] === "boolean") return state.thinkingChoice[key];
  return state.thinkingExpandAll;
}

/** Repaint every thinking block already on screen, without touching the rest of
 *  the transcript. Used by the header toggle: the alternative is marking every
 *  assistant item dirty, which rebuilds 2,600 turns to flip an attribute.
 *
 *  Flipping `open` on 2,600 blocks above the viewport moves the bottom away from
 *  the reader without a single event arriving, so the follow has to be re-asserted
 *  here or the toggle itself looks like the reader scrolling: measured, expanding
 *  all mid-stream left the newest line 901 px below the fold with the jump button
 *  lit, and every delta after that appended further down. `scrollBottom()` reads
 *  the heights the flip just produced, so the view lands on the bottom rather
 *  than 901 px short of it. */
function applyThinkingExpansion() {
  const following = streamPinned;
  for (const d of transcriptEl.querySelectorAll("details.item-thinking")) {
    const want = thinkingIsOpen(d.dataset.thinkingKey || null);
    if (d.open !== want) d.open = want;
  }
  syncThinkingToggle();
  if (following) scrollBottom();
}

/** The header button's pressed state, and whether it is worth showing at all:
 *  a session without thinking gets no control for it. */
function syncThinkingToggle() {
  const btn = $("#btn-thinking-all");
  if (!btn) return;
  const any = !!transcriptEl.querySelector("details.item-thinking, .item-thinking");
  btn.classList.toggle("hidden", !any);
  btn.classList.toggle("on", state.thinkingExpandAll);
  btn.setAttribute("aria-pressed", String(state.thinkingExpandAll));
  btn.title = state.thinkingExpandAll ? "Fold thinking blocks" : "Expand thinking blocks";
  btn.setAttribute(
    "aria-label",
    state.thinkingExpandAll ? "Fold thinking blocks" : "Expand thinking blocks"
  );
}

function toggleAllThinking() {
  state.thinkingExpandAll = !state.thinkingExpandAll;
  try {
    localStorage.setItem(THINKING_ALL_KEY, state.thinkingExpandAll ? "1" : "0");
  } catch {}
  applyThinkingExpansion();
}

function renderItem(item) {
  switch (item.kind) {
    case "user": {
      const box = el("div", { class: "item item-user" });
      box.append(el("div", { class: "who", text: `you · ${fmtTime(item.ts)}` }));
      // a skill invocation arrives as one user message: the whole SKILL.md in a
      // <skill> block, then the prompt. Show the invocation as a chip and the
      // prompt as the message; the body stays behind a disclosure, because a
      // definition pi expanded itself is context, not something the reader wrote.
      const skill = parseSkillBlock(item.text);
      if (skill) {
        box.append(renderSkillInvocation(skill));
        for (const doc of item.files || []) box.append(attachedDocChip(doc));
        for (const img of item.images || []) box.append(promptImage(img));
        return box;
      }
      const body = el("div");
      body.style.whiteSpace = "pre-wrap";
      body.textContent = item.text;
      box.append(body);
      for (const doc of item.files || []) box.append(attachedDocChip(doc));
      for (const img of item.images || []) box.append(promptImage(img));
      return box;
    }
    case "assistant": {
      const box = el("div", { class: "item item-assistant" });
      box.append(el("div", { class: "who", text: `pi · ${fmtTime(item.ts || (item.meta && item.meta.ts))}` }));
      const blocks = el("div", { class: "blocks" });
      // A streaming turn keeps a handle to each block's text node so a delta is
      // one appendData (see applyStreamDelta) instead of re-parsing the whole
      // turn's Markdown. Rebuilt here because this render replaced the nodes.
      if (item.streaming) item._stream = new Map();
      for (let bi = 0; bi < item.blocks.length; bi++) {
        const b = item.blocks[bi];
        if (b.type === "text") {
          const d = el("div", { class: "assistant-text" });
          if (item.streaming) {
            // Mid-flight text is not valid Markdown yet — an unterminated code
            // fence, half a table row, a lone `` ` `` — so parsing it per delta
            // re-formats the page under the reader AND costs O(n²) across the
            // answer (measured: 2.8 ms/frame at 44k chars, 3.5 s for a 1.6k-delta
            // answer). Paint the source literally while it streams; message_end
            // renders the real Markdown once.
            d.style.whiteSpace = "pre-wrap";
            appendPlainText(d, b.text || "");
            item._stream.set(bi, { type: "text", node: d, text: textNodeIn(d) });
          } else {
            // renderMarkdown escapes the source text up front, so the markup it
            // emits is safe to parse; htmlFragment keeps it off innerHTML
            d.replaceChildren(...htmlFragment(renderMarkdown(b.text || "")));
          }
          blocks.append(d);
        } else if (b.type === "thinking") {
          if (b.redacted && !b.thinking) {
            blocks.append(el("div", { class: "item-thinking", text: "[redacted thinking]" }));
          } else {
            const key = thinkingBlockKey(item, bi);
            const open = thinkingIsOpen(key);
            const body = el("div", { class: "item-thinking-body", text: b.thinking || "" });
            const wrap = el("details", { class: "item-thinking", open: open ? "" : null, "data-thinking-key": key || null });
            // A click on the summary is the *only* way a reader changes this, and
            // it is also the only change that should be remembered. Listening for
            // `toggle` instead would be ambiguous: the browser fires it for a
            // programmatic `open =` too (the header's expand-all), and it does so
            // as a queued task — after the render that would have needed it.
            // The click arrives first, so the state is already recorded by then.
            const summary = el("summary", { text: "thinking" });
            summary.addEventListener("click", () => {
              // read `open` on the next task, after the default action ran
              setTimeout(() => setThinkingOpen(key, wrap.open), 0);
            });
            wrap.append(summary, body);
            wrap.style.whiteSpace = "pre-wrap";
            if (item.streaming) item._stream.set(bi, { type: "thinking", node: body, text: textNodeIn(body) });
            blocks.append(wrap);
          }
        } else if (b.type === "toolcall") {
          blocks.append(renderToolcall(item, b));
        } else if (b.type === "image") {
          appendImageBlock(blocks, b);
        }
      }
      if (item.streaming && !item.blocks.length) blocks.append(el("div", { class: "dim", text: "…" }));
      box.append(blocks);
      // A streaming turn has no metadata footer and no turn actions: its answer
      // is not final, so the follow-up control would be premature.
      if (!item.streaming && item.meta) {
        item.meta._raw = item._rawMessage || item.meta;
        const m = renderAssistantMeta(item.meta);
        if (m) box.append(m);
      }
      const summary = isRunSummaryItem(item);
      if (answerTextOf(item)) box.append(renderTurnActions(item, { followup: summary }));
      return box;
    }
    case "toolResultOrphan": {
      const m = item.message;
      // orphaned results can carry a huge payload (e.g. every replayed read);
      // one summary row — the popup holds the payload
      const key = `orphan-${m.toolCallId || m.timestamp || ""}`;
      const statusText = m.isError ? "error" : "done";
      const card = el("div", { class: `toolcall ${m.isError ? "error" : ""}`, "data-call-id": key });
      const open = () => openRawTool(`tool result: ${m.toolName}`, () => el("div", { class: "tc-body" }, el("div", { class: "tc-text", text: capText(resultText(m.content)) })), m);
      const head = el(
        "div",
        {
          class: "tc-head",
          role: "button",
          tabindex: "0",
          title: "Open tool result",
          "aria-haspopup": "dialog",
          onclick: open,
          onkeydown: onActivate(open),
        },
        toolIcon(m.toolName),
        el("span", { class: "tc-name", text: m.toolName }),
        el("span", { class: "tc-summary", text: "(orphaned tool result)" }),
        el("span", { class: `tc-status ${statusText}`, text: statusText })
      );
      card.append(head);
      return el("div", { class: "item" }, card);
    }
    case "bash": {
      const m = item.message;
      return el(
        "div",
        { class: "item item-bash" },
        el("div", { class: "who", text: `bash · ${fmtTime(item.ts)}` }),
        el("div", { class: "bash-cmd", text: `$ ${m.command}` }),
        m.output ? el("pre", { text: m.output }) : null,
        m.exitCode != null && m.exitCode !== 0 ? el("div", { class: "dim", text: `exit ${m.exitCode}${m.cancelled ? " (cancelled)" : ""}` }) : null
      );
    }
    case "system": {
      const short = (item.text || "").slice(0, 300);
      const box = el("details", { class: "item item-system" });
      box.append(el("summary", { text: `system · ${short.slice(0, 80)}…` }), el("div", { text: item.text }));
      return box;
    }
    case "summary": {
      // A titled block, not a pill: an error or summary body runs to many lines
      // with unbreakable paths, which a 999px radius turned into a giant oval
      // that spilled past the transcript's padding.
      const chip = el(
        "div",
        { class: "notice-chip notice-chip-block" },
        el("div", { class: "n-title", text: item.title }),
        el("div", { class: "n-body", text: (item.text || "").slice(0, 2000) })
      );
      chip.addEventListener("click", () => openJson(item.title, { title: item.title, text: item.text, data: item.data }));
      return el("div", { class: "item item-notice" }, chip);
    }
    case "subagentNotice":
      return renderSubagentNotice(item);
    case "notice": {
      // A trace-level notice records what the session file holds (a custom
      // entry, a context edit, an unhandled message role). Those are not events
      // the reader acted on, but they were drawn exactly like one — a centred
      // pill with its own surface. Measured on one 28-item session, 6 of its 10
      // notices were trace-level, so a third of the transcript was chrome around
      // bookkeeping. They keep their position in the log and lose the chip.
      const cls = item.trace ? "notice-trace" : "notice-chip";
      const chip = el("div", { class: cls, text: item.text });
      if (item.data) chip.addEventListener("click", () => openJson("entry", item.data));
      return el("div", { class: `item item-notice${item.trace ? " quiet" : ""}` }, chip);
    }
    default:
      return el("div", { class: "item dim", text: `[${item.kind}]` });
  }
}

// Transcript DOM reconciliation: each item keeps a cached node; re-render only
// dirty items, append/remove as needed.
const transcriptEl = $("#transcript");
// one delegated listener for all "copy" buttons inside rendered code blocks
transcriptEl.addEventListener("click", (e) => {
  const btn = e.target.closest(".code-copy");
  if (!btn) return;
  navigator.clipboard.writeText(btn.dataset.code).then(() => {
    btn.textContent = "copied";
    btn.classList.add("done");
    setTimeout(() => { btn.textContent = "copy"; btn.classList.remove("done"); }, 1500);
  }).catch(() => toast("copy failed", "error"));
});

// A file:// link cannot be followed from an http page: Chrome answers the
// click with "Not allowed to load local resource" and stays put. Rather than
// drop the link, keep it and make the click hand over the one thing the reader
// can actually use — the path, ready to paste into an editor or `open`.
// Document-level so it also covers a follow-up body and the summary document,
// which are not inside #transcript.
document.addEventListener("click", (e) => {
  const link = /** @type {Element | null} */ (e.target)?.closest?.("a.local-link");
  if (!link) return;
  e.preventDefault();
  navigator.clipboard.writeText(link.getAttribute("href")).then(
    () => toast("local path copied — open it from your terminal", "info"),
    () => toast("copy failed", "error")
  );
});

/** True while a session switch is still replaying. The empty state must not
 *  appear during that window: a session that is loading has no turns yet either,
 *  and flashing "New session" over one being read is worse than a blank field. */
let sessionLoading = false;

/** Does the open session hold anything the reader wrote, or pi answered?
 *  Notices count as metadata, not content: a fresh session opens with two of
 *  them ("model → …", "thinking level → …") and is still empty. */
function sessionHasTurns() {
  return state.items.some((i) => i.kind === "user" || i.kind === "assistant");
}

/** The first-run panel, for a session that has no turns yet. Before this the
 *  opening screen was two metadata chips over an empty field: it never named
 *  the workspace pi would act on, and never mentioned the shortcuts that make
 *  the composer usable. Hidden as soon as a turn exists (or when a follow-up
 *  is on screen, whose section already replaces the transcript). */
function updateEmptyState() {
  // the library is a full-page view of the follow-ups, so the "new session"
  // panel behind it would be visible the moment it is hidden without this
  const empty = !sessionLoading && !state.openFollowup && !state.library.open && !sessionHasTurns();
  $("#transcript-empty").classList.toggle("hidden", !empty);
  // the notice chips (model → …, thinking level → …) repeat what the toolbar
  // pickers already show; over the first-run panel they are metadata noise.
  // The class only hides them — they stay in the record and reappear with the
  // first turn.
  $("#transcript-wrap").classList.toggle("session-empty", empty);
  if (!empty) return;
  const target = $("#te-workspace");
  if (!target) return;
  const ws = state.workspace || state.cwd || "";
  target.textContent = ws ? wsLabel(ws) : "this workspace";
  target.title = ws;
}

/** Above this many fresh nodes a render is sliced across animation frames.
 *
 *  A cold open builds every node in one task: measured on this machine, ~140 ms
 *  for a 1,802-item session and ~425 ms for a 4,502-item one, with Markdown
 *  (39/102 ms) and Prism (27/78 ms) inside it. During that task the page cannot
 *  paint a frame or accept a keystroke — the tab is simply frozen. Below the
 *  threshold the synchronous path is cheaper than the scheduling overhead, and
 *  it is the path every streaming update takes. */
const BULK_RENDER_MIN = 600;
/** Items built per frame while slicing: ~12-20 ms of work, one frame's budget. */
const BULK_RENDER_CHUNK = 240;
/** The sliced build in flight — { items, from, restoreTop } — or null. */
let bulkRender = null;
/** A render requested while a sliced build ran, replayed when it finishes. */
let bulkPending = null;

/** One item's node, rebuilt only when the item is dirty or was never rendered.
 *  The entrance animation is consumed here so every caller — the synchronous
 *  render and the sliced one — gives it exactly once. */
function itemNode(item) {
  const node = renderItem(item);
  // A turn is given the entrance animation once, on the paint that puts it on
  // the page, and the flag is consumed here so every later rebuild of the same
  // turn draws it already-shown. Keying the animation to the class the element
  // is born with (rather than to `item.kind`) is what makes a row that is
  // rebuilt on every streaming delta appear instantly instead of flickering
  // from `opacity: 0`. See `.item-enter` in style.css.
  if (item.enter) {
    node.classList.add("item-enter");
    item.enter = false;
    // Drop the class when the entrance finishes. Leaving it on would replay the
    // animation every time the node is re-inserted — switching away and back
    // reuses cached nodes and therefore re-appends them, so a whole visited
    // transcript would flash again on the way in. `event.target` is checked
    // because nested animated blocks (a thinking body, a toast) bubble their
    // own `animationend` here.
    node.addEventListener(
      "animationend",
      (e) => {
        if (e.target === node) node.classList.remove("item-enter");
      },
      { once: true }
    );
  }
  item.node = node;
  item.dirty = false;
  return node;
}

/** Build a cold transcript from the bottom up, one frame at a time.
 *
 *  The newest message is what the view opens on, so the tail is built and
 *  painted first; older history is prepended above it in later frames. Slicing
 *  keeps every task to a frame, so scrolling and typing stay live while a long
 *  session loads, and the reader sees the end of the conversation immediately
 *  instead of a placeholder until the whole history is ready. */
function startBulkRender({ follow, nearBottom }) {
  const items = state.items;
  const me = { items, from: items.length, restoreTop: null };
  bulkRender = me;
  const tailFrom = Math.max(0, items.length - BULK_RENDER_CHUNK);
  const nodes = [];
  for (let i = tailFrom; i < items.length; i++) nodes.push(itemNode(items[i]));
  transcriptEl.replaceChildren(...nodes);
  me.from = tailFrom;
  if (follow && nearBottom) scrollBottom();
  requestAnimationFrame(() => bulkRenderStep(me));
}

/** One frame of older history. Returns false once the build is done or was
 *  superseded by a different transcript. */
function bulkRenderStep(me) {
  if (bulkRender !== me) return false;
  if (state.items !== me.items) {
    // The transcript was replaced under us (a switch, a new session). Drop the
    // stale build; the render that replaced it queued one pass for the end.
    abandonBulkRender();
    return false;
  }
  if (me.from === 0) {
    finishBulkRender(me);
    return false;
  }
  const to = me.from;
  const from = Math.max(0, to - BULK_RENDER_CHUNK);
  const frag = document.createDocumentFragment();
  for (let i = from; i < to; i++) frag.append(itemNode(me.items[i]));
  const before = transcriptEl.scrollHeight;
  transcriptEl.prepend(frag);
  me.from = from;
  // Prepending grows the transcript above the reader. Move the offset by the
  // same amount so the line they were reading stays put instead of sliding down
  // by the height of a frame's worth of history.
  const grew = transcriptEl.scrollHeight - before;
  if (grew > 0) {
    transcriptEl.scrollTop += grew;
    pinnedTop = transcriptEl.scrollTop;
  }
  requestAnimationFrame(() => bulkRenderStep(me));
  return true;
}

function abandonBulkRender() {
  bulkRender = null;
  if (bulkPending) {
    const p = bulkPending;
    bulkPending = null;
    renderTranscript(p);
  }
}

function finishBulkRender(me) {
  bulkRender = null;
  // A saved offset can only be restored once the heights above it exist; the
  // switch recorded it here because there was nothing to scroll to yet.
  if (me.restoreTop != null) transcriptEl.scrollTop = me.restoreTop;
  updateJumpButton();
  syncThinkingToggle();
  updateEmptyState();
  hydrateMermaid(transcriptEl, { follow: streamPinned });
  if (bulkPending) {
    const p = bulkPending;
    bulkPending = null;
    renderTranscript(p);
  }
}

/** Finish a sliced build synchronously. Used by the jump targets, which need
 *  the node they are about to scroll to before the build would have reached it. */
function flushBulkRender() {
  while (bulkRender) {
    const me = bulkRender;
    const progressed = bulkRenderStep(me);
    // A step may hand off to a build that was queued behind it (a render that
    // arrived while the old one ran) — keep going for the new one.
    if (bulkRender === me && !progressed) break;
  }
}

function renderTranscript({ follow = true } = {}) {
  // A sliced build owns the transcript until it finishes. A render arriving
  // meanwhile (a live event, a late follow-up) is coalesced into one pass at
  // the end instead of fighting it for the same children — unless it belongs to
  // a different transcript, which needs the DOM now, so the old build is dead.
  if (bulkRender) {
    if (state.items === bulkRender.items) {
      bulkPending = { follow };
      return;
    }
    bulkRender = null;
    bulkPending = null;
  }
  // Before any node is replaced: a block the reader expanded lives only in the
  // DOM until its `toggle` runs, and this render is what would throw it away.
  captureThinkingState();
  const nearBottom = transcriptAtBottom();
  // A reader who scrolled up during a stream must not be dragged back by the
  // next delta (which no longer goes through this function at all, see
  // applyStreamDelta), and must resume following once they return to the
  // bottom. Measured here, before this render changes the height.
  streamPinned = nearBottom;
  let fresh = 0;
  for (const item of state.items) if (!item.node || item.dirty) fresh++;
  if (fresh >= BULK_RENDER_MIN) {
    startBulkRender({ follow, nearBottom });
    return;
  }
  const nodes = [];
  for (const item of state.items) {
    if (!item.node || item.dirty) itemNode(item);
    nodes.push(item.node);
  }
  // Reconcile children against `state.items`.
  //
  // The old loop compared positionally and *inserted* a rebuilt node in front of
  // the stale one, shifting every following sibling. That is fine for an append,
  // but a single dirty item mid-history then displaced the entire tail: measured
  // on a 3,260-item session, rebuilding item #8 produced 3,252 inserts and 6,503
  // removes (44 ms of DOM work) to replace one node. Anything that re-marks an
  // old item dirty — a replay, a tool result attaching to an earlier call, a
  // follow-up list arriving late — paid that cost.
  //
  // The nodes are owned by the items, so the correct fix is positional replace:
  // one replaceChild where the node changed, nothing where it did not. Same
  // render, 0.7 ms and a single mutation record.
  const cur = transcriptEl.children;
  for (let i = 0; i < nodes.length; i++) {
    const want = nodes[i];
    if (cur[i] === want) continue;
    if (cur[i]) transcriptEl.replaceChild(want, cur[i]);
    else transcriptEl.append(want);
  }
  // Removals run tail-first: an item that left the branch takes its node with
  // it, and only the surplus beyond the item list is actually surplus. The
  // empty case is the one exception: a switch out of a long session drops
  // thousands of nodes, and replaceChildren() detaches them in one operation
  // instead of paying a remove() per node.
  if (!nodes.length) transcriptEl.replaceChildren();
  else while (transcriptEl.children.length > nodes.length) transcriptEl.lastElementChild.remove();
  // auto-follow the bottom is for streaming content only — a re-render must not
  // fling a user who has scrolled up back to the bottom
  if (follow && nearBottom) scrollBottom();
  updateJumpButton();
  syncThinkingToggle();
  updateEmptyState();
  hydrateMermaid(transcriptEl, { follow: follow && nearBottom });
}

/** Paint any Mermaid placeholders under `root`, then keep the reader at the
 *  bottom if they were there. Called from every place that turns Markdown into
 *  nodes: the diagram is a placeholder at parse time (renderMarkdown is a pure
 *  string function and Mermaid is async), so this is where it becomes a picture.
 *  One in-flight run per root: a streaming turn re-renders often, and queueing a
 *  second pass over the same placeholder would draw it twice. */
const mermaidBusy = new WeakSet();
function hydrateMermaid(root, { follow = false } = {}) {
  if (!root || mermaidBusy.has(root)) return;
  if (!root.querySelector(".md-mermaid:not([data-done])")) return;
  mermaidBusy.add(root);
  renderMermaidIn(root)
    .catch(() => {})
    .finally(() => {
      mermaidBusy.delete(root);
      // A diagram is tall: if the reader was following the stream, the SVG that
      // just replaced a 20-line source block moved the bottom away from them.
      if (follow && transcriptAtBottom()) scrollBottom();
    });
}

let renderScheduled = false;
/** Keeps elapsed-time labels counting; see the interval below.
 *
 *  Deliberately a named binding that nothing reads: the interval is the thing
 *  that matters, and naming it is what lets a debugger find the timer and what
 *  test/smoke.js pins (it asserts this assignment exists and is fed by
 *  STALL_REPAINT_MS — two regression checks fail if it becomes an anonymous
 *  `setInterval`). Reading it just to satisfy an unused-variable heuristic would
 *  be a no-op statement pretending to be code. */
// eslint-disable-next-line no-unused-vars -- see the comment above
let elapsedTimer = null;
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    renderTranscript();
  });
}

/** Keep a running call's elapsed time counting while it is silent.
 *
 *  The transcript repaints when an event arrives, which a hung command never
 *  produces — so without this the "running 2m14s" on a stuck bash row would
 *  freeze at the moment its last output arrived, which is worse than not showing
 *  it: it would look like a timer that had stopped rather than a command that
 *  had. A no-op whenever nothing is running, so the interval costs a Map scan.
 *  renderStatus is called directly because the deadline lives in the status bar
 *  too, and it is a text assignment when nothing changed.
 *
 *  The transcript is only re-rendered when a tool call is what is running: that
 *  elapsed time is drawn on the call's own row. A run waiting on the provider
 *  with no tool in flight has nothing aging in the transcript, so the status bar
 *  alone is repainted — otherwise a silent provider would cost a full transcript
 *  render every STALL_REPAINT_MS for no visible change. */
elapsedTimer = setInterval(() => {
  const running = slowestRunningCall();
  if (!state.isStreaming && !running) return;
  renderStatus();
  if (running) scheduleRender();
}, STALL_REPAINT_MS);

/** The offset the follow last asked for, so its own echo can be told apart from
 *  the reader scrolling. Single-use: the listener below clears it. */
let pinnedTop = null;
function scrollBottom() {
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  streamPinned = true;
  // the offset this write produced, which is what lets the scroll listener tell
  // our own echo from the reader scrolling — see the listener below
  pinnedTop = transcriptEl.scrollTop;
  settlePinnedScroll();
}
/** within a screen of the bottom, i.e. the view is following the stream */
function transcriptAtBottom() {
  return transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight < 120;
}
function updateJumpButton() {
  $("#btn-jump").classList.toggle("hidden", transcriptAtBottom());
}
/** Re-assert the bottom one frame after a follow write.
 *
 *  `scrollTop = scrollHeight` is only right for the heights that exist at that
 *  instant. Items under `content-visibility: auto` carry an estimated height
 *  until the engine lays them out, so the write is clamped against a transcript
 *  that then grows in the same frame — measured: 4706 px for the write, 5128 px
 *  once laid out, leaving the view 422 px above the bottom with the follow still
 *  armed. Settling it after layout is what makes "show the newest message" true
 *  instead of approximately true, and it is also what catches a thinking block
 *  opening: its body is laid out after the write that pinned past it.
 *
 *  No-op for a reader who took over, and cheap — one scrollHeight read and
 *  usually no write. */
let settleQueued = false;
function settlePinnedScroll() {
  if (settleQueued) return;
  settleQueued = true;
  requestAnimationFrame(() => {
    settleQueued = false;
    if (!streamPinned) return;
    const max = transcriptEl.scrollHeight - transcriptEl.clientHeight;
    if (max - transcriptEl.scrollTop < 1) return;
    transcriptEl.scrollTop = max;
    pinnedTop = transcriptEl.scrollTop;
  });
}
transcriptEl.addEventListener("scroll", () => {
  // A scroll during a stream is the reader taking over: honour it until they
  // come back to the bottom, which is the same rule renderTranscript applies.
  //
  // Except our own writes come back as `scroll` events too, and so does the
  // engine re-laying out items `content-visibility: auto` had collapsed to an
  // estimate: the offset is still exactly where scrollBottom() put it while the
  // transcript grew underneath. Reading that as the reader leaving used to stop
  // the follow for the whole rest of the run — measured on a 12-turn transcript,
  // the follow died 158 events in, on the `message_end` render that swapped
  // heights for real ones, and every delta after it appended below the fold
  // while the reader sat 422 px above the newest line.
  const ours = pinnedTop !== null && Math.abs(transcriptEl.scrollTop - pinnedTop) <= 1;
  pinnedTop = null;
  streamPinned = ours || transcriptAtBottom();
  updateJumpButton();
});
$("#btn-jump").addEventListener("click", scrollBottom);

// ---------------------------------------------------------------------------
// header / sidebar
// ---------------------------------------------------------------------------
/** Sidebar metadata for the open session. `sessionName` is only ever set when a
 *  session has been explicitly renamed (pi reports it exclusively through
 *  set_session_name / --name), so an ordinary session has no name and has to
 *  fall back to its first prompt — the same title the sidebar row shows. */
function currentSessionMeta() {
  if (!state.sessionFile) return null;
  return state.sessions.find((s) => s.file === state.sessionFile) || null;
}

function renderHeader() {
  const meta = currentSessionMeta();
  // A session nobody has written to yet has no title, no first prompt to borrow
  // one from, and its file name is an ISO stamp plus a uuid — printing that in
  // the header read like an error message. "New session" is what it is.
  // A title-less session *with* messages keeps the file stem, so those stay
  // distinguishable from each other.
  const knownEmpty = meta ? !meta.messages : state.sessions.length > 0;
  const fallback = !state.sessionFile
    ? "—"
    : knownEmpty
      ? "New session"
      : state.sessionFile.split("/").pop().replace(/\.jsonl$/, "");
  // a follow-up on screen is what the tab is reading, even though the session
  // stays attached underneath: the header has to name the thing being read
  $("#session-name").textContent = state.openFollowup
    ? state.openFollowup.title || "(untitled follow-up)"
    : state.library.open
      ? `Follow-ups · ${state.followups.length}`
      : state.sessionName || meta?.title || fallback;
  const cu = state.stats?.contextUsage;
  // `tokens`/`percent` are null right after compaction until a fresh response;
  // contextWindow comes from the active model, so fall back to it for the max.
  const cuTokens = cu?.tokens != null ? Number(cu.tokens) : NaN;
  const cuMax = cu?.contextWindow != null ? Number(cu.contextWindow) : Number(state.model?.contextWindow);
  const pct = cu?.percent != null ? Number(cu.percent) : NaN;
  const ctxEl = $("#context-usage");
  ctxEl.textContent = isNaN(cuTokens)
    ? isNaN(pct) ? "ctx —" : `ctx — / ${fmtK(cuMax)} · ${pct.toFixed(2)}%`
    : `ctx ${fmtK(cuTokens)} / ${fmtK(cuMax)}${isNaN(pct) ? "" : ` · ${pct.toFixed(2)}%`}`;
  const st = state.stats;
  ctxEl.title = st
    ? `Context window usage\nused: ${isNaN(cuTokens) ? "—" : fmtNum(cuTokens)} tokens\nmax: ${fmtNum(cuMax)} tokens\npercent: ${isNaN(pct) ? "—" : `${pct.toFixed(2)}%`}`
    : "Context window usage";
  // only rebuild the popover when it is on screen; a hidden one is refreshed
  // on open, so header re-renders stay cheap
  if (!$("#session-info-pop").classList.contains("hidden")) renderSessionInfo();

  renderModelPicker();
  renderThinkingPicker();
}

/** Header label of a picker button: the current value, or a placeholder when
 *  nothing is selected yet. */
function pickerLabel(text) {
  return `<span class="picker-label">${esc(text)}</span>`;
}

function renderModelPicker() {
  const btn = $("#model-picker-btn");
  const menu = $("#model-menu");
  if (!state.models.length) {
    btn.classList.add("hidden");
    setPickerOpen(menu, false);
    return;
  }
  btn.classList.remove("hidden");
  const current = state.model
    ? state.models.find((m) => m.provider === state.model.provider && m.id === state.model.id)
    : null;
  // The active model is not necessarily in the picker's list: the list arrives
  // already filtered by enabledModels (15 providers -> 2 models on this machine),
  // while a session can be running a model that filter left out. Looking it up
  // only in `state.models` therefore fell through to the placeholder, and the
  // header read "select model" over a session that was plainly answering with
  // deepseek-local — the one label in the toolbar that misreported what pi was
  // doing. The model object itself always names it, so use it as the fallback.
  const label = current
    ? current.name || current.id
    : state.model
      ? `${state.model.name || state.model.id}`
      : "select model";
  btn.replaceChildren(...htmlFragment(pickerLabel(label)));
  btn.title = current || !state.model
    ? "Model"
    : `Model — ${state.model.provider}/${state.model.id} (not in the enabled list)`;

  // Rebuild only when the option set or the selection changed: renderHeader
  // runs on nearly every event, and rebuilding the open menu would drop focus.
  const sig = `${state.models.map((m) => `${m.provider}/${m.id}`).join("|")}#${current ? `${current.provider}/${current.id}` : ""}`;
  if (menu.dataset.sig === sig) return;
  menu.dataset.sig = sig;
  menu.innerHTML = "";

  const byProvider = new Map();
  for (const m of state.models) {
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
    byProvider.get(m.provider).push(m);
  }
  for (const [provider, models] of [...byProvider.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    menu.append(el("div", { class: "picker-group", text: provider }));
    for (const m of models) {
      const isCurrent = current && current.provider === m.provider && current.id === m.id;
      menu.append(
        el(
          "button",
          {
            class: `picker-item${isCurrent ? " selected" : ""}`,
            role: "option",
            "aria-selected": String(!!isCurrent),
            title: `${m.provider}/${m.id}`,
            onclick: () => pickModel(m.provider, m.id),
          },
          el("span", { class: "picker-check", text: isCurrent ? "✓" : "" }),
          el("span", { class: "picker-text", text: m.name || m.id })
        )
      );
    }
  }
}

function renderThinkingPicker() {
  const btn = $("#thinking-picker-btn");
  const menu = $("#thinking-menu");
  if (!state.thinkingLevels.length) {
    btn.classList.add("hidden");
    setPickerOpen(menu, false);
    return;
  }
  btn.classList.remove("hidden");
  btn.replaceChildren(...htmlFragment(pickerLabel(`think: ${state.thinkingLevel || "—"}`)));

  const sig = `${state.thinkingLevels.join("|")}#${state.thinkingLevel || ""}`;
  if (menu.dataset.sig === sig) return;
  menu.dataset.sig = sig;
  menu.innerHTML = "";
  for (const lv of state.thinkingLevels) {
    const isCurrent = lv === state.thinkingLevel;
    menu.append(
      el(
        "button",
        {
          class: `picker-item${isCurrent ? " selected" : ""}`,
          role: "option",
          "aria-selected": String(isCurrent),
          onclick: () => pickThinkingLevel(lv),
        },
        el("span", { class: "picker-check", text: isCurrent ? "✓" : "" }),
        el("span", { class: "picker-text", text: lv })
      )
    );
  }
}

/** Open/close a header picker menu. When opening, the menu is anchored to the
 *  BOTTOM of its button and its height is clamped to the space left below it:
 *  opening downward is what the user expects, and a menu that never exceeds
 *  the viewport cannot push its first rows off screen. */
function setPickerOpen(menu, open) {
  // Unhide first: the horizontal fit below reads the menu's real width, which
  // is 0 while it is display:none.
  menu.classList.toggle("hidden", !open);
  if (open) positionPickerMenu(menu);
  const btn = menu.previousElementSibling;
  if (btn) btn.setAttribute("aria-expanded", String(open));
}

/** Clamp an open menu under its button: height limited to the room below (so
 *  it scrolls instead of running past the viewport edge) and horizontal
 *  placement kept inside the window for narrow layouts. */
function positionPickerMenu(menu) {
  const btn = menu.previousElementSibling;
  if (!btn) return;
  menu.style.maxHeight = "";
  menu.style.left = "";
  menu.style.right = "";
  const b = btn.getBoundingClientRect();
  const gap = 6;
  const margin = 8;
  const below = window.innerHeight - b.bottom - gap - margin;
  // Keep it below at all times: on a very short window the list simply gets
  // shorter and scrolls rather than flipping above the button and clipping.
  menu.style.maxHeight = `${Math.max(120, Math.min(420, below))}px`;
  // Right-aligned by default (matches the right-hand header cluster); switch
  // to left alignment only when that would push the menu off the left edge.
  const width = Math.max(menu.offsetWidth, 180);
  if (b.right - width < margin) {
    menu.style.right = "auto";
    menu.style.left = "0";
  } else {
    menu.style.right = "0";
    menu.style.left = "auto";
  }
}

function closePickers() {
  setPickerOpen($("#model-menu"), false);
  setPickerOpen($("#thinking-menu"), false);
  setPickerOpen($("#theme-menu"), false);
}

/** Bind a header picker button to its menu. Opening one closes the other, and
 *  inner clicks must not reach the click-away handler on document. */
function wirePicker(btnSel, menuSel) {
  const btn = $(btnSel);
  const menu = $(menuSel);
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = menu.classList.contains("hidden");
    closePickers();
    setPickerOpen(menu, open);
  });
  menu.addEventListener("click", (e) => e.stopPropagation());
}
wirePicker("#model-picker-btn", "#model-menu");
wirePicker("#thinking-picker-btn", "#thinking-menu");
document.addEventListener("click", closePickers);
// A resize changes the room below the button, so an open menu must re-clamp:
// without this it keeps the old max-height and can run past the new edge.
window.addEventListener("resize", () => {
  for (const menu of [$("#model-menu"), $("#thinking-menu")]) {
    if (!menu.classList.contains("hidden")) positionPickerMenu(menu);
  }
});

async function pickModel(provider, modelId) {
  closePickers();
  // record intent BEFORE the RPC round-trip: a refresh() get_state issued
  // earlier but resolving later carries the pre-pick model and must not
  // overwrite this selection
  state.modelPickedAt = Date.now();
  try {
    await cmd("set_model", { provider, modelId });
    const st = await cmd("get_state");
    state.model = st.data?.model;
    state.thinkingLevel = st.data?.thinkingLevel;
    const lv = await cmd("get_available_thinking_levels");
    state.thinkingLevels = lv.data?.levels || [];
    renderHeader();
    toast(`model → ${provider}/${modelId}`);
  } catch (err) {
    toast(`set model failed: ${err.message}`, "error");
    loadModels();
  }
}

async function pickThinkingLevel(level) {
  closePickers();
  try {
    await cmd("set_thinking_level", { level });
    state.thinkingLevel = level;
    renderHeader();
  } catch (err) {
    toast(`set thinking failed: ${err.message}`, "error");
  }
}

/**
 * Session-details popover: the full session file path plus the session/model
 * facts that no longer fit on the single-line header.
 */
function renderSessionInfo() {
  const pop = $("#session-info-pop");
  pop.innerHTML = "";
  const st = state.stats;
  const cu = st?.contextUsage;
  const cuMax = cu?.contextWindow != null ? Number(cu.contextWindow) : Number(state.model?.contextWindow);
  const rows = [
    ["session", state.sessionName || currentSessionMeta()?.title || "—"],
    ["file", state.sessionFile || "—"],
    ["id", state.sessionId || "—"],
    ["cwd", state.cwd || "—"],
    ["model", state.model ? `${state.model.provider}/${state.model.id}` : "—"],
    ["thinking", state.thinkingLevel || "—"],
    ["messages", st ? `${st.userMessages} user · ${st.assistantMessages} assistant · ${st.toolCalls} tools` : "—"],
    ["cost", st ? fmtCost(st.cost) : "—"],
    ["tokens", st ? `${fmtNum(st.tokens?.total)} total (in ${fmtNum(st.tokens?.input)}, out ${fmtNum(st.tokens?.output)}, cache r/w ${fmtNum(st.tokens?.cacheRead)}/${fmtNum(st.tokens?.cacheWrite)})` : "—"],
    ["context", cu ? `${fmtNum(cu.tokens)} / ${fmtNum(cuMax)} tokens · ${cu.percent != null ? `${Number(cu.percent).toFixed(2)}%` : "—"}` : "—"],
  ];
  for (const [k, v] of rows) {
    pop.append(
      el("div", { class: "info-row" }, el("span", { class: "info-key", text: k }), el("span", { class: "info-val", text: v, title: v }))
    );
  }
  if (state.sessionFile) {
    pop.append(
      el("button", {
        class: "ghost info-copy",
        text: "Copy path",
        onclick: () => navigator.clipboard.writeText(state.sessionFile).then(() => toast("path copied"), () => toast("copy failed", "error")),
      })
    );
  }
  // Reading size: the transcript's base size is one custom property, so a
  // three-step control here scales prose, code and tables together and nothing
  // else in the UI. The choice persists because a comfortable reading size is a
  // property of the reader, not of the session.
  pop.append(
    el(
      "div",
      { class: "info-row info-size" },
      el("span", { class: "info-key", text: "text size" }),
      el(
        "span",
        { class: "size-steps" },
        ...TEXT_SIZES.map((sz, i) => {
          const btn = el("button", {
            class: `ghost size-step${textSizeIndex() === i ? " active" : ""}`,
            text: TEXT_SIZE_LABELS[i],
            title: `${sz}px`,
            "aria-pressed": String(textSizeIndex() === i),
          });
          btn.addEventListener("click", () => {
            applyTextSize(i);
            renderSessionInfo();
          });
          return btn;
        })
      )
    )
  );
}

// ---------------------------------------------------------------------------
// reading size
// ---------------------------------------------------------------------------
// Three steps around the old 13.5px default, not a free slider: only the
// middle one is what the page was tuned with, and the two neighbours are a
// modest step either side. Applied to documentElement as a custom property, so
// every rule that reads `--transcript-size` follows without a re-render.
const TEXT_SIZES = [12.5, 13.5, 15];
const TEXT_SIZE_LABELS = ["S", "M", "L"];
const TEXT_SIZE_KEY = "piweb-text-size";

function textSizeIndex() {
  const raw = Number(localStorage.getItem(TEXT_SIZE_KEY));
  return Number.isInteger(raw) && raw >= 0 && raw < TEXT_SIZES.length ? raw : 1;
}

function applyTextSize(index) {
  const i = Number.isInteger(index) && index >= 0 && index < TEXT_SIZES.length ? index : 1;
  document.documentElement.style.setProperty("--transcript-size", `${TEXT_SIZES[i]}px`);
  localStorage.setItem(TEXT_SIZE_KEY, String(i));
}

const sessionInfoBtn = $("#btn-session-info");
function setSessionInfoOpen(open) {
  $("#session-info-pop").classList.toggle("hidden", !open);
  sessionInfoBtn.setAttribute("aria-expanded", String(open));
}
sessionInfoBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  renderSessionInfo();
  setSessionInfoOpen($("#session-info-pop").classList.contains("hidden"));
});
// Click-away and Esc close it; clicks inside the popover must not bubble out.
$("#session-info-pop").addEventListener("click", (e) => e.stopPropagation());
document.addEventListener("click", () => setSessionInfoOpen(false));

/**
 * User-prompt outline: lists every user message in the current session;
 * clicking an entry scrolls the transcript to that message and flashes it.
 */
function collectUserPrompts() {
  const prompts = [];
  for (const item of state.items) if (item.kind === "user") prompts.push(item);
  return prompts;
}

/** The turn that concludes a run: stopReason says the model finished (or was
 *  truncated by the length cap), as opposed to toolUse (the loop was still
 *  going), deferred (the provider's answer is still being retrieved) or
 *  aborted/error (the run was cut off). A run that did not settle has no
 *  summary. */
function isRunSettled(item) {
  const stop = item.meta && item.meta.stopReason;
  return stop === "stop" || stop === "length";
}

/** Whether a turn carries an answer at all — thinking and tool calls alone are
 *  not something to land a reader on. */
function hasAnswerText(item) {
  return (item.blocks || []).some((b) => b.type === "text" && (b.text || "").trim());
}

/** Which block inside the summary turn to land on: its last answer text, so a
 *  turn that ends in a tool card still lands on the words above it. */
function summaryAnchorBlock(item) {
  const blocks = item.blocks || [];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i];
    if (b.type === "text" && (b.text || "").trim()) return i;
  }
  return 0;
}

/** Map each user prompt to the summary of its run. Built in one pass so the
 *  outline does not rescan state.items once per entry.
 *
 *  A run is everything between two user prompts, and its summary is the last
 *  turn of that run. The row is offered only when that turn both settled and
 *  carries answer text: a run still streaming, aborted or failed, cut off mid
 *  tool loop, or ended on an empty response has nothing to jump to, and a dead
 *  shortcut is worse than no row. */
function buildReplyJumpMap() {
  const map = new Map(); // user item -> { item, blockIdx }
  let pending = null;
  let last = null;
  const settle = () => {
    if (pending && last && !last.streaming && isRunSettled(last) && hasAnswerText(last)) {
      map.set(pending, { item: last, blockIdx: summaryAnchorBlock(last) });
    }
    pending = null;
    last = null;
  };
  for (const item of state.items) {
    if (item.kind === "user") {
      settle();
      pending = item;
    } else if (pending && item.kind === "assistant") {
      last = item;
    }
  }
  settle();
  return map;
}

function renderPromptList() {
  const pop = $("#prompt-list-pop");
  pop.innerHTML = "";
  const prompts = collectUserPrompts();
  if (!prompts.length) {
    pop.append(el("div", { class: "pl-empty", text: "no user prompts in this session yet" }));
    return;
  }
  const replies = buildReplyJumpMap();
  prompts.forEach((item, n) => {
    // a skill invocation puts its chip first, then the prompt the user typed, so
    // the outline matches the transcript instead of listing "<skill name=…"
    const skill = parseSkillBlock(item.text);
    const files = item.files || [];
    const typed = (item.text || "").replace(/\s+/g, " ").trim();
    const text = skill
      ? [skill.name.replace(/^skill:/, ""), skill.userMessage].filter(Boolean).join(" · ")
      : typed || (files.length ? "(file only)" : item.images?.length ? "(images only)" : "");
    const group = el("div", { class: "pl-group" },
      el("div", {
        class: "pl-entry",
        title: skill ? `${skill.name}\n\n${skill.userMessage}` : [typed, ...files.map((f) => `[attached: ${f.name}]`)].filter(Boolean).join("\n"),
        onclick: () => {
          setPromptListOpen(false);
          scrollToUserPrompt(item);
        },
      },
        el("span", { class: "pl-num", text: String(n + 1) }),
        skill ? el("span", { class: "pl-skill", text: "skill" }) : null,
        files.length ? el("span", { class: "pl-file", text: files.length === 1 ? fileExt(files[0].name) : `+${files.length} files` }) : null,
        el("span", { class: "pl-text", text: text }),
        el("span", { class: "pl-time", text: item.ts ? fmtTime(item.ts) : "" })
      )
    );
    // Indented second row: the prompt above answers "what did I ask", this one
    // answers "where did pi conclude", which is otherwise a long scroll past the    // run's tool cards. A run that was interrupted before concluding has no
    // summary, so it gets no row rather than a dead shortcut.
    const summary = replies.get(item);
    if (summary) {
      const stamp = summary.item.ts ? fmtTime(summary.item.ts) : "";
      group.append(
        el("button", {
          class: "pl-jump",
          title: "Jump to pi's summary of this prompt",
          onclick: () => {
            setPromptListOpen(false);
            scrollToSummary(summary);
          },
        },
          el("span", { class: "pl-jump-arrow", text: "↳" }),
          el("span", { class: "pl-jump-label", text: "summary" }),
          el("span", { class: "pl-jump-time", text: stamp })
        )
      );
    }
    pop.append(group);
  });
}

function scrollToUserPrompt(item) {
  // Reconcile first, like scrollToSummary does: assigning a freshly built node
  // here left `item.node` outside the DOM, so `isConnected` failed and the click
  // did nothing. Finish a sliced build first: older items have no node yet.
  flushBulkRender();
  if (item.dirty || !item.node || !item.node.isConnected) renderTranscript({ follow: false });
  const node = item.node;
  if (!node || !node.isConnected) return;
  scrollToTarget(node);
}

/** Jump to the answer text inside a run's summary turn. Scrolling the whole
 *  item to its top is not enough: the turn's tool cards can run for screens, so
 *  the answer is far below the head the item would land on. */
function scrollToSummary(summary) {
  const item = summary.item;
  // reconcile first when the turn is unsaved or not yet in the DOM, so the
  // block index below refers to the nodes actually on screen
  flushBulkRender();
  if (item.dirty || !item.node || !item.node.isConnected) renderTranscript({ follow: false });
  const box = item.node;
  if (!box || !box.isConnected) return;
  const blocksEl = box.querySelector(".blocks");
  const blockNode = blocksEl ? blocksEl.children[summary.blockIdx] : null;
  const target = blockNode && blockNode.isConnected ? blockNode : box;
  scrollToTarget(target);
}

/** Scroll `target` to the top of the transcript, and make it land there.
 *
 *  `scrollIntoView({behavior: "smooth"})` was the obvious call and is wrong here
 *  twice over. It computes its destination once, from the layout that exists when
 *  it is called, then animates to that fixed offset — but items carry
 *  `content-visibility: auto`, so an item scrolled past is replaced by its
 *  `contain-intrinsic-size` estimate until it is laid out, and the transcript's
 *  height (with every offset below a collapsed item) changes *during* the
 *  animation. Measured on a real 10-prompt session, the miss equalled the height
 *  change exactly: 77075 -> 67437 px of scrollHeight landed 490 px above the
 *  viewport top, a 67425 -> 67294 shrink landed 131 px off, and every jump that
 *  changed no height landed exactly at 0. And once started, a native smooth
 *  scroll cannot be abandoned cleanly: a reader who scrolled away mid-jump was
 *  still carried ~38,000 px to that stale destination.
 *
 *  So the scroll is driven here one frame at a time and re-measured every frame,
 *  against the layout that actually exists. That converges for the reason a fixed
 *  destination does not: whatever the movement reveals, the next frame is computed
 *  from it. */
function scrollToTarget(target) {
  flashNode(target);
  // A trusted input event from the reader ends the jump; they own the viewport
  // from then on. This is an input event and not an offset comparison because
  // this animation moves the transcript itself, so offsets cannot tell an
  // intentional scroll from the layout shifting under the ease.
  let abandoned = false;
  const abandon = (e) => {
    if (e.isTrusted) abandoned = true;
  };
  const inputEvents = ["wheel", "touchstart", "pointerdown", "keydown"];
  const opts = { passive: true, capture: true };
  const release = () => {
    for (const type of inputEvents) transcriptEl.removeEventListener(type, abandon, opts);
  };
  for (const type of inputEvents) transcriptEl.addEventListener(type, abandon, opts);
  const started = Date.now();
  const step = () => {
    if (abandoned || !target.isConnected || Date.now() - started > JUMP_MAX_MS) return release();
    const delta = topOffsetInTranscript(target) - scrollMarginOf(target);
    if (Math.abs(delta) <= 1) return release();
    const before = transcriptEl.scrollTop;
    // Close the last few pixels exactly; ease the rest so it reads as a scroll.
    transcriptEl.scrollTop += Math.abs(delta) < 8 ? delta : delta * 0.3;
    // A clamp at either end would otherwise ask to move forever.
    if (transcriptEl.scrollTop === before) return release();
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** Upper bound on one jump. A layout that keeps moving for longer than this is
 *  not going to converge. */
const JUMP_MAX_MS = 2500;

/** Offset of `target`'s top edge from the top of the transcript's scrollport. */
function topOffsetInTranscript(target) {
  return target.getBoundingClientRect().top - transcriptEl.getBoundingClientRect().top;
}

/** The scroll-margin the target asks for, as pixels. Honoured so a jump agrees
 *  with what `scrollIntoView` would have aimed at. */
function scrollMarginOf(target) {
  return Number.parseFloat(getComputedStyle(target).scrollMarginTop) || 0;
}

/** brief highlight drawing the eye to a node that was just jumped to */
function flashNode(node) {
  node.classList.remove("prompt-flash");
  void node.offsetWidth; // restart the animation if it is already flashing
  node.classList.add("prompt-flash");
  setTimeout(() => node.classList.remove("prompt-flash"), 1600);
}

const promptListBtn = $("#btn-prompt-list");
function setPromptListOpen(open) {
  $("#prompt-list-pop").classList.toggle("hidden", !open);
  promptListBtn.setAttribute("aria-expanded", String(open));
}
promptListBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  renderPromptList(); // rebuild on every open so new prompts are included
  setPromptListOpen($("#prompt-list-pop").classList.contains("hidden"));
});
$("#prompt-list-pop").addEventListener("click", (e) => e.stopPropagation());
document.addEventListener("click", () => setPromptListOpen(false));

// ---------------------------------------------------------------------------
// resources panel (Models / Skills / MCPs)
// ---------------------------------------------------------------------------
// The status row at the bottom of the sidebar is the one place that always
// describes the agent process itself, so the button that explains what that
// process has loaded lives there. It opens a centered modal rather than a
// sidebar-anchored popover: these lists are long and every row carries a path,
// a description and a set of numbers, none of which fit in a sidebar column.
// Everything is read-only: this is an inspector for what pi discovered, not a
// settings editor.
const resourcesBtn = $("#btn-resources");
const resourcesOverlay = $("#resources-overlay");
const resourcesBody = $("#res-body");
const RES_TABS = ["models", "tools", "skills", "mcps", "processes"];
const RES_HINT = {
  models: "Models come from the running agent, already filtered by enabledModels in settings.json",
  tools: "Every tool pi can call, with how it is reachable (exposure) and whether it declares an output schema",
  skills: "Skills pi advertises to the model; the body loads only when a task needs it",
  mcps: "From `pi mcp list --json` plus servers an extension registered; click the tab again to re-read",
  processes:
    "Long-running processes this session's bash calls left behind; stopping one asks politely, then insists",
};
let resTab = "models";
let resLoading = null; // in-flight MCP fetch, so a second tab click does not spawn a second `pi mcp list`
let resReturnFocus = null;

function setResourcesOpen(open) {
  resourcesOverlay.classList.toggle("hidden", !open);
  resourcesBtn.setAttribute("aria-expanded", String(open));
  if (!open) {
    if (resReturnFocus && resReturnFocus.isConnected) resReturnFocus.focus({ preventScroll: true });
    return;
  }
  // The badge is a "go and look" mark, so looking is what clears it. The
  // process rows stay in the composer dock, so acknowledging there costs
  // nothing that is not still on screen.
  acknowledgeProcesses();
  resReturnFocus = document.activeElement;
  $("#res-close").focus({ preventScroll: true });
  if (!(state.models || []).length) loadModels(); // a tab opened before a session existed
  renderResources();
  // The process list is cheap and can go stale the moment anything exits, so it
  // is re-read on every open; live changes arrive as broadcasts anyway.
  if (resTab === "processes") loadProcesses();
  // Server state is the one thing that has to be asked for, is slow (it
  // connects every server), and goes stale (sign-in, edits, crashes), so it is
  // refetched on open rather than kept for the life of the page.
  if (resTab === "mcps" && Date.now() - (state.mcpsAt || 0) > 60000) loadMcps({ refresh: true });
}

function setResTab(tab) {
  if (!RES_TABS.includes(tab)) return;
  const again = resTab === tab;
  resTab = tab;
  for (const t of RES_TABS) {
    const btn = $(`#res-tab-${t}`);
    btn.classList.toggle("active", t === tab);
    btn.setAttribute("aria-selected", String(t === tab));
  }
  // clicking the tab already showing is the only way to ask for a fresh read
  if (tab === "mcps") loadMcps({ refresh: again || state.mcps == null });
  else if (tab === "processes") loadProcesses();
  else if (tab === "tools") loadTools({ refresh: again });
  renderResources();
}

/** Read the tool list for the resources panel. Cheap (one in-memory call into
 *  the session) and it changes only when extensions register on `session_start`,
 *  so it is cached per session and re-read when the tab is clicked again. */
async function loadTools({ refresh = false } = {}) {
  if (state.tools && !refresh) return;
  try {
    const res = await cmd("get_tools");
    state.tools = res.data?.tools || [];
  } catch {
    state.tools = [];
  }
  if (!resourcesOverlay.classList.contains("hidden") && resTab === "tools") renderResources();
}

async function loadMcps({ refresh = false } = {}) {
  if (resLoading) return resLoading;
  if (state.mcps && !refresh) return;
  state.mcps = null;
  renderResources();
  resLoading = api(`/api/mcp?client=${encodeURIComponent(CLIENT_ID)}`)
    .then((res) => {
      state.mcps = res;
      state.mcpsAt = Date.now();
    })
    .catch((err) => {
      state.mcps = { servers: [], errors: [{ message: err.message }], unavailable: true };
      state.mcpsAt = Date.now();
    })
    .finally(() => {
      resLoading = null;
      // the panel may have been closed or switched while this was in flight
      if (!resourcesOverlay.classList.contains("hidden") && resTab === "mcps") renderResources();
    });
  return resLoading;
}

/** Read the leftover-process list for the open session. The server also pushes
 *  this after every bash call and after a stop, so the tab mostly mirrors it;
 *  this request covers a panel opened before any call has reported. */
async function loadProcesses({ acknowledge = false } = {}) {
  try {
    const res = await api(`/api/processes?client=${encodeURIComponent(CLIENT_ID)}`);
    state.processes = Array.isArray(res.processes) ? res.processes : [];
  } catch {
    state.processes = [];
  }
  // a tab that reloaded onto a session already holding leftovers has never been
  // told about them, so this read is also the badge's acknowledgement
  if (acknowledge) state.processesAcked = state.processes.length;
  renderProcessBadge();
  renderProcessBar();
  if (!resourcesOverlay.classList.contains("hidden") && resTab === "processes") renderResources();
}

/** Stop one leftover. The row disappears when the server broadcasts the new
 *  list, so nothing here has to guess whether the signal worked. */
async function stopProcess(pid, button) {
  if (button) button.disabled = true;
  try {
    await api("/api/processes/kill", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client: CLIENT_ID, pid }),
    });
    toast(`asked ${pid} to stop`, "info", 2500);
    loadProcesses();
  } catch (err) {
    toast(err.message, "error");
    if (button) button.disabled = false;
    loadProcesses();
  }
}

function resTag(text, kind = "") {
  return el("span", { class: `res-tag ${kind}`.trim(), text });
}

/** One uniform row: name on the left, a state tag on the right, then the
 *  detail lines the dialog has room for. `facts` renders as uppercase
 *  key/value pairs that wrap side by side; `tools` as chips. Every value
 *  arrives from pi or mcp.json, so it is set as text and never as markup.
 *  `actions` are trailing buttons (the process panel's Stop).
 *
 *  @param {{ name: string, tag?: Node | null, sub?: string, desc?: string,
 *            facts?: Array<[string, unknown]>, tools?: string[],
 *            error?: string | null, actions?: Node[] }} item */
function resItem({ name, tag, sub, desc, facts, tools, error, actions }) {
  const factNodes = (facts || [])
    .filter(([, v]) => v != null && v !== "")
    .map(([k, v]) => el("span", { class: "res-fact" }, el("b", { text: k }), el("span", { text: String(v) })));
  return el(
    "div",
    { class: "res-item" },
    el(
      "div",
      { class: "res-line" },
      el("span", { class: "res-name", text: name, title: name }),
      tag || null,
      actions?.length ? el("span", { class: "res-actions" }, actions) : null
    ),
    sub ? el("div", { class: "res-sub", text: sub, title: sub }) : null,
    desc ? el("div", { class: "res-desc", text: desc }) : null,
    factNodes.length ? el("div", { class: "res-facts" }, factNodes) : null,
    tools?.length ? el("div", { class: "res-tools" }, tools.map((t) => el("span", { class: "res-tool", text: t }))) : null,
    error ? el("div", { class: "res-error", text: error }) : null
  );
}

function renderModels() {
  const models = state.models || [];
  if (!models.length) return [el("div", { class: "res-empty", text: "no models reported yet — open a session first" })];
  // the current model first: it is what the next prompt will use, and the list
  // is long enough that finding it by scrolling is the wrong default
  const sorted = models.slice().sort((a, b) => {
    const cur = Number(sameModel(b, state.model)) - Number(sameModel(a, state.model));
    if (cur) return cur;
    return `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`);
  });
  return sorted.map((m) => {
    const cost = m.cost || {};
    const money = (n) => (n == null ? "—" : `$${n}`);
    return resItem({
      // `label` is the human name pi's own `/model` list shows (``preset``,
      // ``hf cache``, ``draft for <preset>``); it disambiguates two entries with
      // the same id better than the provider path does.
      name: m.name || m.id,
      tag: sameModel(m, state.model)
        ? resTag("current", "current")
        : m.label
          ? resTag(m.label)
          : m.reasoning
            ? resTag("reasoning")
            : null,
      sub: `${m.provider}/${m.id}`,
      facts: [
        ["ctx", m.contextWindow ? fmtNum(m.contextWindow) : "—"],
        ["max out", m.maxTokens ? fmtNum(m.maxTokens) : "—"],
        ["in /M", money(cost.input)],
        ["out /M", money(cost.output)],
        ["cache r/w", `${money(cost.cacheRead)} / ${money(cost.cacheWrite)}`],
        ["api", m.api],
        ["input", Array.isArray(m.input) ? m.input.join(", ") : null],
        ["thinking", m.thinkingLevels?.length ? m.thinkingLevels.join(", ") : null],
        ["rank", m.rank == null ? null : m.rank],
      ],
    });
  });
}

function renderTools() {
  const tools = state.tools;
  if (!tools) return [el("div", { class: "res-empty", text: resLoading ? "asking pi for its tool list…" : "loading…" })];
  if (!tools.length) return [el("div", { class: "res-empty", text: "this session has no tools" })];
  // Direct tools are what the model is offered; `codemode`/`deferred` ones are
  // only reachable from a script or a lookup, which is what makes exposure worth
  // showing — a tool that exists but is not in the model's hands looks
  // identical to one that is, everywhere else in this UI.
  const order = { direct: 0, deferred: 1, codemode: 2 };
  const sorted = tools.slice().sort((a, b) => {
    const d = (order[a.exposure] ?? 9) - (order[b.exposure] ?? 9);
    if (d) return d;
    return String(a.name).localeCompare(String(b.name));
  });
  return sorted.map((t) => {
    const info = t.sourceInfo || {};
    return resItem({
      name: t.name,
      tag: resTag(t.exposure || "direct", t.exposure === "direct" ? "ok" : ""),
      sub: t.namespace ? `namespace ${t.namespace}` : "",
      desc: t.description || "",
      facts: [
        ["source", info.scope || info.origin || info.source],
        ["package", info.package],
        // The 1.9 SDK reports a tool's output schema; its presence is the honest
        // signal that the result is structured rather than text.
        ["output", t.outputSchema ? "structured" : null],
        ["annotations", t.annotations ? Object.keys(t.annotations).join(", ") : null],
      ],
    });
  });
}

function renderSkills() {
  const skills = (state.commands || []).filter((c) => c.source === "skill");
  if (!skills.length) return [el("div", { class: "res-empty", text: "no skills discovered for this session" })];
  return skills.map((c) => {
    const info = c.sourceInfo || {};
    return resItem({
      name: c.name.replace(/^skill:/, ""),
      tag: resTag(info.scope || "skill"),
      sub: info.path || "",
      desc: c.description || "",
      facts: [
        ["origin", info.origin],
        ["from", info.source],
        ["package", info.package],
      ],
    });
  });
}

function renderMcps() {
  const data = state.mcps;
  if (!data) return [el("div", { class: "res-empty", text: resLoading ? "asking pi about its MCP servers…" : "loading…" })];
  const nodes = [];
  if (data.unavailable) {
    nodes.push(el("div", { class: "res-empty", text: "could not read MCP server state from pi" }));
  }
  for (const e of data.errors || []) {
    nodes.push(resItem({ name: "configuration error", tag: resTag("invalid", "bad"), error: e.message || JSON.stringify(e) }));
  }
  for (const s of data.servers || []) {
    const state = s.state === "connected" ? "ok" : s.state === "needs-auth" ? "warn" : s.enabled === false ? "" : "bad";
    const label = s.enabled === false ? "disabled" : s.state === "connected" ? "connected" : s.state === "needs-auth" ? "sign in" : s.state || "unknown";
    nodes.push(
      resItem({
        name: s.name,
        tag: resTag(label, state),
        sub: s.transport || "",
        facts: [
          ["scope", s.scope],
          ["exposure", s.exposure],
          ["auth", s.authProvider],
          ["source", s.source],
          ["resources", s.resources ? "yes" : null],
          ["tool exposure", s.toolExposure ? Object.entries(s.toolExposure).map(([k, v]) => `${k}=${v}`).join(", ") : null],
        ],
        tools: s.tools || [],
        error: s.error || null,
      })
    );
  }
  if (!nodes.length) {
    nodes.push(
      el("div", { class: "res-empty", text: "no MCP servers configured\nadd them to ~/.pi/agent/mcp.json or .pi/mcp.json" })
    );
  }
  if (data.note) nodes.push(el("div", { class: "res-error", text: data.note }));
  return nodes;
}

/** How long a leftover has been running, as the panel shows it. */
function fmtAge(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Background processes a bash call left running. Every row is something the
 *  agent started and did not stop — the server only lists what it watched one
 *  of this session's calls create, so a Stop button cannot reach anything else. */
function renderProcesses() {
  const list = state.processes || [];
  if (!list.length) {
    return [
      el("div", {
        class: "res-empty",
        text: "nothing left running\na server a bash call starts in the background shows up here, with a way to stop it",
      }),
    ];
  }
  return list.map((p) => {
    const sub = [p.cwd, p.port ? `:${p.port}` : ""].filter(Boolean).join("  ·  ");
    const stop = el("button", { class: "ghost res-stop", text: "Stop", title: `Stop ${p.pid} (SIGTERM, then SIGKILL)` });
    stop.addEventListener("click", () => stopProcess(p.pid, stop));
    return resItem({
      name: p.command,
      // the pid is the one thing an operator needs to type elsewhere, so it is
      // its own muted token rather than part of the command line
      tag: el("span", { class: "res-tag mono", text: `pid ${p.pid}` }),
      sub,
      facts: [
        ["up", fmtAge(p.since)],
        ["port", p.port || null],
      ],
      actions: [stop],
    });
  });
}

function renderResources() {
  const body = resourcesBody;
  const keepScroll = body.scrollTop;
  body.replaceChildren();
  const items =
    resTab === "models"
      ? renderModels()
      : resTab === "tools"
        ? renderTools()
        : resTab === "skills"
          ? renderSkills()
          : resTab === "mcps"
            ? renderMcps()
            : renderProcesses();
  const count =
    resTab === "models"
      ? `${(state.models || []).length} models`
      : resTab === "tools"
        ? state.tools
          ? `${state.tools.length} tools`
          : ""
        : resTab === "skills"
          ? `${(state.commands || []).filter((c) => c.source === "skill").length} skills`
          : resTab === "mcps"
            ? state.mcps
              ? `${(state.mcps.servers || []).length} servers`
              : ""
            : `${(state.processes || []).length} running`;
  $("#res-count").textContent = count;
  $("#res-hint").textContent = RES_HINT[resTab];
  for (const item of items) body.append(item);
  body.scrollTop = keepScroll;
}

resourcesBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  setResourcesOpen(resourcesOverlay.classList.contains("hidden"));
});
// clicks inside the dialog must not reach the overlay's click-away handler
$("#resources-dialog").addEventListener("click", (e) => e.stopPropagation());
resourcesOverlay.addEventListener("click", () => setResourcesOpen(false));
$("#res-close").addEventListener("click", () => setResourcesOpen(false));
for (const t of RES_TABS) $(`#res-tab-${t}`).addEventListener("click", () => setResTab(t));

/** The resources button carries a count of leftover background processes, and
 *  its title names them. It is a "go and look" mark rather than a live counter:
 *  once the panel has been opened (or the dock rows have been seen, for a list
 *  that was already there) the mark is answered and stays off until another
 *  process starts. The rows themselves — dock and panel — are the state. */
function renderProcessBadge() {
  const n = (state.processes || []).length;
  const badge = $("#resources-badge");
  const btn = $("#btn-resources");
  // A process can vanish without this tab having seen it — it exited, or it was
  // stopped from another tab — so the acknowledged count must be clamped to the
  // current length. Otherwise the next new process shows a badge of 2 for a
  // list that only grew by one, and an emptied list keeps a stale count.
  if (state.processesAcked > n) state.processesAcked = n;
  const fresh = Math.max(0, n - state.processesAcked);
  badge.textContent = fresh > 99 ? "99+" : String(fresh);
  badge.classList.toggle("hidden", fresh === 0);
  btn.title = n
    ? `Models, skills and MCP servers — ${n} background process${n === 1 ? "" : "es"} still running`
    : "Models, skills, MCP servers and background processes";
  btn.setAttribute("aria-label", btn.title);
}

/** Mark every leftover currently known as seen. Counted rather than a boolean,
 *  so a process that appears after this still raises the badge. */
function acknowledgeProcesses() {
  state.processesAcked = (state.processes || []).length;
  renderProcessBadge();
}

/** One dock row per leftover background process. It carries the same Stop the
 *  resources panel does — `stopProcess` disables its button and re-reads the
 *  list, and the server's broadcast re-renders, so a stopped row goes away on
 *  its own. */
function renderProcessBar() {
  const bar = $("#process-bar");
  const list = state.processes || [];
  bar.replaceChildren();
  if (!list.length) {
    bar.classList.add("hidden");
    return;
  }
  const more = list.length > PROCESS_ROWS_MAX;
  for (const p of list.slice(0, PROCESS_ROWS_MAX)) {
    const stop = el("button", { class: "danger", text: "Stop", title: `Stop ${p.pid} (SIGTERM, then SIGKILL)` });
    stop.addEventListener("click", () => stopProcess(p.pid, stop));
    bar.append(
      el(
        "div",
        { class: "proc-row", title: `${p.command}${p.cwd ? `\n${p.cwd}` : ""}` },
        el("span", { class: "proc-dot" }),
        el("span", { class: "proc-name", text: p.command }),
        el("span", { class: "proc-meta", text: [p.port ? `:${p.port}` : "", `pid ${p.pid}`, fmtAge(p.since)].filter(Boolean).join("  ·  ") }),
        stop
      )
    );
  }
  if (more) {
    bar.append(el("div", { class: "proc-more", text: `+${list.length - PROCESS_ROWS_MAX} more in the resources panel` }));
  }
  bar.classList.remove("hidden");
}

/** Highest severity among the recorded problems, or "" when there are none. */
function worstProblemLevel(problems) {
  if ((problems || []).some((p) => p.type === "error")) return "error";
  if ((problems || []).some((p) => p.type === "warning")) return "warning";
  return "info";
}

/** Draw the SDK's startup problems above the transcript.
 *
 *  These are the reason a session can look healthy and be useless: an invalid
 *  `models.json` empties the model picker, an extension that throws on load is
 *  simply absent, a restored model that no longer exists sends every prompt to
 *  nothing. None of it used to reach the page at all (the SDK returns it to the
 *  host by design, and the host was dropping it), so a silent blank was the
 *  whole experience.
 *
 *  A warning is dismissible and stays dismissed for that exact set of messages;
 *  an error is not dismissible. Dismissal is keyed on the message text rather
 *  than "seen once", so a problem that changes (a second broken extension)
 *  comes back instead of being hidden by an earlier acknowledgement. */
function renderProblems() {
  const bar = $("#problems-bar");
  const problems = state.problems || [];
  bar.replaceChildren();
  const level = worstProblemLevel(problems);
  if (!problems.length || level === "info") {
    bar.classList.add("hidden");
    return;
  }
  const signature = problems.map((p) => `${p.source}:${p.message}`).join("\u0000");
  if (level !== "error" && dismissedProblems() === signature) {
    bar.classList.add("hidden");
    return;
  }
  bar.className = `problems-bar ${level}`;
  bar.append(
    el("div", { class: "problems-head" },
      el("strong", {
        text:
          level === "error"
            ? (problems.length === 1 ? "pi reported a problem starting this session" : `pi reported ${problems.length} problems starting this session`)
            : (problems.length === 1 ? "pi reported a warning about this session" : `pi reported ${problems.length} warnings about this session`),
      })
    )
  );
  const list = el("div", { class: "problems-list" });
  for (const p of problems) {
    // Text only: these strings come from models.json, mcp.json and extension
    // sources, so they are data and never markup.
    list.append(
      el("div", { class: "problem-row" },
        el("span", { class: `problem-source ${p.source || "settings"}`, text: p.source || "settings" }),
        el("span", { class: "problem-text", text: p.message })
      )
    );
  }
  bar.append(list);
  if (level !== "error") {
    const dismiss = el("button", { class: "ghost problems-dismiss", text: "Dismiss" });
    dismiss.addEventListener("click", () => {
      state.problemsDismissed = signature;
      saveDismissedProblems(signature);
      renderProblems();
    });
    bar.append(dismiss);
  }
}

/** Elapsed wall time for a still-running call: minutes and seconds once it is
 *  past a minute, so "1m" cannot hide the difference between 61 s and 59 min.
 *  fmtDuration is for durations that are known to be short (a finished call), so
 *  a long run gets its own reader-facing form. */
function fmtElapsed(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/** The longest-running tool call in the current run, or null when none is.
 *  Drives the one line that answers "is pi working, or is it stuck?" without
 *  making the reader hunt through the transcript for the running row. */
function slowestRunningCall() {
  let worst = null;
  for (const [id, ex] of state.executions) {
    const elapsed = runningFor(ex);
    if (elapsed == null) continue;
    if (!worst || elapsed > worst.elapsed) worst = { id, elapsed, toolName: ex.toolName };
  }
  return worst;
}

function renderStatus() {
  const bar = $("#status-bar");
  const alert = $("#status-alert");
  if (state.isStreaming) {
    let text = state.isCompacting ? "compacting…" : "pi is working…";
    // A failure state is painted on its own row rather than appended to the
    // sentence above. Folded into the same grey line it reads as one more
    // detail — the run looked identical whether the provider was thinking or
    // had silently dropped the connection for twelve minutes.
    let warning = "";
    // Name the running tool and how long it has been running: without this the
    // status line reads identically whether the model is thinking or a shell
    // command has been hung for the last three quarters of an hour.
    const slow = slowestRunningCall();
    if (slow) {
      text += ` · ${slow.toolName || "tool"} running ${fmtElapsed(slow.elapsed)}`;
      if (slow.elapsed >= STALL_AFTER_MS) warning = "This call looks stuck — Stop aborts it.";
    } else if (state.lastActivityAt != null) {
      // Nothing is running, so the run is between tool calls: waiting on the
      // provider. Name how long that has been silent once it crosses the
      // threshold. This is the only signal for a provider that accepted the
      // request and then returned nothing — the tool deadline above cannot fire
      // because no tool is in flight.
      const silent = Date.now() - state.lastActivityAt;
      if (state.waitingNote) {
        // The server checked the connection and it is up, so this is the model
        // taking its time. Said once, as information rather than a warning.
        text += ` · ${state.waitingNote}`;
      } else if (silent >= STALL_FIRST_TOKEN_MS) {
        // Say what will actually happen, not just that it is slow: after
        // WIRE_CHECK_AFTER_MS the server looks at the socket itself and ends the
        // run at once if it is gone, so "keep waiting" is a real option here
        // rather than a guess about a five-minute deadline. The wording stays
        // in the subjunctive on purpose — nothing has been proven yet at this
        // point, which is exactly what the check is for.
        warning = `No response for ${fmtElapsed(silent)} — the provider may have dropped the connection (a dead connection is detected rather than waited out). Stop aborts now.`;
      }
    }
    $("#status-text").textContent = text;
    alert.textContent = warning;
    alert.classList.toggle("hidden", !warning);
    bar.classList.toggle("alerting", Boolean(warning));
    bar.classList.remove("hidden");
  } else {
    bar.classList.add("hidden");
    bar.classList.remove("alerting");
    alert.classList.add("hidden");
  }
  // the leftover-process rows sit beside the working line and outlive it: a
  // server a bash call started keeps running after the run ends
  renderProcessBar();
  $("#btn-abort").classList.toggle("hidden", !state.isStreaming);
  // `state.queued` is never null (boot sets both lanes), so reading it directly
  // is safe; a `|| {}` fallback only widened the type to `{}`.
  const q = state.queued;
  const qb = $("#queue-bar");
  qb.innerHTML = "";
  const chips = [];
  (q.steering || []).forEach((text, i) => chips.push({ lane: "steer", label: "steer", text, i }));
  (q.followUp || []).forEach((text, i) => chips.push({ lane: "follow_up", label: "follow-up", text, i }));
  if (chips.length) {
    for (const c of chips) {
      qb.append(
        el(
          "span",
          { class: "q-item", title: c.text },
          el("span", { class: "q-lane", text: c.label }),
          el("span", { class: "q-text", text: truncate(c.text, 60) }),
          el("button", {
            class: "q-remove",
            text: "✕",
            title: "Remove this queued message",
            "aria-label": "Remove queued message",
            onclick: () => removeQueued(c.lane, c.i),
          })
        )
      );
    }
    qb.append(
      el("button", { class: "q-remove q-clear", text: "clear all", title: "Clear the whole queue", onclick: clearAllQueued })
    );
    qb.classList.remove("hidden");
  } else qb.classList.add("hidden");
}

let queueOpBusy = false;
/** Undo one queued message. pi's RPC only offers clear_queue (the whole
 *  queue), so per-item undo = clear + re-queue the survivors in order. */
async function removeQueued(lane, index) {
  if (queueOpBusy) return;
  const q = state.queued;
  const steering = [...(q.steering || [])];
  const followUp = [...(q.followUp || [])];
  const survivors = lane === "steer" ? steering : followUp;
  if (index >= survivors.length) return;
  survivors.splice(index, 1); // the undone item; the rest are re-queued below
  queueOpBusy = true;
  try {
    await cmd("clear_queue");
    // A re-queue that fails means the run ended mid-undo (steer/follow_up only
    // queue while streaming) — surface the dropped text so it is not lost.
    for (const msg of steering) await requeueOne("steer", msg);
    for (const msg of followUp) await requeueOne("follow_up", msg);
  } catch (err) {
    toast(`undo failed: ${err.message}`, "error");
  } finally {
    queueOpBusy = false;
  }
}

async function requeueOne(lane, msg) {
  try {
    await cmd(lane, { message: msg });
  } catch {
    toast(`queue changed while undoing — dropped: ${truncate(msg, 200)}`, "warning", 10000);
  }
}

async function clearAllQueued() {
  if (queueOpBusy) return;
  queueOpBusy = true;
  try {
    await cmd("clear_queue");
  } catch (err) {
    toast(`clear queue failed: ${err.message}`, "error");
  } finally {
    queueOpBusy = false;
  }
}
function truncate(s, n) {
  s = s.replace(/\n/g, " ");
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

const WS_KEY = "piweb-workspace";
const WS_PINNED_KEY = "piweb-pinned-workspaces";
/** a bookmark: keeping a summary is a save, not a star */
const FOLLOWUP_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 4h11a1 1 0 0 1 1 1v15l-6.5-4-6.5 4V5a1 1 0 0 1 1-1z"/></svg>`;
const COPY_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 5.5A1.5 1.5 0 0 0 13.5 4H5.5A1.5 1.5 0 0 0 4 5.5v8A1.5 1.5 0 0 0 5.5 15"/></svg>`;
/** a speech bubble: the Slack copy is the same answer shaped for a message */
const SLACK_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.5a2.5 2.5 0 0 1-2.5 2.5H9l-4 3V6.5A2.5 2.5 0 0 1 7.5 4h10A2.5 2.5 0 0 1 20 6.5z"/></svg>`;
const EDIT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4l10-10a2.5 2.5 0 0 0-3.5-3.5L4.5 16.5 4 20z"/></svg>`;

/** two-level display name, e.g. /home/me/work/pi-web -> "work/pi-web" */
function wsLabel(p) {
  if (!p || p === "(unknown)") return p || "";
  const segs = String(p).replace(/\/+$/, "").split("/").filter(Boolean);
  if (segs.length <= 2) return segs.join("/") || p;
  return `${segs[segs.length - 2]}/${segs[segs.length - 1]}`;
}

/** keep the URL hash in sync so sessions are addressable/bookmarkable:
 *  #ws=<encoded cwd>&session=<encoded file|new>[&followup=<id>] */
function syncHash() {
  const params = new URLSearchParams();
  if (state.workspace) params.set("ws", state.workspace);
  params.set("session", state.sessionFile || "new");
  if (state.openFollowup) params.set("followup", state.openFollowup.id);
  const hash = `#${params.toString()}`;
  if (location.hash !== hash) history.replaceState(null, "", hash);
}

/** restore workspace/session from the URL hash, if present */
function hashState() {
  if (!location.hash || location.hash === "#") return null;
  try {
    const p = new URLSearchParams(location.hash.slice(1));
    return {
      ws: p.get("ws") || null,
      session: p.get("session") || null, // "new" or a session file path
      followup: p.get("followup") || null, // a saved follow-up shown instead
    };
  } catch {
    return null;
  }
}

/** workspaces the user picked via the directory dialog (persisted, may have no sessions yet) */
function pinnedWorkspaces() {
  try {
    const arr = JSON.parse(localStorage.getItem(WS_PINNED_KEY) || "[]");
    return Array.isArray(arr) ? arr.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function pinWorkspace(cwd) {
  const pinned = pinnedWorkspaces();
  if (!pinned.includes(cwd)) {
    pinned.push(cwd);
    localStorage.setItem(WS_PINNED_KEY, JSON.stringify(pinned));
  }
}

/** group sessions by cwd -> [{ cwd, name, sessions, last, cost }] sorted by recency; merges pinned dirs */
function workspaces() {
  const map = new Map();
  const ensure = (key) => {
    const w = map.get(key) || { cwd: key, name: key === "(unknown)" ? key : wsLabel(key), sessions: [], last: 0, cost: 0 };
    map.set(key, w);
    return w;
  };
  for (const p of pinnedWorkspaces()) ensure(p);
  for (const s of state.sessions) {
    const w = ensure(s.cwd || "(unknown)");
    w.sessions.push(s);
    w.last = Math.max(w.last, s.lastTimestamp ? Date.parse(s.lastTimestamp) || 0 : s.mtime || 0);
    w.cost += s.cost || 0;
  }
  return [...map.values()].sort((a, b) => b.last - a.last);
}

function selectWorkspace(cwd) {
  state.workspace = cwd;
  localStorage.setItem(WS_KEY, cwd);
  renderSidebar();
}

/** last-activity time of a session in ms; falls back to file mtime */
function sessionLastMs(s) {
  const t = s.lastTimestamp ? Date.parse(s.lastTimestamp) : NaN;
  return isNaN(t) ? s.mtime || 0 : t;
}

/** true when the sidebar filter matches a session's title/name (and, for flat
 *  cross-workspace lists, its workspace path) */
function sessionMatches(s, filter, { includeCwd = true } = {}) {
  return (
    !filter ||
    (s.name || "").toLowerCase().includes(filter) ||
    (s.title || "").toLowerCase().includes(filter) ||
    (includeCwd && (s.cwd || "").toLowerCase().includes(filter))
  );
}

/** Tags the user folded shut, read once from localStorage */
function closedFollowupTags() {
  try {
    const arr = JSON.parse(localStorage.getItem(FOLLOWUP_TAGS_CLOSED_KEY) || "[]");
    return new Set(Array.isArray(arr) ? arr.filter((t) => typeof t === "string") : []);
  } catch {
    return new Set();
  }
}

function setFollowupTagClosed(tag, closed) {
  if (closed) state.followupTagsClosed.add(tag);
  else state.followupTagsClosed.delete(tag);
  localStorage.setItem(FOLLOWUP_TAGS_CLOSED_KEY, JSON.stringify([...state.followupTagsClosed]));
}

/** Filter match for a follow-up: its title, the session it came from, and the
 *  tags it is filed under. A tag is why the user can find the branch, so typing
 *  it into the one filter box has to reach the follow-ups inside it. */
function followupMatches(f, filter) {
  return (
    !filter ||
    (f.title || "").toLowerCase().includes(filter) ||
    (f.sessionTitle || "").toLowerCase().includes(filter) ||
    followupTagsOf(f).some((t) => t.toLowerCase().includes(filter))
  );
}

/** Group key for the follow-ups that carry no tag. A NUL byte cannot be typed
 *  into the tag input, so no real tag can ever collide with it. */
const UNTAGGED = "\u0000untagged";

/** Group follow-ups by tag for the sidebar tree, so a follow-up filed under two
 *  tags appears under both. Groups are alphabetical with "Untagged" last — it is
 *  the leftovers pile, not a subject — and each group keeps the list's own
 *  newest-first order. */
function followupTree(followups) {
  const groups = new Map();
  const ensure = (tag) => {
    let g = groups.get(tag);
    if (!g) groups.set(tag, (g = { tag, items: [] }));
    return g;
  };
  for (const f of followups) {
    const tags = followupTagsOf(f);
    if (!tags.length) ensure(UNTAGGED).items.push(f);
    else for (const tag of tags) ensure(tag).items.push(f);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.tag === UNTAGGED) return 1; // the leftovers pile goes last
    if (b.tag === UNTAGGED) return -1;
    return a.tag.localeCompare(b.tag, undefined, { sensitivity: "base" });
  });
}

/** Sidebar display of a row's tags: the first few as chips and a "+N" for the
 *  rest, because a row is one line of filing information, not the whole list */
const ROW_TAGS_MAX = 3;

function rowTagChips(tags) {
  const shown = tags.slice(0, ROW_TAGS_MAX);
  const rest = tags.length - shown.length;
  return el(
    "div",
    { class: "s-tags" },
    ...shown.map((t) => el("span", { class: "s-tag", text: t })),
    rest > 0 ? el("span", { class: "s-tag more", title: tags.join(", "), text: `+${rest}` }) : null
  );
}

/** Every tag already in use, for the add-tag input's suggestions: filing is
 *  only useful when the second follow-up can reach the branch the first one
 *  created, and typing a name from memory is how near-duplicates appear. */
function knownFollowupTags() {
  const byKey = new Map();
  for (const f of state.followups) {
    for (const t of Array.isArray(f.tags) ? f.tags : []) {
      if (!t) continue;
      const key = t.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, t);
    }
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

function followupTagsOf(rec) {
  return Array.isArray(rec?.tags) ? rec.tags.filter(Boolean) : [];
}

/** One removable chip per tag of the open follow-up */
function followupTagChips(rec) {
  return followupTagsOf(rec).map((t) =>
    el(
      "span",
      { class: "s-tag fu-tag" },
      el("span", { text: t }),
      el("button", {
        class: "fu-tag-remove",
        title: `Remove the tag "${t}"`,
        "aria-label": `Remove the tag ${t}`,
        text: "✕",
        onclick: () => updateFollowupTags(rec, followupTagsOf(rec).filter((x) => x !== t)),
      })
    )
  );
}

/** Suggestions for the add-tag input, minus the tags this follow-up already
 *  carries: offering a name that does nothing is noise, not help. */
function followupTagSuggestions(rec) {
  const have = new Set(followupTagsOf(rec).map((t) => t.toLowerCase()));
  return knownFollowupTags()
    .filter((t) => !have.has(t.toLowerCase()))
    .map((t) => el("option", { value: t }));
}

/** The tag bar of the open follow-up: one chip per tag, each removable, plus an
 *  input that files the follow-up under a new one. Tags are saved on the spot
 *  rather than with the body edit — a tag is filing, not prose, and the sidebar
 *  tree is the thing it changes. */
function followupTagBar(rec) {
  const input = el("input", {
    class: "fu-tag-input",
    id: "fu-tag-input",
    list: "fu-tag-suggestions",
    placeholder: "add a tag…",
    "aria-label": "Add a tag",
    maxlength: "40",
  });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return; // IME candidate confirmation
    if (e.key !== "Enter" && e.key !== ",") return;
    e.preventDefault();
    e.stopPropagation(); // Enter must not reach the document-level send/close handlers
    addFollowupTag(rec, input);
  });
  return el(
    "div",
    { class: "fu-tags", id: "fu-tags" },
    el("span", { class: "fu-tags-label", text: "Tags" }),
    el("span", { class: "fu-tag-chips", id: "fu-tag-chips" }, ...followupTagChips(rec)),
    input,
    el("datalist", { id: "fu-tag-suggestions" }, ...followupTagSuggestions(rec))
  );
}

/** Repaint the chips and the suggestions in place. The input is deliberately
 *  left alone: a saved tag must not take focus (or a part-typed next tag) away
 *  from the field the user is still working in, and a body edit in progress
 *  must survive a tag change. */
function repaintFollowupTagBar(rec) {
  $("#fu-tag-chips")?.replaceChildren(...followupTagChips(rec));
  const dl = $("#fu-tag-suggestions");
  if (dl) dl.replaceChildren(...followupTagSuggestions(rec));
}

function addFollowupTag(rec, input) {
  // a leading "#" is how people write a tag, but the chip is the tag itself
  const tag = input.value.replace(/^#+/, "").replace(/\s+/g, " ").trim().slice(0, 40);
  input.value = "";
  if (!tag) return;
  const tags = followupTagsOf(rec);
  if (tags.some((t) => t.toLowerCase() === tag.toLowerCase())) return;
  updateFollowupTags(rec, [...tags, tag]);
}

/** Serialises writes per follow-up: two quick presses used to race, and the
 *  slower one could land last and undo the other. A chain makes the last press
 *  the last write. */
const followupTagWrites = new Map();

function queueFollowupTagWrite(id, task) {
  const prev = followupTagWrites.get(id) || Promise.resolve();
  const next = prev.then(task, task);
  followupTagWrites.set(
    id,
    next.catch(() => {})
  );
  return next;
}

/** Show a tag list on the open document without waiting for the server, and
 *  keep the object the sidebar reads in step with it. */
function setFollowupTagsLocally(rec, tags) {
  rec.tags = tags;
  if (state.openFollowup && state.openFollowup.id === rec.id) state.openFollowup.tags = tags;
  repaintFollowupTagBar(rec);
}

/** PATCH just the tags. The chips repaint immediately — filing is local until
 *  the server disagrees — and each queued write sends the list it was asked
 *  for, not whatever the record holds when its turn comes: reading at send time
 *  let a later press overwrite an earlier one's payload. Only the newest write
 *  may adopt the server's echo (which normalises whitespace and duplicates), so
 *  a slow reply cannot undo the tag the user pressed after it. */
function updateFollowupTags(rec, tags) {
  const desired = tags.slice();
  const before = followupTagsOf(rec);
  setFollowupTagsLocally(rec, desired);
  return queueFollowupTagWrite(rec.id, async () => {
    try {
      const data = await api(`/api/followups/${encodeURIComponent(rec.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tags: desired }),
      });
      const saved = data.followup;
      if (saved && rec.tags === desired) {
        setFollowupTagsLocally(rec, followupTagsOf(saved));
        await loadFollowups();
      }
    } catch (err) {
      // put the chips back the way they were: a tag that did not save must not
      // keep looking filed in the tree. A newer press owns the state by now, so
      // leave that one alone.
      if (rec.tags === desired) setFollowupTagsLocally(rec, before);
      toast(`could not save tags: ${err.message}`, "error");
    }
  });
}

/** One sidebar row for a saved follow-up: its title, its other tags, the
 *  workspace it came from, when it was kept, and a delete control. Opening it
 *  reads one JSON file — no session is loaded and no pi process is involved.
 *  `omitTag` drops the tag of the branch the row sits under: repeating it on
 *  every row of that branch says nothing the branch header has not said. */
function followupRow(f, { omitTag = null } = {}) {
  const active = state.openFollowup?.id === f.id;
  const repo = wsLabel(f.cwd) || "(no workspace)";
  const tags = followupTagsOf(f).filter((t) => t !== omitTag);
  return el(
    "div",
    {
      class: `session-item ${active ? "active" : ""}`,
      tabindex: "0",
      title: `${f.title}\n${f.sessionTitle || f.sessionFile || ""}`,
      onclick: () => openFollowup(f.id),
      onkeydown: onActivate(() => openFollowup(f.id)),
    },
    el(
      "div",
      { class: "s-title" },
      el("span", { class: "s-title-text", text: f.title || "(untitled follow-up)" })
    ),
    tags.length ? rowTagChips(tags) : null,
    el("div", { class: "s-repo", title: f.cwd || repo, text: repo }),
    el(
      "div",
      { class: "s-meta" },
      el("span", { text: fmtDate(f.createdAt) }),
      el("span", { text: `${fmtNum(f.chars || 0)} chars` }),
      el("button", {
        class: "s-delete",
        title: "Delete this follow-up",
        "aria-label": "Delete this follow-up",
        text: "✕",
        onclick: (e) => {
          // the row itself opens the follow-up; the delete control must not
          e.stopPropagation();
          deleteFollowup(f.id);
        },
        onkeydown: (e) => e.stopPropagation(),
      })
    )
  );
}

/** A tree branch: the tag, how many follow-ups sit under it, and a caret that
 *  folds it. The caret is a real button so the branch is keyboard-operable; the
 *  header row is not a drop target or a link — it only folds. Untagged renders
 *  as a plain heading: it is not a subject the user chose, and there is nowhere
 *  to file its entries away to, so folding it would only hide work. */
function followupTagGroup({ tag, items }) {
  const untagged = tag === UNTAGGED;
  const label = untagged ? "Untagged" : tag;
  const open = untagged || !state.followupTagsClosed.has(tag);
  return el(
    "div",
    { class: "fu-group" },
    untagged
      ? el(
          "div",
          { class: "fu-group-head untagged", title: "Follow-ups with no tag" },
          el("span", { class: "fu-group-name", text: label }),
          el("span", { class: "fu-group-count", text: String(items.length) })
        )
      : el(
          "button",
          {
            class: "fu-group-head",
            "aria-expanded": String(open),
            title: `Follow-ups tagged "${tag}"`,
            onclick: () => {
              setFollowupTagClosed(tag, open);
              renderSidebar();
            },
          },
          el("span", { class: `fu-caret${open ? " open" : ""}`, "aria-hidden": "true", text: "›" }),
          el("span", { class: "fu-group-name", text: label }),
          el("span", { class: "fu-group-count", text: String(items.length) })
        ),
    open ? el("div", { class: "fu-group-items" }, ...items.map((f) => followupRow(f, { omitTag: untagged ? null : tag }))) : null
  );
}

async function loadFollowups() {
  try {
    const data = await api("/api/followups");
    state.followups = Array.isArray(data.followups) ? data.followups : [];
    // the list is what the Follow-up controls read, so a fresh copy (boot, a
    // delete from another tab's sidebar) has to reach the turns on screen
    syncFollowupControls();
    if (state.sidebarTab === "followups") renderSidebar();
  } catch (err) {
    console.error(err);
  }
}

/** The saved follow-up kept from this turn, if any. The id the save returned is
 *  remembered on the item, so a turn's own save is found even if the list has
 *  not been reloaded yet; the fallback matches the stored record by session
 *  file plus the turn's timestamp, which is what makes the control still read
 *  as "kept" after a reload. */
function savedFollowupOf(item) {
  if (item.followupId) {
    const byId = state.followups.find((f) => f.id === item.followupId);
    if (byId) return byId;
  }
  if (!item.ts || !state.followups.length) return null;
  const file = state.sessionFile || null;
  return state.followups.find((f) => f.ts === item.ts && (f.sessionFile || null) === file) || null;
}

/** Press the Follow-up control: keep this turn's answer the first time, take it
 *  back the second. A press while the request is in flight is dropped: the
 *  toggle invites a double click, and two POSTs would leave two copies of the
 *  same summary. */
function toggleFollowup(item) {
  if (item.followupBusy) return;
  const saved = savedFollowupOf(item);
  if (saved) unsaveFollowup(item, saved);
  else saveFollowup(item);
}

/** The Follow-up control reads state.followups, so a save, an unsave or a
 *  delete from the sidebar has to be reflected on the turns already on screen.
 *  Their state is patched in place rather than re-rendering the transcript: a
 *  full re-render would throw away the node the click came from and can move
 *  the reader's scroll position. */
function syncFollowupControls() {
  let rerender = false;
  for (const it of state.items) {
    if (it.kind !== "assistant" || it.streaming || !it.node) continue;
    const saved = savedFollowupOf(it);
    const btn = it.node.querySelector(".turn-action.followup-toggle");
    if (!btn) {
      // a turn that was rendered without the control now has something to
      // offer (only reachable when the list arrived after the turn did)
      if (saved) {
        it.dirty = true;
        rerender = true;
      }
      continue;
    }
    btn.classList.toggle("kept", !!saved);
    btn.setAttribute("aria-pressed", String(!!saved));
    btn.title = saved
      ? "Saved to Follow-ups — press again to remove it"
      : "Save this summary to Follow-ups — readable later without loading the session";
  }
  if (rerender) scheduleRender();
}

/** Keep one turn's answer as a follow-up. The text stored is the same Markdown
 *  the transcript rendered, so reopening it needs neither pi nor the session.
 *  The id is kept on the item so a turn's own save is unambiguous even when two
 *  turns of the same session end in the same millisecond. */
async function saveFollowup(item) {
  const text = answerTextOf(item);
  if (!text) return;
  const prompt = promptOfRun(item);
  const promptLine = prompt ? (parseSkillBlock(prompt.text)?.userMessage || prompt.text || "").replace(/\s+/g, " ").trim() : "";
  const meta = currentSessionMeta();
  const title = promptLine ? truncate(promptLine, 90) : (state.sessionName || meta?.title || "Follow-up");
  item.followupBusy = true;
  try {
    const data = await api("/api/followups", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title,
        text,
        ts: item.ts || null,
        cwd: state.workspace || meta?.cwd || state.cwd || null,
        sessionFile: state.sessionFile || null,
        sessionTitle: state.sessionName || meta?.title || null,
      }),
    });
    item.followupId = data.followup?.id || null;
    // loadFollowups() re-reads the list the control reads and re-syncs it
    await loadFollowups();
    toast("saved to Follow-ups — press Follow-up again to remove it");
  } catch (err) {
    toast(`could not save follow-up: ${err.message}`, "error");
  } finally {
    item.followupBusy = false;
  }
}

/** Un-keep the follow-up saved from this turn: the button is a toggle, so a
 *  second press on the same turn removes what the first press stored. */
async function unsaveFollowup(item, saved) {
  item.followupBusy = true;
  try {
    if (!(await deleteFollowup(saved.id, { quiet: true }))) return;
    item.followupId = null;
    toast("removed from Follow-ups");
  } finally {
    item.followupBusy = false;
  }
}

/** Delete one saved follow-up. Returns false when the server refused, so a
 *  caller that also has on-screen state to update does not clear it on a
 *  delete that did not happen. */
async function deleteFollowup(id, { quiet = false } = {}) {
  try {
    const res = await fetch(`/api/followups/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok) throw new Error(`server said ${res.status}`);
  } catch (err) {
    toast(`could not delete follow-up: ${err.message}`, "error");
    return false;
  }
  if (state.openFollowup?.id === id) closeFollowup();
  // loadFollowups() re-reads the list the Follow-up controls read and re-syncs them
  await loadFollowups();
  if (!quiet) toast("follow-up deleted");
  return true;
}

/** One sidebar row for a session. `showWorkspace` picks the timestamp that
 *  reads best in a flat list (last activity) versus a workspace-scoped one
 *  (the session's own last timestamp).
 *
 *  Three blocks: a title of up to two lines, then the repository on a line of
 *  its own, then the metadata. The repository used to share its line with the
 *  date and message count, which cut long `owner/name` pairs to an unusable
 *  stub; the title used to be a single ellipsized line, which hid the subject
 *  of most sessions. */
function sessionRow(s, { showWorkspace = false } = {}) {
  const active = s.file === state.sessionFile;
  const repo = wsLabel(s.cwd) || "(unknown)";
  return el(
    "div",
    {
      class: `session-item ${active ? "active" : ""}`,
      tabindex: "0",
      title: `${s.cwd || ""}\n${s.name || s.title || ""}`,
      onclick: () => switchSession(s.file, s.cwd),
      onkeydown: onActivate(() => switchSession(s.file, s.cwd)),
    },
    el(
      "div",
      { class: "s-title" },
      s.active ? el("span", { class: `s-dot${s.streaming ? " streaming" : ""}`, title: s.streaming ? "running in background" : "open in background" }) : null,
      el("span", { class: "s-title-text", text: s.name || s.title || "(untitled)" })
    ),
    el("div", { class: "s-repo", title: s.cwd || repo, text: repo }),
    el(
      "div",
      { class: "s-meta" },
      el("span", { text: fmtDate(showWorkspace ? sessionLastMs(s) : s.lastTimestamp ? Date.parse(s.lastTimestamp) : s.mtime) }),
      el("span", { text: `${s.messages} msg` }),
      s.cost ? el("span", { text: fmtCost(s.cost) }) : null
    )
  );
}

function renderSidebar() {
  const list = $("#session-list");
  list.innerHTML = "";
  const filter = $("#session-filter").value.trim().toLowerCase();
  const crumb = $("#sidebar-crumb");

  // view tabs: "recent" (flat, all workspaces), "workspaces" (two-level),
  // "followups" (saved summaries, grouped by tag)
  const tab = state.sidebarTab;
  for (const name of SIDEBAR_TABS) {
    const btn = $(`#tab-${name}`);
    btn.classList.toggle("active", tab === name);
    btn.setAttribute("aria-selected", String(tab === name));
  }

  if (tab === "followups") {
    // a tree of saved summaries: one branch per tag, each row opening its own
    // file — no session is loaded and no pi process is involved
    crumb.classList.add("hidden");
    const hits = state.followups.filter((f) => !filter || followupMatches(f, filter));
    for (const group of followupTree(hits)) list.append(followupTagGroup(group));
    if (!hits.length) {
      list.append(
        el("div", {
          class: "list-empty",
          text: state.followups.length
            ? "No follow-ups match"
            : "No follow-ups yet — open a summary and press Follow-up",
        })
      );
    }
    return;
  }

  if (tab === "recent") {
    // flat list: every session, most recent first, workspace shown as a chip
    crumb.classList.add("hidden");
    const all = state.sessions
      .filter((s) => sessionMatches(s, filter))
      .sort((a, b) => sessionLastMs(b) - sessionLastMs(a));
    for (const s of all) list.append(sessionRow(s, { showWorkspace: true }));
    if (!all.length) list.append(el("div", { class: "list-empty", text: "No sessions yet" }));
    return;
  }

  if (state.workspace == null) {
    // level 1: workspaces
    crumb.classList.add("hidden");
    const ws = workspaces().filter((w) => !filter || w.name.toLowerCase().includes(filter) || w.cwd.toLowerCase().includes(filter));
    for (const w of ws) {
      list.append(
        el(
          "div",
          {
            class: "ws-item",
            tabindex: "0",
            title: w.cwd,
            onclick: () => selectWorkspace(w.cwd),
            onkeydown: onActivate(() => selectWorkspace(w.cwd)),
          },
          el("div", { class: "ws-icon", "aria-hidden": "true", text: (w.name[0] || "?").toUpperCase() }),
          el(
            "div",
            { class: "ws-info" },
            el(
              "div",
              { class: "ws-name-row" },
              el("span", { class: "ws-name", text: w.name }),
              w.cwd === state.cwd ? el("span", { class: "ws-here", text: "here" }) : null
            ),
            el("div", { class: "ws-meta", text: `${w.sessions.length} session${w.sessions.length === 1 ? "" : "s"} · ${fmtDate(w.last)}` })
          )
        )
      );
    }
    if (!ws.length) list.append(el("div", { class: "list-empty", text: "No workspaces match" }));
    return;
  }

  // level 2: sessions of the selected workspace
  crumb.classList.remove("hidden");
  $("#crumb-name").textContent = wsLabel(state.workspace);
  $("#crumb-name").title = state.workspace;
  const inWs = state.sessions
    .filter((s) => (s.cwd || "(unknown)") === state.workspace)
    .filter((s) => sessionMatches(s, filter, { includeCwd: false }));
  for (const s of inWs) list.append(sessionRow(s));
  if (!inWs.length) list.append(el("div", { class: "list-empty", text: "No sessions here yet — use the new-session button" }));
}

// ---------------------------------------------------------------------------
// follow-up view
// ---------------------------------------------------------------------------
// A saved summary is a document, not a transcript: it is rendered from one JSON
// file into the main column, with the composer hidden and no agent attached.
// Nothing about it needs pi — that is the point, a follow-up opens instantly.
function renderFollowup(rec) {
  const view = $("#followup-view");
  const editing = state.followupEditing;
  const head = el(
    "div",
    { class: "fu-head" },
    el(
      "button",
      {
        class: "fu-back",
        // while editing, leaving would silently drop the typed title and body,
        // so Back discards the edit first and a second press leaves
        title: editing ? "Discard the edit (Esc)" : "Back to the session (Esc)",
        onclick: () => (editing ? cancelFollowupEdit() : closeFollowup()),
      },
      el("span", { class: "fu-back-arrow", text: "←" }),
      el("span", { text: "Back" })
    ),
    editing
      ? el("input", {
          class: "fu-title-input",
          id: "fu-title-input",
          value: rec.title || "",
          placeholder: "(untitled follow-up)",
          "aria-label": "Follow-up title",
          maxlength: "300",
          onkeydown: (e) => onFollowupEditKey(e, rec),
        })
      : el("div", { class: "fu-title", text: rec.title || "(untitled follow-up)" }),
    el(
      "div",
      { class: "fu-meta" },
      el("span", { text: fmtDate(rec.createdAt) }),
      rec.cwd ? el("span", { text: wsLabel(rec.cwd), title: rec.cwd }) : null
    ),
    followupTagBar(rec),
    editing
      ? el(
          "div",
          { class: "fu-actions" },
          el("button", {
            class: "turn-action primary",
            title: "Save title and body (Cmd/Ctrl+Enter)",
            onclick: () => commitFollowupEdit(rec),
          }, el("span", { text: "Save" })),
          el("button", {
            class: "turn-action",
            title: "Discard changes (Esc)",
            onclick: () => cancelFollowupEdit(),
          }, el("span", { text: "Cancel" }))
        )
      : el(
          "div",
          { class: "fu-actions" },
          el("button", {
            class: "turn-action",
            title: "Copy as rich text (Markdown on the clipboard too)",
            onclick: async () => {
              toast((await copyRichText(rec.text)) ? "copied as rich text" : "copy failed", "info");
            },
          }, el("span", { class: "turn-action-icon", html: COPY_ICON }), el("span", { text: "Copy" })),
          el("button", {
            class: "turn-action",
            title: "Copy as Slack mrkdwn — paste straight into a message",
            onclick: async () => {
              toast((await copySlackText(rec.text)) ? "copied as Slack text" : "copy failed", "info");
            },
          }, el("span", { class: "turn-action-icon", html: SLACK_ICON }), el("span", { text: "Slack" })),
          el("button", {
            class: "turn-action",
            title: "Edit the title and the summary text",
            onclick: () => startFollowupEdit(rec),
          }, el("span", { class: "turn-action-icon", html: EDIT_ICON }), el("span", { text: "Edit" })),
          el("button", {
            class: "turn-action",
            title: "Open the session this summary came from",
            onclick: () => openFollowupSession(rec),
          }, el("span", { text: "Open session" })),
          el("button", {
            class: "turn-action danger",
            title: "Delete this follow-up",
            onclick: () => deleteFollowup(rec.id),
          }, el("span", { text: "Delete" }))
        )
  );
  if (editing) {
    // Markdown source, not rendered output: the stored text is what a later
    // open re-renders, so editing the source is the only edit that survives
    const area = el("textarea", {
      class: "fu-body-input",
      id: "fu-body-input",
      "aria-label": "Follow-up text (Markdown)",
      spellcheck: "false",
    });
    area.value = rec.text || "";
    area.addEventListener("keydown", (e) => onFollowupEditKey(e, rec));
    view.replaceChildren(head, area);
    setTimeout(() => {
      area.focus();
      area.setSelectionRange(area.value.length, area.value.length);
      area.scrollTop = 0;
    }, 0);
  } else {
    const body = el("div", { class: "assistant-text fu-body" });
    // renderMarkdown escapes the source text up front; htmlFragment keeps the
    // result off innerHTML, exactly as the transcript does
    body.replaceChildren(...htmlFragment(renderMarkdown(rec.text || "")));
    hydrateMermaid(body);
    view.replaceChildren(head, body);
  }
}

/** Edit in place rather than in a dialog: the summary is the thing being
 *  changed, so it has to stay on screen while the title and body are typed. */
function startFollowupEdit(rec) {
  state.followupEditing = true;
  renderFollowup(rec);
}

function cancelFollowupEdit() {
  if (!state.followupEditing) return;
  state.followupEditing = false;
  if (state.openFollowup) renderFollowup(state.openFollowup);
}

/** Esc cancels the edit rather than leaving the follow-up, and Cmd/Ctrl+Enter
 *  saves. Escape is stopped here so the document-level handler — which closes
 *  the follow-up — never sees it. */
function onFollowupEditKey(e, rec) {
  if (e.isComposing || e.keyCode === 229) return; // IME candidate confirmation
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    cancelFollowupEdit();
    return;
  }
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    e.stopPropagation();
    commitFollowupEdit(rec);
  }
}

/** Persist the title and Markdown body, then re-render the document and the
 *  sidebar row from what the server stored. */
async function commitFollowupEdit(rec) {
  const titleEl = $("#fu-title-input");
  const bodyEl = $("#fu-body-input");
  const title = (titleEl?.value || "").trim();
  const text = bodyEl?.value ?? "";
  if (!text.trim()) {
    toast("a follow-up needs some text", "error");
    bodyEl?.focus();
    return;
  }
  let saved;
  try {
    const data = await api(`/api/followups/${encodeURIComponent(rec.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, text }),
    });
    saved = data.followup;
  } catch (err) {
    toast(`could not save follow-up: ${err.message}`, "error");
    return;
  }
  state.followupEditing = false;
  state.openFollowup = saved;
  renderFollowup(saved);
  renderHeader();
  await loadFollowups();
  toast("follow-up updated");
}

/** Show one saved follow-up in the main column. The transcript is hidden, not
 *  destroyed: its items and scroll offset stay, so returning to a session is
 *  as cheap as showing it again. */
async function openFollowup(id) {
  let rec;
  try {
    const data = await api(`/api/followups/${encodeURIComponent(id)}`);
    rec = data.followup;
  } catch (err) {
    toast(`could not open follow-up: ${err.message}`, "error");
    return;
  }
  if (!rec) return;
  state.openFollowup = rec;
  state.followupEditing = false;
  renderFollowup(rec);
  $("#followup-view").classList.remove("hidden");
  // the library is the other full-page view of these same records: showing a
  // document means leaving whichever of the two was up, not stacking them
  $("#library").classList.add("hidden");
  $("#transcript-wrap").classList.add("hidden");
  $("#composer-dock").classList.add("hidden");
  $("#followup-view").scrollTop = 0;
  renderHeader();
  syncHash();
  renderSidebar();
}

function closeFollowup() {
  if (!state.openFollowup) return;
  const backToLibrary = state.followupFromLibrary;
  state.openFollowup = null;
  state.followupEditing = false;
  state.followupFromLibrary = false;
  $("#followup-view").classList.add("hidden");
  // Back goes where the reader came from: a card in the library returns to the
  // library (with its filters and scroll intact), a sidebar row to the session
  if (backToLibrary && state.library.open) {
    $("#library").classList.remove("hidden");
    renderHeader();
    syncHash();
    renderSidebar();
    renderLibrary();
    return;
  }
  $("#transcript-wrap").classList.remove("hidden");
  $("#composer-dock").classList.remove("hidden");
  renderHeader();
  syncHash();
  renderSidebar();
  inputEl.focus();
}

/** Jump from a follow-up to the session it was saved from, when that file still
 *  exists and the sidebar knows it. */
async function openFollowupSession(rec) {
  const file = rec.sessionFile;
  if (!file) {
    toast("this follow-up did not record a session file", "error");
    return;
  }
  if (!state.sessions.some((s) => s.file === file)) {
    toast("the session this follow-up came from is no longer on disk", "error");
    return;
  }
  closeFollowup();
  await switchSession(file, rec.cwd || undefined);
}

// ---------------------------------------------------------------------------
// Follow-ups library
// ---------------------------------------------------------------------------
// The sidebar's Follow-ups tab is a filing cabinet: one 280px column, a tree by
// tag, and one document at a time in the main column. It answers "open the
// summary I have in mind" and cannot answer "what have I kept?" — 35 rows where
// a tag has to be read off a chip and no body is ever visible.
//
// This is that second page: the whole corpus at once in the main column, three
// layouts over one filter bar, and a search that reaches the bodies (the server
// matches them; see listFollowups). Same records, no second store: opening a
// card leaves for the document page, and Back returns here rather than to the
// transcript, because that is where the reader came from.

const LIB_VIEW_KEY = "piweb-library-view";
const LIB_VIEWS = ["grid", "split", "grouped"];
const LIB_GROUPS = ["tag", "repo", "month"];
const LIB_TAGS_CLOSED_KEY = "piweb-library-groups-closed";
/** the split layout's dragged list width, and the two floors that keep each
 *  side usable: a 320px list still shows a title and its tag, a 420px preview
 *  still reads as a column of prose */
const LIB_SPLIT_WIDTH_KEY = "piweb-library-split-width";
const LIB_SPLIT_MIN_ROWS = 260;
const LIB_SPLIT_MIN_PREVIEW = 420;
/** the group key for summaries filed under no tag. A NUL cannot be typed into
 *  the tag input, so no real tag can collide with it. */
const LIB_UNTAGGED = "\u0000untagged";
const DAY_MS = 86400000;
/** window sizes the 时间 facet offers, and the label each one gets */
const LIB_TIME_WINDOWS = [
  { days: 7, label: "Last 7 days" },
  { days: 30, label: "Last 30 days" },
  { days: 90, label: "Last 90 days" },
];

/** every library filter in one place. Sets, not single values: "Intelligence in
 *  obsidian/*" is a real question and a radio cannot ask it. */
state.library = {
  open: false,
  view: LIB_VIEWS.includes(localStorage.getItem(LIB_VIEW_KEY)) ? localStorage.getItem(LIB_VIEW_KEY) : "grid",
  q: "",
  tags: new Set(),
  repos: new Set(),
  days: 0, // 0 = any time
  grouping: "tag",
  /** summaries the last query matched, newest first; the server has already
   *  narrowed them, so this is what the facets then filter in the browser */
  items: [],
  /** id -> the full record, for the split layout's preview. The list carries
   *  metadata only, so a body is read once per summary and kept for the visit. */
  full: new Map(),
  /** id of the summary shown in the split layout's preview */
  openId: null,
  /** group keys folded shut, per grouping dimension (tag:name, repo:path, ...) */
  closed: closedLibraryGroups(),
  /** id of the facet menu the reader has open, across re-renders. Rendering
   *  rebuilds the bar, so without this every tick closed the menu and a
   *  multi-select filter became one filter per open. */
  openMenu: null,
  /** true while a query is in flight, so a keystroke cannot render the previous
   *  result set and look like the query was ignored */
  loading: false,
};

function closedLibraryGroups() {
  try {
    const arr = JSON.parse(localStorage.getItem(LIB_TAGS_CLOSED_KEY) || "[]");
    return new Set(Array.isArray(arr) ? arr.filter((k) => typeof k === "string") : []);
  } catch {
    return new Set();
  }
}

function setLibraryGroupClosed(key, closed) {
  if (closed) state.library.closed.add(key);
  else state.library.closed.delete(key);
  localStorage.setItem(LIB_TAGS_CLOSED_KEY, JSON.stringify([...state.library.closed]));
}

/** The library's visible summaries: the query the server answered, narrowed by
 *  the facets the reader set. Facets are applied here rather than server-side
 *  because they come from the metadata the page already holds, so ticking a tag
 *  repaints without a round-trip. */
function libraryItems() {
  const { tags, repos, days } = state.library;
  const cutoff = days ? Date.now() - days * DAY_MS : 0;
  return state.library.items.filter((f) => {
    if (tags.size) {
      const mine = f.tags && f.tags.length ? f.tags : [LIB_UNTAGGED];
      if (![...tags].some((t) => mine.includes(t))) return false;
    }
    if (repos.size && !repos.has(f.cwd || "")) return false;
    if (cutoff && (f.createdAt || 0) < cutoff) return false;
    return true;
  });
}

/** A query fragment as text nodes, with each occurrence wrapped in <mark>. Built
 *  from DOM nodes rather than innerHTML: the query is user input and the
 *  summary's own text is not markup at this point. */
function highlighted(text, q) {
  const s = String(text ?? "");
  if (!q) return [document.createTextNode(s)];
  const needle = q.toLowerCase();
  const out = [];
  let at = 0;
  for (;;) {
    const i = s.toLowerCase().indexOf(needle, at);
    if (i < 0) break;
    if (i > at) out.push(document.createTextNode(s.slice(at, i)));
    out.push(el("mark", { class: "lib-hit", text: s.slice(i, i + q.length) }));
    at = i + q.length;
  }
  if (at < s.length) out.push(document.createTextNode(s.slice(at)));
  return out;
}

/** Two-level workspace name, the same shape the sidebar rows use ("obsidian/…") */
function libraryRepoLabel(cwd) {
  return wsLabel(cwd) || "(no workspace)";
}

function libraryWhenLabel(ms) {
  if (!ms) return "";
  const age = Date.now() - ms;
  if (age < 60000) return "just now";
  if (age < DAY_MS) return `${Math.max(1, Math.round(age / 3600000))}h ago`;
  if (age < 7 * DAY_MS) return `${Math.round(age / DAY_MS)}d ago`;
  return fmtDate(ms);
}

/** Card footer: where it came from, when, and how big it is — the three things
 *  that separate two summaries with similar titles. */
function libraryCardFooter(f) {
  return el(
    "footer",
    {},
    el("span", { class: "repo", title: f.cwd || "", text: libraryRepoLabel(f.cwd) }),
    el("span", { text: "·" }),
    el("span", { text: libraryWhenLabel(f.createdAt) }),
    el("span", { class: "right", text: `${fmtNum(f.chars || 0)} chars` })
  );
}

function libraryTagChips(f, { max = 0 } = {}) {
  const tags = followupTagsOf(f);
  if (!tags.length) return el("div", { class: "lib-tags" }, el("span", { class: "s-tag lib-untagged", text: "untagged" }));
  const shown = max ? tags.slice(0, max) : tags;
  const rest = tags.length - shown.length;
  return el(
    "div",
    { class: "lib-tags" },
    ...shown.map((t) => el("span", { class: "s-tag", text: t })),
    rest > 0 ? el("span", { class: "s-tag more", title: tags.join(", "), text: `+${rest}` }) : null
  );
}

/** One card. `selectable` adds the split layout's selected outline. The excerpt
 *  and the snippet are mutually exclusive on purpose: the snippet is the reason
 *  the summary matched, so showing the opening paragraph instead would hide it. */
function libraryCard(f, { selectable = false } = {}) {
  const q = state.library.q;
  return el(
    "article",
    {
      class: `lib-card${selectable && state.library.openId === f.id ? " selected" : ""}`,
      "data-id": f.id,
      tabindex: "0",
      title: f.sessionTitle || f.title || "",
      onclick: () => openLibraryFollowup(f.id),
      onkeydown: onActivate(() => openLibraryFollowup(f.id)),
    },
    el("h3", {}, ...highlighted(f.title || "(untitled follow-up)", q)),
    // The lead is one fixed-height slot whether it holds an excerpt or a search
    // snippet: the two are different lengths (4 prose lines vs 3 in a tinted
    // box), and letting them size the card is what made a grid row ragged.
    el(
      "div",
      { class: "lib-lead" },
      f.snippet
        ? el("div", { class: "lib-snippet" }, ...highlighted(f.snippet, q))
        : el("p", { class: "lib-excerpt" }, ...highlighted(f.excerpt || "", q))
    ),
    libraryTagChips(f, { max: 4 }),
    libraryCardFooter(f)
  );
}

function libraryEmpty() {
  const any = state.followups.length;
  return el(
    "div",
    { class: "lib-empty" },
    any ? "Nothing matches these filters" : "No follow-ups yet — open a summary in a session and press Follow-up",
    el("div", {
      class: "lib-empty-tip",
      text: any ? "Try removing a filter, or search a word from the body." : "Only saved summaries appear here; sessions stay where they are.",
    })
  );
}

/** ---- layout 1: cards ---- */
function renderLibraryGrid(items) {
  if (!items.length) return libraryEmpty();
  return el("div", { class: "lib-scroll" }, el("div", { class: "lib-grid" }, ...items.map((f) => libraryCard(f))));
}

/** ---- layout 2: list + preview ---- */
function libraryPreview(f) {
  const box = el("div", { class: "lib-pv" });
  const body = el("div", { class: "assistant-text lib-pv-body" });
  // the preview is a reading surface, so it renders through the transcript's own
  // Markdown path — the same escaping, the same code blocks, the same diagrams
  box.append(
    el(
      "div",
      { class: "lib-pv-head" },
      el("div", { class: "lib-pv-title" }, ...highlighted(f.title || "(untitled follow-up)", state.library.q)),
      el(
        "div",
        { class: "lib-pv-meta" },
        el("span", { text: fmtDate(f.createdAt) }),
        el("span", { text: libraryRepoLabel(f.cwd), title: f.cwd || "" }),
        el("span", { text: `${fmtNum(f.chars || 0)} chars` }),
        f.sessionTitle ? el("span", { text: `from: ${f.sessionTitle}`, title: f.sessionFile || "" }) : null
      ),
      libraryTagChips(f)
    )
  );
  body.replaceChildren(...htmlFragment(renderMarkdown(f.text || "")));
  hydrateMermaid(body);
  box.append(body);
  // the preview is read-only: editing stays on the document page, so there is
  // one editor and one place a save can land
  box.append(
    el(
      "div",
      { class: "lib-pv-open" },
      el("button", { class: "turn-action", onclick: () => openLibraryFollowup(f.id) }, el("span", { text: "Open" }))
    )
  );
  return box;
}

/** The split layout keeps the open summary's whole record, including its body:
 *  the list's entries come from the metadata list (no text), so the body is read
 *  on demand — one JSON file, exactly like the document page. */
async function loadLibraryPreview(id) {
  if (!id) return null;
  const cached = state.library.full.get(id);
  if (cached) return cached;
  try {
    const data = await api(`/api/followups/${encodeURIComponent(id)}`);
    const rec = data.followup;
    if (rec) state.library.full.set(id, rec);
    return rec;
  } catch {
    return null;
  }
}

function renderLibrarySplit(items) {
  if (!items.length) return el("div", { class: "lib-scroll" }, libraryEmpty());
  // follow the visible set: a filter that excludes the open summary must not
  // leave its preview on screen with no row to point at
  if (!state.library.openId || !items.some((f) => f.id === state.library.openId)) {
    state.library.openId = items[0].id;
  }
  const openId = state.library.openId;
  const rows = el(
    "div",
    { class: "lib-rows" },
    ...items.map((f) =>
      el(
        "div",
        {
          class: `lib-row${f.id === openId ? " active" : ""}`,
          "data-id": f.id,
          tabindex: "0",
          onclick: () => selectLibraryRow(f.id),
          onkeydown: onActivate(() => selectLibraryRow(f.id)),
        },
        el(
          "div",
          { class: "row-main" },
          el("div", { class: "row-title" }, ...highlighted(f.title || "(untitled follow-up)", state.library.q)),
          el(
            "div",
            { class: "row-sub" },
            ...(followupTagsOf(f).length
              ? followupTagsOf(f).slice(0, 2).map((t) => el("span", { class: "s-tag", text: t }))
              : [el("span", { class: "s-tag lib-untagged", text: "untagged" })]),
            el("span", { text: libraryRepoLabel(f.cwd) })
          )
        ),
        el("span", { class: "row-when", text: libraryWhenLabel(f.createdAt) })
      )
    )
  );
  // the preview paints from whatever record is already in hand, then upgrades to
  // the full body once its file has been read: the list stays responsive and a
  // slow disk never blocks a row click
  const preview = el("div", { class: "lib-preview" });
  // A stored width survives re-renders (every row click rebuilds this layout),
  // and the divider is the same affordance the sidebar's has: a hairline with a
  // wider hit area, double-click to go back to the default split. Below the
  // drawer threshold the layout is a single column, so the width is not applied
  // at all — an inline width there would fight the media query.
  const savedW = Number(localStorage.getItem(LIB_SPLIT_WIDTH_KEY));
  if (savedW > 0 && window.innerWidth > NARROW_WINDOW) rows.style.width = `${savedW}px`;
  const divider = librarySplitDivider(rows);
  const paint = (rec) => {
    preview.replaceChildren();
    if (!rec) {
      preview.append(el("div", { class: "lib-empty", text: "Reading…" }));
      return;
    }
    preview.append(libraryPreview(rec));
    hydrateMermaid(preview);
  };
  paint(state.library.full.get(openId) || null);
  if (!state.library.full.has(openId)) {
    loadLibraryPreview(openId).then((rec) => {
      // a second click may have moved the selection on while this read was out
      if (rec && state.library.openId === openId) paint(rec);
    });
  }
  return el("div", { class: "lib-split" }, rows, divider, preview);
}

/** The split layout's drag handle. Same behaviour as the sidebar's #resizer —
 *  pointer capture, width written while dragging, persisted on release — but the
 *  pane it sizes is rebuilt on every render, so the width lives in localStorage
 *  and is re-applied by renderLibrarySplit rather than held on the element. */
function librarySplitDivider(rows) {
  const divider = el("div", {
    class: "lib-divider",
    role: "separator",
    "aria-orientation": "vertical",
    "aria-label": "Resize the follow-up list",
    title: "Drag to resize · double-click to reset",
  });
  const apply = (px) => {
    const total = divider.parentElement?.getBoundingClientRect().width || 0;
    // the preview keeps room to be a reading column: a list dragged to the far
    // edge would otherwise leave a 60px sliver of document
    const max = Math.max(LIB_SPLIT_MIN_ROWS, total - LIB_SPLIT_MIN_PREVIEW);
    rows.style.width = `${Math.min(max, Math.max(LIB_SPLIT_MIN_ROWS, px))}px`;
  };
  divider.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = rows.getBoundingClientRect().width;
    divider.classList.add("dragging");
    document.body.classList.add("resizing");
    divider.setPointerCapture(e.pointerId);
    const onMove = (ev) => apply(startW + (ev.clientX - startX));
    const onUp = (ev) => {
      apply(startW + (ev.clientX - startX));
      localStorage.setItem(LIB_SPLIT_WIDTH_KEY, String(Math.round(rows.getBoundingClientRect().width)));
      divider.classList.remove("dragging");
      document.body.classList.remove("resizing");
      divider.removeEventListener("pointermove", onMove);
      divider.removeEventListener("pointerup", onUp);
      divider.removeEventListener("pointercancel", onUp);
    };
    divider.addEventListener("pointermove", onMove);
    divider.addEventListener("pointerup", onUp);
    divider.addEventListener("pointercancel", onUp);
  });
  divider.addEventListener("dblclick", () => {
    localStorage.removeItem(LIB_SPLIT_WIDTH_KEY);
    rows.style.width = "";
  });
  return divider;
}

function selectLibraryRow(id) {
  state.library.openId = id;
  renderLibrary();
}

/** ---- layout 3: grouped cards ---- */
function libraryGroupKey(f) {
  const g = state.library.grouping;
  if (g === "repo") return f.cwd || "";
  if (g === "month") {
    const d = new Date(f.createdAt || 0);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  }
  const tags = followupTagsOf(f);
  return tags.length ? tags[0] : LIB_UNTAGGED;
}

function libraryGroupLabel(key) {
  const g = state.library.grouping;
  if (key === LIB_UNTAGGED) return "Untagged";
  if (g === "repo") return key ? libraryRepoLabel(key) : "(no workspace)";
  if (g === "month") {
    const [y, m] = key.split("-").map(Number);
    if (!y || !m) return key;
    return new Intl.DateTimeFormat([], { year: "numeric", month: "long" }).format(new Date(y, m - 1, 1));
  }
  return key;
}

function renderLibraryGrouped(items) {
  if (!items.length) return el("div", { class: "lib-scroll" }, libraryEmpty());
  const groups = new Map();
  for (const f of items) {
    const key = libraryGroupKey(f);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const keys = [...groups.keys()].sort((a, b) => {
    if (state.library.grouping === "month") return b.localeCompare(a); // newest month first
    const ua = a === LIB_UNTAGGED;
    const ub = b === LIB_UNTAGGED;
    if (ua !== ub) return ua ? 1 : -1; // the leftovers pile goes last
    return libraryGroupLabel(a).localeCompare(libraryGroupLabel(b), undefined, { sensitivity: "base" });
  });
  const scroll = el("div", { class: "lib-scroll" });
  for (const key of keys) {
    const closed = state.library.closed.has(`${state.library.grouping}:${key}`);
    const head = el(
      "button",
      {
        class: `lib-group-head${closed ? "" : " open"}`,
        "aria-expanded": String(!closed),
        onclick: () => {
          setLibraryGroupClosed(`${state.library.grouping}:${key}`, !closed);
          renderLibrary();
        },
      },
      el("span", { class: "caret", "aria-hidden": "true", text: "›" }),
      el("span", { text: libraryGroupLabel(key) }),
      el("span", { class: "g-count", text: String(groups.get(key).length) })
    );
    scroll.append(
      el(
        "div",
        { class: "lib-group" },
        head,
        closed ? null : el("div", { class: "lib-grid" }, ...groups.get(key).map((f) => libraryCard(f)))
      )
    );
  }
  return scroll;
}

/** ---- filter bar ---- */

/** Counts for a facet menu come from the *unfiltered* list, so a ticked box
 *  never changes the numbers beside the other boxes (which would make the menu
 *  look like it had lost entries). */
function libraryFacetCounts(field) {
  const m = new Map();
  for (const f of state.followups) {
    const keys = field === "tag" ? (followupTagsOf(f).length ? followupTagsOf(f) : [LIB_UNTAGGED]) : [f.cwd || ""];
    for (const k of keys) m.set(k, (m.get(k) || 0) + 1);
  }
  return [...m.entries()].sort((a, b) => {
    if (a[0] === LIB_UNTAGGED || a[0] === "") return 1;
    if (b[0] === LIB_UNTAGGED || b[0] === "") return -1;
    return b[1] - a[1];
  });
}

function libraryFacet({ id, label, field }) {
  const picked = field === "tag" ? state.library.tags : state.library.repos;
  const menu = el("div", { class: `lib-facet-menu${state.library.openMenu === id ? "" : " hidden"}`, role: "menu" });
  for (const [key, n] of libraryFacetCounts(field)) {
    menu.append(
      el(
        "div",
        {
          class: "lib-facet-item",
          role: "menuitemcheckbox",
          "aria-checked": String(picked.has(key)),
          tabindex: "0",
          onclick: (e) => {
            e.stopPropagation();
            if (picked.has(key)) picked.delete(key);
            else picked.add(key);
            renderLibrary();
          },
          onkeydown: onActivate(() => {
            if (picked.has(key)) picked.delete(key);
            else picked.add(key);
            renderLibrary();
          }),
        },
        el("span", { class: "box", "aria-hidden": "true" }),
        el("span", { text: field === "tag" ? (key === LIB_UNTAGGED ? "Untagged" : key) : key ? libraryRepoLabel(key) : "(no workspace)", title: key }),
        el("span", { class: "n", text: String(n) })
      )
    );
  }
  if (picked.size) {
    menu.append(el("div", { class: "lib-facet-sep" }));
    menu.append(
      el("div", {
        class: "lib-facet-item",
        tabindex: "0",
        onclick: (e) => {
          e.stopPropagation();
          picked.clear();
          renderLibrary();
        },
        onkeydown: onActivate(() => {
          picked.clear();
          renderLibrary();
        }),
      }, el("span", { text: `Clear ${field}s` }))
    );
  }
  const btn = el(
    "button",
    {
      class: "lib-facet-btn",
      "aria-haspopup": "true",
      "aria-expanded": String(state.library.openMenu === id),
      onclick: (e) => {
        e.stopPropagation();
        state.library.openMenu = state.library.openMenu === id ? null : id;
        renderLibrary();
      },
    },
    el("span", { class: "facet-word", text: label }),
    el("span", { text: picked.size ? `${picked.size}` : "" }),
    el("span", { class: "caret", "aria-hidden": "true", text: "▼" })
  );
  return el("div", { class: `lib-facet${picked.size ? " on" : ""}`, id }, btn, menu);
}

function libraryTimeFacet() {
  const menu = el("div", {
    class: `lib-facet-menu${state.library.openMenu === "lib-facet-time" ? "" : " hidden"}`,
    role: "menu",
  });
  for (const w of LIB_TIME_WINDOWS) {
    const n = state.followups.filter((f) => Date.now() - (f.createdAt || 0) <= w.days * DAY_MS).length;
    menu.append(
      el(
        "div",
        {
          class: "lib-facet-item",
          role: "menuitemradio",
          "aria-checked": String(state.library.days === w.days),
          tabindex: "0",
          onclick: (e) => {
            e.stopPropagation();
            state.library.days = state.library.days === w.days ? 0 : w.days;
            renderLibrary();
          },
          onkeydown: onActivate(() => {
            state.library.days = state.library.days === w.days ? 0 : w.days;
            renderLibrary();
          }),
        },
        el("span", { class: "box", "aria-hidden": "true" }),
        el("span", { text: w.label }),
        el("span", { class: "n", text: String(n) })
      )
    );
  }
  const label = LIB_TIME_WINDOWS.find((w) => w.days === state.library.days)?.label || "";
  const btn = el(
    "button",
    {
      class: "lib-facet-btn",
      "aria-haspopup": "true",
      "aria-expanded": String(state.library.openMenu === "lib-facet-time"),
      onclick: (e) => {
        e.stopPropagation();
        state.library.openMenu = state.library.openMenu === "lib-facet-time" ? null : "lib-facet-time";
        renderLibrary();
      },
    },
    el("span", { class: "facet-word", text: "When" }),
    el("span", { text: label ? `· ${state.library.days}d` : "" }),
    el("span", { class: "caret", "aria-hidden": "true", text: "▼" })
  );
  return el("div", { class: `lib-facet${state.library.days ? " on" : ""}`, id: "lib-facet-time" }, btn, menu);
}

function closeLibraryMenus() {
  if (!state.library.openMenu) return;
  state.library.openMenu = null;
  for (const m of document.querySelectorAll("#lib-facets .lib-facet-menu")) m.classList.add("hidden");
  for (const b of document.querySelectorAll("#lib-facets .lib-facet-btn")) b.setAttribute("aria-expanded", "false");
}

/** The chips for every filter in force, each removable, plus one "Clear all".
 *  Without this the reader has no way to see why the list is short — the facet
 *  buttons only show a count. */
function renderLibraryActive() {
  const host = $("#lib-active");
  host.replaceChildren();
  const { tags, repos, days, q } = state.library;
  const chip = (label, onClear) =>
    host.append(
      el(
        "span",
        { class: "lib-chip" },
        el("span", { text: label }),
        el("button", { title: `Remove ${label}`, "aria-label": `Remove ${label}`, text: "✕", onclick: onClear })
      )
    );
  for (const t of tags) chip(t === LIB_UNTAGGED ? "Untagged" : t, () => { tags.delete(t); renderLibrary(); });
  for (const r of repos) chip(libraryRepoLabel(r), () => { repos.delete(r); renderLibrary(); });
  if (days) chip(LIB_TIME_WINDOWS.find((w) => w.days === days)?.label || `${days}d`, () => { state.library.days = 0; renderLibrary(); });
  if (q) chip(`"${q}"`, () => { state.library.q = ""; $("#lib-q").value = ""; loadLibrary(); });
  if (host.children.length) {
    host.append(
      el("button", {
        class: "lib-clear",
        text: "Clear all",
        onclick: () => {
          state.library.tags.clear();
          state.library.repos.clear();
          state.library.days = 0;
          state.library.q = "";
          $("#lib-q").value = "";
          loadLibrary();
        },
      })
    );
  }
}

/** ---- the page ---- */
function renderLibrary() {
  if (!state.library.open) return;
  const items = libraryItems();
  $("#lib-count").textContent = `${items.length} / ${state.followups.length}`;
  // the layout tabs, in the same segmented control the sidebar uses
  for (const v of LIB_VIEWS) {
    const btn = $(`#lib-view-${v}`);
    btn.classList.toggle("active", state.library.view === v);
    btn.setAttribute("aria-selected", String(state.library.view === v));
  }
  // grouping only exists in one layout, so its select appears with it rather
  // than sitting in the bar as a control that does nothing
  let grouping = $("#lib-grouping");
  if (state.library.view === "grouped") {
    if (!grouping) {
      grouping = el(
        "select",
        { id: "lib-grouping", title: "Group by", "aria-label": "Group by" },
        ...LIB_GROUPS.map((g) => el("option", { value: g, text: g === "tag" ? "Group by tag" : g === "repo" ? "Group by workspace" : "Group by month" }))
      );
      grouping.addEventListener("change", () => {
        state.library.grouping = grouping.value;
        renderLibrary();
      });
      $("#lib-views").before(grouping);
    }
    grouping.value = state.library.grouping;
    grouping.classList.remove("hidden");
  } else if (grouping) {
    grouping.classList.add("hidden");
  }

  const facets = $("#lib-facets");
  facets.replaceChildren(
    libraryFacet({ id: "lib-facet-tag", label: "Tag", field: "tag" }),
    libraryFacet({ id: "lib-facet-repo", label: "Workspace", field: "repo" }),
    libraryTimeFacet()
  );
  renderLibraryActive();

  const body = $("#lib-body");
  // the split layout scrolls its two panes itself; the other two scroll one
  // column, so the container must not also be a scroll port
  body.replaceChildren();
  if (state.library.loading && !items.length) {
    body.append(el("div", { class: "lib-empty", text: "Searching…" }));
    return;
  }
  body.append(
    state.library.view === "grid"
      ? renderLibraryGrid(items)
      : state.library.view === "split"
        ? renderLibrarySplit(items)
        : renderLibraryGrouped(items)
  );
}

/** Read the list for the current query. The server does the body matching and
 *  returns a snippet per hit, because the metadata list carries only an excerpt;
 *  everything else (facets, sorting) is applied over what comes back. */
async function loadLibrary() {
  state.library.loading = true;
  renderLibrary();
  try {
    const q = state.library.q.trim();
    const data = await api(`/api/followups${q ? `?q=${encodeURIComponent(q)}` : ""}`);
    state.library.items = Array.isArray(data.followups) ? data.followups : [];
  } catch (err) {
    toast(`could not load follow-ups: ${err.message}`, "error");
    state.library.items = [];
  } finally {
    state.library.loading = false;
    renderLibrary();
  }
}

let librarySearchTimer = 0;

function openLibrary() {
  state.library.open = true;
  $("#library").classList.remove("hidden");
  $("#followup-view").classList.add("hidden");
  $("#transcript-wrap").classList.add("hidden");
  $("#composer-dock").classList.add("hidden");
  $("#transcript-empty").classList.add("hidden");
  renderHeader();
  // the metadata list may be a boot-time snapshot; a page of every summary is
  // worth one directory read, and the facet counts are drawn from it
  loadFollowups().then(() => loadLibrary());
  $("#lib-q").focus();
}

function closeLibrary() {
  if (!state.library.open) return;
  state.library.open = false;
  $("#library").classList.add("hidden");
  closeLibraryMenus();
  $("#transcript-wrap").classList.remove("hidden");
  $("#composer-dock").classList.remove("hidden");
  renderHeader();
  // the empty panel is re-derived from the session, not assumed: this tab's
  // session may still have no turns
  updateEmptyState();
  inputEl.focus();
}

/** Open one summary from the library. The library stays open underneath, so the
 *  document's Back returns to the list rather than to the transcript. */
async function openLibraryFollowup(id) {
  state.followupFromLibrary = true;
  await openFollowup(id);
  if (!state.openFollowup) state.followupFromLibrary = false;
}

$("#lib-close").addEventListener("click", closeLibrary);
$("#btn-library").addEventListener("click", () => (state.library.open ? closeLibrary() : openLibrary()));
$("#lib-q").addEventListener("input", (e) => {
  clearTimeout(librarySearchTimer);
  const value = e.target.value;
  // a keystroke per request would re-read the follow-up directory 20 times for
  // one word; the pause is long enough to type through, short enough to feel live
  librarySearchTimer = setTimeout(() => {
    state.library.q = value.trim();
    loadLibrary();
  }, 160);
});
for (const v of LIB_VIEWS) {
  $(`#lib-view-${v}`).addEventListener("click", () => {
    state.library.view = v;
    localStorage.setItem(LIB_VIEW_KEY, v);
    renderLibrary();
  });
}
// a click anywhere else closes an open facet menu; the menus live inside the
// bar, so this has to be captured document-wide
document.addEventListener("click", (e) => {
  const target = /** @type {Element | null} */ (e.target);
  if (!target?.closest?.("#lib-facets")) closeLibraryMenus();
});

async function loadSessions() {
  try {
    const data = await api("/api/sessions");
    // The 8s status poll feeds the background-run dots; re-render only when
    // the list actually changed so the sidebar is not rebuilt under the cursor.
    const changed =
      state.workspace === undefined || JSON.stringify(data.sessions) !== JSON.stringify(state.sessions);
    const prevTitle = currentSessionMeta()?.title || null;
    state.sessions = data.sessions;
    // the open session's display title comes from this list (a session only
    // carries an explicit name once renamed), so a first prompt landing or a
    // rename has to reach the header without waiting for a full refresh
    if ((currentSessionMeta()?.title || null) !== prevTitle) renderHeader();
    if (state.workspace === undefined) {
      // hash wins over localStorage over server cwd
      const hs = hashState();
      const saved = localStorage.getItem(WS_KEY);
      const ws = workspaces();
      const hashWs = hs?.ws && ws.find((w) => w.cwd === hs.ws);
      const savedWs = saved && ws.find((w) => w.cwd === saved);
      const here = ws.find((w) => w.cwd === state.cwd);
      state.workspace = hashWs ? hashWs.cwd : savedWs ? savedWs.cwd : here ? here.cwd : null;
    }
    if (changed) renderSidebar();
  } catch (err) {
    console.error(err);
  }
}

// ---------------------------------------------------------------------------
// cross-session search
// ---------------------------------------------------------------------------
// The search button beside the workspace button (or Cmd/Ctrl+K) opens this
// dialog, which queries the server's index. Three tabs share it: "Prompts"
// narrows the index to what the user typed, so a common word in tool output
// cannot bury the prompt that asked for it, and it is the default; "Summary"
// narrows the same query to the answer each run concluded with — the same turn
// the prompt outline offers a jump to, so the two features name one thing;
// "Everything" widens it to every prompt, response, tool request and tool
// result in every workspace.
const searchOverlay = $("#search-overlay");
const searchInput = $("#search-input");
const searchResultsEl = $("#search-results");
const searchCountEl = $("#search-count");
const SEARCH_LIMIT = 200;
let searchHits = [];
let searchIndex = 0;
let searchTimer = null;
let searchGen = 0; // guards against a slow earlier query overwriting a newer one
let searchReturnFocus = null;
// "all" | "prompts" | "summary" — held in memory only, so a reload always
// starts from the same default scope while switching tabs inside one tab of the
// app keeps the choice. Prompts is the default: the question "where did I
// already ask this" is the common one, and a word that recurs in tool output
// cannot bury it.
let searchScope = "prompts";

const SEARCH_PLACEHOLDER = {
  all: "Search prompts, responses and tool output in every workspace…",
  prompts: "Search prompts in every workspace…",
  summary: "Search what pi concluded in every workspace…",
};
const SEARCH_HINT = {
  all: "Type to search every prompt, response and tool output",
  prompts: "Type to search every prompt",
  summary: "Type to search the summary of every run",
};

function searchRoleLabel(hit) {
  if (hit.role === "user") return "you";
  if (hit.role === "assistant") return "pi";
  if (hit.role === "toolResult") return hit.toolName ? `result: ${hit.toolName}` : "result";
  if (hit.role === "tool") return hit.toolName ? `call: ${hit.toolName}` : "call";
  return hit.role;
}

function setSearchOpen(open) {
  searchOverlay.classList.toggle("hidden", !open);
  $("#btn-search").setAttribute("aria-expanded", String(open));
  if (open) {
    searchReturnFocus = document.activeElement;
    searchInput.focus();
    searchInput.select();
    // the dialog reopens with its previous query and hits still rendered; the
    // selection is re-applied because the rows were rebuilt while it was hidden
    if (searchHits.length) selectSearchIndex(searchIndex, { scroll: true });
  } else if (searchReturnFocus && searchReturnFocus.isConnected) {
    searchReturnFocus.focus({ preventScroll: true });
  }
}

/** Move the selection without rebuilding the list (mouse hover and arrows). */
function selectSearchIndex(i, { scroll = false } = {}) {
  const rows = searchResultsEl.querySelectorAll(".sr-item");
  if (!rows.length || i < 0 || i >= rows.length) return;
  searchIndex = i;
  rows.forEach((row, k) => {
    row.classList.toggle("selected", k === i);
    row.setAttribute("aria-selected", String(k === i));
  });
  // the combobox points at the active row so screen readers announce it
  searchInput.setAttribute("aria-activedescendant", rows[i].id);
  if (scroll) rows[i].scrollIntoView({ block: "nearest" });
}

/** render the result rows, or a single explanatory line when there are none */
function renderSearchResults(emptyMessage) {
  searchResultsEl.innerHTML = "";
  searchInput.setAttribute("aria-expanded", String(searchHits.length > 0));
  if (!searchHits.length) {
    searchInput.removeAttribute("aria-activedescendant");
    searchResultsEl.append(el("div", { class: "sr-empty", text: emptyMessage || "No matches in any session" }));
    return;
  }
  const byFile = new Map(state.sessions.map((s) => [s.file, s]));
  searchHits.forEach((hit, i) => {
    const meta = byFile.get(hit.sessionFile);
    const label = meta?.name || meta?.title || hit.sessionFile.split("/").pop().replace(/\.jsonl$/, "");
    searchResultsEl.append(
      el(
        "div",
        {
          class: `sr-item${i === searchIndex ? " selected" : ""}`,
          id: `sr-${i}`,
          role: "option",
          "aria-selected": String(i === searchIndex),
          onclick: () => openSearchHit(hit),
          onmouseenter: () => selectSearchIndex(i),
        },
        el(
          "div",
          { class: "sr-top" },
          el("span", { class: `sr-role ${hit.role}`, text: searchRoleLabel(hit) }),
          el("span", { class: "sr-ws", text: wsLabel(hit.cwd) || "(unknown)", title: hit.cwd || "" }),
          el("span", { class: "sr-session", text: label, title: hit.sessionFile }),
          el("span", { class: "sr-time", text: hit.ts ? fmtDate(Date.parse(hit.ts)) : "" })
        ),
        el(
          "div",
          { class: "sr-text" },
          document.createTextNode(hit.before || ""),
          el("mark", { text: hit.match || "" }),
          document.createTextNode(hit.after || "")
        )
      )
    );
  });
}

async function runSearch(query) {
  const q = query.trim();
  const gen = ++searchGen;
  if (!q) {
    searchHits = [];
    searchIndex = 0;
    searchCountEl.textContent = "";
    renderSearchResults(SEARCH_HINT[searchScope]);
    return;
  }
  searchCountEl.textContent = "searching…";
  try {
    const scopeParam = searchScope === "all" ? "" : `&scope=${searchScope}`;
    const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&limit=${SEARCH_LIMIT}${scopeParam}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (gen !== searchGen) return; // a newer query already took over
    searchHits = Array.isArray(data.hits) ? data.hits : [];
    searchIndex = 0;
    renderSearchResults();
    searchResultsEl.scrollTop = 0;
    const n = searchHits.length;
    searchCountEl.textContent = data.truncated ? `first ${n} matches` : n ? `${n} match${n === 1 ? "" : "es"}` : "";
  } catch (err) {
    if (gen !== searchGen) return;
    searchCountEl.textContent = "";
    renderSearchResults(`search failed: ${err.message}`);
  }
}

function queueSearch(delay = 180) {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchTimer = null;
    runSearch(searchInput.value);
  }, delay);
}

/** scroll to the entry a hit points at and flash it; tool hits open their popup
 *  because the transcript row is one line and the match lives in the body */
function findOccurrence(hit) {
  // tool calls and their results both live inside the assistant item that made
  // the call, so they are located by call id before the entry id is tried
  if (hit.toolCallId) {
    for (const item of state.items) {
      if (item.kind !== "assistant") continue;
      const block = item.blocks.find((b) => b.type === "toolcall" && b.call.id === hit.toolCallId);
      if (block) return { item, block };
    }
  }
  for (const item of state.items) {
    if (item.entry && item.entry.id === hit.entryId) return { item, block: null };
  }
  // a result whose call is gone still renders as its own orphan row
  if (hit.toolCallId) {
    for (const item of state.items) {
      if (item.kind === "toolResultOrphan" && item.message?.toolCallId === hit.toolCallId) return { item, block: null };
    }
    for (const item of state.items) {
      if (item.kind === "toolResultOrphan" && item.message?.timestamp === hit.ts) return { item, block: null };
    }
  }
  return null;
}

async function revealOccurrence(hit) {
  let found = findOccurrence(hit);
  // a sliced build may not have reached the target yet
  flushBulkRender();
  if (!found && !state.isStreaming) {
    // the cached view may predate the entry (or a compaction moved the branch).
    // Skipped while streaming: refresh() rebuilds from persisted entries and a
    // run in flight would lose the item it is still writing to.
    await refresh({ sessions: false });
    found = findOccurrence(hit);
  }
  if (!found) {
    toast("that message is not on this session's active branch", "warning", 7000);
    return;
  }
  const { item, block } = found;
  if (item.dirty || !item.node) {
    // renderTranscript() reconciles cached nodes 1:1; rendering an item without
    // it would leave a detached node that scrollIntoView cannot reach
    item.dirty = true;
    renderTranscript({ follow: false });
  }
  const node = item.node;
  const host = block
    ? node?.querySelector(`.toolcall[data-call-id="${CSS.escape(block.call.id)}"]`) || node
    : node;
  if (!host || !host.isConnected) {
    toast("could not locate that message in the transcript", "warning", 7000);
    return;
  }
  host.scrollIntoView({ block: scrollBlockFor(host), behavior: "smooth" });
  flashNode(host);
  if (block) openToolcall(block.call, block);
}

/** Center a short target, but align a target taller than the transcript
 *  viewport to its top — centering one would push its first lines (where a
 *  prompt starts) above the fold with no way to tell it was scrolled to. */
function scrollBlockFor(node) {
  const viewport = transcriptEl.clientHeight;
  return node.getBoundingClientRect().height > viewport * 0.8 ? "start" : "center";
}

async function openSearchHit(hit) {
  setSearchOpen(false);
  if (hit.sessionFile !== state.sessionFile) {
    const meta = state.sessions.find((s) => s.file === hit.sessionFile);
    await switchSession(hit.sessionFile, hit.cwd || meta?.cwd || undefined);
    if (hit.sessionFile !== state.sessionFile) return; // switch failed; it toasted
  }
  await revealOccurrence(hit);
}

/** switch the search scope and re-run the current query under it; switching
 *  without re-running would leave hits from the other scope on screen and make
 *  a role pill ("result: grep") look like a bug in the Prompts tab */
function setSearchScope(scope) {
  // the tab was clicked to narrow or widen the question being typed, so hand
  // focus back to the field in every case — including a click on the tab that
  // is already active, where the only sensible next keystroke is still typing
  searchInput.focus();
  if (searchScope === scope) return;
  searchScope = scope;
  for (const [id, name] of [["#search-tab-prompts", "prompts"], ["#search-tab-summary", "summary"], ["#search-tab-all", "all"]]) {
    const active = scope === name;
    $(id).classList.toggle("active", active);
    $(id).setAttribute("aria-selected", String(active));
  }
  searchInput.placeholder = SEARCH_PLACEHOLDER[scope];
  searchIndex = 0;
  if (searchTimer) clearTimeout(searchTimer); // the pending keystroke query would rerun the same text
  searchTimer = null;
  runSearch(searchInput.value);
}

$("#search-tab-all").addEventListener("click", () => setSearchScope("all"));
$("#search-tab-prompts").addEventListener("click", () => setSearchScope("prompts"));
$("#search-tab-summary").addEventListener("click", () => setSearchScope("summary"));

searchInput.addEventListener("input", () => {
  searchIndex = 0;
  queueSearch();
});
searchInput.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return; // IME candidate selection
  if (e.key === "ArrowDown") {
    e.preventDefault();
    selectSearchIndex(Math.min(searchIndex + 1, searchHits.length - 1), { scroll: true });
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    selectSearchIndex(Math.max(searchIndex - 1, 0), { scroll: true });
  } else if (e.key === "Enter") {
    e.preventDefault();
    const hit = searchHits[searchIndex];
    if (hit) openSearchHit(hit);
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation(); // do not fall through to the global Esc actions
    setSearchOpen(false);
  }
});
$("#btn-search").addEventListener("click", () => setSearchOpen(searchOverlay.classList.contains("hidden")));
$("#search-close").addEventListener("click", () => setSearchOpen(false));
searchOverlay.addEventListener("click", (e) => {
  if (e.target === searchOverlay) setSearchOpen(false);
});
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k") {
    e.preventDefault();
    setSearchOpen(searchOverlay.classList.contains("hidden"));
  }
});
renderSearchResults(SEARCH_HINT[searchScope]);

// ---------------------------------------------------------------------------
// actions
// ---------------------------------------------------------------------------
/** True when two transcript items describe the same message, so a refresh that
 *  rebuilt from the persisted branch does not also re-add the live copy of it.
 *  The timestamp is the identity when both carry one — a live turn and its
 *  persisted entry are the same message. Text is the fallback for a user turn
 *  whose item has no timestamp yet. */
function sameItemContent(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.ts && b.ts && a.ts === b.ts) return true;
  if (a.kind === "user") return a.text === b.text;
  if (a.kind === "assistant") return !!a.ts && a.ts === b.ts;
  return false;
}

/** Append only the entries persisted after the leaf the page last rendered.
 *
 *  Returns true when the delta was applied (the caller is then done), false
 *  when a full rebuild is needed: no trustworthy leaf to continue from, the
 *  branch moved (rewind, compaction, fork), or the delta did not chain onto it.
 *
 *  This is the same `since=` contract `refreshCachedView` uses, applied to the
 *  ordinary refresh path. `get_entries { since }` walks from that entry forward
 *  along the current branch, which makes the answer small precisely when the
 *  session is long and the change is one turn — the case a settled refresh hits
 *  every time. Anything it cannot prove (an entry id the server no longer
 *  knows, a branch that went sideways) is rejected in favour of the full read.
 *
 *  The live tail is reconciled in place: a run appends items as events arrive
 *  without advancing `state.leafId`, so the persisted delta for that same run
 *  re-describes items already on screen. Each built item replaces the matching
 *  live one (same kind and timestamp) instead of being appended beside it,
 *  which is what keeps a settled turn from painting twice. Anything the delta
 *  cannot be matched to is appended as new. */
async function refreshIncremental() {
  if (!state.leafId) return false;
  const fromId = state.leafId;
  let res;
  try {
    res = await cmd("get_entries", { since: fromId });
  } catch {
    return false;
  }
  if (!res || res.success === false || !res.data) return false;
  const entries = res.data.entries || [];
  const leafId = res.data.leafId ?? null;
  // The delta has to chain off `fromId` and land on the reported leaf; anything
  // else means the branch moved and only a full walk can say what is on it now.
  if (!extendsBranch(entries, fromId, leafId)) return false;
  // A toolResult whose call sits before `fromId` has nothing to attach to in
  // this batch and would become an orphan row beside the real call. That can
  // only happen when the delta starts mid-turn (the call was persisted under
  // the previous leaf); a full rebuild is the correct answer. Checked before
  // `state.leafId` moves, so a rejected delta leaves the cursor where it was.
  const built = entries.length ? buildItemsFromEntries(entries) : [];
  if (built.some((it) => it.kind === "toolResultOrphan")) return false;
  state.leafId = leafId;
  for (const it of built) {
    // Live-appended items carry `appendedAt`; a persisted prefix item does
    // not. So the search stops at the first item that came from a previous
    // refresh — a match can only be a still-live copy of this same entry.
    let idx = -1;
    for (let i = state.items.length - 1; i >= 0; i--) {
      const cur = state.items[i];
      if (!cur.appendedAt) break;
      if (sameItemContent(cur, it)) {
        idx = i;
        break;
      }
    }
    if (idx >= 0) {
      const old = state.items[idx];
      it.appendedAt = old.appendedAt;
      it.node = old.node;
      it.dirty = true;
      state.items.splice(idx, 1, it);
    } else {
      it.appendedAt = ++liveSeq;
      state.items.push(it);
    }
  }
  return true;
}

/** A full rebuild of the persisted branch — see `refresh`. */
async function refresh({ sessions = false, stats = true } = {}) {
  try {
    // Try the cheap path first: when the page already holds a branch that ends
    // at the leaf the server last reported, the only thing a refresh can add is
    // the entries appended after it. `get_entries` with `since=` returns exactly
    // those, so a settled turn costs a small delta instead of the whole branch —
    // on a 30 MB session that is 1.86 MB against a few KB. Any mismatch (a
    // branch move, compaction, an unknown leaf) falls through to the full read
    // below, which is correct because it is a snapshot of the persisted branch
    // rather than an append on trust.
    //
    // `entriesDirty` does not disqualify this: it records that live events
    // appended items, which the delta's own entries describe — the live copy is
    // replaced in place above. Only a branch that moved needs the full walk.
    const incremental = await refreshIncremental();
    if (incremental) {
      entriesDirty = false;
      renderTranscript();
      if (stats) await refreshMeta();
      renderHeader();
      renderStatus();
      if (sessions) await loadSessions();
      return;
    }
    // A refresh is a snapshot of the persisted branch, taken now but answered
    // later. Every message that arrives while that round-trip is in flight has
    // been painted by a live event and is NOT in this snapshot yet, so adopting
    // it verbatim deletes those turns from the page. That was the "a prompt in
    // an existing session never appears until you switch away and back" bug: a
    // switch's refreshCachedView() refresh raced the prompt's own message_start,
    // and the later refreshes rebuilt from a branch that still lacked it.
    //
    // The fix is to keep what the page appended while the snapshot was in
    // flight. A monotonic counter marks the boundary: every render assigns the
    // next value, and the rebuild compares against the value a refresh captured
    // before it asked. `state.items` cannot serve as the boundary because
    // message_end replaces a live item with a fresh object (dropping `_live`),
    // so the item that most needs keeping is the one that looks least live.
    const liveBefore = state.items;
    const cut = liveSeq;
    const entriesRes = await cmd("get_entries");
    const entries = entriesRes.data?.entries || [];
    state.leafId = entriesRes.data?.leafId ?? null;

    // Reconstruct the active branch: walk leaf -> root, then reverse.
    const byId = new Map(entries.map((e) => [e.id, e]));
    const branch = [];
    let cur = state.leafId ? byId.get(state.leafId) : null;
    const guard = new Set();
    while (cur && !guard.has(cur.id)) {
      guard.add(cur.id);
      branch.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    branch.reverse();

    const rebuilt = buildItemsFromEntries(branch);
    // Carry over whatever the page appended after the snapshot was requested.
    // An item whose message the snapshot already carries is skipped: the
    // persisted copy is authoritative and adding both would duplicate the turn.
    if (state.items === liveBefore) {
      for (const it of liveBefore) {
        if (!it.appendedAt || it.appendedAt <= cut) continue;
        const dup =
          (it.entry?.id && branch.some((e) => e.id === it.entry.id)) ||
          rebuilt.some((r) => r.kind === it.kind && sameItemContent(r, it));
        if (!dup) rebuilt.push(it);
      }
    }
    state.items = rebuilt;
    // Executions map is live-run data; persisted results now cover it.
    state.executions.clear();
    // state.items now mirrors the persisted branch — live events appended
    // after the last refresh are folded back in, so a stashed view of this
    // session can trust state.leafId again (see stashCurrentView).
    entriesDirty = false;
    renderTranscript();
    if (stats) await refreshMeta();
    renderHeader();
    renderStatus();
    if (sessions) await loadSessions();
  } catch (err) {
    console.error(err);
    toast(`refresh failed: ${err.message}`, "error");
  }
}

/** Header/status state that does not depend on the transcript: stats, the
 *  get_state snapshot, thinking levels and slash commands. Shared by the full
 *  refresh and the incremental cached-session refresh. */
async function refreshMeta() {
  try {
    const s = await cmd("get_session_stats");
    state.stats = s.data;
  } catch {}
  try {
    // captured before the query: a pick made while it is in flight wins
    const askedAt = Date.now();
    const st = await cmd("get_state");
    // `|| null` (not `|| state.sessionFile`): a fresh/new session reports
    // sessionFile=null and must CLEAR the old one — keeping it would leave
    // the old title in the header and the old session id in the URL hash.
    state.sessionFile = st.data?.sessionFile || null;
    state.sessionId = st.data?.sessionId;
    state.sessionName = st.data?.sessionName || null;
    // A model the user picked after this query was issued must win over
    // the snapshot pi returned: an in-flight get_state still carries the
    // pre-pick model (typically the first available one) and would
    // silently reset the dropdown even though the picked model is still
    // listed. pi itself keeps the pick (set_model wrote a model_change
    // entry), so dropping the stale snapshot is always safe.
    const m = st.data?.model;
    const stalesPick = state.modelPickedAt > askedAt && m && !sameModel(m, state.model);
    if (m && !stalesPick) state.model = m;
    state.thinkingLevel = st.data?.thinkingLevel ?? state.thinkingLevel;
    state.isStreaming = !!st.data?.isStreaming;
  } catch {}
  try {
    const lv = await cmd("get_available_thinking_levels");
    state.thinkingLevels = lv.data?.levels || [];
  } catch {}
  // refresh the slash-command list too: skills/templates/extensions can
  // change between sessions (different cwd) or after a pi /reload
  loadCommands();
}

// Extensions register asynchronously after the pi process spawns (e.g.
// pi-provider-workbuddy resolves credentials and fetches its model catalog
// over the network before calling registerProvider), so a model query sent
// right after /api/open can come back missing them. With retry:true, keep
// polling until the model set has been identical across three consecutive
// polls (or the cap), re-rendering as the list grows. Two identical polls do
// NOT prove stability: workbuddy-style extensions may register seconds after
// spawn, so a late registration can land between two early identical polls —
// a third poll after an unchanged gap must also see no change. A token guards
// against overlapping loops if loadModels is called again mid-retry.
let loadModelsInflight = null;
let loadModelsRetry = false;
function modelInList(m) {
  return !!m && state.models.some((x) => x.provider === m.provider && x.id === m.id);
}
function sameModel(a, b) {
  return !!a && !!b && a.provider === b.provider && a.id === b.id;
}
/** Poll the model list until it stops changing, then publish it.
 *
 *  Coalesced: a call made while a loop is already polling joins that loop
 *  instead of starting a second one. Two loops race to commit snapshots, and
 *  whichever is superseded can freeze a list captured while a provider was
 *  still registering — which is exactly how a provider that *is* available
 *  went missing from the picker. `retry` is sticky for the same reason: a
 *  one-shot top-up arriving mid-retry must not shorten the poll.
 *
 *  Only stability ends the loop — never the current model showing up. A list
 *  that already contains the running model is not necessarily complete (the
 *  snapshot is rebuilt from every provider at once, so it can hold one
 *  provider's final set while another still reports a placeholder), and
 *  stopping on it is what published that half-built list. */
async function loadModels({ retry = false } = {}) {
  if (retry) loadModelsRetry = true;
  if (loadModelsInflight) return loadModelsInflight;
  loadModelsInflight = (async () => {
    let prevSig = null;
    let stableStreak = 0; // consecutive polls that returned the same model set
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await cmd("get_available_models");
        state.models = res.data?.models || [];
      } catch {}
      renderHeader();
      const sig = state.models.map((m) => `${m.provider}/${m.id}`).sort().join("|");
      // The stability streak only advances while a retry is wanted; every poll
      // still counts toward it, so joining a running loop cannot discard it.
      if (loadModelsRetry && sig && sig === prevSig) stableStreak++;
      else stableStreak = 0;
      prevSig = sig;
      const stable = stableStreak >= 2; // three identical polls in a row
      const done = !loadModelsRetry || (state.models.length && stable) || attempt >= 12;
      if (done) break;
      await new Promise((r) => setTimeout(r, 2500));
    }
    loadModelsRetry = false;
    // the resources panel may be open on the model list this just filled in
    if (!resourcesOverlay.classList.contains("hidden") && resTab === "models") renderResources();
  })().finally(() => {
    loadModelsInflight = null;
  });
  return loadModelsInflight;
}

/** pi's get_commands lists every discoverable command (extension commands,
 *  prompt templates, skills); sending "/name" through `prompt` runs it. */
async function loadCommands() {
  try {
    const res = await cmd("get_commands");
    state.commands = (res.data?.commands || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    state.commands = []; // older pi without get_commands: autocomplete off, prompts still work
  }
  // the resources panel may be showing the skill list this just replaced
  if (!resourcesOverlay.classList.contains("hidden") && resTab === "skills") renderResources();
}

async function sendPrompt() {
  const input = $("#input");
  const text = input.value.trim();
  const pending = attachments.some((a) => a.state === "reading");
  // a document that could not be read contributes nothing, so it must not look
  // like part of the prompt; it stays in the row (marked) for the user to remove
  const ready = attachments.filter((a) => a.kind === "doc" ? a.state === "ready" : true);
  const failed = attachments.filter((a) => a.kind === "doc" && a.state === "error");
  if (!text) {
    // pi's user message always carries a text block; an empty one can be
    // rejected by providers, so an attachment needs at least a short message
    if (attachments.length) toast(`type a short message for the ${failed.length ? "attachment(s)" : "file(s)"}, then send`, "warning");
    return;
  }
  if (pending) {
    toast("still reading the attached file — send again in a moment", "warning");
    return;
  }
  if (failed.length) {
    toast(`${failed.map((a) => a.name).join(", ")} could not be read — remove it to send`, "error");
    return;
  }
  // Refuse before clearing the composer: accepting text and then failing leaves
  // the user typing into a page that cannot send, which is exactly the silent
  // confusion this banner exists to end. The draft is untouched.
  if (connState !== "live") {
    toast("the server is unreachable — your prompt was not sent", "error", 8000);
    renderConnState();
    return;
  }
  const images = ready.filter((a) => a.kind === "image");
  const docs = ready.filter((a) => a.kind === "doc");
  input.value = "";
  autosize(input);
  closeCmdMenu();
  rememberPrompt(text);
  attachments.splice(0, attachments.length);
  renderAttachments();
  const extra = state.isStreaming ? { streamingBehavior: "steer" } : {};
  if (images.length) extra.images = images.map((a) => ({ type: "image", data: a.data, mimeType: a.mimeType }));
  // a document is appended to the message rather than sent beside it: pi's RPC
  // prompt has no file block, and text is what the model reads anyway. The block
  // is markup so the transcript can show a chip instead of dumping the body.
  const message = docs.length ? [text, ...docs.map(attachedFileBlock)].join("\n\n") : text;
  const restore = () => {
    input.value = text;
    autosize(input);
    attachments.unshift(...ready);
    renderAttachments();
  };
  try {
    const res = await cmd("prompt", { message, ...extra });
    const disp = res.data?.disposition;
    $("#composer-hint").textContent = disp ? `disposition: ${disp}` : HINT_IDLE;
  } catch (err) {
    // if racing a running agent, retry as steer (steer accepts images too)
    if (state.isStreaming) {
      try {
        const res = await cmd("prompt", { message, ...extra });
        $("#composer-hint").textContent = `disposition: ${res.data?.disposition}`;
        return;
      } catch {}
    }
    // A transport failure already raised the connection banner, which says what
    // is wrong and offers Retry; repeating it as "prompt failed: Failed to fetch"
    // is the message that made this confusing in the first place.
    if (isTransportError(err)) toast("the server is unreachable — your prompt was not sent", "error", 8000);
    else toast(`prompt failed: ${err.message}`, "error");
    restore();
  }
}

async function abort() {
  try {
    await cmd("abort");
  } catch (err) {
    if (!isTransportError(err)) toast(`abort failed: ${err.message}`, "error");
  }
}

// ---------------------------------------------------------------------------
// per-session view cache
//
// Switching back to a recently seen session reuses the already-rendered items
// (DOM nodes included) instead of rebuilding the whole transcript, then pulls
// only the entries appended since the cached leaf via the get_entries `since`
// cursor. In-memory only: items hold live DOM nodes and must not be persisted.
// ---------------------------------------------------------------------------
const viewCache = new Map(); // sessionFile -> { items, leafId }
const VIEW_CACHE_MAX = 8;
let switchGen = 0; // guards the optimistic switch against overlapping switches
// Scroll position per session, keyed like viewCache but kept separately: the
// offset stays meaningful even when the rendered view itself was not cached.
const scrollCache = new Map(); // sessionFile -> { top, atBottom }
const SCROLL_CACHE_MAX = 20;
// Live events (message_start/message_end) append items without touching
// state.leafId, so a stashed leafId would under-count the branch until the
// next full refresh folds them in.
let entriesDirty = false;
/** Monotonic counter identifying when an item was appended to the transcript.
 *
 *  `refresh()` needs to know which items the page gained while its `get_entries`
 *  snapshot was in flight, so it does not adopt a stale branch and delete them.
 *  A counter rather than a `_live` flag because `message_end` replaces a live
 *  item with a fresh object — the turn most likely to be lost mid-refresh is the
 *  one that has already completed and lost its flag. Zero means "built from
 *  persisted entries", i.e. always older than any refresh in flight. */
let liveSeq = 0;

/** Remember where this session's transcript was scrolled to. Called before
 *  leaving a session, so returning to it lands on the same line. */
function rememberScroll(file = state.sessionFile) {
  if (!file) return;
  scrollCache.set(file, { top: transcriptEl.scrollTop, atBottom: transcriptAtBottom() });
  while (scrollCache.size > SCROLL_CACHE_MAX) scrollCache.delete(scrollCache.keys().next().value);
}

/** Put the transcript back where the session was left. A view that was
 *  following the stream resumes following it, so messages that arrived while
 *  the user was elsewhere are visible instead of leaving them mid-history. */
function restoreScroll(file) {
  const saved = file ? scrollCache.get(file) : null;
  if (!saved) {
    // never opened in this tab: start at the latest message, like a fresh load
    scrollBottom();
    return;
  }
  if (saved.atBottom) scrollBottom();
  else if (bulkRender && bulkRender.items === state.items) {
    // The history above the saved offset is still being built, so there is no
    // height to land on yet. The build applies the offset when it finishes.
    bulkRender.restoreTop = saved.top;
  } else transcriptEl.scrollTop = saved.top;
  updateJumpButton();
}

/** Remember the current session's rendered transcript for fast switch-back. */
function stashCurrentView() {
  const file = state.sessionFile;
  // A streaming view cannot be cached: its tail items are still mutating and
  // the persisted branch has not caught up with what is on screen.
  if (!file || state.isStreaming || state.isCompacting) return;
  viewCache.set(file, { items: state.items, leafId: entriesDirty ? null : state.leafId });
  while (viewCache.size > VIEW_CACHE_MAX) viewCache.delete(viewCache.keys().next().value);
}

/** True if `entries` chain parent-to-child from `fromId` and end at `leafId`,
 *  i.e. they linearly extend the cached branch and can be appended to it. */
function extendsBranch(entries, fromId, leafId) {
  let prev = fromId;
  for (const e of entries) {
    if (e.parentId !== prev) return false;
    prev = e.id;
  }
  return leafId === prev;
}

/** Refresh after attaching to a session whose view was rendered from cache:
 *  append only the new entries when they extend the cached branch, else fall
 *  back to a full refresh (cursor rejected, branch moved, compacted, ...). */
async function refreshCachedView(file) {
  const cached = viewCache.get(file);
  if (cached && state.items === cached.items && cached.leafId) {
    try {
      const res = await cmd("get_entries", { since: cached.leafId });
      const entries = res.data?.entries || [];
      const leafId = res.data?.leafId ?? null;
      if (extendsBranch(entries, cached.leafId, leafId)) {
        state.leafId = leafId;
        cached.leafId = leafId;
        if (entries.length) {
          const built = buildItemsFromEntries(entries);
          // appending persisted entries does not make them "live", but they do
          // land on the page now: a refresh snapshot that started before this
          // point must not discard them.
          for (const it of built) it.appendedAt = ++liveSeq;
          state.items.push(...built);
        }
        // Paint before asking for stats. refreshMeta() costs one
        // get_session_stats round trip, and on a long session that query walks
        // every entry to rebuild the usage projection (measured 47 ms on the
        // 17.7 MB transcript). The transcript does not depend on it — it reads
        // state.items — so awaiting it first left the page on the previous
        // session's content for that whole window. Header and status are
        // repainted once the numbers land below.
        renderTranscript({ follow: false }); // the caller restores this session's offset
        await refreshMeta();
        renderHeader();
        renderStatus();
        return;
      }
    } catch {
      // `since` rejected or RPC hiccup — full refresh below
    }
  }
  await refresh({ sessions: false });
}

async function switchSession(file, cwd) {
  // a session row always wins over a follow-up on screen: leaving the follow-up
  // also restores the transcript and composer this session needs
  if (state.openFollowup) closeFollowup();
  // same for the library: a session row is a request for the transcript
  if (state.library.open) closeLibrary();
  if (file === state.sessionFile) return;
  const gen = ++switchGen;
  const prevFile = state.sessionFile;
  const prevView = { items: state.items, leafId: state.leafId };
  rememberScroll(prevFile);
  stashCurrentView();

  // Optimistic switch: update highlight, hash and transcript area up front so
  // a cold spawn (~2s) does not leave the previous session on screen. The
  // /api/open round-trip below waits for pi to answer RPC before resolving.
  // NOTE: the previously attached session is NOT aborted — it keeps running
  // in its own pi process on the server and can be re-attached anytime.
  state.sessionFile = file;
  state.executions.clear();
  // a question belongs to the session that asked it; leaving it on screen over
  // another conversation is how an answer got routed to the wrong session
  clearDialogs();
  // queue chips belong to the previous session's process — leaving them set
  // would keep showing the old session's queued messages after a switch. The
  // server re-sends this session's queue once the tab re-attaches.
  state.queued = { steering: [], followUp: [] };
  state.isStreaming = false;
  state.isCompacting = false;
  state.lastActivityAt = null;
  // Problems belong to the session that reported them; carrying them over would
  // leave "your models.json is broken" attached to a session that never said it.
  // The server re-sends this session's own list on attach.
  state.problems = [];
  renderProblems();
  currentAssistant = null;
  $("#composer-hint").textContent = HINT_IDLE;
  renderStatus(); // drop the previous session's queue chips now, not after the spawn
  const cached = viewCache.get(file);
  sessionLoading = !cached;
  state.items = cached ? cached.items : [{ kind: "notice", text: "loading session…" }];
  state.leafId = cached ? cached.leafId : null;
  renderTranscript({ follow: false });
  restoreScroll(file); // this session's own offset, not the previous session's
  renderSidebar();
  syncHash();

  try {
    const resp = await api("/api/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client: CLIENT_ID, sessionFile: file, ...(cwd ? { cwd } : {}) }),
    });
    if (gen !== switchGen) return; // a newer switch took over the UI
    if (resp.cwd) state.cwd = resp.cwd;
    // prefer the caller's cwd, fall back to what the server resolved
    const ws = cwd || resp.cwd;
    if (ws) {
      state.workspace = ws;
      localStorage.setItem(WS_KEY, ws);
    }
    // /api/open either attaches to the already-running process for this file
    // (spawning one is avoided) or starts a fresh one with `--session <file>`.
    // A fresh process avoids the stale-extension-ctx error that in-process
    // switch_session triggers in extensions holding captured contexts.
    await waitPiReady(file);
    if (gen !== switchGen) return;
    await refreshCachedView(file);
    sessionLoading = false;
    updateEmptyState();
    restoreScroll(file); // re-renders above may have moved the offset
    renderSidebar(); // re-render so the .active highlight follows the clicked row
  } catch (err) {
    if (gen !== switchGen) return;
    // Revert the optimistic switch: put the previous session's view back.
    sessionLoading = false;
    state.sessionFile = prevFile;
    state.items = prevView.items;
    state.leafId = prevView.leafId;
    renderTranscript({ follow: false });
    restoreScroll(prevFile);
    renderSidebar();
    syncHash();
    toast(`switch failed: ${err.message}`, "error");
  }
}

/** One new-session request at a time.
 *
 *  Starting a session costs a round trip (and, on a cold workspace, seconds of
 *  extension binding), and the click used to change nothing on screen until all
 *  of it finished — so the button read as dead and got clicked again. Every
 *  repeat opened *another* session server-side: whichever open answered last
 *  won the tab, and the losers were left behind as empty sessions nobody could
 *  reach. Ignoring a second click is the correct answer to all of it. */
let newSessionBusy = false;

async function newSession() {
  if (newSessionBusy) return;
  // a follow-up is a document, not a session: starting a session puts the
  // transcript and composer back before anything else runs
  if (state.openFollowup) closeFollowup();
  // Where to start. `state.workspace` is null on the workspace list, where
  // nothing has been chosen yet — but it is also null in a tab that attached to
  // a session before /api/sessions had a row for its cwd, and refusing there
  // left the button doing nothing but a toast with a live session on screen.
  // The cwd that session is running in is exactly the right place to start.
  const cwd = state.workspace || state.cwd || null;
  if (!cwd) {
    toast("Select a workspace first — pick one from the list or use the folder button", "error");
    return;
  }

  newSessionBusy = true;
  const btn = $("#btn-new-session");
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  const prev = {
    file: state.sessionFile,
    name: state.sessionName,
    items: state.items,
    leafId: state.leafId,
    isStreaming: state.isStreaming,
    isCompacting: state.isCompacting,
    lastActivityAt: state.lastActivityAt,
  };
  try {
    rememberScroll(); // the session being left keeps its offset
    stashCurrentView();
    // Same reason as switchSession: this tab is about to point at a new session,
    // so the previous one's question must not stay in front of it — answering
    // there would be routed to the new session and refused (or worse, before
    // the routing fix, silently dropped while the old session stayed blocked).
    clearDialogs();
    // Optimistic reset, for the same reason switchSession does one: the click
    // has to be acknowledged now, not after /api/open answers. The notice is
    // what says "this is working", and it is why nobody clicks again.
    state.sessionFile = null;
    // the title belongs to the session being left; leaving it up made the header
    // name the previous conversation while the transcript already said "starting
    // a new session", which reads as "the click did nothing"
    state.sessionName = null;
    state.executions.clear();
    state.queued = { steering: [], followUp: [] };
    state.isStreaming = false;
    state.isCompacting = false;
    state.lastActivityAt = null;
    currentAssistant = null;
    sessionLoading = true; // a placeholder, not an empty session: no first-run panel yet
    state.items = [{ kind: "notice", text: "starting a new session…" }];
    state.leafId = null;
    renderTranscript({ follow: false });
    transcriptEl.scrollTop = 0;
    $("#composer-hint").textContent = HINT_IDLE;
    renderStatus(); // drop the previous session's queue chips now, not after the spawn
    renderHeader();
    renderSidebar(); // the old row must stop looking like the open session
    // a reload during the wait must land on the new session, not the old one
    syncHash();

    const resp = await api("/api/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client: CLIENT_ID, sessionFile: null, cwd }),
    });
    if (resp.cwd) state.cwd = resp.cwd;
    state.workspace = cwd;
    localStorage.setItem(WS_KEY, cwd);
    await waitPiReady(null);
    // The session is empty by construction, so the loading flag a switch may
    // have left set would be wrong here: clear it and let the first-run panel
    // take the notice's place.
    sessionLoading = false;
    state.items = [];
    state.problems = [];
    renderProblems();
    renderTranscript({ follow: false });
    transcriptEl.scrollTop = 0;
    await refresh({ sessions: true });
    syncHash();
  } catch (err) {
    // The optimistic reset above emptied the transcript. Leaving it empty over a
    // session that is still there and still running would misreport the failure
    // as a lost session, so put back exactly what was on screen.
    sessionLoading = false;
    state.sessionFile = prev.file;
    state.sessionName = prev.name;
    state.items = prev.items;
    state.leafId = prev.leafId;
    state.isStreaming = prev.isStreaming;
    state.isCompacting = prev.isCompacting;
    state.lastActivityAt = prev.lastActivityAt;
    renderTranscript({ follow: false });
    renderHeader();
    restoreScroll(prev.file);
    renderSidebar();
    syncHash();
    toast(`new session failed: ${err.message}`, "error");
  } finally {
    newSessionBusy = false;
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
  }
}

/** Poll until pi is up and (optionally) reports the expected session file. */
async function waitPiReady(expectedFile) {
  let lastErr;
  for (let i = 0; i < 40; i++) {
    try {
      const st = await cmd("get_state");
      const sf = st.data?.sessionFile || null;
      if (!expectedFile || sf === expectedFile) return st;
      lastErr = new Error(`pi opened ${sf}, expected ${expectedFile}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw lastErr || new Error("pi did not become ready");
}

// ---------------------------------------------------------------------------
// live event handling
// ---------------------------------------------------------------------------
let currentAssistant = null; // streaming assistant item

/** Put plain text into `parent` as a single text node, kept as `parent`'s only
 *  child. A streaming block appends to that one node with `appendData`, which is
 *  why the text must not be re-set (each `textContent =` allocates a new node
 *  and drops the handle). */
function appendPlainText(parent, text) {
  const node = document.createTextNode(text);
  parent.replaceChildren(node);
  return node;
}

/** The single text node holding a streaming block's body. */
function textNodeIn(parent) {
  return parent.firstChild && parent.firstChild.nodeType === Node.TEXT_NODE ? parent.firstChild : null;
}

/** Append one `text_delta`/`thinking_delta` to an already-rendered block.
 *
 *  Returns false when the block's node is not in the tree or its text handle is
 *  gone (a re-render replaced it) — the caller then falls back to marking the
 *  item dirty and doing a full render, which is the old behaviour and always
 *  correct. Returns true when the delta is on screen, so no render is queued at
 *  all: appending a character to a text node is O(delta), where re-rendering the
 *  turn is O(answer length) and Markdown parsing made it O(answer length) per
 *  delta. */
function applyStreamDelta(item, idx, field, delta) {
  if (!item.node || !item.node.isConnected) return false;
  const slot = item._stream && item._stream.get(idx);
  if (!slot || !slot.text || !slot.text.isConnected) return false;
  // `renderTranscript` is what normally keeps a following view pinned to the
  // bottom, and this path skips it — so the follow has to happen here or the
  // answer grows below the fold while the reader stays put. `followViewIfPinned`
  // is a no-op for a reader who has scrolled up.
  followViewIfPinned();
  slot.text.appendData(delta);
  return true;
}

/** Keep the transcript pinned to the bottom while streaming, without stealing
 *  the scroll position from a reader who scrolled up. One boolean tracks whether
 *  the last delta left the view at the bottom, because measuring after the text
 *  grew would always report "scrolled up". */
let streamPinned = true;
function followViewIfPinned() {
  if (!streamPinned) return;
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  pinnedTop = transcriptEl.scrollTop;
  settlePinnedScroll();
}

function findStreamingAssistant() {
  if (currentAssistant && state.items.includes(currentAssistant)) return currentAssistant;
  for (let i = state.items.length - 1; i >= 0; i--) {
    const it = state.items[i];
    if (it.kind === "assistant" && it.streaming) return it;
  }
  return null;
}

/** Re-render the newest assistant turn: its Follow-up control depends on where
 *  the run ended, which only the following message can tell. */
function markLastAssistantDirty() {
  for (let i = state.items.length - 1; i >= 0; i--) {
    if (state.items[i].kind === "assistant") {
      state.items[i].dirty = true;
      return;
    }
  }
}

function ensureBlock(item, idx, type) {
  while (item.blocks.length <= idx) item.blocks.push({ type: "text", text: "" });
  if (item.blocks[idx].type !== type) item.blocks[idx] = { type, text: "" };
  return item.blocks[idx];
}

function handleEvent(record) {
  // Every event for a live run is a sign of life, whichever one it is. Stamping
  // it here rather than in each case means a new event type cannot silently stop
  // the "waiting for a reply" clock without someone noticing.
  //
  // Except pi-ui's own notices about a silence, which are not signs of life:
  // stamping "the wire is up, keep waiting" as activity would reset the very
  // clock it is describing, and the wait would never be named again.
  if (state.isStreaming && !STALL_NOTICE_EVENTS.has(record.event)) {
    state.lastActivityAt = Date.now();
    // Anything the provider sends ends the "checked and up" note; it describes
    // one silence, not the run.
    state.waitingNote = "";
  }
  switch (record.type) {
    case "server": {
      if (record.event === "pi_exit") {
        $("#pi-status").textContent = `pi exited (code ${record.code ?? "?"}) — click to restart`;
        $("#pi-status").className = "pi-status bad";
        $("#pi-status").onclick = restartPi;
        state.isStreaming = false;
        state.lastActivityAt = null;
        // the queue died with the process; leaving the chips up would offer a
        // per-item undo that cannot work
        state.queued = { steering: [], followUp: [] };
        renderStatus();
      } else if (record.event === "pi_error") {
        $("#pi-status").textContent = `pi failed to start: ${record.error}`;
        $("#pi-status").className = "pi-status bad";
      } else if (record.event === "hello") {
        $("#pi-status").textContent = "pi running";
        $("#pi-status").className = "pi-status ok";
      } else if (record.event === "run_stalled") {
        // The server gave up on a run whose provider went silent. Without this
        // the turn simply stopped and the reason lived only in the server log.
        // `proven` distinguishes "the wire was checked and it is gone" from
        // "nothing has arrived for long enough", and `willRetry` means the
        // server is already re-sending — so the toast says which one happened
        // rather than offering a retry that is already underway.
        if (record.willRetry) toast(record.message || "connection lost — re-sending", "warning", 9000);
        else toast(record.message || "the run stalled and was aborted", "error", 9000);
        state.isStreaming = false;
        state.lastActivityAt = null;
        state.waitingNote = "";
        renderStatus();
      } else if (record.event === "run_retrying") {
        // The server re-sent the prompt it had already recorded, and first took
        // the dead attempt back off the session branch. The page has to follow:
        // without this refresh the failed turn stays painted and the re-send
        // appears to duplicate it. `refresh()` rebuilds from the branch, and its
        // live-carry-over only keeps items appended *after* the snapshot was
        // requested — so the abandoned turn is dropped, not duplicated.
        state.isStreaming = true;
        state.lastActivityAt = Date.now();
        state.waitingNote = "";
        renderStatus();
        refresh().catch(() => {});
      } else if (record.event === "run_retry_failed") {
        toast(`re-send failed: ${record.error || "unknown error"} — send the message again to retry`, "error", 12000);
        state.isStreaming = false;
        state.lastActivityAt = null;
        renderStatus();
      } else if (record.event === "run_waiting") {
        // The server looked at the connection and found it healthy: the wait is
        // the model's, not the network's. Shown as its own line so "slow" never
        // reads as "broken".
        state.waitingNote = record.detail || "";
        renderStatus();
      } else if (record.event === "background_processes") {
        // the server watched these appear during a bash call and now reports
        // them (or that they stopped); mirror the list so the panel, the dock
        // rows and the badge stay current without polling. A snapshot is the
        // hand-over on attach rather than a change, so it never raises the mark.
        state.processes = Array.isArray(record.processes) ? record.processes : [];
        if (record.snapshot) state.processesAcked = state.processes.length;
        renderProcessBadge();
        renderProcessBar();
        if (!resourcesOverlay.classList.contains("hidden") && resTab === "processes") renderResources();
      } else if (record.event === "session_problems") {
        // What the SDK reported while building this session. Rendered above the
        // transcript, because the failures it names are otherwise silent.
        state.problems = Array.isArray(record.problems) ? record.problems : [];
        renderProblems();
      }
      break;
    }
    case "agent_start":
      state.isStreaming = true;
      // The clock for "the provider accepted this and has sent nothing back"
      // starts here, not at the HTTP call: agent_start is the earliest point the
      // browser knows a run exists. A previous run's "connection is up" note
      // describes that run, not this one.
      state.lastActivityAt = Date.now();
      state.waitingNote = "";
      renderStatus();
      // a late extension registration can add models after boot's retry loop
      // gave up; top up the picker before the run picks its model
      if (!state.models.length || (state.model && !modelInList(state.model))) loadModels();
      break;
    case "turn_start":
      break;
    case "message_start": {
      // New live items extend the persisted branch without updating leafId —
      // mark the sync dirty so a stashed view falls back to a full refresh.
      entriesDirty = true;
      // which turn carries a run's summary depends on what follows it: a new
      // turn either makes the previous assistant turn the summary (a prompt
      // arrived) or stops it from being one (another turn in the same run)
      markLastAssistantDirty();
      const m = record.message;
      if (m.role === "user") {
        for (const it of buildItemsFromEntries([{ type: "message", message: m }])) {
          it._live = true;
          it.enter = true;
          it.appendedAt = ++liveSeq;
          state.items.push(it);
        }
      } else if (m.role === "assistant") {
        const item = { kind: "assistant", blocks: [], streaming: true, meta: null, ts: m.timestamp, _live: true, enter: true, appendedAt: ++liveSeq };
        state.items.push(item);
        currentAssistant = item;
      } else if (m.role === "toolResult") {
        // A tool result is not its own transcript item: it belongs to the
        // toolCall block of the assistant turn that issued it. Attaching here
        // (and again at message_end) keeps the row filling in live and avoids
        // the placeholder this branch used to push — buildItemsFromEntries
        // sees a single message in isolation, so it could never resolve the
        // call and every result became an orphan row.
        attachToolResult(m);
      } else {
        for (const it of buildItemsFromEntries([{ type: "message", message: m }])) {
          it._live = true;
          it.enter = true;
          it.appendedAt = ++liveSeq;
          state.items.push(it);
        }
      }
      scheduleRender();
      break;
    }
    case "message_update": {
      const ev = record.assistantMessageEvent || {};
      const item = findStreamingAssistant();
      if (!item) break;
      const idx = ev.contentIndex ?? 0;
      // Deltas have a fast path: append into the block's text node and do not
      // re-render at all. Anything that changes the block *structure* (a tool
      // call appearing, a block ending) still takes the full path.
      if (ev.type === "text_delta") {
        const b = ensureBlock(item, idx, "text");
        b.text += ev.delta || "";
        if (applyStreamDelta(item, idx, "text", ev.delta || "")) break;
        item.dirty = true;
      } else if (ev.type === "text_end") {
        ensureBlock(item, idx, "text").text = ev.content ?? "";
        item.dirty = true;
      } else if (ev.type === "thinking_delta") {
        const b = ensureBlock(item, idx, "thinking");
        b.thinking = (b.thinking || "") + (ev.delta || "");
        if (applyStreamDelta(item, idx, "thinking", ev.delta || "")) break;
        item.dirty = true;
      } else if (ev.type === "thinking_end") {
        const b = ensureBlock(item, idx, "thinking");
        b.thinking = ev.content ?? b.thinking;
        item.dirty = true;
      } else if (ev.type === "toolcall_start") {
        item.blocks[idx] = { type: "toolcall", call: { id: ev.id, name: ev.toolName, argsRaw: "" } };
        state.executions.set(ev.id, { status: "pending", updates: [] });
        item.dirty = true;
      } else if (ev.type === "toolcall_delta") {
        const b = item.blocks[idx];
        if (b && b.type === "toolcall") b.call.argsRaw = (b.call.argsRaw || "") + (ev.delta || "");
        item.dirty = true;
      } else if (ev.type === "toolcall_end") {
        const b = item.blocks[idx];
        if (b && b.type === "toolcall") {
          b.call = { id: ev.toolCall.id, name: ev.toolCall.name, arguments: ev.toolCall.arguments || {} };
          try {
            b.call.argsRaw = JSON.stringify(ev.toolCall.arguments);
          } catch {}
        }
        item.dirty = true;
      }
      scheduleRender();
      break;
    }
    case "message_end": {
      const m = record.message;
      if (m.role === "assistant") {
        scheduleStatsRefresh();
        const item = findStreamingAssistant();
        const built = { kind: "assistant", blocks: blocksOf(m), meta: assistantMeta(m), streaming: false, ts: m.timestamp, _rawMessage: m };
        if (item) {
          const i = state.items.indexOf(item);
          // inherit the live sequence number: this object is the same turn, and
          // a refresh in flight must still see it as appended-after-the-snapshot
          built.appendedAt = item.appendedAt;
          state.items[i] = built;
          // The new item is not streaming, so the next render replaces this
          // node's plain text with real Markdown — reuse the element as the
          // reconciliation anchor and let dirty force that rebuild.
          built.node = item.node;
          built.dirty = true;
        } else {
          built.appendedAt = ++liveSeq;
          built.enter = true;
          state.items.push(built);
        }
        currentAssistant = null;
      } else if (m.role === "toolResult") {
        // The authoritative result for the call. message_start already attached
        // it; this repeat keeps the final payload when they differ, and only a
        // result no block claims becomes an orphan row (deduplicated by call id,
        // since start and end both report the same result).
        if (!attachToolResult(m)) {
          const key = m.toolCallId || m.timestamp;
          const exists = state.items.some(
            (it) => it.kind === "toolResultOrphan" && (it.message?.toolCallId || it.message?.timestamp) === key
          );
          if (!exists) state.items.push({ kind: "toolResultOrphan", message: m, ts: m.timestamp, _live: true, appendedAt: ++liveSeq });
        }
      } else {
        // replace the tentative live item pushed by message_start
        const kind = roleKind(m.role, m.customType);
        let idx = -1;
        for (let i = state.items.length - 1; i >= 0; i--) {
          if (state.items[i]._live && state.items[i].kind === kind) {
            idx = i;
            break;
          }
        }
        const built = buildItemsFromEntries([{ type: "message", message: m }])[0];
        if (idx < 0) {
          // A refresh() that ran between message_start and message_end rebuilt
          // state.items from persisted entries, wiping the _live marker. Match
          // the trailing same-kind item (same timestamp/text) instead of
          // pushing a second copy of the message.
          for (let i = state.items.length - 1; i >= 0; i--) {
            const it = state.items[i];
            if (it.kind !== kind || it._live) continue;
            const sameTs = it.ts === m.timestamp || it.entry?.message?.timestamp === m.timestamp;
            const sameText = it.text === built.text;
            // only the trailing item may merge on text alone — an older
            // identical message followed by a reply must stay distinct
            const isLast = i === state.items.length - 1;
            if (sameTs || (isLast && sameText)) {
              idx = i;
              break;
            }
          }
        }
        if (idx >= 0) {
          // the merge keeps the item's live sequence number, so a prompt that
          // arrived while a refresh was in flight survives that refresh
          built.appendedAt = state.items[idx].appendedAt;
          built.node = state.items[idx].node;
          state.items.splice(idx, 1, built);
        } else {
          built.appendedAt = ++liveSeq;
          state.items.push(built);
        }
      }
      scheduleRender();
      break;
    }
    case "tool_execution_start": {
      const ex = state.executions.get(record.toolCallId) || { updates: [] };
      ex.status = "running";
      ex.toolName = record.toolName;
      // When the call actually started, so a row can show how long it has been
      // running. `durationMs` only arrives with `tool_execution_end`, which is
      // exactly the case that never comes for a hung child — see runningFor().
      ex.startedAt = Date.now();
      state.executions.set(record.toolCallId, ex);
      markToolcallDirty(record.toolCallId);
      break;
    }
    case "tool_execution_update": {
      const ex = state.executions.get(record.toolCallId) || { updates: [], status: "running" };
      ex.status = ex.status === "pending" ? "running" : ex.status;
      if (record.partialResult != null) {
        // A subagent re-sends its whole progress snapshot on every tick; only
        // the latest one is ever read, so keeping the history would grow the
        // tab's memory for the whole length of a fan-out.
        if (record.toolName === SUBAGENT_TOOL) ex.updates = [record.partialResult];
        else ex.updates.push(record.partialResult);
      }
      state.executions.set(record.toolCallId, ex);
      markToolcallDirty(record.toolCallId);
      break;
    }
    case "tool_execution_end": {
      const ex = state.executions.get(record.toolCallId) || { updates: [] };
      ex.status = "done";
      ex.result = record.result;
      ex.isError = !!record.isError;
      ex.durationMs = record.durationMs;
      state.executions.set(record.toolCallId, ex);
      markToolcallDirty(record.toolCallId);
      break;
    }
    case "turn_end":
      break;
    case "agent_end":
      break;
    case "agent_settled": {
      state.isStreaming = false;
      state.lastActivityAt = null;
      state.waitingNote = "";
      renderStatus();
      scheduleSettledRefresh();
      break;
    }
    case "queue_update":
      state.queued = { steering: record.steering || [], followUp: record.followUp || [] };
      renderStatus();
      break;
    case "session_info_changed":
      state.sessionName = record.name || null;
      renderHeader();
      loadSessions();
      break;
    case "thinking_level_changed":
      state.thinkingLevel = record.level;
      renderHeader();
      break;
    case "compaction_start":
      state.isCompacting = true;
      toast(`compacting (${record.reason})…`);
      renderStatus();
      break;
    case "compaction_end":
      state.isCompacting = false;
      if (record.result) toast(`compacted: ${fmtTokens(record.result.tokensBefore)} → ~${fmtTokens(record.result.estimatedTokensAfter)} tokens`);
      else if (record.errorMessage) toast(`compaction failed: ${record.errorMessage}`, "error");
      scheduleSettledRefresh();
      renderStatus();
      break;
    case "auto_retry_start":
      toast(`retrying (${record.attempt}/${record.maxAttempts}) in ${(record.delayMs / 1000) | 0}s: ${truncate(record.errorMessage || "", 120)}`, "warning", 8000);
      break;
    case "auto_retry_end":
      if (!record.success) toast(`giving up after ${record.attempt} attempts: ${truncate(record.finalError || "", 200)}`, "error", 10000);
      break;
    case "extension_error":
      toast(`extension error: ${record.error}`, "error", 8000);
      break;
    case "extension_ui_request":
      handleExtensionUI(record);
      break;
    case "bash_execution_update":
      break; // only produced by direct RPC `bash` commands (unused by the UI)
    default:
      break;
  }
}

function roleKind(role, customType) {
  // a background notice keeps its own kind so the card survives the
  // message_start/message_end swap that rebuilds every other message item
  if (role === "custom" && SUBAGENT_NOTICES.has(customType)) return "subagentNotice";
  return { user: "user", system: "system", bashExecution: "bash" }[role] || "notice";
}

function markToolcallDirty(toolCallId) {
  for (const item of state.items) {
    if (item.kind !== "assistant") continue;
    for (const b of item.blocks) {
      if (b.type === "toolcall" && b.call.id === toolCallId) {
        item.dirty = true;
      }
    }
  }
  scheduleRender();
  // an open popup for this call follows the run live
  repaintModal();
}

let refreshTimer = null;
function scheduleSettledRefresh() {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    // Re-pull persisted entries (now includes the just-finished run).
    try {
      await refresh({ sessions: true });
    } catch {}
  }, 250);
}

// The ctx badge in the header updates per assistant message, not only at
// agent_settled — a multi-turn run otherwise shows stale totals until it ends.
let statsTimer = null;
function scheduleStatsRefresh() {
  if (statsTimer) return;
  statsTimer = setTimeout(async () => {
    statsTimer = null;
    try {
      const s = await cmd("get_session_stats");
      state.stats = s.data;
      renderHeader();
    } catch {}
  }, 300);
}

async function restartPi() {
  try {
    // reopen this tab's session in a fresh process (the old one exited);
    // every other session in the pool keeps running untouched
    await api("/api/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client: CLIENT_ID,
        ...(state.sessionFile
          ? { sessionFile: state.sessionFile }
          : { cwd: state.workspace || state.cwd }),
      }),
    });
    await waitPiReady(state.sessionFile);
    $("#pi-status").textContent = "pi running";
    $("#pi-status").className = "pi-status ok";
    $("#pi-status").onclick = null;
    state.queued = { steering: [], followUp: [] }; // queue died with the process
    await refresh({ sessions: false });
    syncHash();
  } catch (err) {
    toast(`restart failed: ${err.message}`, "error");
  }
}

// ---------------------------------------------------------------------------
// extension UI dialogs
// ---------------------------------------------------------------------------
// A queue, not one slot. Two sessions can ask at the same time (or one question
// can arrive while another is still open), and the earlier version overwrote
// the overlay in place — the displaced question then had no button anywhere and
// its session stayed blocked with no visible cause. Each record is shown in
// turn; the answer carries its own id, so routing no longer depends on which
// session this tab happens to be showing.
const dialogQueue = [];
let dialogOpen = null;

function handleExtensionUI(record) {
  if (!["select", "confirm", "input", "editor"].includes(record.method)) {
    if (record.method === "notify") toast(record.message || "", record.notifyType || "info", 6000);
    return;
  }
  // The same record can arrive twice: once live and once in the replay a tab
  // gets on attach. Showing it twice would open a dialog whose answer is
  // already settled, so drop a repeat of one that is queued or on screen.
  if (dialogOpen?.id === record.id || dialogQueue.some((r) => r.id === record.id)) return;
  dialogQueue.push(record);
  if (!dialogOpen) showNextDialog();
}

function showNextDialog() {
  const record = dialogQueue.shift() || null;
  dialogOpen = record;
  const overlay = $("#dialog-overlay");
  if (!record) {
    overlay.classList.add("hidden");
    return;
  }
  const title = $("#dialog-title");
  const body = $("#dialog-body");
  const hint = $("#dialog-hint");
  const cancel = $("#dialog-cancel");
  title.textContent = record.title || record.method;
  hint.textContent = [
    record.timeout ? `auto-resolves in ${Math.round(record.timeout / 1000)}s` : "",
    dialogQueue.length ? `${dialogQueue.length} more waiting` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  let settled = false;
  const send = async (payload) => {
    if (settled) return;
    settled = true;
    overlay.classList.add("hidden");
    let res;
    try {
      res = await fetch("/api/ui-response", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client: CLIENT_ID, id: record.id, ...payload }),
      });
    } catch (err) {
      toast(`dialog response failed: ${err.message}`, "error");
      settled = false;
      overlay.classList.remove("hidden");
      return;
    }
    // The server routes by client, so a tab that switched sessions between the
    // question and the answer used to be told "ok" while the asking session
    // stayed blocked. It now refuses, and the dialog returns to the queue so it
    // can be answered after switching back.
    if (!res.ok) {
      let detail = "";
      try {
        detail = (await res.json()).error || "";
      } catch {
        // a non-JSON body adds nothing
      }
      toast(detail || `dialog response failed: HTTP ${res.status}`, "error", 8000);
      settled = false;
      dialogQueue.unshift(record);
      dialogOpen = null;
      overlay.classList.add("hidden");
      return;
    }
    showNextDialog();
  };
  cancel.onclick = () => send({ cancelled: true });

  body.innerHTML = "";
  if (record.method === "select") {
    for (const opt of record.options || []) {
      body.append(el("div", { class: "opt", text: opt, onclick: () => send({ value: opt }) }));
    }
  } else if (record.method === "confirm") {
    const msg = el("div", { text: record.message || "", style: "white-space:pre-wrap;margin-bottom:12px" });
    const yes = el("button", { text: "Yes", onclick: () => send({ confirmed: true }) });
    const no = el("button", { text: "No", onclick: () => send({ confirmed: false }) });
    yes.style.marginRight = "8px";
    body.append(msg, el("div", {}, yes, no));
  } else if (record.method === "input" || record.method === "editor") {
    const inp =
      record.method === "editor"
        ? Object.assign(document.createElement("textarea"), { value: record.prefill || "" })
        : el("input", { placeholder: record.placeholder || "" });
    const ok = el("button", { text: "OK", onclick: () => send({ value: inp.value }) });
    body.append(inp, el("div", { style: "margin-top:10px" }, ok));
    inp.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return; // IME candidate confirmation
      if (e.key === "Enter" && record.method === "input" && !e.shiftKey) send({ value: inp.value });
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send({ value: inp.value });
    });
    setTimeout(() => inp.focus(), 30);
  }
  overlay.classList.remove("hidden");
}

/** Drop every dialog this tab is showing or holding.
 *
 *  A question belongs to the session that asked it, and the overlay would
 *  otherwise sit in front of a different conversation with no context. The
 *  server keeps the request pending and replays it when the tab attaches back,
 *  so nothing is lost by clearing here. */
function clearDialogs() {
  dialogQueue.length = 0;
  dialogOpen = null;
  $("#dialog-overlay").classList.add("hidden");
}

// ---------------------------------------------------------------------------
// popup: tool request/response viewer, and the raw JSON inspector
// ---------------------------------------------------------------------------
// `livePaint` renders the rich view and is re-run when the tool emits more
// output, so an open popup follows a running call. `payload` is evaluated
// lazily for the Raw JSON toggle and Copy.
let livePaint = null;
let payloadFn = null;
let showRaw = false;

function renderModalBody() {
  const body = $("#modal-body");
  body.innerHTML = "";
  const rawBtn = $("#modal-raw");
  const canToggle = Boolean(livePaint && payloadFn);
  rawBtn.classList.toggle("hidden", !canToggle);
  rawBtn.textContent = showRaw ? "Rendered" : "Raw JSON";
  if (livePaint && !showRaw) body.append(livePaint());
  else if (payloadFn) body.append(jsonBlock(payloadFn(), ""));
  else body.append(el("div", { class: "dim", text: "(nothing to show)" }));
}

function openPopup(title, { paint = null, payload = null } = {}) {
  livePaint = paint;
  payloadFn = payload;
  showRaw = false; // a fresh popup always opens rendered
  $("#modal-title").textContent = title;
  renderModalBody();
  $("#modal-body").scrollTop = 0;
  $("#modal-overlay").classList.remove("hidden");
  $("#modal-close").focus({ preventScroll: true });
}

/** Enlarge an image from the transcript in the modal. Same presentation as a
 *  composer attachment (`attachment-zoom`): the inline thumbnail stays in the
 *  flow, the popup shows the picture at up to 70vh so details are readable.
 *  Clicking it there goes one step further, to the full-window viewer — the
 *  same two-step path a tool-result image takes. */
function openImagePopup(src, title = "image") {
  openPopup(title, {
    paint: () =>
      el(
        "div",
        { class: "attachment-zoom" },
        el("img", { src, alt: title, title: "Click for full screen", onclick: () => openImageViewer(src, title) })
      ),
  });
}

function closeModal() {
  $("#modal-overlay").classList.add("hidden");
  livePaint = null;
  payloadFn = null;
  showRaw = false;
}

/** repaint an open live popup without moving its scroll position */
function repaintModal() {
  if (!livePaint || showRaw || $("#modal-overlay").classList.contains("hidden")) return;
  const keep = $("#modal-body").scrollTop;
  renderModalBody();
  $("#modal-body").scrollTop = keep;
}

/** open one tool call: arguments, execution updates and response in a popup */
function openToolcall(call, block) {
  // the subagent popup leads with the child fan-out, not a generic payload dump
  const current = toolcallState(block);
  if (isSubagentRun(current.call, current.exec, current.result)) {
    openSubagent(call, block);
    return;
  }
  // edit popups carry the target file name in the title — a Cursor edit is one
  // too, even though its tool name is `cursor`
  const editPath = call.name === "edit" ? call.arguments?.path : cursorEditInfo(call, current.result)?.path;
  const title = editPath ? `edit: ${String(editPath).split(/[\\/]/).pop()}` : `tool: ${call.name}`;
  openPopup(title, {
    paint: () => {
      // re-read live state so a running call stays current between repaints
      const st = toolcallState(block);
      return buildToolcallBody(st.call, st.exec, st.result);
    },
    payload: () => {
      const st = toolcallState(block);
      return { toolCall: st.call, execution: st.exec || null, toolResult: st.result };
    },
  });
}

/** raw JSON popup for a message / entry / summary chip */
function openJson(title, payload) {
  openPopup(title, { payload: () => payload });
}

/** orphaned tool result (a result whose call is gone): plain-text body in a popup */
function openRawTool(title, buildBody, payload) {
  openPopup(title, { paint: buildBody, payload: () => payload });
}

$("#modal-close").addEventListener("click", closeModal);
$("#modal-overlay").addEventListener("click", (e) => {
  if (e.target === $("#modal-overlay")) closeModal();
});
$("#modal-raw").addEventListener("click", () => {
  showRaw = !showRaw;
  renderModalBody();
  $("#modal-body").scrollTop = 0;
});
$("#modal-copy").addEventListener("click", () => {
  const text = JSON.stringify(payloadFn ? payloadFn() : null, null, 2);
  navigator.clipboard.writeText(text).then(() => toast("copied"), () => toast("copy failed", "error"));
});

// ---------------------------------------------------------------------------
// composer
// ---------------------------------------------------------------------------
function autosize(ta) {
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
}
// ---------------------------------------------------------------------------
// slash-command autocomplete: typing "/" at the start of the composer lists
// the session's discoverable commands (skills, prompt templates, extensions)
// ---------------------------------------------------------------------------
const cmdMenuEl = el("div", { class: "cmd-menu hidden", role: "listbox", "aria-label": "Slash commands" });
$("#composer").append(cmdMenuEl);
let cmdMatches = [];
let cmdIndex = 0;

/** the word being typed after a leading "/", or null when not composing a command */
function cmdToken() {
  const v = inputEl.value;
  const pos = inputEl.selectionStart;
  if (!v.startsWith("/") || pos == null || inputEl.selectionEnd !== pos) return null;
  const typed = v.slice(1, pos);
  return /\s/.test(typed) ? null : typed;
}

function closeCmdMenu() {
  cmdMenuEl.classList.add("hidden");
  cmdMenuEl.innerHTML = "";
  cmdMatches = [];
  cmdIndex = 0;
}

/** true when the caret sits on the first (ArrowUp) / last (ArrowDown) visual
 *  line of the textarea — arrows must keep their native caret movement while
 *  the user is navigating inside a multi-line draft */
function cursorOnOuterLine(ta) {
  const pos = ta.selectionStart;
  if (pos == null || ta.selectionEnd !== pos) return false;
  if (ta.value.slice(0, pos).includes("\n")) return false; // ArrowUp: not on the first line
  if (ta.value.slice(pos).includes("\n")) return false; // ArrowDown: not on the last line
  return true;
}

function updateCmdMenu() {
  const token = cmdToken();
  // token === "" is valid: a bare "/" lists every command
  if (token == null || !state.commands.length) {
    closeCmdMenu();
    return;
  }
  const q = token.toLowerCase();
  cmdMatches = state.commands
    .filter((c) => c.name.toLowerCase().includes(q))
    .sort(
      (a, b) =>
        Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)) ||
        a.name.localeCompare(b.name)
    )
    .slice(0, 200);
  cmdIndex = 0;
  renderCmdMenu();
}

function renderCmdMenu() {
  if (!cmdMatches.length) {
    closeCmdMenu();
    return;
  }
  cmdMenuEl.innerHTML = "";
  cmdMenuEl.classList.remove("hidden");
  cmdMatches.forEach((c, i) => {
    const selected = i === cmdIndex;
    cmdMenuEl.append(
      el(
        "div",
        {
          class: `cmd-item${selected ? " selected" : ""}`,
          role: "option",
          "aria-selected": String(selected),
          // mousedown (not click) so the composer never loses focus
          onmousedown: (e) => {
            e.preventDefault();
            applyCmdIndex(i);
          },
        },
        el("span", { class: `cmd-source ${c.source || ""}`, text: c.source || "cmd" }),
        el("span", { class: "cmd-name", text: `/${c.name}` }),
        c.description ? el("span", { class: "cmd-desc", text: c.description }) : null
      )
    );
  });
}

function moveCmdIndex(delta) {
  if (!cmdMatches.length) return;
  cmdIndex = (cmdIndex + delta + cmdMatches.length) % cmdMatches.length;
  renderCmdMenu();
  cmdMenuEl.querySelector(".cmd-item.selected")?.scrollIntoView({ block: "nearest" });
}

/** replace the typed "/word" with "/name", keep any args typed after it */
function applyCmdIndex(i) {
  const c = cmdMatches[i];
  if (!c) return;
  const v = inputEl.value;
  const sp = v.search(/\s/);
  const tail = sp === -1 ? "" : v.slice(sp); // args already typed after the first word
  inputEl.value = tail ? `/${c.name}${tail}` : `/${c.name} `;
  const caret = c.name.length + (tail ? 1 : 2);
  inputEl.setSelectionRange(caret, caret);
  autosize(inputEl);
  closeCmdMenu();
  inputEl.focus();
}

const inputEl = $("#input");

// ---------------------------------------------------------------------------
// prompt history: ArrowUp/ArrowDown (terminal-style) recalls previously sent
// prompts; ArrowDown past the newest restores the in-progress draft.
// ---------------------------------------------------------------------------
function promptHistory() {
  try {
    const arr = JSON.parse(localStorage.getItem(PROMPT_HISTORY_KEY) || "[]");
    return Array.isArray(arr) ? arr.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

function rememberPrompt(text) {
  const hist = promptHistory().filter((s) => s !== text);
  hist.push(text); // most recent last
  if (hist.length > PROMPT_HISTORY_MAX) hist.splice(0, hist.length - PROMPT_HISTORY_MAX);
  localStorage.setItem(PROMPT_HISTORY_KEY, JSON.stringify(hist));
}

// -1 = not browsing; otherwise an offset back from the newest entry:
// 0 = newest prompt, 1 = the one before it, …
let historyIndex = -1;
let historyDraft = "";

function resetHistoryBrowse() {
  historyIndex = -1;
}

function showHistoryEntry() {
  const hist = promptHistory();
  const pos = hist.length - 1 - historyIndex;
  if (pos < 0 || pos >= hist.length) return;
  inputEl.value = hist[pos];
  autosize(inputEl);
  inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
}

function historyMove(delta) {
  const hist = promptHistory();
  if (!hist.length) return;
  if (historyIndex === -1) {
    // not browsing yet: ArrowDown is a no-op, ArrowUp enters history at the
    // newest prompt and parks the current draft
    if (delta < 0) return;
    historyDraft = inputEl.value;
    historyIndex = 0;
  } else {
    const next = historyIndex + delta; // ArrowUp = older, ArrowDown = newer
    if (next >= hist.length) return; // already at the oldest entry
    if (next < 0) {
      // walked forward past the newest entry: restore the parked draft
      historyIndex = -1;
      inputEl.value = historyDraft;
      autosize(inputEl);
      inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
      return;
    }
    historyIndex = next;
  }
  showHistoryEntry();
}
inputEl.addEventListener("input", () => {
  autosize(inputEl);
  updateCmdMenu();
  resetHistoryBrowse();
});
inputEl.addEventListener("blur", closeCmdMenu);
inputEl.addEventListener("keydown", (e) => {
  // IME (e.g. Chinese pinyin) in flight: Enter confirms the candidate and must
  // not send or trigger the command menu (keyCode 229 = IME on old Safari/Edge)
  if (e.isComposing || e.keyCode === 229) return;
  if (!cmdMenuEl.classList.contains("hidden")) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveCmdIndex(1);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      moveCmdIndex(-1);
      return;
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
      // Tab always completes; Enter completes unless the typed word already
      // is an exact command name — then it falls through and sends.
      const typed = inputEl.value.slice(1, inputEl.selectionStart);
      const exact = state.commands.some((c) => c.name === typed);
      if (e.key === "Tab" || !exact) {
        e.preventDefault();
        applyCmdIndex(cmdIndex);
        return;
      }
    }
    if (e.key === "Escape") {
      // close the menu without triggering the global Esc actions (abort)
      e.preventDefault();
      e.stopPropagation();
      closeCmdMenu();
      return;
    }
  }
  if (e.key === "ArrowUp" && !e.altKey && !e.ctrlKey && !e.metaKey && cursorOnOuterLine(inputEl)) {
    e.preventDefault();
    historyMove(1);
    return;
  }
  if (e.key === "ArrowDown" && !e.altKey && !e.ctrlKey && !e.metaKey && cursorOnOuterLine(inputEl)) {
    e.preventDefault();
    historyMove(-1);
    return;
  }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendPrompt();
  } else if (e.key === "Escape" && state.isStreaming) {
    abort();
  }
});

// ---------------------------------------------------------------------------
// composer attachments: images ride along as image blocks, documents are read
// into text by the server and ride inside the prompt
//
// pi's RPC prompt takes text and images only, so a PDF, .docx, .html or text
// file is turned into text by `POST /api/extract` and appended to the message.
// The block below is the wire format both sides agree on: the composer writes
// it, the transcript parses it back into a chip instead of showing a document
// inline, and the server leaves the body out of titles and the search index.
// ---------------------------------------------------------------------------
const attachmentsEl = $("#attachments");
const attachments = []; // { kind: "image", data, mimeType, url } | { kind: "doc", … }

const ATTACHED_NAME_MAX = 200;
/** Attribute values go through `esc`, so a quote in a file name cannot break out
 *  of the attribute and the block stays one well-formed element. */
/** The body must not contain the block's own closing tag: a document that
 *  quotes pi-web's markup would otherwise end the block early and spill the
 *  rest of its text into the prompt as loose prose. Breaking the tag with a
 *  space keeps the text readable and the framing unambiguous. */
function safeAttachedBody(text) {
  return String(text || "").replace(/<(\/?)attached-file\b/gi, "<$1 attached-file");
}

function attachedFileBlock(doc) {
  // doc.kind is the composer's "image"|"doc" switch; the block records how the
  // text was extracted (pdf, docx, html, text), which is what a reader of the
  // saved session needs to know
  const attrs = [`name="${esc(doc.name)}"`, `kind="${esc(doc.fileKind || "text")}"`];
  if (doc.pages) attrs.push(`pages="${doc.pages}"`);
  if (doc.truncated) attrs.push(`truncated="true"`);
  return `<attached-file ${attrs.join(" ")}>\n${safeAttachedBody(doc.text)}\n</attached-file>`;
}

const ATTACHED_FILE_RE =
  /<attached-file name="([^"]*)" kind="([^"]*)"(?: pages="(\d+)")?( truncated="true")?>\n([\s\S]*?)\n<\/attached-file>/g;
const unescAttr = (s) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** Split a user message into the words the user typed and the documents the
 *  composer appended. A message without any block comes back unchanged, so the
 *  cost on an ordinary prompt is one failed match. */
function splitAttachedFiles(text) {
  const files = [];
  const body = String(text || "").replace(ATTACHED_FILE_RE, (_, name, kind, pages, truncated, content) => {
    files.push({
      name: unescAttr(name),
      kind: kind || "text",
      pages: pages ? Number(pages) : null,
      truncated: Boolean(truncated),
      body: content,
    });
    return "";
  });
  return files.length ? { text: body.replace(/\n{3,}/g, "\n\n").trim(), files } : { text: String(text || ""), files };
}

/** A readable name for a document chip: the extension is the badge, so the name
 *  does not need to repeat it. */
function fileExt(name) {
  return (String(name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || "file").toUpperCase();
}

function docMeta(doc) {
  const parts = [];
  if (doc.pages) parts.push(`${doc.pages} page${doc.pages === 1 ? "" : "s"}`);
  if (doc.state === "reading") parts.push("reading…");
  else if (doc.state === "error") parts.push(doc.error || "could not be read");
  else {
    parts.push(`${fmtTokens(doc.text.length)} chars`);
    if (doc.truncated) parts.push("truncated");
  }
  return parts.join(" · ");
}

function removeAttachment(i) {
  attachments.splice(i, 1);
  renderAttachments();
}

function renderAttachments() {
  attachmentsEl.innerHTML = "";
  attachmentsEl.classList.toggle("hidden", !attachments.length);
  attachments.forEach((a, i) => {
    const remove = el("button", {
      class: "attachment-remove",
      title: "Remove attachment",
      "aria-label": "Remove attachment",
      text: "✕",
      onclick: () => removeAttachment(i),
    });
    if (a.kind === "doc") {
      // a document is a chip, not a picture: what identifies it is the name and
      // how much text it will add, and the popup is the extracted text itself
      const chip = el(
        "div",
        { class: `attachment-file${a.state === "error" ? " error" : ""}` },
        el("span", { class: "attachment-ext", text: fileExt(a.name) }),
        el(
          "span",
          { class: "attachment-file-text" },
          el("span", { class: "attachment-name", text: a.name, title: a.name }),
          el("span", { class: "attachment-meta", text: docMeta(a) })
        ),
        remove
      );
      if (a.state === "ready") {
        chip.title = "Click to read the extracted text";
        chip.addEventListener("click", (e) => {
          if (e.target.closest(".attachment-remove")) return;
          openPopup(`attachment: ${a.name}`, {
            paint: () => el("pre", { class: "doc-body", text: a.text }),
            payload: () => ({ name: a.name, kind: a.kind, pages: a.pages, truncated: a.truncated, text: a.text }),
          });
        });
      }
      attachmentsEl.append(chip);
      return;
    }
    // clicking a thumbnail opens the full image in the popup for detail review
    const zoom = () => openImagePopup(a.url, "attachment");
    attachmentsEl.append(
      el("div", { class: "attachment" }, el("img", { src: a.url, alt: "attachment preview", title: "Click to enlarge", onclick: zoom }), remove)
    );
  });
}

/** Files an attachment can be built from. Anything else is refused by name so a
 *  mistyped extension is not silently ignored. */
const DOC_EXTENSIONS = new Set(["pdf", "docx", "html", "htm", "txt", "md", "markdown", "csv", "json", "log", "yaml", "yml"]);
/** A file this size goes to the server as base64 in a JSON body, which is 4/3 of
 *  it, so it has to stay clear of the server's 32 MB body cap. Refusing it here
 *  is the difference between a named reason and "Failed to fetch". */
const ATTACH_FILE_MAX_MB = 20;

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error || new Error("could not read the file"));
    reader.readAsDataURL(file);
  });
}

/** Turn a dropped or picked file into an attachment. An image is kept as base64
 *  and sent as an image block; anything else is posted to the server, which
 *  extracts its text. The placeholder goes in first, so a slow PDF shows up in
 *  the row immediately with "reading…" rather than after a pause. */
async function addFile(file) {
  if (file.size > ATTACH_FILE_MAX_MB * 1024 * 1024) {
    toast(`${file.name} is larger than ${ATTACH_FILE_MAX_MB} MB — attach a smaller file`, "error");
    return;
  }
  if (file.type.startsWith("image/")) {
    const url = await readAsDataUrl(file);
    attachments.push({ kind: "image", data: url.slice(url.indexOf(",") + 1), mimeType: file.type, url });
    renderAttachments();
    return;
  }
  const ext = String(file.name).toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] || "";
  if (!DOC_EXTENSIONS.has(ext)) {
    toast(`unsupported file: ${file.name} — attach an image, PDF, .docx, .html or a text file`, "error");
    return;
  }
  const doc = { kind: "doc", name: file.name.slice(0, ATTACHED_NAME_MAX), fileKind: ext, state: "reading" };
  attachments.push(doc);
  renderAttachments();
  try {
    const url = await readAsDataUrl(file);
    const res = await fetch("/api/extract", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: doc.name, data: url.slice(url.indexOf(",") + 1) }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    Object.assign(doc, { state: "ready", kind: "doc", text: body.text, pages: body.pages || null, truncated: !!body.truncated, fileKind: body.kind });
  } catch (err) {
    doc.state = "error";
    doc.error = err.message;
  }
  renderAttachments();
}

async function addFiles(files) {
  const list = [...files];
  if (!list.length) return;
  inputEl.focus();
  // one at a time: every document becomes a request, and a burst of ten would
  // only make the row jump around while they land out of order
  for (const file of list) await addFile(file);
}

// The attach button opens the OS file picker; dropping files still works.
// The input is cleared after every pick so choosing the same file twice in a
// row still fires a change event.
$("#btn-attach").addEventListener("click", () => $("#file-input").click());
$("#file-input").addEventListener("change", (e) => {
  const files = [...(e.target.files || [])];
  if (files.length) addFiles(files);
  e.target.value = "";
});

// File drops are accepted anywhere on the page and routed to the composer.
// Cancelling at window level is what actually prevents the browser's default
// action (opening the dropped file in a tab / navigating away) — a composer-
// scoped handler misses every drop that lands a few pixels outside it.
// Text/URL drags carry no "Files" type and keep their default behavior.
const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
window.addEventListener("dragenter", (e) => hasFiles(e) && e.preventDefault());
window.addEventListener("dragover", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  document.body.classList.add("dropping");
});
window.addEventListener("dragleave", (e) => {
  // dragleave fires on every element crossing; relatedTarget is null only
  // when the pointer actually leaves the window
  if (!e.relatedTarget) document.body.classList.remove("dropping");
});
window.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  document.body.classList.remove("dropping");
  if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});

$("#btn-send").addEventListener("click", sendPrompt);
$("#btn-abort").addEventListener("click", abort);
$("#btn-new-session").addEventListener("click", newSession);
$("#session-filter").addEventListener("input", queueSidebarRender);
/** Re-render the sidebar at most once per typing burst.
 *
 *  A filter keystroke rebuilt every row — 400 sessions is ~19 ms of DOM work, a
 *  dropped frame per character on a large history — and only the final
 *  keystroke's result is ever read. Same shape as `queueSearch`. */
let sidebarTimer = null;
function queueSidebarRender() {
  if (sidebarTimer) clearTimeout(sidebarTimer);
  sidebarTimer = setTimeout(() => {
    sidebarTimer = null;
    renderSidebar();
  }, 120);
}

function showWorkspaces() {
  state.workspace = null;
  localStorage.removeItem(WS_KEY);
  renderSidebar();
}
$("#btn-back-workspaces").addEventListener("click", showWorkspaces);
$("#btn-workspaces").addEventListener("click", openWsPicker);
function selectTab(tab) {
  if (state.sidebarTab === tab) return;
  state.sidebarTab = tab;
  localStorage.setItem(TAB_KEY, tab);
  renderSidebar();
}
$("#tab-workspaces").addEventListener("click", () => selectTab("workspaces"));
$("#tab-recent").addEventListener("click", () => selectTab("recent"));
$("#tab-followups").addEventListener("click", () => {
  selectTab("followups");
  loadFollowups();
});

// ---------------------------------------------------------------------------
// workspace directory picker (local folder chooser dialog)
// ---------------------------------------------------------------------------
const DIR_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
let wsBrowse = null; // { path, parent, dirs, home }

async function browseWs(dir) {
  try {
    wsBrowse = await api(`/api/browse?path=${encodeURIComponent(dir || "")}`);
    renderWsDirs();
  } catch (err) {
    toast(`cannot open directory: ${err.message}`, "error");
  }
}

function renderWsDirs() {
  if (!wsBrowse) return;
  $("#ws-path").textContent = wsBrowse.path;
  $("#ws-path").title = wsBrowse.path;
  $("#ws-up").disabled = !wsBrowse.parent;
  const list = $("#ws-dirs");
  list.innerHTML = "";
  if (!wsBrowse.dirs.length) {
    list.append(el("div", { class: "list-empty", text: "No subdirectories" }));
  }
  for (const name of wsBrowse.dirs) {
    list.append(
      el(
        "div",
        {
          class: "ws-dir",
          onclick: () => browseWs(`${wsBrowse.path}/${name}`),
        },
        el("span", { html: DIR_ICON, "aria-hidden": "true" }),
        el("span", { text: name })
      )
    );
  }
}

function openWsPicker() {
  $("#ws-overlay").classList.remove("hidden");
  browseWs(state.workspace || state.cwd || "");
}

function closeWsPicker() {
  $("#ws-overlay").classList.add("hidden");
}

async function chooseWsDir() {
  if (!wsBrowse) return;
  const cwd = wsBrowse.path;
  closeWsPicker();
  pinWorkspace(cwd);
  state.workspace = cwd;
  localStorage.setItem(WS_KEY, cwd);
  renderSidebar();
  // start a fresh session in the chosen workspace — newSession() owns the
  // restart + transcript clear + URL sync so every "new session" path behaves
  // identically (this used to skip the transcript clear, leaving the old chat
  // on screen after switching workspace)
  await newSession();
}

$("#ws-up").addEventListener("click", () => wsBrowse?.parent && browseWs(wsBrowse.parent));
$("#ws-home").addEventListener("click", () => browseWs(wsBrowse?.home || ""));
$("#ws-cancel").addEventListener("click", closeWsPicker);
$("#ws-choose").addEventListener("click", chooseWsDir);
$("#ws-overlay").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeWsPicker();
});

// ---------------------------------------------------------------------------
// sidebar resize divider
// ---------------------------------------------------------------------------
const SIDEBAR_WIDTH_KEY = "piweb-sidebar-width";
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 560;

function applySidebarWidth(px) {
  // A dragged width is a desktop preference. Below the drawer threshold the
  // sidebar's width comes from the media query, so writing an inline width here
  // would override it and put a 280px column back onto a 390px window.
  if (window.innerWidth <= NARROW_WINDOW) return;
  const w = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, px));
  $("#sidebar").style.width = `${w}px`;
  $("#sidebar").style.minWidth = `${w}px`;
}

$("#resizer").addEventListener("pointerdown", (e) => {
  e.preventDefault();
  const startX = e.clientX;
  const startW = $("#sidebar").getBoundingClientRect().width;
  $("#resizer").classList.add("dragging");
  document.body.classList.add("resizing");
  $("#resizer").setPointerCapture(e.pointerId);
  const onMove = (ev) => applySidebarWidth(startW + (ev.clientX - startX));
  const onUp = (ev) => {
    applySidebarWidth(startW + (ev.clientX - startX));
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round($("#sidebar").getBoundingClientRect().width)));
    $("#resizer").classList.remove("dragging");
    document.body.classList.remove("resizing");
    $("#resizer").removeEventListener("pointermove", onMove);
    $("#resizer").removeEventListener("pointerup", onUp);
    $("#resizer").removeEventListener("pointercancel", onUp);
  };
  $("#resizer").addEventListener("pointermove", onMove);
  $("#resizer").addEventListener("pointerup", onUp);
  $("#resizer").addEventListener("pointercancel", onUp);
});
$("#resizer").addEventListener("dblclick", () => {
  localStorage.removeItem(SIDEBAR_WIDTH_KEY);
  $("#sidebar").style.width = "";
  $("#sidebar").style.minWidth = "";
});
applySidebarWidth(Number(localStorage.getItem(SIDEBAR_WIDTH_KEY)) || 280);

// ---------------------------------------------------------------------------
// theme
//
// Eighteen standalone palettes: six hue families, each as a dark stage and a
// pigmented light page, plus six white pages whose ground is pure #FFFFFF and
// whose only colour is the accent. The button opens a listbox of swatches,
// grouped by polarity — Light, White, Dark — because that is the choice a
// reader actually makes first, and picking one re-points the tokens in
// style.css. The theme name is also the document attribute, so no per-theme
// class juggling is needed and an unknown saved value falls back to the default.
// ---------------------------------------------------------------------------
const ICON_SUN = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`;
const ICON_MOON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`;
/** every palette, in menu order: the twelve light moods first, matching the
 *  picker's Light-then-Dark grouping, then the six dark stages. Each family
 *  sits in both halves, so the menu reads as six hues in two polarities — plus
 *  the six white pages, which are a polarity of their own rather than a family:
 *  a pure #FFFFFF ground whose only colour is the accent. */
const THEMES = [
  "lilac",
  "rose",
  "mist",
  "bloom",
  "sage",
  "dawn",
  "paper",
  "frost",
  "mint",
  "ochre",
  "blush",
  "slate",
  "violet",
  "magenta",
  "cyan",
  "ember",
  "jade",
  "sunset",
];
/** The palettes that paint a dark page: the picker groups by this list and the
 *  toolbar icon reads its polarity from it rather than from the palette name. */
const DARK_THEMES = ["violet", "magenta", "cyan", "ember", "jade", "sunset"];
/** The white pages: a pure #FFFFFF ground with the palette carried by the
 *  accent alone. They are light, so the icon and the daylight glass treat them
 *  as such, but they get their own group in the menu because "white" is the
 *  choice a reader makes when they want the paper out of the way. */
const WHITE_THEMES = ["paper", "frost", "mint", "ochre", "blush", "slate"];
const DEFAULT_THEME = "violet";
/** The palette a first visit gets. The page cannot ask before `boot()` runs, so
 *  `index.html` has an inline copy of this decision to paint the right color
 *  before style.css loads; both must agree, and both follow the OS preference —
 *  a dark desktop gets a dark stage, a light one gets a light mood, so the first
 *  paint matches the room it opens in. */
function firstVisitTheme() {
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "lilac" : DEFAULT_THEME;
}
const THEME_CHROME = {
  violet: "#08001c",
  magenta: "#150006",
  cyan: "#00070d",
  ember: "#140000",
  jade: "#000902",
  lilac: "#d1c4fe",
  rose: "#fdb6d1",
  mist: "#96d7fe",
  bloom: "#febc9f",
  sage: "#98e0bc",
  dawn: "#e6d9fb",
  sunset: "#0e0528",
  // the white pages: the browser chrome stays white, because a tinted bar over
  // a white page is the one seam the palette is not allowed to have
  paper: "#ffffff",
  frost: "#ffffff",
  mint: "#ffffff",
  ochre: "#ffffff",
  blush: "#ffffff",
  slate: "#ffffff",
};
/** a saved value from an older build (a retired palette, "light"/"dark", or one
 *  of the twelve moods this page used to ship) still has to resolve without
 *  throwing, so anything unknown maps onto the closest mood. The two generic
 *  names land on their own polarity, so a reader who had picked "light" once is
 *  not returned to a dark stage. */
function normalizeTheme(theme) {
  if (THEMES.includes(theme)) return theme;
  if (theme === "light") return "lilac";
  if (theme === "dark") return DEFAULT_THEME;
  return firstVisitTheme();
}
/** parse a static SVG string into a live element (no untrusted input) */
function svgIcon(markup) {
  return document.importNode(new DOMParser().parseFromString(markup, "image/svg+xml").documentElement, true);
}
function renderThemePicker(current) {
  const menu = $("#theme-menu");
  menu.innerHTML = "";
  // Polarity first, mood second: the coarse choice is the room the reader wants
  // to work in, the fine one is its ink. The groups are labels, not controls —
  // the options stay one flat radio group underneath, which is what the arrow
  // keys move through, so White has to be adjacent to Light in THEMES for the
  // keyboard to walk the list the way the menu reads.
  for (const [label, names] of [
    ["Light", THEMES.filter((n) => !DARK_THEMES.includes(n) && !WHITE_THEMES.includes(n))],
    ["White", WHITE_THEMES],
    ["Dark", DARK_THEMES],
  ]) {
    menu.append(el("div", { class: "picker-group", text: label }));
    for (const name of names) {
      const isCurrent = name === current;
      menu.append(
        el(
          "button",
          {
            class: `picker-item theme-item swatch-${name}${isCurrent ? " selected" : ""}`,
            role: "option",
            "aria-selected": String(isCurrent),
            "data-theme-name": name,
            onclick: () => applyTheme(name),
          },
          el("span", { class: "theme-swatch", "aria-hidden": "true" }),
          el("span", { class: "theme-name", text: name }),
          el("span", { class: "theme-dot", text: isCurrent ? "✓" : "" })
        )
      );
    }
  }
}
/** index of a palette name in THEMES, or -1 when it is not one */
function themeIndex(name) {
  return THEMES.indexOf(name);
}
function applyTheme(theme) {
  const next = normalizeTheme(theme);
  document.documentElement.dataset.theme = next;
  localStorage.setItem("piweb-theme", next);
  // the icon echoes the polarity, not the palette: sun while dark, moon while light
  $("#btn-theme").replaceChildren(svgIcon(DARK_THEMES.includes(next) ? ICON_SUN : ICON_MOON));
  renderThemePicker(next);
  // keep the browser chrome (mobile address bar, PWA shell) on the same page color
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", THEME_CHROME[next]);
  // Mermaid bakes its colors into each SVG, so the diagrams follow the palette
  redrawMermaid();
}
wirePicker("#btn-theme", "#theme-menu");
$("#btn-thinking-all").addEventListener("click", toggleAllThinking);
document.addEventListener("keydown", (e) => {
  // the theme list is a radio group: arrows move the selection while it is open
  if ($("#theme-menu").classList.contains("hidden")) return;
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  const step = e.key === "ArrowDown" ? 1 : -1;
  const at = themeIndex(document.documentElement.dataset.theme);
  applyTheme(THEMES[Math.min(THEMES.length - 1, Math.max(0, at + step))]);
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  // Tab must stay inside the sheet that is on top. Without this the focus walked
  // straight out of an open popup into the sidebar behind it — measured: from a
  // tool popup, four Tabs reached #btn-sidebar-collapse and then the sidebar's
  // tabs, i.e. the reader was typing into a page dimmed by a modal. Sheets are
  // ordered by z-index; the topmost open one owns the keyboard.
  const sheet = topmostSheet();
  if (!sheet) return;
  const focusables = tabbablesIn(sheet);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (!sheet.contains(active)) {
    // focus escaped (or never entered): put it back at the near edge of the sheet
    e.preventDefault();
    (e.shiftKey ? last : first).focus({ preventScroll: true });
    return;
  }
  if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus({ preventScroll: true });
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
});

/** The topmost open sheet: the one whose overlay is visible and ranks highest.
 *  A sheet is an overlay plus the dialog inside it, so the same helper covers
 *  the tool popup, extension dialogs, the resources inspector, search and the
 *  workspace picker. */
function topmostSheet() {
  let best = null;
  let bestZ = -1;
  for (const id of ["#keys-overlay", "#modal-overlay", "#dialog-overlay", "#ws-overlay", "#search-overlay", "#resources-overlay"]) {
    const overlay = $(id);
    if (!overlay || overlay.classList.contains("hidden")) continue;
    const z = Number(getComputedStyle(overlay).zIndex) || 0;
    if (z > bestZ) {
      bestZ = z;
      best = overlay;
    }
  }
  return best;
}

/** Focusable descendants of a sheet, in tab order. Disabled and visually hidden
 *  controls are skipped, because including them would make the trap look broken
 *  (a Tab that appears to do nothing). */
function tabbablesIn(root) {
  const sel = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return [...root.querySelectorAll(sel)].filter((el) => {
    if (el.closest(".hidden")) return false;
    const cs = getComputedStyle(el);
    return cs.display !== "none" && cs.visibility !== "hidden" && el.getClientRects().length > 0;
  });
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (
      !$("#model-menu").classList.contains("hidden") ||
      !$("#thinking-menu").classList.contains("hidden") ||
      !$("#theme-menu").classList.contains("hidden")
    ) {
      closePickers();
    } else if (!$("#session-info-pop").classList.contains("hidden")) {
      setSessionInfoOpen(false);
    } else if (!$("#prompt-list-pop").classList.contains("hidden")) {
      setPromptListOpen(false);
    } else if (!$("#keys-overlay").classList.contains("hidden")) {
      setShortcutsOpen(false);
    } else if (!resourcesOverlay.classList.contains("hidden")) {
      setResourcesOpen(false);
    } else if (!searchOverlay.classList.contains("hidden")) {
      setSearchOpen(false);
    } else if (!$("#followup-view").classList.contains("hidden")) {
      // an in-place edit takes Escape first: cancelling the edit must not also
      // close the document being edited
      if (state.followupEditing) cancelFollowupEdit();
      else closeFollowup();
    } else if (state.library.open) {
      if (!document.querySelector("#lib-facets .lib-facet-menu:not(.hidden)")) closeLibrary();
      else closeLibraryMenus();
    } else if (!$("#ws-overlay").classList.contains("hidden")) {
      closeWsPicker();
    } else if (!$("#dialog-overlay").classList.contains("hidden")) {
      $("#dialog-cancel").click();
    } else if (!$("#image-overlay").classList.contains("hidden")) {
      // the viewer sits above the tool popup, so it closes first
      closeImageViewer();
    } else if (!$("#modal-overlay").classList.contains("hidden")) {
      closeModal();
    } else if (state.isStreaming && document.activeElement !== inputEl) {
      abort();
    }
  }
});

// ---------------------------------------------------------------------------
// keyboard shortcuts reference
// ---------------------------------------------------------------------------
// Every row here is a binding the code actually installs. A help sheet that
// lists a key that does nothing is worse than no sheet at all, so this is a
// plain data table kept next to the handlers it describes; if a binding moves,
// the row moves with it.
const SHORTCUTS = [
  {
    section: "Composer",
    rows: [
      { keys: ["Enter"], desc: "send the prompt" },
      { keys: ["Shift", "Enter"], desc: "new line" },
      { keys: ["/"], desc: "command and skill menu" },
      { keys: ["↑"], desc: "recall an earlier prompt" },
      { keys: ["↓"], desc: "next prompt, then the draft" },
    ],
  },
  {
    section: "Session",
    rows: [
      { keys: ["Esc"], desc: "stop the run (or close whatever is open)" },
      { keys: ["Cmd/Ctrl", "K"], desc: "search every past session" },
      { keys: ["?"], desc: "this list" },
    ],
  },
  {
    section: "Lists and dialogs",
    rows: [
      { keys: ["↑", "↓"], desc: "move the selection" },
      { keys: ["Enter"], desc: "open the selected row" },
      { keys: ["Esc"], desc: "close the dialog" },
    ],
  },
];

function renderShortcuts() {
  const body = $("#keys-body");
  body.replaceChildren();
  for (const group of SHORTCUTS) {
    body.append(el("div", { class: "keys-section", text: group.section }));
    for (const row of group.rows) {
      const keys = el("span", { class: "keys-keys" });
      for (const k of row.keys) keys.append(el("kbd", { text: k }));
      body.append(el("div", { class: "keys-row" }, keys, el("span", { class: "keys-desc", text: row.desc })));
    }
  }
}

function setShortcutsOpen(open) {
  $("#keys-overlay").classList.toggle("hidden", !open);
  if (open) {
    renderShortcuts();
    $("#keys-close").focus({ preventScroll: true });
  }
}

$("#keys-close").addEventListener("click", () => setShortcutsOpen(false));
$("#keys-overlay").addEventListener("click", (e) => {
  if (e.target === $("#keys-overlay")) setShortcutsOpen(false);
});

// `?` opens the reference, but only when the reader is not typing: a question
// mark inside the composer or a dialog is text, not a command. Modifier-less
// so it does not claim a browser shortcut (Cmd+? is help in some browsers, and
// Shift+? is how `?` is actually typed).
document.addEventListener("keydown", (e) => {
  if (e.key !== "?" || e.metaKey || e.ctrlKey || e.altKey) return;
  const t = e.target;
  // typing in a field is text, not a command
  if (t instanceof HTMLElement && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
  if (!$("#keys-overlay").classList.contains("hidden")) return;
  e.preventDefault();
  setShortcutsOpen(true);
});

// ---------------------------------------------------------------------------
// connection state
// ---------------------------------------------------------------------------
// The server is the only path to the agent: every command is a POST to it and
// every event comes from its SSE stream. When it dies or hangs, nothing works —
// but without a status the page looks fine (transcript readable, sidebar full,
// composer enabled) and a send silently fails with "Failed to fetch". So the
// connection is tracked as one explicit state that drives the banner, the
// sidebar note, the composer and the Retry control.
//
//   live      — the SSE stream is open; anything else is a real error to report
//   retrying  — the stream dropped; EventSource is reconnecting, outcome unknown
//   down      — a request failed at the transport layer, or retrying gave up
let connState = "live";
let connDownSince = 0;
let connBannerDetail = "";
let connReconnectTimer = null;
/** The open SSE stream, so a reconnect can tell "still open" from "gave up". */
let eventStream = null;
let connProbeTimer = null;
/** A request that has not answered in this long is treated as a hang. Node's
 *  fetch has no default timeout, so a wedged server would otherwise leave the
 *  promise (and the UI waiting on it) pending forever. */
const CONN_REQUEST_TIMEOUT_MS = 30000;
/** How often, and with what budget, the page asks the server whether it is
 *  still there. */
const CONN_PROBE_EVERY_MS = 15000;
const CONN_PROBE_TIMEOUT_MS = 8000;

/** True when a fetch failed because the server could not be reached at all, as
 *  opposed to the server answering with an error. `fetch` rejects with a
 *  TypeError for a refused connection, a DNS failure or an aborted request, and
 *  never for a 4xx/5xx — those come back as a Response and `api()` turns them
 *  into an Error with a message, which stays a real per-request error. */
function isTransportError(err) {
  return err instanceof TypeError || /failed to fetch|load failed|networkerror|err_connection/i.test(String(err?.message || ""));
}

/** Record that the server answered. Recovers from any non-live state. */
function markServerReachable() {
  if (connState === "live") return;
  const wasDown = connState === "down";
  connState = "live";
  connDownSince = 0;
  connBannerDetail = "";
  renderConnState();
  if (wasDown) {
    toast("reconnected to the pi-ui server", "info", 3500);
    // The tab missed every event while it was away, and its session may have
    // been disposed (a session nobody is attached to is reaped), so replaying
    // the conversation is the only way to be sure the view matches the server.
    resumeSession().catch(() => {});
  }
}

/** Record that the server is unreachable, with the reason to show. */
function markServerUnreachable(detail, { transient = false } = {}) {
  if (!connDownSince) connDownSince = Date.now();
  if (detail) connBannerDetail = detail;
  const next = transient ? "retrying" : "down";
  // "down" is the stronger statement; a reconnect attempt must not downgrade it
  if (connState !== next && !(next === "retrying" && connState === "down")) {
    connState = next;
  }
  renderConnState();
  if (!transient) scheduleReconnectProbe();
}

/** Ask the server whether it is back, on a backoff, while it is known to be
 *  down. EventSource retries by itself, but a server that was killed and
 *  restarted can leave the stream in a state where the browser's own retry
 *  keeps failing; a plain health request is the reliable probe, and it is what
 *  lets the page say "still down" instead of "retrying" forever. */
function scheduleReconnectProbe() {
  if (connReconnectTimer) return;
  const attempt = () => {
    connReconnectTimer = null;
    if (connState === "live") return;
    fetch("/api/health", { cache: "no-store", signal: timeoutSignal(CONN_REQUEST_TIMEOUT_MS) })
      .then((res) => {
        if (res.ok) {
          markServerReachable();
          if (!eventStream || eventStream.readyState === EventSource.CLOSED) connectEvents();
        } else scheduleReconnectProbe();
      })
      .catch(() => scheduleReconnectProbe());
  };
  connReconnectTimer = setTimeout(attempt, 2500);
}

/** An AbortSignal that fires after `ms`, so a hung request fails like an
 *  unreachable one instead of pending forever. */
function timeoutSignal(ms) {
  return typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}

/** Poll the server's liveness endpoint for as long as the page is open.
 *
 *  This is the only way to catch a server that is *hung* rather than gone: the
 *  process still owns the SSE connection, so no `onerror` fires and the stream
 *  just never produces anything — which is also what an idle session looks
 *  like. Silence on the stream therefore proves nothing, and the server's own
 *  `: ping` comments are invisible to `EventSource`. An explicit health probe
 *  distinguishes the two: it answers when the process is healthy and times out
 *  when it is wedged.
 *
 *  The probe is deliberately cheap and unconditional — `/api/health` does no
 *  disk work — so a 15 s interval costs nothing while removing the "page looks
 *  fine, nothing works" failure entirely. */
function startConnProbe() {
  if (connProbeTimer) return;
  connProbeTimer = setInterval(async () => {
    try {
      const res = await fetch("/api/health", {
        cache: "no-store",
        signal: timeoutSignal(CONN_PROBE_TIMEOUT_MS),
      });
      if (res.ok) {
        // A probe only proves reachability; it does not re-open the session.
        // `markServerReachable` handles the recovery path once.
        if (connState === "live") return;
        markServerReachable();
        if (!eventStream || eventStream.readyState === EventSource.CLOSED) connectEvents();
      } else {
        markServerUnreachable(`the server answered HTTP ${res.status}`);
      }
    } catch {
      markServerUnreachable("no response from the server");
    }
  }, CONN_PROBE_EVERY_MS);
}

/** Reason text for the banner, kept short enough for one ellipsized line. */
function connReason() {
  if (connBannerDetail) return connBannerDetail;
  if (connState === "retrying") return "the live event stream dropped — reconnecting…";
  return "no response from the server";
}

/** Push the connection state into the DOM: banner, sidebar note, composer. */
function renderConnState() {
  const banner = $("#conn-banner");
  const bad = connState !== "live";
  banner.classList.toggle("hidden", !bad);
  banner.classList.toggle("retrying", connState === "retrying");
  if (bad) {
    $("#conn-title").textContent =
      connState === "down" ? "lost contact with the pi-ui server" : "pi-ui server not responding";
    $("#conn-detail").textContent = connReason();
    $("#conn-retry").disabled = connState === "retrying";
    $("#conn-retry").textContent = connState === "retrying" ? "Retrying…" : "Retry now";
  }

  // The sidebar note is the same fact in the corner it has always used; it is
  // no longer the only place, and it names the state rather than "retrying".
  const status = $("#pi-status");
  if (bad) {
    status.textContent = connState === "down" ? "server unreachable" : "reconnecting…";
    status.className = "pi-status bad";
  }

  // Sending cannot work while the server is gone, so the composer says so
  // instead of accepting text and failing after the fact. The draft is kept:
  // whatever the user typed is still there when the server comes back.
  const input = $("#input");
  if (bad) {
    if (!input.dataset.connPlaceholder) input.dataset.connPlaceholder = input.placeholder;
    input.placeholder = "server unreachable — start it, then Retry now";
    input.classList.add("conn-blocked");
  } else {
    if (input.dataset.connPlaceholder) {
      input.placeholder = input.dataset.connPlaceholder;
      delete input.dataset.connPlaceholder;
    }
    input.classList.remove("conn-blocked");
  }
  const send = $("#btn-send");
  if (send) send.disabled = bad;
}

/** Retry button: probe once, now. */
async function retryConnection() {
  const btn = $("#conn-retry");
  btn.disabled = true;
  btn.textContent = "Checking…";
  try {
    const res = await fetch("/api/health", { cache: "no-store" });
    if (!res.ok) throw new Error(`health check returned HTTP ${res.status}`);
    markServerReachable();
    if (!eventStream || eventStream.readyState === EventSource.CLOSED) connectEvents();
    await resumeSession();
  } catch (err) {
    markServerUnreachable(isTransportError(err) ? "no response from the server" : err.message);
    // Re-arm the button so a second press is possible.
    btn.disabled = false;
    btn.textContent = "Retry now";
  }
}

/** Re-attach this tab to its session after the server comes back.
 *
 *  A restart is a new process: the old session may have been reaped, and even
 *  when the file is the same the in-memory run is gone. Opening again is what
 *  makes the conversation live rather than a frozen screenshot. */
async function resumeSession() {
  await api("/api/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client: CLIENT_ID, sessionFile: state.sessionFile || undefined, cwd: state.cwd }),
  });
  await refresh({ sessions: true, stats: true });
  loadModels();
  loadProcesses({ acknowledge: true });
}

$("#conn-retry").addEventListener("click", retryConnection);

function connectEvents() {
  // one SSE stream per tab: only events of the session this tab is attached
  // to arrive here, so parallel tabs never interleave each other's output
  eventStream?.close();
  const es = new EventSource(`/api/events?client=${encodeURIComponent(CLIENT_ID)}`);
  eventStream = es;
  es.onopen = () => {
    // "hello" is the server's own greeting; onopen only says the TCP stream is
    // up, which is enough to know the process is alive again.
    markServerReachable();
  };
  es.onmessage = (m) => {
    markServerReachable();
    try {
      handleEvent(JSON.parse(m.data));
    } catch (err) {
      console.error("bad event", err);
    }
  };
  es.onerror = () => {
    // EventSource reconnects by itself while readyState is CONNECTING. That is
    // genuinely "retrying", not "down" — but if the server is gone the browser
    // retries forever without ever succeeding, so the probe and the banner are
    // what stop the page from looking healthy while nothing works.
    if (es.readyState === EventSource.CLOSED) {
      markServerUnreachable("the live event stream was closed by the server");
    } else {
      markServerUnreachable("", { transient: true });
    }
  };
}

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
(async function boot() {
  applyTheme(localStorage.getItem("piweb-theme") || firstVisitTheme());
  // Restore the reader's text size before anything paints, so the first
  // transcript is already at the size they chose.
  applyTextSize(textSizeIndex());
  // Paint the initial state first: if the server is already gone, the banner
  // and the composer note must be on screen before any request is awaited, so
  // the page never shows an enabled composer over a dead server.
  renderConnState();
  // An empty problems list draws nothing; the point is to have the element in a
  // defined state before the first `session_problems` event arrives.
  renderProblems();
  const cfg = await api("/api/config").catch(() => null);
  state.cwd = cfg?.cwd;
  // A boot where the config never arrived means there is nothing to attach to.
  // Do not fall through to the rest of boot: it would issue a dozen more fetches
  // that can only fail, and each would repaint the same error.
  if (!cfg) {
    markServerUnreachable("this tab cannot reach the pi-ui server");
    return;
  }
  connectEvents();
  // Liveness polling starts with the first successful connection and runs for
  // the life of the page: an SSE stream cannot report a *hung* server, so this
  // is what notices one.
  startConnProbe();
  // Paint the first-run panel BEFORE awaiting /api/open. That round-trip is
  // dominated by server-side extension work — measured 628-1200 ms to first
  // paint, with ~330 ms of it inside one usage extension re-parsing session
  // files — and it answers with 308 bytes. It was the gate on the page's
  // largest paint (the panel's own lede was the LCP element), so the opening
  // screen waited on a session that had not been created yet. A fresh tab has
  // no items, so the empty state is already the right thing to show; a hash
  // deep link that re-points to a real session still replaces it below.
  const hs0 = hashState();
  if (!hs0?.session || hs0.session === "new") updateEmptyState();
  // Sessions are no longer auto-started by the server: this tab opens its own
  // (a fresh one in the server cwd; the hash deep link below may re-point it
  // to an existing file, attaching to that file's process if one is live).
  await api("/api/open", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client: CLIENT_ID }),
  }).catch(() => {});
  // Not awaited: the retry loop re-renders the picker as providers land, and
  // boot must not stall on a slow extension registration.
  loadModels({ retry: true });
  await refresh({ sessions: true });
  // Follow-ups are read once at boot so the tab is populated before it is
  // clicked; the list is a directory read, not a session parse.
  loadFollowups();
  // A session opened onto an existing conversation may already hold leftovers
  // from earlier bash calls; their rows show at once and the badge stays off,
  // since this tab has now seen them. A process that starts later raises it.
  loadProcesses({ acknowledge: true });
  // poll the session list so the sidebar's background-run dots stay current
  // poll the session list so the sidebar's background-run dots stay current.
  // Skipped while the server is known to be unreachable: the reconnect probe is
  // already polling health, and a second poll would only add failing requests
  // (and console noise) behind a banner that already says what is wrong.
  setInterval(() => {
    if (connState === "live") loadSessions().catch(() => {});
  }, 8000);
  // deep link: #ws=<cwd>&session=<file|new>[&followup=<id>] — open the hashed
  // session if it differs from what this tab started with
  const hs = hashState();
  const target = hs?.session && hs.session !== "new" ? hs.session : null;
  if (target && target !== state.sessionFile) {
    const meta = state.sessions.find((s) => s.file === target);
    // switchSession reverts the view, restores the hash and toasts the reason when
    // the target cannot be opened (a bookmark whose session was deleted, or a new
    // session that never got written). Nothing to do here but let it report.
    await switchSession(target, meta?.cwd || hs.ws || undefined);
  } else {
    syncHash();
  }
  if (hs?.followup) await openFollowup(hs.followup);
  $("#composer-hint").textContent = HINT_IDLE;
  inputEl.focus();
})();
