window.__ModuleLoader__.load({ id: '@helmharness/memory', factory: (require) => { var module = { exports: {} }; var exports = module.exports;
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/memory/client.tsx
var client_exports = {};
__export(client_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(client_exports);
var import_react = require("react");
var import_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");

// src/memory/api.ts
var import_zod = require("zod");
var MemoryApiError = class extends Error {
  code;
  status;
  constructor(code, message, status) {
    super(message);
    this.name = "MemoryApiError";
    this.code = code;
    this.status = status;
  }
};
var MemoryIdentitySchema = import_zod.z.object({
  userId: import_zod.z.string(),
  agentId: import_zod.z.string()
});
var MemoryScopeSchema = MemoryIdentitySchema.extend({
  projectScope: import_zod.z.string()
});
var MemoryConfigSchema = import_zod.z.object({
  enabled: import_zod.z.boolean(),
  generate: import_zod.z.boolean(),
  use: import_zod.z.boolean(),
  maxSessionsPerRun: import_zod.z.number(),
  maxSessionAgeDays: import_zod.z.number(),
  minSessionIdleHours: import_zod.z.number(),
  maxSummariesForConsolidation: import_zod.z.number(),
  maxUnusedDays: import_zod.z.number(),
  concurrency: import_zod.z.number(),
  leaseSeconds: import_zod.z.number(),
  retryDelaySeconds: import_zod.z.number(),
  maxRolloutBytes: import_zod.z.number(),
  maxSummaryBytes: import_zod.z.number(),
  maxSearchResults: import_zod.z.number()
});
var PipelineReportSchema = import_zod.z.object({
  skipped: import_zod.z.enum(["disabled", "no_model", "aborted"]).optional(),
  claimed: import_zod.z.number(),
  withOutput: import_zod.z.number(),
  noOutput: import_zod.z.number(),
  failed: import_zod.z.number(),
  phase2: import_zod.z.string(),
  scopesUpdated: import_zod.z.number(),
  scopeReports: import_zod.z.record(import_zod.z.string(), import_zod.z.string())
});
var MemoryStatusSchema = import_zod.z.object({
  config: MemoryConfigSchema,
  identity: MemoryIdentitySchema,
  running: import_zod.z.boolean(),
  counts: import_zod.z.object({
    outputs: import_zod.z.number(),
    notes: import_zod.z.number(),
    scopes: import_zod.z.number()
  }),
  lastReport: PipelineReportSchema.nullable(),
  lastError: import_zod.z.string().nullable()
});
var Stage1OutputSchema = import_zod.z.object({
  sessionId: import_zod.z.string(),
  cwd: import_zod.z.string(),
  userId: import_zod.z.string(),
  agentId: import_zod.z.string(),
  projectScope: import_zod.z.string(),
  sourceSessionId: import_zod.z.string().nullable(),
  provenance: import_zod.z.enum(["extracted", "user_edited"]),
  sourceUpdatedAt: import_zod.z.number(),
  generatedAt: import_zod.z.number(),
  slug: import_zod.z.string(),
  fileName: import_zod.z.string(),
  summary: import_zod.z.string(),
  usageCount: import_zod.z.number(),
  lastUsage: import_zod.z.number().nullable()
});
var SourceQuoteSchema = import_zod.z.object({
  messageIndex: import_zod.z.number(),
  text: import_zod.z.string()
});
var OutputDetailSchema = import_zod.z.object({
  output: Stage1OutputSchema,
  sourceQuotes: import_zod.z.array(SourceQuoteSchema)
});
var MemoryNoteSchema = import_zod.z.object({
  noteId: import_zod.z.string(),
  userId: import_zod.z.string(),
  agentId: import_zod.z.string(),
  projectScope: import_zod.z.string(),
  kind: import_zod.z.enum(["remember", "forget", "correct"]),
  provenance: import_zod.z.enum(["user_note", "agent_recorded"]),
  text: import_zod.z.string(),
  userQuote: import_zod.z.string().nullable(),
  sessionId: import_zod.z.string().nullable(),
  createdAt: import_zod.z.number()
});
var StoredSummarySchema = import_zod.z.object({
  scope: MemoryScopeSchema,
  scopeKey: import_zod.z.string(),
  text: import_zod.z.string(),
  inputSignature: import_zod.z.string(),
  generatedAt: import_zod.z.number()
});
var AuditEntrySchema = import_zod.z.object({
  eventId: import_zod.z.string(),
  sessionId: import_zod.z.string(),
  runId: import_zod.z.string().nullable(),
  scopeKey: import_zod.z.string(),
  kind: import_zod.z.enum(["injected", "read", "search", "cited", "note"]),
  targetId: import_zod.z.string().nullable(),
  detail: import_zod.z.record(import_zod.z.string(), import_zod.z.unknown()),
  createdAt: import_zod.z.number()
});
var SessionMemoryViewSchema = import_zod.z.object({
  sessionId: import_zod.z.string(),
  scope: MemoryScopeSchema,
  flags: import_zod.z.object({
    use: import_zod.z.boolean(),
    generate: import_zod.z.boolean()
  }),
  summary: StoredSummarySchema.nullable(),
  audit: import_zod.z.object({
    injections: import_zod.z.array(AuditEntrySchema),
    reads: import_zod.z.array(AuditEntrySchema),
    citations: import_zod.z.array(AuditEntrySchema),
    searches: import_zod.z.array(AuditEntrySchema),
    notes: import_zod.z.array(AuditEntrySchema)
  })
});
var SessionSummarySchema = import_zod.z.object({
  sessionId: import_zod.z.string(),
  cwd: import_zod.z.string(),
  title: import_zod.z.string().nullable()
});
async function request(path, schema, init) {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...init?.body === void 0 ? {} : { "content-type": "application/json" },
      ...init?.headers
    },
    credentials: "same-origin"
  });
  const text = await response.text();
  let parsedBody;
  try {
    parsedBody = text === "" ? null : JSON.parse(text);
  } catch {
    throw new MemoryApiError("invalid-json", "\u670D\u52A1\u8FD4\u56DE\u4E86\u65E0\u6CD5\u89E3\u6790\u7684\u54CD\u5E94", response.status);
  }
  if (!response.ok) {
    const err = import_zod.z.object({ error: import_zod.z.object({ code: import_zod.z.string(), message: import_zod.z.string() }) }).safeParse(parsedBody);
    if (err.success) throw new MemoryApiError(err.data.error.code, err.data.error.message, response.status);
    throw new MemoryApiError("http-" + String(response.status), "\u957F\u671F\u8BB0\u5FC6\u8BF7\u6C42\u5931\u8D25", response.status);
  }
  const checked = schema.safeParse(parsedBody);
  if (!checked.success) throw new MemoryApiError("invalid-response", "\u670D\u52A1\u8FD4\u56DE\u7684\u8BB0\u5FC6\u6570\u636E\u683C\u5F0F\u65E0\u6548", response.status);
  return checked.data;
}
function describeMemoryError(error) {
  if (error instanceof MemoryApiError) return error.message + " (" + error.code + ")";
  return error instanceof Error ? error.message : String(error);
}
function getMemoryStatus(signal) {
  return request("/api/memory/status", MemoryStatusSchema, signal === void 0 ? void 0 : { signal });
}
function updateMemoryConfig(patch) {
  return request("/api/memory/config", MemoryConfigSchema, {
    method: "PUT",
    body: JSON.stringify(patch)
  });
}
function listSessions(signal) {
  return request("/api/sessions", import_zod.z.array(SessionSummarySchema), signal === void 0 ? void 0 : { signal });
}
function getSessionMemory(sessionId, signal) {
  return request("/api/sessions/" + encodeURIComponent(sessionId) + "/memory", SessionMemoryViewSchema, signal === void 0 ? void 0 : { signal });
}
function updateSessionMemoryFlags(sessionId, flags) {
  return request("/api/sessions/" + encodeURIComponent(sessionId) + "/memory", SessionMemoryViewSchema, {
    method: "PUT",
    body: JSON.stringify(flags)
  });
}
function listMemoryOutputs(sessionId, signal) {
  const qs = sessionId !== void 0 && sessionId !== "" ? "?sessionId=" + encodeURIComponent(sessionId) : "";
  return request("/api/memory/outputs" + qs, import_zod.z.object({ outputs: import_zod.z.array(Stage1OutputSchema) }), signal === void 0 ? void 0 : { signal });
}
function getMemoryOutputDetail(sessionId) {
  return request("/api/memory/outputs/" + encodeURIComponent(sessionId), OutputDetailSchema);
}
function editMemoryOutput(sessionId, summary) {
  return request("/api/memory/outputs/" + encodeURIComponent(sessionId), import_zod.z.object({ output: Stage1OutputSchema }), {
    method: "PUT",
    body: JSON.stringify({ summary })
  });
}
function deleteMemoryOutput(sessionId) {
  return request("/api/memory/outputs/" + encodeURIComponent(sessionId), import_zod.z.object({ deleted: import_zod.z.boolean() }), {
    method: "DELETE"
  });
}
function listMemoryNotes(sessionId, signal) {
  const qs = sessionId !== void 0 && sessionId !== "" ? "?sessionId=" + encodeURIComponent(sessionId) : "";
  return request("/api/memory/notes" + qs, import_zod.z.object({ notes: import_zod.z.array(MemoryNoteSchema) }), signal === void 0 ? void 0 : { signal });
}
function addMemoryNote(input) {
  return request("/api/memory/notes", import_zod.z.object({ note: MemoryNoteSchema }), {
    method: "POST",
    body: JSON.stringify(input)
  });
}
function retractMemoryNote(noteId) {
  return request("/api/memory/notes/" + encodeURIComponent(noteId), import_zod.z.object({ retracted: import_zod.z.boolean() }), {
    method: "DELETE"
  });
}
function triggerConsolidation(sessionId) {
  return request("/api/memory/consolidate", PipelineReportSchema, {
    method: "POST",
    body: JSON.stringify({
      forceIdle: true,
      ...sessionId !== void 0 && sessionId !== "" ? { sessionId } : {}
    })
  });
}
function deleteAllMemories() {
  return request("/api/memory", import_zod.z.object({ ok: import_zod.z.boolean() }), {
    method: "DELETE"
  });
}

// src/memory/client.tsx
var import_jsx_runtime = require("react/jsx-runtime");
var inject = ["slots"];
var SETTINGS_SECTION_ID = "helmharness-memory";
var SELECTED_SESSION_KEY = "helmharness.memory.session";
var page = {
  display: "flex",
  flexDirection: "column",
  gap: 20,
  maxWidth: 780,
  paddingTop: 8,
  color: "var(--dsw-alias-label-primary)",
  fontSize: 13,
  lineHeight: 1.5
};
var card = {
  display: "flex",
  flexDirection: "column",
  gap: 12,
  padding: 16,
  border: "1px solid var(--dsw-alias-border-l1)",
  borderRadius: 12,
  background: "var(--dsw-alias-bg-layer-1)"
};
var row = { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" };
var between = { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" };
var title = { margin: 0, fontSize: 18, lineHeight: "26px", fontWeight: 600 };
var sectionTitle = { margin: 0, fontSize: 14, fontWeight: 600 };
var subtitle = { margin: 0, color: "var(--dsw-alias-label-secondary)" };
var hint = { color: "var(--dsw-alias-label-tertiary)", fontSize: 12 };
var mono = { fontFamily: "var(--ds-font-family-code)", fontSize: 12, overflowWrap: "anywhere" };
var errorText = { color: "var(--dsw-alias-state-error-primary)", overflowWrap: "anywhere" };
var successText = { color: "var(--dsw-alias-state-success-primary)" };
var selectStyle = {
  boxSizing: "border-box",
  width: "100%",
  height: 36,
  padding: "0 10px",
  border: "1px solid var(--dsw-alias-border-l1)",
  borderRadius: 8,
  background: "var(--dsw-alias-bg-layer-1)",
  color: "var(--dsw-alias-label-primary)",
  fontFamily: "inherit",
  fontSize: 13
};
var textareaStyle = {
  boxSizing: "border-box",
  width: "100%",
  minHeight: 120,
  padding: "8px 10px",
  border: "1px solid var(--dsw-alias-border-l1)",
  borderRadius: 8,
  background: "var(--dsw-alias-bg-layer-2)",
  color: "var(--dsw-alias-label-primary)",
  fontFamily: "var(--ds-font-family-code)",
  fontSize: 12,
  lineHeight: 1.5,
  resize: "vertical"
};
var pre = {
  margin: 0,
  padding: 12,
  maxHeight: 260,
  overflow: "auto",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
  borderRadius: 8,
  border: "1px solid var(--dsw-alias-border-l1)",
  background: "var(--dsw-alias-bg-layer-2)",
  color: "var(--dsw-alias-label-secondary)",
  fontFamily: "var(--ds-font-family-code)",
  fontSize: 12
};
function formatTime(ms) {
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}
function noteKindLabel(kind) {
  switch (kind) {
    case "remember":
      return "\u8BB0\u4F4F";
    case "correct":
      return "\u66F4\u6B63";
    case "forget":
      return "\u9057\u5FD8";
  }
}
function noteKindTone(kind) {
  switch (kind) {
    case "remember":
      return "success";
    case "correct":
      return "warning";
    case "forget":
      return "danger";
  }
}
function MemoryPage() {
  const [status, setStatus] = (0, import_react.useState)();
  const [sessions, setSessions] = (0, import_react.useState)([]);
  const [selectedSession, setSelectedSession] = (0, import_react.useState)("");
  const [sessionMemory, setSessionMemory] = (0, import_react.useState)();
  const [outputs, setOutputs] = (0, import_react.useState)([]);
  const [notes, setNotes] = (0, import_react.useState)([]);
  const [inspected, setInspected] = (0, import_react.useState)();
  const [editingId, setEditingId] = (0, import_react.useState)();
  const [editDraft, setEditDraft] = (0, import_react.useState)("");
  const [noteKind, setNoteKind] = (0, import_react.useState)("remember");
  const [noteScope, setNoteScope] = (0, import_react.useState)("project");
  const [noteText, setNoteText] = (0, import_react.useState)("");
  const [confirmClearAll, setConfirmClearAll] = (0, import_react.useState)(false);
  const [busy, setBusy] = (0, import_react.useState)();
  const [notice, setNotice] = (0, import_react.useState)();
  const [failure, setFailure] = (0, import_react.useState)();
  const loadScopeData = (0, import_react.useCallback)(async (sessionId, signal) => {
    const [nextOutputs, nextNotes] = await Promise.all([
      listMemoryOutputs(sessionId === "" ? void 0 : sessionId, signal),
      listMemoryNotes(sessionId === "" ? void 0 : sessionId, signal)
    ]);
    if (signal?.aborted === true) return;
    setOutputs(nextOutputs.outputs);
    setNotes(nextNotes.notes);
    if (sessionId !== "") {
      const nextSession = await getSessionMemory(sessionId, signal);
      if (signal !== void 0 && signal.aborted) return;
      setSessionMemory(nextSession);
    } else {
      setSessionMemory(void 0);
    }
  }, []);
  const loadAll = (0, import_react.useCallback)(async (signal) => {
    try {
      const [nextStatus, nextSessions] = await Promise.all([
        getMemoryStatus(signal),
        listSessions(signal)
      ]);
      if (signal?.aborted === true) return;
      setStatus(nextStatus);
      setSessions(nextSessions);
      const remembered = window.localStorage.getItem(SELECTED_SESSION_KEY) ?? "";
      const chosen = nextSessions.some((item) => item.sessionId === remembered) ? remembered : nextSessions[0]?.sessionId ?? "";
      setSelectedSession(chosen);
      await loadScopeData(chosen, signal);
      setFailure(void 0);
    } catch (error) {
      if (signal?.aborted === true) return;
      setFailure(describeMemoryError(error));
    }
  }, [loadScopeData]);
  (0, import_react.useEffect)(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadAll]);
  const refresh = async (sessionId = selectedSession) => {
    setBusy("refresh");
    setFailure(void 0);
    try {
      const [nextStatus, nextSessions] = await Promise.all([getMemoryStatus(), listSessions()]);
      setStatus(nextStatus);
      setSessions(nextSessions);
      const chosen = nextSessions.some((item) => item.sessionId === sessionId) ? sessionId : nextSessions[0]?.sessionId ?? "";
      setSelectedSession(chosen);
      await loadScopeData(chosen);
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  const chooseSession = async (sessionId) => {
    setSelectedSession(sessionId);
    if (sessionId === "") window.localStorage.removeItem(SELECTED_SESSION_KEY);
    else window.localStorage.setItem(SELECTED_SESSION_KEY, sessionId);
    setInspected(void 0);
    setEditingId(void 0);
    setFailure(void 0);
    try {
      await loadScopeData(sessionId);
    } catch (error) {
      setFailure(describeMemoryError(error));
    }
  };
  const toggleConfig = async (patch) => {
    setBusy("config");
    setFailure(void 0);
    setNotice(void 0);
    try {
      await updateMemoryConfig(patch);
      await refresh();
      setNotice("\u8BB0\u5FC6\u8BBE\u7F6E\u5DF2\u4FDD\u5B58");
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  const toggleSessionFlag = async (flags) => {
    if (selectedSession === "") return;
    setBusy("session-flags");
    setFailure(void 0);
    setNotice(void 0);
    try {
      const next = await updateSessionMemoryFlags(selectedSession, flags);
      setSessionMemory(next);
      setNotice("\u5F53\u524D\u4F1A\u8BDD\u7684\u8BB0\u5FC6\u5F00\u5173\u5DF2\u66F4\u65B0");
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  const runConsolidate = async () => {
    setBusy("consolidate");
    setFailure(void 0);
    setNotice(void 0);
    try {
      const report = await triggerConsolidation(selectedSession === "" ? void 0 : selectedSession);
      await refresh();
      if (report.skipped !== void 0) {
        setNotice("\u5DF2\u8DF3\u8FC7\u6574\u7406\uFF1A" + report.skipped);
      } else {
        setNotice(
          "\u6574\u7406\u5B8C\u6210\uFF1A\u63D0\u53D6 " + String(report.withOutput) + " \u6761\uFF08\u65E0\u5185\u5BB9 " + String(report.noOutput) + "\uFF0C\u5931\u8D25 " + String(report.failed) + "\uFF09\uFF0C\u5408\u5E76\u72B6\u6001 " + report.phase2
        );
      }
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  const inspectOutput = async (sessionId) => {
    if (inspected?.output.sessionId === sessionId) {
      setInspected(void 0);
      return;
    }
    setBusy("inspect:" + sessionId);
    setFailure(void 0);
    try {
      const detail = await getMemoryOutputDetail(sessionId);
      setInspected(detail);
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  const saveEdit = async (sessionId) => {
    setBusy("edit:" + sessionId);
    setFailure(void 0);
    setNotice(void 0);
    try {
      await editMemoryOutput(sessionId, editDraft);
      setEditingId(void 0);
      setEditDraft("");
      if (inspected?.output.sessionId === sessionId) {
        setInspected(await getMemoryOutputDetail(sessionId));
      }
      await refresh();
      setNotice("\u5DF2\u66F4\u65B0\u6761\u76EE\u5185\u5BB9\uFF1B\u4E0B\u6B21\u6574\u7406\u5C06\u540C\u6B65\u66F4\u65B0\u9879\u76EE\u6458\u8981");
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  const removeOutput = async (sessionId) => {
    setBusy("delete:" + sessionId);
    setFailure(void 0);
    setNotice(void 0);
    try {
      await deleteMemoryOutput(sessionId);
      if (inspected?.output.sessionId === sessionId) setInspected(void 0);
      if (editingId === sessionId) setEditingId(void 0);
      await refresh();
      setNotice("\u5DF2\u5220\u9664\u8BE5\u6761\u8BB0\u5FC6\uFF0C\u5E76\u5173\u95ED\u539F\u4F1A\u8BDD\u81EA\u52A8\u91CD\u63D0");
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  const submitNote = async () => {
    const trimmed = noteText.trim();
    if (trimmed === "") return;
    setBusy("add-note");
    setFailure(void 0);
    setNotice(void 0);
    try {
      await addMemoryNote({
        kind: noteKind,
        text: trimmed,
        scope: noteScope,
        ...selectedSession === "" ? {} : { sessionId: selectedSession }
      });
      setNoteText("");
      await refresh();
      setNotice("\u5DF2\u8BB0\u5F55\u7B14\u8BB0\uFF1B\u70B9\u51FB\u201C\u7ACB\u5373\u6574\u7406\u201D\u6216\u5728\u540E\u53F0\u5DE9\u56FA\u540E\u751F\u6548");
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  const removeNote = async (noteId) => {
    setBusy("retract:" + noteId);
    setFailure(void 0);
    setNotice(void 0);
    try {
      await retractMemoryNote(noteId);
      await refresh();
      setNotice("\u5DF2\u64A4\u9500\u8BE5\u7B14\u8BB0");
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  const clearAll = async () => {
    if (!confirmClearAll) {
      setConfirmClearAll(true);
      return;
    }
    setBusy("clear-all");
    setFailure(void 0);
    setNotice(void 0);
    try {
      await deleteAllMemories();
      setInspected(void 0);
      setEditingId(void 0);
      setConfirmClearAll(false);
      await refresh();
      setNotice("\u5DF2\u6E05\u7A7A\u6240\u6709\u957F\u671F\u8BB0\u5FC6\u4E0E\u5BA1\u8BA1\u8BB0\u5F55");
    } catch (error) {
      setFailure(describeMemoryError(error));
    } finally {
      setBusy(void 0);
    }
  };
  if (status === void 0) {
    return /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: page, "data-memory-settings": true, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: hint, children: failure === void 0 ? "\u6B63\u5728\u8BFB\u53D6\u957F\u671F\u8BB0\u5FC6\u8BBE\u7F6E\u2026" : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: errorText, children: failure }) }) });
  }
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: page, "data-memory-settings": true, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: between, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 6, flex: "1 1 320px" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h2", { style: title, children: "\u957F\u671F\u8BB0\u5FC6" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: subtitle, children: "\u53C2\u8003 Codex \u4E24\u9636\u6BB5\u673A\u5236\uFF0C\u5728\u975E\u4EA4\u4E92\u671F\u95F4\u63D0\u53D6\u5E76\u6309\u9879\u76EE\u4E0E\u8EAB\u4EFD\u9694\u79BB\u5DE9\u56FA\u8DE8\u4F1A\u8BDD\u7ECF\u9A8C\u3002\u5386\u53F2\u8BB0\u5FC6\u4EC5\u4F5C\u80CC\u666F\u53C2\u8003\uFF0C\u4E0D\u6388\u4E88\u5DE5\u5177\u6743\u9650\u3002" })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: row, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          import_dsh_client_ui_primitives.Button,
          {
            size: "sm",
            variant: "primary",
            "data-memory-consolidate": true,
            disabled: busy !== void 0 || !status.config.enabled,
            onClick: () => {
              void runConsolidate();
            },
            children: busy === "consolidate" || status.running ? "\u6574\u7406\u4E2D\u2026" : "\u7ACB\u5373\u6574\u7406"
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          import_dsh_client_ui_primitives.Button,
          {
            size: "sm",
            variant: "outline",
            "data-memory-refresh": true,
            disabled: busy !== void 0,
            onClick: () => {
              void refresh();
            },
            children: "\u5237\u65B0"
          }
        )
      ] })
    ] }),
    (notice !== void 0 || failure !== void 0) && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { ...row, minHeight: 20 }, role: "status", "aria-live": "polite", children: [
      notice !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: successText, "data-memory-notice": true, children: notice }),
      failure !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: errorText, "data-memory-error": true, children: failure })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { style: card, "aria-label": "\u5168\u5C40\u5F00\u5173", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: between, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { style: sectionTitle, children: "\u5168\u5C40\u63A7\u5236" }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: hint, "data-memory-counts": true, children: [
          status.counts.scopes,
          " \u4E2A\u9879\u76EE\u4F5C\u7528\u57DF \xB7 ",
          status.counts.outputs,
          " \u6761\u4F1A\u8BDD\u6458\u8981 \xB7 ",
          status.counts.notes,
          " \u6761\u6D3B\u8DC3\u7B14\u8BB0"
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 8 }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: { ...row, cursor: "pointer" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            "input",
            {
              type: "checkbox",
              "data-memory-enabled": true,
              checked: status.config.enabled,
              disabled: busy !== void 0,
              onChange: (event) => {
                void toggleConfig({ enabled: event.target.checked });
              }
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u542F\u7528\u957F\u671F\u8BB0\u5FC6\uFF08\u4E3B\u5F00\u5173\uFF09" })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: { ...row, cursor: "pointer" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            "input",
            {
              type: "checkbox",
              "data-memory-use": true,
              checked: status.config.use,
              disabled: busy !== void 0 || !status.config.enabled,
              onChange: (event) => {
                void toggleConfig({ use: event.target.checked });
              }
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u5728\u65B0\u56DE\u5408\u6CE8\u5165\u5F53\u524D\u9879\u76EE\u7684\u5408\u5E76\u8BB0\u5FC6\uFF0C\u5E76\u5F00\u653E `memory_read` / `memory_search` / `memory_note`" })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: { ...row, cursor: "pointer" }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            "input",
            {
              type: "checkbox",
              "data-memory-generate": true,
              checked: status.config.generate,
              disabled: busy !== void 0 || !status.config.enabled,
              onChange: (event) => {
                void toggleConfig({ generate: event.target.checked });
              }
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u5141\u8BB8\u4ECE\u7A7A\u95F2\u4F1A\u8BDD\u63D0\u53D6\u548C\u5DE9\u56FA\u957F\u671F\u8BB0\u5FC6" })
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: between, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: hint, children: [
          "\u5F53\u524D\u8EAB\u4EFD\uFF1A",
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: mono, children: [
            status.identity.userId,
            " / ",
            status.identity.agentId
          ] })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: row, children: [
          confirmClearAll && /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_dsh_client_ui_primitives.Button, { size: "sm", variant: "ghost", onClick: () => setConfirmClearAll(false), children: "\u53D6\u6D88" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            import_dsh_client_ui_primitives.Button,
            {
              size: "sm",
              variant: "outline",
              "data-memory-clear-all": true,
              disabled: busy !== void 0,
              onClick: () => {
                void clearAll();
              },
              children: confirmClearAll ? "\u786E\u8BA4\u6E05\u7A7A\u5168\u90E8\u8BB0\u5FC6" : "\u6E05\u7A7A\u5168\u90E8\u8BB0\u5FC6"
            }
          )
        ] })
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { style: card, "aria-label": "\u5F53\u524D\u4F1A\u8BDD\u89C6\u56FE\u4E0E\u8FFD\u6EAF", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: between, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { style: sectionTitle, children: "\u4F1A\u8BDD\u4F5C\u7528\u57DF\u4E0E\u5F15\u7528\u8FFD\u6EAF" }),
        sessionMemory !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_dsh_client_ui_primitives.Tag, { tone: "outline", children: sessionMemory.scope.projectScope })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
        "select",
        {
          "aria-label": "\u9009\u62E9\u4F1A\u8BDD",
          "data-memory-session-select": true,
          style: selectStyle,
          value: selectedSession,
          onChange: (event) => {
            void chooseSession(event.target.value);
          },
          children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "", children: "\u5168\u90E8\u9879\u76EE\u4F5C\u7528\u57DF" }),
            sessions.map((item) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: item.sessionId, children: (item.title ?? item.cwd) + " \xB7 " + item.sessionId.slice(0, 8) }, item.sessionId))
          ]
        }
      ),
      sessionMemory !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: row, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: { ...row, cursor: "pointer" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "checkbox",
                "data-memory-session-use": true,
                checked: sessionMemory.flags.use,
                disabled: busy !== void 0,
                onChange: (event) => {
                  void toggleSessionFlag({ use: event.target.checked });
                }
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u672C\u4F1A\u8BDD\u4F7F\u7528\u8BB0\u5FC6" })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: { ...row, cursor: "pointer" }, children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "checkbox",
                "data-memory-session-generate": true,
                checked: sessionMemory.flags.generate,
                disabled: busy !== void 0,
                onChange: (event) => {
                  void toggleSessionFlag({ generate: event.target.checked });
                }
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: "\u5141\u8BB8\u63D0\u53D6\u672C\u4F1A\u8BDD" })
          ] })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 6 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: hint, children: [
            "\u672C\u4F1A\u8BDD\u5BA1\u8BA1\uFF1A\u6CE8\u5165 ",
            sessionMemory.audit.injections.length,
            " \u6B21 \xB7 \u8BFB\u53D6 ",
            sessionMemory.audit.reads.length,
            " \u6B21 \xB7 \u5F15\u7528 ",
            sessionMemory.audit.citations.length,
            " \u6B21 \xB7 \u68C0\u7D22 ",
            sessionMemory.audit.searches.length,
            " \u6B21"
          ] }),
          sessionMemory.audit.citations.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { display: "flex", flexDirection: "column", gap: 4 }, "data-memory-citations": true, children: sessionMemory.audit.citations.map((item) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: mono, children: [
            "\u5F15\u7528 ",
            String(item.detail["fileName"] ?? item.targetId ?? ""),
            " \u2014 ",
            String(item.detail["note"] ?? "")
          ] }, item.eventId)) }),
          sessionMemory.audit.reads.length > 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { display: "flex", flexDirection: "column", gap: 4 }, "data-memory-reads": true, children: sessionMemory.audit.reads.map((item) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: hint, children: [
            "\u8BFB\u53D6 ",
            String(item.detail["fileName"] ?? item.targetId ?? ""),
            " (",
            formatTime(item.createdAt),
            ")"
          ] }, item.eventId)) })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 6 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: hint, children: "\u5F53\u524D\u9879\u76EE\u5408\u5E76\u6458\u8981\uFF08MEMORY_SUMMARY\uFF09" }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("pre", { style: pre, "data-memory-summary": true, children: sessionMemory.summary?.text ?? "\uFF08\u5F53\u524D\u9879\u76EE\u5C1A\u65E0\u5408\u5E76\u6458\u8981\uFF09" })
        ] })
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { style: card, "aria-label": "\u7528\u6237\u7B14\u8BB0", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { style: sectionTitle, children: "\u663E\u5F0F\u8BB0\u4F4F / \u66F4\u6B63 / \u9057\u5FD8\u7B14\u8BB0" }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" }, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
          "select",
          {
            "aria-label": "\u7B14\u8BB0\u7C7B\u578B",
            "data-memory-note-kind": true,
            value: noteKind,
            style: { ...selectStyle, width: 110 },
            onChange: (event) => setNoteKind(event.target.value),
            children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "remember", children: "\u8BB0\u4F4F" }),
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "correct", children: "\u66F4\u6B63" }),
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "forget", children: "\u9057\u5FD8" })
            ]
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
          "select",
          {
            "aria-label": "\u7B14\u8BB0\u4F5C\u7528\u57DF",
            "data-memory-note-scope": true,
            value: noteScope,
            style: { ...selectStyle, width: 130 },
            onChange: (event) => setNoteScope(event.target.value),
            children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "project", children: "\u5F53\u524D\u9879\u76EE" }),
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "global", children: "\u8DE8\u9879\u76EE\u504F\u597D" })
            ]
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          import_dsh_client_ui_primitives.Input,
          {
            "aria-label": "\u7B14\u8BB0\u5185\u5BB9",
            "data-memory-note-input": true,
            value: noteText,
            placeholder: "\u4F8B\u5982\uFF1A\u672C\u9879\u76EE\u5185\u6838\u5FC5\u987B\u72EC\u7ACB\u5B9E\u73B0\uFF0C\u4F46\u524D\u7AEF\u5141\u8BB8\u590D\u7528 DSH",
            style: { flex: "1 1 240px" },
            onChange: (event) => setNoteText(event.target.value)
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          import_dsh_client_ui_primitives.Button,
          {
            size: "sm",
            variant: "primary",
            "data-memory-note-add": true,
            disabled: busy !== void 0 || noteText.trim() === "",
            onClick: () => {
              void submitNote();
            },
            children: "\u6DFB\u52A0\u7B14\u8BB0"
          }
        )
      ] }),
      notes.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: hint, children: "\u6682\u65E0\u6D3B\u8DC3\u7B14\u8BB0\u3002" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { display: "flex", flexDirection: "column", gap: 8 }, "data-memory-notes": true, children: notes.map((note) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { ...between, paddingTop: 8, borderTop: "1px solid var(--dsw-alias-border-l1)" }, "data-memory-note": note.noteId, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 4, flex: 1 }, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: row, children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_dsh_client_ui_primitives.Tag, { tone: noteKindTone(note.kind), children: noteKindLabel(note.kind) }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_dsh_client_ui_primitives.Tag, { tone: "outline", children: note.projectScope === "global" ? "\u5168\u5C40" : "\u9879\u76EE" }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: hint, children: [
              note.provenance === "user_note" ? "\u7528\u6237\u586B\u5199" : "\u4F1A\u8BDD\u8BB0\u5F55",
              " \xB7 ",
              formatTime(note.createdAt)
            ] })
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: note.text })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          import_dsh_client_ui_primitives.Button,
          {
            size: "sm",
            variant: "ghost",
            "data-memory-note-retract": note.noteId,
            disabled: busy !== void 0,
            onClick: () => {
              void removeNote(note.noteId);
            },
            children: "\u64A4\u9500"
          }
        )
      ] }, note.noteId)) })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { style: card, "aria-label": "\u5DF2\u63D0\u53D6\u7684\u4F1A\u8BDD\u6458\u8981", children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("h3", { style: sectionTitle, children: [
        "\u4F1A\u8BDD\u8BB0\u5FC6\u6761\u76EE\uFF08",
        outputs.length,
        "\uFF09"
      ] }),
      outputs.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: hint, children: "\u6682\u65E0\u5DF2\u63D0\u53D6\u7684\u4F1A\u8BDD\u8BB0\u5FC6\u3002\u542F\u7528\u8BB0\u5FC6\u5E76\u8FD0\u884C\u6574\u7406\u540E\u4F1A\u51FA\u73B0\u5728\u8FD9\u91CC\u3002" }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: { display: "flex", flexDirection: "column", gap: 12 }, "data-memory-outputs": true, children: outputs.map((output) => {
        const isInspected = inspected?.output.sessionId === output.sessionId;
        const isEditing = editingId === output.sessionId;
        return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
          "article",
          {
            "data-memory-output": output.sessionId,
            style: { display: "flex", flexDirection: "column", gap: 8, paddingTop: 12, borderTop: "1px solid var(--dsw-alias-border-l1)" },
            children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: between, children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 4, flex: 1, minWidth: 0 }, children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: row, children: [
                    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { style: mono, children: output.fileName }),
                    /* @__PURE__ */ (0, import_jsx_runtime.jsx)(import_dsh_client_ui_primitives.Tag, { tone: output.provenance === "user_edited" ? "info" : "outline", children: output.provenance === "user_edited" ? "\u5DF2\u7F16\u8F91" : "\u81EA\u52A8\u63D0\u53D6" }),
                    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: hint, children: [
                      "\u5F15\u7528 ",
                      output.usageCount,
                      " \u6B21"
                    ] })
                  ] }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: hint, children: [
                    "\u4F1A\u8BDD ",
                    output.sessionId,
                    " \xB7 \u4F5C\u7528\u57DF ",
                    output.projectScope
                  ] })
                ] }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: row, children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                    import_dsh_client_ui_primitives.Button,
                    {
                      size: "sm",
                      variant: "ghost",
                      "data-memory-inspect": output.sessionId,
                      disabled: busy !== void 0,
                      onClick: () => {
                        void inspectOutput(output.sessionId);
                      },
                      children: isInspected ? "\u6536\u8D77\u539F\u8BDD" : "\u8FFD\u6EAF\u539F\u8BDD"
                    }
                  ),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                    import_dsh_client_ui_primitives.Button,
                    {
                      size: "sm",
                      variant: "ghost",
                      "data-memory-edit": output.sessionId,
                      disabled: busy !== void 0,
                      onClick: () => {
                        if (isEditing) {
                          setEditingId(void 0);
                          setEditDraft("");
                        } else {
                          setEditingId(output.sessionId);
                          setEditDraft(output.summary);
                        }
                      },
                      children: isEditing ? "\u53D6\u6D88\u7F16\u8F91" : "\u7F16\u8F91"
                    }
                  ),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                    import_dsh_client_ui_primitives.Button,
                    {
                      size: "sm",
                      variant: "outline",
                      "data-memory-delete": output.sessionId,
                      disabled: busy !== void 0,
                      onClick: () => {
                        void removeOutput(output.sessionId);
                      },
                      children: "\u5220\u9664"
                    }
                  )
                ] })
              ] }),
              isEditing ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 8 }, children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                  "textarea",
                  {
                    style: textareaStyle,
                    "data-memory-edit-textarea": true,
                    value: editDraft,
                    onChange: (event) => setEditDraft(event.target.value)
                  }
                ),
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: row, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                  import_dsh_client_ui_primitives.Button,
                  {
                    size: "sm",
                    variant: "primary",
                    "data-memory-edit-save": true,
                    disabled: busy !== void 0 || editDraft.trim() === "",
                    onClick: () => {
                      void saveEdit(output.sessionId);
                    },
                    children: "\u4FDD\u5B58\u4FEE\u6539"
                  }
                ) })
              ] }) : /* @__PURE__ */ (0, import_jsx_runtime.jsx)("pre", { style: pre, children: output.summary }),
              isInspected && inspected !== void 0 && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { display: "flex", flexDirection: "column", gap: 6 }, "data-memory-source-quotes": true, children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: hint, children: [
                  "\u539F\u59CB\u4F1A\u8BDD\u7528\u6237\u539F\u8BDD\uFF08\u5171 ",
                  inspected.sourceQuotes.length,
                  " \u6761\uFF09\uFF1A"
                ] }),
                inspected.sourceQuotes.length === 0 ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: hint, children: "\u539F\u4F1A\u8BDD\u5DF2\u4E0D\u5B58\u5728\u6216\u65E0\u7528\u6237\u8F93\u5165\u3002" }) : inspected.sourceQuotes.map((quote) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: { ...pre, maxHeight: 120 }, children: [
                  "[#",
                  quote.messageIndex,
                  "] ",
                  quote.text
                ] }, quote.messageIndex))
              ] })
            ]
          },
          output.sessionId
        );
      }) })
    ] })
  ] });
}
function apply(context) {
  context.slots.inject("settings.section", () => context.slots.register({
    name: "settings.section",
    id: SETTINGS_SECTION_ID,
    order: 22,
    label: () => "\u957F\u671F\u8BB0\u5FC6"
  }, () => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(MemoryPage, {})));
}
return module.exports; } });
