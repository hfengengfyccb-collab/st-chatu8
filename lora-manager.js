/**
 * ComfyUI-Lora-Manager 集成模块
 * - 识别工作流中的 Lora Loader (LoraManager) / Lora Stacker (LoraManager) / LoRA Text Loader (LoraManager)
 * - 运行时将动态触发的 <lora:...> 标签自动路由进目标节点并清理 CLIP 正面文本
 * - 提供 ComfyUI 设置页独立 LoRA 管理面板 + 手机端适配的 LoRA 管理器弹窗
 */

export const LORA_MANAGER_NODE_TYPES = Object.freeze({
  "Lora Loader (LoraManager)": { mode: "widget", priority: 0 },
  "Lora Stacker (LoraManager)": { mode: "widget", priority: 1 },
  "LoRA Text Loader (LoraManager)": { mode: "text", priority: 2 },
});

const LORA_EXT_RE = /\.(?:safetensors|ckpt|pt|bin)$/i;
const LORA_TAG_GLOBAL_RE = /<lora:([^:>]+):([^:>]+)(?::([^:>]+))?(?::[^>]+)?>/gi;
const DEFAULT_COMFY_URL = "http://127.0.0.1:8188";
const PROTECTED_WORKFLOW_NAMES = new Set(["默认", "默认人物一致", "面部细化"]);
const VIDEO_PREVIEW_EXT_RE = /\.(?:mp4|webm|mov|m4v|mkv)(?:$|[?#&])/i;
const BROWSE_STATE_STORAGE_KEY = "st_chatu8_lm_browse_state_v1";
const IDB_PREVIEW_DB_NAME = "st-chatu8-lm-preview-cache";
const IDB_PREVIEW_DB_VERSION = 1;
const IDB_PREVIEW_STORE_NAME = "previews";
const IDB_MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const IDB_MAX_VIDEO_BYTES = 20 * 1024 * 1024;
const IDB_MAX_ENTRIES = 1000;
const IDB_MAX_TOTAL_BYTES = 300 * 1024 * 1024;

// -------------------- 纯工具与节点读写逻辑（无 DOM 依赖，可独立单测） --------------------

export function normalizeLoraNameForManager(rawName) {
  if (rawName == null) return "";
  return String(rawName)
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(LORA_EXT_RE, "");
}

function getLoraBasenameLower(name) {
  const norm = normalizeLoraNameForManager(name).toLowerCase();
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export function getLoraDisplayName(rawName) {
  const norm = normalizeLoraNameForManager(rawName);
  if (!norm) return "";
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

const LORA_SLIDER_MIN = -0.5;
const LORA_SLIDER_MAX = 1.5;

function clampLoraSliderValue(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 1;
  return Math.max(LORA_SLIDER_MIN, Math.min(LORA_SLIDER_MAX, num));
}

function roundWeight(value, fallback = 1) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(num * 10000) / 10000;
}

export function normalizeLoraEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const name = normalizeLoraNameForManager(raw.name ?? raw.lora_name ?? "");
  if (!name) return null;
  const strength = roundWeight(raw.strength ?? raw.model_strength, 1);
  const clipStrength = roundWeight(raw.clipStrength ?? raw.clip_strength ?? strength, strength);
  const active = raw.active !== false;
  const expanded =
    raw.expanded !== undefined
      ? Boolean(raw.expanded)
      : Math.abs(strength - clipStrength) > 0.001;
  return {
    name,
    strength,
    clipStrength,
    active,
    expanded,
    locked: Boolean(raw.locked),
  };
}

export function parseLoraTags(text) {
  if (!text || typeof text !== "string") return [];
  const entries = [];
  const regex = new RegExp(LORA_TAG_GLOBAL_RE.source, "gi");
  let match;
  while ((match = regex.exec(text)) !== null) {
    const name = normalizeLoraNameForManager(match[1]);
    if (!name) continue;
    const strength = roundWeight(match[2], 1);
    const hasClip = match[3] !== undefined && match[3] !== "";
    const clipStrength = hasClip ? roundWeight(match[3], strength) : strength;
    entries.push({
      name,
      strength,
      clipStrength,
      active: true,
      expanded: hasClip && Math.abs(strength - clipStrength) > 0.001,
      locked: false,
    });
  }
  return entries;
}

export function formatLoraTags(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return "";
  const parts = [];
  for (const raw of entries) {
    const entry = normalizeLoraEntry(raw);
    if (!entry) continue;
    if (Math.abs(entry.strength - entry.clipStrength) > 0.001) {
      parts.push(`<lora:${entry.name}:${entry.strength}:${entry.clipStrength}>`);
    } else {
      parts.push(`<lora:${entry.name}:${entry.strength}>`);
    }
  }
  return parts.join(" ");
}

export function readNodeLoras(node) {
  if (!node || typeof node !== "object") return [];
  const spec = LORA_MANAGER_NODE_TYPES[node.class_type];
  if (!spec) return [];
  const inputs = node.inputs && typeof node.inputs === "object" ? node.inputs : {};

  if (spec.mode === "text") {
    return typeof inputs.lora_syntax === "string" ? parseLoraTags(inputs.lora_syntax) : [];
  }

  let rawList = null;
  if (inputs.loras && typeof inputs.loras === "object" && Array.isArray(inputs.loras.__value__)) {
    rawList = inputs.loras.__value__;
  } else if (Array.isArray(inputs.loras)) {
    rawList = inputs.loras;
  }

  if (rawList && rawList.length > 0) {
    return rawList.map(normalizeLoraEntry).filter(Boolean);
  }
  if (typeof inputs.text === "string" && inputs.text.trim()) {
    return parseLoraTags(inputs.text);
  }
  return [];
}

export function writeNodeLoras(node, entries) {
  if (!node || typeof node !== "object") return false;
  const spec = LORA_MANAGER_NODE_TYPES[node.class_type];
  if (!spec) return false;
  if (!node.inputs || typeof node.inputs !== "object") {
    node.inputs = {};
  }
  const normalized = (Array.isArray(entries) ? entries : [])
    .map(normalizeLoraEntry)
    .filter(Boolean);

  if (spec.mode === "text") {
    node.inputs.lora_syntax = formatLoraTags(normalized.filter((item) => item.active !== false));
    return true;
  }

  node.inputs.loras = { __value__: normalized };
  node.inputs.text = formatLoraTags(normalized);
  return true;
}

export function findLoraManagerNodes(workflowObj) {
  if (!workflowObj || typeof workflowObj !== "object" || Array.isArray(workflowObj)) {
    return [];
  }
  const found = [];
  for (const [id, node] of Object.entries(workflowObj)) {
    if (!node || typeof node !== "object") continue;
    const spec = LORA_MANAGER_NODE_TYPES[node.class_type];
    if (!spec) continue;
    found.push({
      id: String(id),
      title: (node._meta && node._meta.title) || node.class_type,
      classType: node.class_type,
      mode: spec.mode,
      priority: spec.priority,
      isSkipped: Boolean(node._skip),
      loras: readNodeLoras(node),
      rawNode: node,
    });
  }
  found.sort((a, b) => {
    if (a.isSkipped !== b.isSkipped) return a.isSkipped ? 1 : -1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    const na = Number(a.id);
    const nb = Number(b.id);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return a.id.localeCompare(b.id);
  });
  return found;
}

export function extractLoraTagsFromPrompt(promptText) {
  if (!promptText || typeof promptText !== "string") {
    return { cleanedText: promptText == null ? "" : String(promptText), loras: [] };
  }
  const loras = parseLoraTags(promptText);
  if (loras.length === 0) {
    return { cleanedText: promptText, loras: [] };
  }
  const regex = new RegExp(LORA_TAG_GLOBAL_RE.source, "gi");
  const cleanedText = promptText
    .replace(regex, "")
    .replace(/\s*[,，]\s*(?:[,，]\s*)+/g, ", ")
    .replace(/^\s*[,，]+\s*/gm, "")
    .replace(/\s*[,，]+\s*$/gm, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return { cleanedText, loras };
}

function isSameLoraName(nameA, nameB) {
  const a = normalizeLoraNameForManager(nameA).toLowerCase();
  const b = normalizeLoraNameForManager(nameB).toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  if (!a.includes("/") || !b.includes("/")) {
    return getLoraBasenameLower(a) === getLoraBasenameLower(b);
  }
  return false;
}

export function mergeLoraEntries(staticEntries, dynamicEntries, mode = "append") {
  const baseList = (Array.isArray(staticEntries) ? staticEntries : [])
    .map(normalizeLoraEntry)
    .filter(Boolean);
  const incomingList = (Array.isArray(dynamicEntries) ? dynamicEntries : [])
    .map(normalizeLoraEntry)
    .filter(Boolean);

  if (mode === "replace") {
    return incomingList.map((item) => ({ ...item, active: item.active !== false }));
  }

  const merged = baseList.map((item) => ({ ...item }));
  for (const inc of incomingList) {
    const existingIdx = merged.findIndex((item) => isSameLoraName(item.name, inc.name));
    if (existingIdx >= 0) {
      merged[existingIdx] = {
        ...merged[existingIdx],
        name: inc.name.includes("/") ? inc.name : merged[existingIdx].name,
        strength: inc.strength,
        clipStrength: inc.clipStrength,
        expanded: inc.expanded || Math.abs(inc.strength - inc.clipStrength) > 0.001,
        active: inc.active !== false,
      };
    } else {
      merged.push({ ...inc, active: inc.active !== false });
    }
  }
  return merged;
}

export function routePromptLorasToWorkflow(workflowObj, promptText, options = {}) {
  const nodes = findLoraManagerNodes(workflowObj).filter((item) => !item.isSkipped);
  if (nodes.length === 0) {
    return {
      handled: false,
      cleanedPrompt: promptText,
      workflowObj,
      routedLoras: [],
      finalLoras: [],
      targetNodeId: null,
      targetNodeTitle: "",
    };
  }

  const preferredId = options.targetNodeId != null ? String(options.targetNodeId) : "";
  const target = (preferredId && nodes.find((n) => n.id === preferredId)) || nodes[0];
  const { cleanedText, loras: routedLoras } = extractLoraTagsFromPrompt(promptText);
  const staticLoras = readNodeLoras(target.rawNode);
  const finalLoras = mergeLoraEntries(staticLoras, routedLoras, "append");
  writeNodeLoras(target.rawNode, finalLoras);

  return {
    handled: true,
    cleanedPrompt: cleanedText,
    workflowObj,
    routedLoras,
    finalLoras,
    targetNodeId: target.id,
    targetNodeTitle: target.title,
    targetNodeClassType: target.classType,
  };
}

export function parseUsageTips(usageTipsStr) {
  if (!usageTipsStr) return { strength: null, clipStrength: null };
  try {
    const parsed = typeof usageTipsStr === "string" ? JSON.parse(usageTipsStr) : usageTipsStr;
    if (!parsed || typeof parsed !== "object") return { strength: null, clipStrength: null };
    const strengthNum = Number(parsed.strength);
    const clipNum = Number(parsed.clip_strength ?? parsed.clipStrength);
    return {
      strength: Number.isFinite(strengthNum) ? roundWeight(strengthNum, 1) : null,
      clipStrength: Number.isFinite(clipNum) ? roundWeight(clipNum, 1) : null,
    };
  } catch {
    return { strength: null, clipStrength: null };
  }
}

export function extractTrainedWords(item) {
  const raw = item?.civitai?.trainedWords;
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : [String(raw)];
  const words = [];
  const seen = new Set();
  for (const chunk of arr) {
    if (typeof chunk !== "string") continue;
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      words.push(trimmed);
    }
  }
  return words;
}

export function buildLoraItemTargetName(item) {
  const fileName = normalizeLoraNameForManager(item?.file_name || item?.model_name || "");
  const folder = String(item?.folder || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!fileName) return "";
  if (fileName.includes("/")) return fileName;
  return folder ? `${folder}/${fileName}` : fileName;
}

export function mergeTriggerWordsIntoPrompt(existingPrompt, triggerWords) {
  const existing = typeof existingPrompt === "string" ? existingPrompt : "";
  const rawList = Array.isArray(triggerWords)
    ? triggerWords
    : typeof triggerWords === "string"
      ? triggerWords.split(/[,，\n]+/)
      : [];

  const existingTokens = new Set(
    existing
      .split(/[,，\n]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
  );
  const existingLower = existing.toLowerCase();

  const addedWords = [];
  for (const rawWord of rawList) {
    const word = String(rawWord || "").trim();
    if (!word) continue;
    const subParts = word
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (subParts.length > 1) {
      const allPartsPresent = subParts.every((part) => existingTokens.has(part.toLowerCase()));
      if (allPartsPresent) continue;
    }
    const lower = word.toLowerCase();
    if (existingTokens.has(lower)) continue;
    if (word.includes(",") && existingLower.includes(lower)) continue;
    existingTokens.add(lower);
    for (const part of subParts) {
      existingTokens.add(part.toLowerCase());
    }
    addedWords.push(word);
  }

  if (addedWords.length === 0) {
    return { nextPrompt: existing, addedWords: [] };
  }

  const trimmedExisting = existing.trim();
  const separator = !trimmedExisting ? "" : /[,，]\s*$/.test(trimmedExisting) ? " " : ", ";
  return {
    nextPrompt: `${trimmedExisting}${separator}${addedWords.join(", ")}`,
    addedWords,
  };
}

export function isVideoPreviewUrl(previewUrl) {
  if (!previewUrl || typeof previewUrl !== "string") return false;
  const raw = previewUrl.trim();
  if (!raw) return false;
  const candidates = [raw];
  try {
    candidates.push(decodeURIComponent(raw));
  } catch {
    // ignore malformed URI sequence
  }
  const qIdx = raw.indexOf("?");
  if (qIdx >= 0) {
    try {
      const sp = new URLSearchParams(raw.slice(qIdx + 1));
      const p = sp.get("path");
      if (p) candidates.push(p);
    } catch {
      // ignore
    }
  }
  return candidates.some((item) => VIDEO_PREVIEW_EXT_RE.test(String(item || "").trim()));
}

export function buildPreviewCacheKey(previewUrl, modified = "") {
  if (!previewUrl || typeof previewUrl !== "string") return "";
  let pathPart = previewUrl.trim();
  try {
    if (/^https?:\/\//i.test(pathPart)) {
      const parsed = new URL(pathPart);
      pathPart = `${parsed.pathname}${parsed.search}`;
    }
  } catch {
    // fallback to raw
  }
  if (!pathPart.startsWith("/")) {
    pathPart = `/${pathPart}`;
  }
  const modStr = modified !== undefined && modified !== null && modified !== "" ? String(modified) : "0";
  return `${pathPart}::${modStr}`;
}

const VIDEO_FOLDER_EXCLUDE_RE = /^minimax(?:[\s_-]*h3)?$/i;
const VIDEO_BASE_MODEL_EXCLUDE_RE = /^minimax/i;

export function normalizeFolderPath(rawPath) {
  if (rawPath == null) return "";
  return String(rawPath)
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

export function isExcludedVideoFolder(folderPath) {
  const norm = normalizeFolderPath(folderPath);
  if (!norm) return false;
  const firstSegment = norm.split("/")[0];
  return VIDEO_FOLDER_EXCLUDE_RE.test(firstSegment);
}

export function isExcludedVideoItem(item) {
  if (!item || typeof item !== "object") return false;
  if (isExcludedVideoFolder(item.folder || "")) return true;
  const baseModel = String(item.base_model || "").trim();
  if (baseModel && VIDEO_BASE_MODEL_EXCLUDE_RE.test(baseModel)) return true;
  return false;
}

export function getFolderNavigationParts(folderPath) {
  const fullPath = normalizeFolderPath(folderPath);
  if (!fullPath) {
    return {
      fullPath: "",
      segments: [],
      depth: 0,
      rootFolder: "",
      level2Folder: "",
      parentPath: "",
    };
  }
  const segments = fullPath.split("/").filter(Boolean);
  const depth = segments.length;
  return {
    fullPath,
    segments,
    depth,
    rootFolder: segments[0] || "",
    level2Folder: depth >= 2 ? `${segments[0]}/${segments[1]}` : "",
    parentPath: depth >= 2 ? segments.slice(0, -1).join("/") : "",
  };
}

export function buildFolderHierarchy(rawFolders) {
  const allValidFolders = new Set();
  if (Array.isArray(rawFolders)) {
    for (const raw of rawFolders) {
      const norm = normalizeFolderPath(raw);
      if (!norm || isExcludedVideoFolder(norm)) continue;
      const parts = norm.split("/").filter(Boolean);
      let acc = "";
      for (let i = 0; i < parts.length; i++) {
        acc = i === 0 ? parts[0] : `${acc}/${parts[i]}`;
        allValidFolders.add(acc);
      }
    }
  }

  const childrenMapRaw = new Map();
  for (const path of allValidFolders) {
    const idx = path.lastIndexOf("/");
    const parentPath = idx >= 0 ? path.slice(0, idx) : "";
    const name = idx >= 0 ? path.slice(idx + 1) : path;
    if (!childrenMapRaw.has(parentPath)) {
      childrenMapRaw.set(parentPath, []);
    }
    childrenMapRaw.get(parentPath).push({
      name,
      path,
      depth: path.split("/").length,
    });
  }

  const sortByName = (a, b) => a.name.localeCompare(b.name, "zh-CN");
  const topFolders = (childrenMapRaw.get("") || [])
    .slice()
    .sort(sortByName)
    .map((entry) => entry.name);

  const childrenByParent = new Map();
  for (const [parentPath, entries] of childrenMapRaw.entries()) {
    if (!parentPath) continue;
    const enriched = entries
      .slice()
      .sort(sortByName)
      .map((entry) => ({
        ...entry,
        hasChildren: (childrenMapRaw.get(entry.path)?.length || 0) > 0,
      }));
    childrenByParent.set(parentPath, enriched);
  }

  return {
    topFolders,
    childrenByParent,
    allValidFolders,
  };
}

export function normalizeBrowseState(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const rawPages = Number(obj.loadedPages);
  const loadedPages = Number.isFinite(rawPages) ? Math.min(10, Math.max(1, Math.floor(rawPages))) : 1;
  const rawScroll = Number(obj.scrollTop);
  const scrollTop = Number.isFinite(rawScroll) && rawScroll > 0 ? Math.round(rawScroll) : 0;
  const rawUpdated = Number(obj.updatedAt);
  const updatedAt = Number.isFinite(rawUpdated) && rawUpdated > 0 ? rawUpdated : 0;
  const validSorts = new Set(["name:asc", "name:desc", "date:desc", "usage:desc"]);
  const sortBy = typeof obj.sortBy === "string" && validSorts.has(obj.sortBy) ? obj.sortBy : "name:asc";
  const folder = normalizeFolderPath(typeof obj.folder === "string" ? obj.folder : "");
  return {
    folder: isExcludedVideoFolder(folder) ? "" : folder,
    baseModel: typeof obj.baseModel === "string" ? obj.baseModel : "",
    sortBy,
    favoritesOnly: Boolean(obj.favoritesOnly),
    blurNsfw: Boolean(obj.blurNsfw),
    search: typeof obj.search === "string" ? obj.search : "",
    loadedPages,
    scrollTop,
    updatedAt,
  };
}

// -------------------- 模块运行时状态（仅 UI 激活时使用） --------------------

let moduleCtx = {
  getSettings: () => ({}),
  saveSettings: () => {},
  getComfyUrl: () => DEFAULT_COMFY_URL,
  addLog: () => {},
  showToast: () => {},
};

let uiState = {
  initialized: false,
  settingsModal: null,
  selectedNodeId: "",
  parsedWorkflowCache: null,
  parseError: null,
  modalOpen: false,
  loading: false,
  scanningServer: false,
  loadingMore: false,
  errorText: "",
  items: [],
  total: 0,
  excludedCount: 0,
  page: 1,
  pageSize: 24,
  totalPages: 1,
  search: "",
  baseModel: "",
  folder: "",
  sortBy: "name:asc",
  favoritesOnly: false,
  blurNsfw: false,
  baseModels: [],
  folders: [],
  folderHierarchy: {
    topFolders: [],
    childrenByParent: new Map(),
    allValidFolders: new Set(),
  },
  folderCoverCache: new Map(),
  loraMetaIndex: new Map(),
  loraMetaLoadedForUrl: "",
  metaLoadedForUrl: "",
  activeDetailItem: null,
  drawerOpen: false,
  loadedPages: 1,
  savedScrollTop: 0,
  previewBlobCache: new Map(),
  pickerSession: null,
};

let workerWatchTimer = null;
let searchDebounceTimer = null;
let scrollSaveTimer = null;
let idbDbPromise = null;
let idbCleanupRunning = false;
let loraMetaFetchPromise = null;

function notifyToast(msg, type = "info") {
  try {
    if (typeof moduleCtx.showToast === "function") {
      moduleCtx.showToast(msg, type);
      return;
    }
  } catch {
    // ignore
  }
  if (typeof window !== "undefined" && window.toastr && typeof window.toastr[type] === "function") {
    window.toastr[type](msg);
  }
}

function getNormalizedComfyUrl() {
  let raw = "";
  try {
    raw = moduleCtx.getComfyUrl ? moduleCtx.getComfyUrl() : "";
  } catch {
    raw = "";
  }
  if (!raw || typeof raw !== "string") raw = DEFAULT_COMFY_URL;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_COMFY_URL;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function getSettingsSafe() {
  try {
    const s = moduleCtx.getSettings ? moduleCtx.getSettings() : {};
    return s && typeof s === "object" ? s : {};
  } catch {
    return {};
  }
}

function getAutoAppendTriggersSetting() {
  const s = getSettingsSafe();
  if (s.lm_auto_append_trigger_words === undefined) return true;
  return s.lm_auto_append_trigger_words === true || s.lm_auto_append_trigger_words === "true";
}

function setAutoAppendTriggersSetting(enabled) {
  const s = getSettingsSafe();
  s.lm_auto_append_trigger_words = Boolean(enabled);
  moduleCtx.saveSettings?.();
}

function getCurrentWorkflowId() {
  const s = getSettingsSafe();
  return s.workerid || "默认";
}

function getPreferredTargetNodeId(nodes) {
  const s = getSettingsSafe();
  const wfId = getCurrentWorkflowId();
  const map = s.lm_target_node_map && typeof s.lm_target_node_map === "object" ? s.lm_target_node_map : {};
  const mappedId = map[wfId] != null ? String(map[wfId]) : "";
  if (uiState.selectedNodeId && nodes.some((n) => n.id === uiState.selectedNodeId)) {
    return uiState.selectedNodeId;
  }
  if (mappedId && nodes.some((n) => n.id === mappedId)) {
    return mappedId;
  }
  const activeNode = nodes.find((n) => !n.isSkipped) || nodes[0];
  return activeNode ? activeNode.id : "";
}

function setPreferredTargetNodeId(nodeId) {
  const s = getSettingsSafe();
  if (!s.lm_target_node_map || typeof s.lm_target_node_map !== "object") {
    s.lm_target_node_map = {};
  }
  const wfId = getCurrentWorkflowId();
  s.lm_target_node_map[wfId] = String(nodeId);
  uiState.selectedNodeId = String(nodeId);
  moduleCtx.saveSettings?.();
}

function readCurrentWorkflowFromEditor() {
  const textarea = typeof document !== "undefined" ? document.getElementById("worker") : null;
  const settings = getSettingsSafe();
  const rawText = textarea && textarea.value != null && textarea.value.trim() !== ""
    ? textarea.value
    : settings.worker || "";

  if (!rawText || !rawText.trim()) {
    return { workflowObj: null, error: "当前工作流 JSON 为空", rawText: "" };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { workflowObj: null, error: "工作流 JSON 结构无效", rawText };
    }
    return { workflowObj: parsed, error: null, rawText };
  } catch (err) {
    return { workflowObj: null, error: `JSON 解析失败: ${err.message}`, rawText };
  }
}

function writeWorkflowBackToEditor(workflowObj, options = {}) {
  const formatted = JSON.stringify(workflowObj, null, 2);
  const settings = getSettingsSafe();
  const textarea = typeof document !== "undefined" ? document.getElementById("worker") : null;

  if (textarea) {
    textarea.value = formatted;
    // 同步触发 input 事件通知其他监听（不立刻重复触发自己的防抖刷新造成卡顿）
    textarea.dataset.lmInternalUpdate = "1";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    delete textarea.dataset.lmInternalUpdate;
  }

  settings.worker = formatted;
  const wfId = getCurrentWorkflowId();
  if (
    options.syncToPreset !== false &&
    settings.workers &&
    Object.prototype.hasOwnProperty.call(settings.workers, wfId) &&
    !PROTECTED_WORKFLOW_NAMES.has(wfId)
  ) {
    settings.workers[wfId] = formatted;
  }

  moduleCtx.saveSettings?.();

  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(
        new CustomEvent("st-chatu8-lm-workflow-updated", { detail: { workflowObj } })
      );
    } catch {
      // ignore
    }
  }
}

function appendTriggerWordsToFixedPrompt(words) {
  if (!Array.isArray(words) || words.length === 0) return [];
  const textarea = typeof document !== "undefined" ? document.getElementById("fixedPrompt_comfyui") : null;
  const settings = getSettingsSafe();
  const presetId = settings.yusheid_comfyui || "默认";
  const presetObj = settings.yushe?.[presetId];

  const currentText = textarea ? textarea.value : presetObj?.fixedPrompt || "";
  const { nextPrompt, addedWords } = mergeTriggerWordsIntoPrompt(currentText, words);
  if (addedWords.length === 0) return [];

  if (textarea) {
    textarea.value = nextPrompt;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (presetObj && typeof presetObj === "object") {
    presetObj.fixedPrompt = nextPrompt;
  }
  moduleCtx.saveSettings?.();
  return addedWords;
}

function appendRuleToPromptReplace(triggerWord, loraName, strength) {
  const cleanTrigger = String(triggerWord || "").trim();
  const cleanLora = normalizeLoraNameForManager(loraName);
  if (!cleanTrigger || !cleanLora) return false;
  const ruleLine = `${cleanTrigger}=前置前|<lora:${cleanLora}:${roundWeight(strength, 1)}>`;
  const settings = getSettingsSafe();
  const replaceId = settings.prompt_replace_id || "默认";
  if (!settings.prompt_replace || typeof settings.prompt_replace !== "object") {
    settings.prompt_replace = { [replaceId]: { text: "" } };
  }
  if (!settings.prompt_replace[replaceId]) {
    settings.prompt_replace[replaceId] = { text: "" };
  }
  const textarea = typeof document !== "undefined" ? document.getElementById("prompt_replace_text_comfyui") : null;
  const existing = textarea ? textarea.value : settings.prompt_replace[replaceId].text || "";
  const lines = existing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.includes(ruleLine)) {
    return false;
  }
  const nextText = existing.trim() ? `${existing.replace(/\s+$/, "")}\n${ruleLine}` : ruleLine;
  settings.prompt_replace[replaceId].text = nextText;
  if (textarea) {
    textarea.value = nextText;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }
  // 同步其他可能存在的 prompt_replace_text 框
  if (typeof document !== "undefined") {
    document.querySelectorAll('textarea[id^="prompt_replace_text"]').forEach((el) => {
      if (el !== textarea) el.value = nextText;
    });
  }
  moduleCtx.saveSettings?.();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("st-chatu8:prompt-replace-sync"));
  }
  return true;
}

// -------------------- LoraManager REST API 客户端 --------------------

async function fetchLmJson(path, timeoutMs = 15000) {
  const baseUrl = getNormalizedComfyUrl();
  const url = `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status} ${res.statusText}${txt ? `: ${txt.slice(0, 120)}` : ""}`);
    }
    return await res.json();
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error(`请求超时，请检查 ComfyUI (${baseUrl}) 是否已启动`);
    }
    throw new Error(`无法连接 ComfyUI LoraManager (${baseUrl}): ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

export async function triggerServerLoraScan(fullRebuild = false) {
  const query = fullRebuild ? "?full_rebuild=true" : "?full_rebuild=false";
  const result = await fetchLmJson(`/api/lm/loras/scan${query}`, 120000);
  uiState.metaLoadedForUrl = "";
  uiState.loraMetaLoadedForUrl = "";
  uiState.loraMetaIndex.clear();
  uiState.folderCoverCache.clear();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("st-chatu8:lm-library-scanned", { detail: { result, fullRebuild } }));
  }
  return result;
}

async function fetchLorasMetadataIfNeeded(force = false) {
  const baseUrl = getNormalizedComfyUrl();
  if (!force && uiState.metaLoadedForUrl === baseUrl && uiState.folderHierarchy.topFolders.length > 0) {
    return;
  }
  const foldersRes = await fetchLmJson("/api/lm/loras/folders");
  const rawFolders = Array.isArray(foldersRes?.folders)
    ? foldersRes.folders.filter((f) => typeof f === "string")
    : [];
  const hierarchy = buildFolderHierarchy(rawFolders);
  uiState.folderHierarchy = hierarchy;
  uiState.folders = Array.from(hierarchy.allValidFolders);
  uiState.baseModels = [];
  if (force) {
    uiState.folderCoverCache.clear();
  }
  uiState.metaLoadedForUrl = baseUrl;
}

async function fetchFolderPreviewMeta(folderPath) {
  const normPath = normalizeFolderPath(folderPath);
  if (!normPath) return { total: 0, coverItem: null };
  const baseUrl = getNormalizedComfyUrl();
  const cacheKey = `${baseUrl}::${normPath}`;
  if (uiState.folderCoverCache.has(cacheKey)) {
    return uiState.folderCoverCache.get(cacheKey);
  }
  try {
    const params = new URLSearchParams();
    params.set("page", "1");
    params.set("page_size", "1");
    params.set("folder", normPath);
    params.set("recursive", "true");
    params.set("sort_by", "usage:desc");
    const data = await fetchLmJson(`/api/lm/loras/list?${params.toString()}`);
    const items = Array.isArray(data?.items) ? data.items : [];
    const meta = {
      total: Number(data?.total) || items.length,
      coverItem: items[0] || null,
    };
    uiState.folderCoverCache.set(cacheKey, meta);
    return meta;
  } catch {
    return { total: 0, coverItem: null };
  }
}

async function fetchLorasPage(append = false) {
  const params = new URLSearchParams();
  params.set("page", String(uiState.page));
  params.set("page_size", String(uiState.pageSize));
  params.set("sort_by", uiState.sortBy || "name:asc");
  const searchStr = uiState.search.trim();
  if (searchStr) {
    params.set("search", searchStr);
    params.set("fuzzy_search", "true");
  }
  const nav = getFolderNavigationParts(uiState.folder);
  if (nav.fullPath) {
    params.set("folder", nav.fullPath);
    params.set("recursive", nav.depth >= 2 && !searchStr ? "false" : "true");
  }
  if (uiState.favoritesOnly) {
    params.set("favorites_only", "true");
  }

  const data = await fetchLmJson(`/api/lm/loras/list?${params.toString()}`);
  const incoming = Array.isArray(data?.items) ? data.items : [];
  indexLoraMetaItems(incoming);
  const filteredIncoming = incoming.filter((item) => !isExcludedVideoItem(item));
  const filteredOut = incoming.length - filteredIncoming.length;
  if (!append) {
    uiState.excludedCount = filteredOut;
    uiState.items = filteredIncoming;
  } else {
    uiState.excludedCount += filteredOut;
    const existingKeys = new Set(uiState.items.map((x) => x.file_path || x.sha256 || buildLoraItemTargetName(x)));
    for (const item of filteredIncoming) {
      const key = item.file_path || item.sha256 || buildLoraItemTargetName(item);
      if (!existingKeys.has(key)) {
        existingKeys.add(key);
        uiState.items.push(item);
      }
    }
  }
  const rawTotal = Number(data?.total) || incoming.length;
  uiState.total = Math.max(uiState.items.length, rawTotal - uiState.excludedCount);
  uiState.totalPages = Math.max(1, Number(data?.total_pages) || 1);
}

// -------------------- IndexedDB 持久化预览缓存 & 浏览位置记忆 --------------------

function buildCurrentBrowseStateSnapshot() {
  const modalBody = typeof document !== "undefined" ? document.getElementById("st_chatu8_lm_modal_body") : null;
  const currentScroll = modalBody ? Math.max(0, Math.round(modalBody.scrollTop || 0)) : uiState.savedScrollTop || 0;
  return normalizeBrowseState({
    folder: uiState.folder,
    baseModel: uiState.baseModel,
    sortBy: uiState.sortBy,
    favoritesOnly: uiState.favoritesOnly,
    blurNsfw: uiState.blurNsfw,
    search: uiState.search,
    loadedPages: uiState.loadedPages || uiState.page || 1,
    scrollTop: currentScroll,
    updatedAt: Date.now(),
  });
}

function saveBrowseState(options = {}) {
  const snapshot = buildCurrentBrowseStateSnapshot();
  if (typeof options.scrollTop === "number") {
    snapshot.scrollTop = Math.max(0, Math.round(options.scrollTop));
  }
  if (typeof options.loadedPages === "number") {
    snapshot.loadedPages = Math.min(10, Math.max(1, Math.floor(options.loadedPages)));
  }
  uiState.savedScrollTop = snapshot.scrollTop;
  uiState.loadedPages = snapshot.loadedPages;

  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(BROWSE_STATE_STORAGE_KEY, JSON.stringify(snapshot));
    }
  } catch {
    // ignore storage quota errors
  }

  try {
    const s = getSettingsSafe();
    s.lm_browse_state = snapshot;
    if (options.persistSettings !== false) {
      moduleCtx.saveSettings?.();
    }
  } catch {
    // ignore
  }
  return snapshot;
}

function loadPersistedBrowseState() {
  let lsState = null;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const raw = window.localStorage.getItem(BROWSE_STATE_STORAGE_KEY);
      if (raw) lsState = normalizeBrowseState(JSON.parse(raw));
    }
  } catch {
    lsState = null;
  }

  let settingsState = null;
  try {
    const s = getSettingsSafe();
    if (s.lm_browse_state && typeof s.lm_browse_state === "object") {
      settingsState = normalizeBrowseState(s.lm_browse_state);
    }
  } catch {
    settingsState = null;
  }

  if (lsState && settingsState) {
    return lsState.updatedAt >= settingsState.updatedAt ? lsState : settingsState;
  }
  return lsState || settingsState || normalizeBrowseState(null);
}

function openPreviewCacheDb() {
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  if (idbDbPromise) return idbDbPromise;
  idbDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_PREVIEW_DB_NAME, IDB_PREVIEW_DB_VERSION);
      req.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(IDB_PREVIEW_STORE_NAME)) {
          const store = db.createObjectStore(IDB_PREVIEW_STORE_NAME, { keyPath: "key" });
          store.createIndex("lastUsedAt", "lastUsedAt", { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        idbDbPromise = null;
        resolve(null);
      };
    } catch {
      idbDbPromise = null;
      resolve(null);
    }
  });
  return idbDbPromise;
}

async function getIdbPreviewRecord(key) {
  if (!key) return null;
  const db = await openPreviewCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_PREVIEW_STORE_NAME, "readonly");
      const store = tx.objectStore(IDB_PREVIEW_STORE_NAME);
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function touchIdbPreviewRecord(record) {
  if (!record || !record.key) return;
  const db = await openPreviewCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_PREVIEW_STORE_NAME, "readwrite");
    tx.objectStore(IDB_PREVIEW_STORE_NAME).put({
      ...record,
      lastUsedAt: Date.now(),
    });
  } catch {
    // ignore
  }
}

async function putIdbPreviewRecord(key, buffer, mimeType) {
  if (!key || !buffer) return;
  const db = await openPreviewCacheDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_PREVIEW_STORE_NAME, "readwrite");
      tx.objectStore(IDB_PREVIEW_STORE_NAME).put({
        key,
        buffer,
        mimeType: mimeType || "application/octet-stream",
        size: buffer.byteLength,
        lastUsedAt: Date.now(),
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  enforceIdbPreviewQuota().catch(() => {});
}

async function enforceIdbPreviewQuota() {
  if (idbCleanupRunning) return;
  idbCleanupRunning = true;
  try {
    const db = await openPreviewCacheDb();
    if (!db) return;
    const records = await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_PREVIEW_STORE_NAME, "readonly");
        const index = tx.objectStore(IDB_PREVIEW_STORE_NAME).index("lastUsedAt");
        const list = [];
        const req = index.openCursor();
        req.onsuccess = (e) => {
          const cursor = e.target.result;
          if (cursor) {
            list.push({ key: cursor.value.key, size: Number(cursor.value.size) || 0 });
            cursor.continue();
          } else {
            resolve(list);
          }
        };
        req.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });

    let totalCount = records.length;
    let totalBytes = records.reduce((acc, r) => acc + r.size, 0);
    if (totalCount <= IDB_MAX_ENTRIES && totalBytes <= IDB_MAX_TOTAL_BYTES) {
      return;
    }

    const keysToDelete = [];
    for (const item of records) {
      if (totalCount <= IDB_MAX_ENTRIES && totalBytes <= IDB_MAX_TOTAL_BYTES) break;
      keysToDelete.push(item.key);
      totalCount -= 1;
      totalBytes -= item.size;
    }

    if (keysToDelete.length > 0) {
      await new Promise((resolve) => {
        try {
          const tx = db.transaction(IDB_PREVIEW_STORE_NAME, "readwrite");
          const store = tx.objectStore(IDB_PREVIEW_STORE_NAME);
          for (const k of keysToDelete) store.delete(k);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        } catch {
          resolve();
        }
      });
    }
  } finally {
    idbCleanupRunning = false;
  }
}

async function getIdbPreviewStats() {
  const db = await openPreviewCacheDb();
  if (!db) return { count: 0, totalBytes: 0 };
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_PREVIEW_STORE_NAME, "readonly");
      const store = tx.objectStore(IDB_PREVIEW_STORE_NAME);
      let count = 0;
      let totalBytes = 0;
      const req = store.openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) {
          count += 1;
          totalBytes += Number(cursor.value?.size) || 0;
          cursor.continue();
        } else {
          resolve({ count, totalBytes });
        }
      };
      req.onerror = () => resolve({ count: 0, totalBytes: 0 });
    } catch {
      resolve({ count: 0, totalBytes: 0 });
    }
  });
}

async function clearIdbPreviewCache() {
  clearPreviewBlobCache();
  const db = await openPreviewCacheDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_PREVIEW_STORE_NAME, "readwrite");
      tx.objectStore(IDB_PREVIEW_STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function refreshCacheButtonTooltip() {
  const btn = typeof document !== "undefined" ? document.getElementById("st_chatu8_lm_clear_cache_btn") : null;
  if (!btn) return;
  try {
    const stats = await getIdbPreviewStats();
    const mb = (stats.totalBytes / (1024 * 1024)).toFixed(1);
    btn.title = `清理本地预览缓存（已缓存 ${stats.count} 条 / ${mb} MB）`;
  } catch {
    btn.title = "清理本地预览缓存";
  }
}

function clearPreviewBlobCache() {
  for (const entry of uiState.previewBlobCache.values()) {
    try {
      if (entry && entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
    } catch {
      // ignore
    }
  }
  uiState.previewBlobCache.clear();
}

function replaceWithMediaPlaceholder(mediaEl) {
  if (!mediaEl || !mediaEl.parentElement) return;
  const placeholder = document.createElement("div");
  placeholder.className = "st-chatu8-lm-card-placeholder";
  placeholder.innerHTML = '<i class="fa-solid fa-image"></i>';
  mediaEl.replaceWith(placeholder);
}

function createVideoPreviewElement(className, altTitle = "", withControls = false) {
  const video = document.createElement("video");
  video.className = className;
  video.muted = true;
  video.loop = true;
  video.autoplay = true;
  video.playsInline = true;
  video.setAttribute("muted", "");
  video.setAttribute("loop", "");
  video.setAttribute("autoplay", "");
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "");
  video.preload = "metadata";
  if (withControls) {
    video.controls = true;
  }
  if (altTitle) video.setAttribute("aria-label", altTitle);
  return video;
}

function attachMediaSource(mediaEl, srcUrl, mimeType = "", className = "", isDetail = false) {
  if (!mediaEl) return;
  const isVideoBlob = typeof mimeType === "string" && mimeType.toLowerCase().startsWith("video/");
  let targetEl = mediaEl;

  if (isVideoBlob && mediaEl.tagName !== "VIDEO") {
    const videoEl = createVideoPreviewElement(
      className || (isDetail ? "st-chatu8-lm-detail-video" : "st-chatu8-lm-card-video"),
      mediaEl.getAttribute("alt") || "",
      isDetail
    );
    videoEl.addEventListener("error", () => replaceWithMediaPlaceholder(videoEl), { once: true });
    mediaEl.replaceWith(videoEl);
    targetEl = videoEl;
  }

  targetEl.src = srcUrl;
  if (targetEl.tagName === "VIDEO") {
    try {
      targetEl.play().catch(() => {});
    } catch {
      // ignore autoplay restriction
    }
  }
}

async function hydratePreviewMedia(mediaEl, item, options = {}) {
  if (!mediaEl || !item?.preview_url) return;
  const { className = "", isDetail = false } = options;
  const previewUrl = item.preview_url;
  const baseUrl = getNormalizedComfyUrl();
  const fullUrl = /^https?:\/\//i.test(previewUrl)
    ? previewUrl
    : `${baseUrl}${previewUrl.startsWith("/") ? "" : "/"}${previewUrl}`;

  const cacheKey = buildPreviewCacheKey(previewUrl, item.modified);
  mediaEl.dataset.pendingCacheKey = cacheKey;
  mediaEl.addEventListener("error", () => replaceWithMediaPlaceholder(mediaEl), { once: true });

  // 1. 内存缓存命中
  const memCached = uiState.previewBlobCache.get(cacheKey);
  if (memCached && memCached.objectUrl) {
    attachMediaSource(mediaEl, memCached.objectUrl, memCached.mimeType, className, isDetail);
    return;
  }

  // 2. IndexedDB 持久缓存命中（退出酒馆重进仍直接读取）
  try {
    const idbRec = await getIdbPreviewRecord(cacheKey);
    if (idbRec && idbRec.buffer) {
      const resolvedMime =
        idbRec.mimeType || (isVideoPreviewUrl(previewUrl) ? "video/mp4" : "image/jpeg");
      const blob = new Blob([idbRec.buffer], { type: resolvedMime });
      const objectUrl = URL.createObjectURL(blob);
      uiState.previewBlobCache.set(cacheKey, { objectUrl, mimeType: resolvedMime });
      touchIdbPreviewRecord(idbRec).catch(() => {});
      if (mediaEl.dataset.pendingCacheKey === cacheKey && mediaEl.isConnected) {
        attachMediaSource(mediaEl, objectUrl, resolvedMime, className, isDetail);
      }
      return;
    }
  } catch {
    // fallback to network
  }

  // 3. 网络拉取并写入 IndexedDB（自动通过全局拦截器附带 comfyui_auth）
  const auth = String(getSettingsSafe().comfyui_auth || "").trim();
  try {
    const res = await fetch(fullUrl);
    if (!res.ok) throw new Error(String(res.status));
    const blob = await res.blob();
    const isVid =
      (blob.type && blob.type.toLowerCase().startsWith("video/")) || isVideoPreviewUrl(previewUrl);
    const resolvedMime = blob.type || (isVid ? "video/mp4" : "image/jpeg");
    const objectUrl = URL.createObjectURL(blob);
    uiState.previewBlobCache.set(cacheKey, { objectUrl, mimeType: resolvedMime });

    if (mediaEl.dataset.pendingCacheKey === cacheKey && mediaEl.isConnected) {
      attachMediaSource(mediaEl, objectUrl, resolvedMime, className, isDetail);
    }

    const maxBytes = isVid ? IDB_MAX_VIDEO_BYTES : IDB_MAX_IMAGE_BYTES;
    if (blob.size > 0 && blob.size <= maxBytes) {
      blob
        .arrayBuffer()
        .then((buf) => putIdbPreviewRecord(cacheKey, buf, resolvedMime))
        .then(() => refreshCacheButtonTooltip())
        .catch(() => {});
    }
  } catch {
    if (!auth && mediaEl.isConnected) {
      attachMediaSource(
        mediaEl,
        fullUrl,
        isVideoPreviewUrl(previewUrl) ? "video/mp4" : "image/jpeg",
        className,
        isDetail
      );
    } else {
      replaceWithMediaPlaceholder(mediaEl);
    }
  }
}

// -------------------- HTML 转义与共用组件渲染 --------------------

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function copyTextToClipboard(text) {
  if (!text) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => notifyToast(`已复制: ${text}`, "success"),
      () => fallbackCopy(text)
    );
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand("copy");
    notifyToast(`已复制: ${text}`, "success");
  } catch {
    notifyToast("复制失败，请手动复制", "warning");
  }
  ta.remove();
}

// -------------------- 已挂载 LoRA 元数据索引（用于节点列表缩略图） --------------------

function indexLoraMetaItems(items) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const fullKey = buildLoraItemTargetName(item).toLowerCase();
    if (fullKey) {
      uiState.loraMetaIndex.set(fullKey, item);
    }
    const baseKey = getLoraBasenameLower(fullKey || item.file_name || "");
    if (baseKey && !uiState.loraMetaIndex.has(`base::${baseKey}`)) {
      uiState.loraMetaIndex.set(`base::${baseKey}`, item);
    }
  }
}

function lookupMountedLoraMeta(entryName) {
  const fullKey = normalizeLoraNameForManager(entryName).toLowerCase();
  if (!fullKey) return null;
  if (uiState.loraMetaIndex.has(fullKey)) {
    return uiState.loraMetaIndex.get(fullKey);
  }
  const baseKey = getLoraBasenameLower(fullKey);
  if (baseKey && uiState.loraMetaIndex.has(`base::${baseKey}`)) {
    return uiState.loraMetaIndex.get(`base::${baseKey}`);
  }
  return null;
}

async function resolveMountedLoraMeta(entryName) {
  const cached = lookupMountedLoraMeta(entryName);
  if (cached) return cached;

  const baseUrl = getNormalizedComfyUrl();
  if (uiState.loraMetaLoadedForUrl !== baseUrl) {
    if (!loraMetaFetchPromise) {
      loraMetaFetchPromise = (async () => {
        try {
          const data = await fetchLmJson("/api/lm/loras/list?page=1&page_size=200&sort_by=name:asc");
          indexLoraMetaItems(data?.items || []);
          uiState.loraMetaLoadedForUrl = baseUrl;
        } catch {
          // ignore silent lookup errors when ComfyUI is offline
        } finally {
          loraMetaFetchPromise = null;
        }
      })();
    }
    await loraMetaFetchPromise;
    const afterFull = lookupMountedLoraMeta(entryName);
    if (afterFull) return afterFull;
  }

  // 若总数超过 200 未命中前页，按文件名精准检索兜底
  const baseName = getLoraDisplayName(entryName);
  if (!baseName) return null;
  try {
    const params = new URLSearchParams();
    params.set("page", "1");
    params.set("page_size", "5");
    params.set("search", baseName);
    params.set("fuzzy_search", "false");
    const data = await fetchLmJson(`/api/lm/loras/list?${params.toString()}`);
    indexLoraMetaItems(data?.items || []);
    return lookupMountedLoraMeta(entryName);
  } catch {
    return null;
  }
}

export function hydrateMountedRowThumb(thumbWrap, entryName, displayName) {
  if (!thumbWrap || !thumbWrap.isConnected) return;
  const applyMeta = (meta) => {
    if (!meta?.preview_url || !thumbWrap.isConnected) return;
    const isVid = isVideoPreviewUrl(meta.preview_url);
    const mediaEl = isVid
      ? createVideoPreviewElement("st-chatu8-lm-node-thumb-video", displayName, false)
      : document.createElement("img");
    if (!isVid) {
      mediaEl.className = "st-chatu8-lm-node-thumb-img";
      mediaEl.loading = "lazy";
      mediaEl.alt = displayName;
    }
    thumbWrap.innerHTML = "";
    thumbWrap.appendChild(mediaEl);
    hydratePreviewMedia(mediaEl, meta, {
      className: "st-chatu8-lm-node-thumb-video",
      isDetail: false,
    });
  };

  const immediate = lookupMountedLoraMeta(entryName);
  if (immediate) {
    applyMeta(immediate);
    return;
  }

  resolveMountedLoraMeta(entryName)
    .then((meta) => {
      if (meta) applyMeta(meta);
    })
    .catch(() => {});
}

function buildLoraPickerRecord(item) {
  if (!item || typeof item !== "object" || isExcludedVideoItem(item)) return null;
  const targetName = buildLoraItemTargetName(item);
  if (!targetName) return null;
  const tips = parseUsageTips(item.usage_tips);
  const strength = tips.strength ?? 1;
  const clipStrength = tips.clipStrength ?? strength;
  return {
    name: targetName,
    targetName,
    displayName: getLoraDisplayName(targetName),
    title: item.model_name || item.file_name || getLoraDisplayName(targetName),
    folder: normalizeFolderPath(item.folder || ""),
    baseModel: item.base_model || "",
    strength,
    clipStrength,
    trainedWords: extractTrainedWords(item),
    item,
  };
}

export async function searchLorasForPicker(query = "", limit = 12) {
  const q = String(query || "").trim();
  const maxResults = Math.max(1, Math.min(30, Number(limit) || 12));
  const seen = new Set();
  const results = [];

  const pushItem = (item) => {
    const rec = buildLoraPickerRecord(item);
    if (!rec) return;
    const key = rec.targetName.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push(rec);
  };

  try {
    const params = new URLSearchParams();
    params.set("page", "1");
    params.set("page_size", String(Math.max(maxResults * 2, 20)));
    params.set("sort_by", "name:asc");
    if (q) {
      params.set("search", q);
      params.set("fuzzy_search", "true");
    }
    const data = await fetchLmJson(`/api/lm/loras/list?${params.toString()}`);
    const items = Array.isArray(data?.items) ? data.items : [];
    indexLoraMetaItems(items);
    for (const item of items) {
      pushItem(item);
      if (results.length >= maxResults) break;
    }
    return results;
  } catch {
    // Fallback to already-indexed local metadata when ComfyUI is temporarily unreachable
    const qLower = q.toLowerCase();
    for (const [key, item] of uiState.loraMetaIndex.entries()) {
      if (key.startsWith("base::")) continue;
      if (isExcludedVideoItem(item)) continue;
      const targetName = buildLoraItemTargetName(item);
      const hay = `${targetName} ${item.model_name || ""} ${item.file_name || ""}`.toLowerCase();
      if (!qLower || hay.includes(qLower)) {
        pushItem(item);
        if (results.length >= maxResults) break;
      }
    }
    return results;
  }
}

export async function lookupLoraDetailsByName(rawName) {
  const clean = normalizeLoraNameForManager(rawName);
  if (!clean) return null;
  const cached = lookupMountedLoraMeta(clean);
  if (cached && !isExcludedVideoItem(cached)) {
    return buildLoraPickerRecord(cached);
  }
  const resolved = await resolveMountedLoraMeta(clean);
  if (resolved && !isExcludedVideoItem(resolved)) {
    return buildLoraPickerRecord(resolved);
  }
  const matches = await searchLorasForPicker(getLoraDisplayName(clean) || clean, 6);
  if (matches.length === 0) return null;
  const cleanLower = clean.toLowerCase();
  const baseLower = getLoraDisplayName(clean).toLowerCase();
  return (
    matches.find((m) => m.targetName.toLowerCase() === cleanLower) ||
    matches.find((m) => m.displayName.toLowerCase() === baseLower) ||
    null
  );
}

export function getActiveLoraManagerTargetSummary() {
  const { workflowObj, error } = readCurrentWorkflowFromEditor();
  if (error || !workflowObj) {
    return {
      hasWorkflow: false,
      hasNode: false,
      nodeId: "",
      title: "",
      classType: "",
      nodeCount: 0,
      error: error || "未检测到有效工作流",
    };
  }
  const nodes = findLoraManagerNodes(workflowObj).filter((n) => !n.isSkipped);
  if (nodes.length === 0) {
    return {
      hasWorkflow: true,
      hasNode: false,
      nodeId: "",
      title: "",
      classType: "",
      nodeCount: 0,
      error: "",
    };
  }
  const targetId = getPreferredTargetNodeId(nodes);
  const target = nodes.find((n) => n.id === targetId) || nodes[0];
  return {
    hasWorkflow: true,
    hasNode: true,
    nodeId: target.id,
    title: target.title,
    classType: target.classType,
    nodeCount: nodes.length,
    error: "",
  };
}

// -------------------- 独立节点内 LoRA 列表渲染 --------------------

function renderNodeLorasList(containerEl, workflowObj, nodeInfo, onAfterMutate) {
  containerEl.innerHTML = "";
  const loras = readNodeLoras(nodeInfo.rawNode);

  if (loras.length === 0) {
    const empty = document.createElement("div");
    empty.className = "st-chatu8-lm-empty-inline";
    empty.innerHTML = `
      <i class="fa-solid fa-layer-group"></i>
      <span>该节点暂未挂载常驻 LoRA（发图时仍会自动路由提示词触发器 / 替换规则中的 <code>&lt;lora:...&gt;</code>）。</span>
    `;
    containerEl.appendChild(empty);
    return;
  }

  const list = document.createElement("div");
  list.className = "st-chatu8-lm-node-list";
  containerEl.appendChild(list);

  loras.forEach((entry, idx) => {
    const row = document.createElement("div");
    row.className = `st-chatu8-lm-node-item ${entry.active ? "" : "is-inactive"}`;

    const hasSeparateClip = entry.expanded || Math.abs(entry.strength - entry.clipStrength) > 0.001;
    const displayName = getLoraDisplayName(entry.name) || entry.name;

    row.innerHTML = `
      <div class="st-chatu8-lm-node-item-top">
        <div class="st-chatu8-lm-node-thumb" title="${escapeHtml(entry.name)}">
          <div class="st-chatu8-lm-node-thumb-placeholder">
            <i class="fa-solid fa-image"></i>
          </div>
        </div>
        <div class="st-chatu8-lm-node-main">
          <div class="st-chatu8-lm-node-item-name" title="${escapeHtml(entry.name)}">${escapeHtml(displayName)}</div>
          <div class="st-chatu8-lm-node-item-controls">
            <label class="st-chatu8-lm-switch" title="启用/禁用此 LoRA">
              <input type="checkbox" class="lm-entry-active" ${entry.active ? "checked" : ""}>
              <span class="st-chatu8-lm-switch-slider"></span>
            </label>
            <div class="st-chatu8-lm-node-item-actions">
              <button type="button" class="st-chatu8-lm-mini-btn lm-entry-clip-toggle ${hasSeparateClip ? "is-active" : ""}" title="单独调节 CLIP 权重">CLIP</button>
              <button type="button" class="st-chatu8-lm-mini-btn lm-entry-up" title="上移" ${idx === 0 ? "disabled" : ""}><i class="fa-solid fa-arrow-up"></i></button>
              <button type="button" class="st-chatu8-lm-mini-btn lm-entry-down" title="下移" ${idx === loras.length - 1 ? "disabled" : ""}><i class="fa-solid fa-arrow-down"></i></button>
              <button type="button" class="st-chatu8-lm-mini-btn danger lm-entry-remove" title="移除"><i class="fa-solid fa-trash"></i></button>
            </div>
          </div>
        </div>
      </div>
      <div class="st-chatu8-lm-weight-row">
        <span class="st-chatu8-lm-weight-label">Model</span>
        <button type="button" class="st-chatu8-lm-step-btn lm-model-dec">-</button>
        <input type="range" class="st-chatu8-lm-slider lm-model-range" min="${LORA_SLIDER_MIN}" max="${LORA_SLIDER_MAX}" step="0.05" value="${clampLoraSliderValue(entry.strength)}">
        <button type="button" class="st-chatu8-lm-step-btn lm-model-inc">+</button>
        <input type="number" class="st-chatu8-lm-weight-input lm-model-val" step="0.05" value="${entry.strength.toFixed(2)}" title="点击手动输入权重（支持超出 -0.5 ~ 1.5 范围）">
      </div>
      <div class="st-chatu8-lm-weight-row lm-clip-row" style="${hasSeparateClip ? "" : "display:none;"}">
        <span class="st-chatu8-lm-weight-label">CLIP</span>
        <button type="button" class="st-chatu8-lm-step-btn lm-clip-dec">-</button>
        <input type="range" class="st-chatu8-lm-slider lm-clip-range" min="${LORA_SLIDER_MIN}" max="${LORA_SLIDER_MAX}" step="0.05" value="${clampLoraSliderValue(entry.clipStrength)}">
        <button type="button" class="st-chatu8-lm-step-btn lm-clip-inc">+</button>
        <input type="number" class="st-chatu8-lm-weight-input lm-clip-val" step="0.05" value="${entry.clipStrength.toFixed(2)}" title="点击手动输入 CLIP 权重（支持超出 -0.5 ~ 1.5 范围）">
      </div>
    `;

    const commit = (nextLoras, shouldReRender = false) => {
      writeNodeLoras(nodeInfo.rawNode, nextLoras);
      writeWorkflowBackToEditor(workflowObj);
      if (shouldReRender) {
        onAfterMutate?.();
      } else {
        refreshLoraManagerPanel();
      }
    };

    row.querySelector(".lm-entry-active").addEventListener("change", (e) => {
      const next = loras.map((item, i) => (i === idx ? { ...item, active: e.target.checked } : item));
      row.classList.toggle("is-inactive", !e.target.checked);
      commit(next, false);
    });

    row.querySelector(".lm-entry-clip-toggle").addEventListener("click", () => {
      const clipRow = row.querySelector(".lm-clip-row");
      const btn = row.querySelector(".lm-entry-clip-toggle");
      const nowOpen = clipRow.style.display === "none";
      clipRow.style.display = nowOpen ? "" : "none";
      btn.classList.toggle("is-active", nowOpen);
      const next = loras.map((item, i) =>
        i === idx
          ? {
              ...item,
              expanded: nowOpen,
              clipStrength: nowOpen ? item.clipStrength : item.strength,
            }
          : item
      );
      commit(next, false);
    });

    const modelRange = row.querySelector(".lm-model-range");
    const modelValEl = row.querySelector(".lm-model-val");
    const clipRange = row.querySelector(".lm-clip-range");
    const clipValEl = row.querySelector(".lm-clip-val");

    const updateModelWeight = (val, persist, syncInputText = true) => {
      const w = roundWeight(val, 1);
      loras[idx].strength = w;
      if (!loras[idx].expanded) {
        loras[idx].clipStrength = w;
        clipRange.value = String(clampLoraSliderValue(w));
        clipValEl.value = w.toFixed(2);
      }
      modelRange.value = String(clampLoraSliderValue(w));
      if (syncInputText) {
        modelValEl.value = w.toFixed(2);
      }
      if (persist) commit(loras, false);
    };

    const updateClipWeight = (val, persist, syncInputText = true) => {
      const w = roundWeight(val, 1);
      loras[idx].clipStrength = w;
      loras[idx].expanded = true;
      clipRange.value = String(clampLoraSliderValue(w));
      if (syncInputText) {
        clipValEl.value = w.toFixed(2);
      }
      if (persist) commit(loras, false);
    };

    modelRange.addEventListener("input", (e) => updateModelWeight(Number(e.target.value), false, true));
    modelRange.addEventListener("change", (e) => updateModelWeight(Number(e.target.value), true, true));
    modelValEl.addEventListener("focus", () => modelValEl.select());
    modelValEl.addEventListener("input", () => {
      const raw = modelValEl.value.trim();
      if (raw === "" || raw === "-" || raw === "." || raw === "-.") return;
      const num = Number(raw);
      if (Number.isFinite(num)) updateModelWeight(num, false, false);
    });
    modelValEl.addEventListener("change", () => {
      const num = Number(modelValEl.value);
      if (!Number.isFinite(num)) {
        modelValEl.value = loras[idx].strength.toFixed(2);
        return;
      }
      updateModelWeight(num, true, true);
    });
    modelValEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") modelValEl.blur();
    });
    row.querySelector(".lm-model-dec").addEventListener("click", () => updateModelWeight(loras[idx].strength - 0.05, true, true));
    row.querySelector(".lm-model-inc").addEventListener("click", () => updateModelWeight(loras[idx].strength + 0.05, true, true));

    clipRange.addEventListener("input", (e) => updateClipWeight(Number(e.target.value), false, true));
    clipRange.addEventListener("change", (e) => updateClipWeight(Number(e.target.value), true, true));
    clipValEl.addEventListener("focus", () => clipValEl.select());
    clipValEl.addEventListener("input", () => {
      const raw = clipValEl.value.trim();
      if (raw === "" || raw === "-" || raw === "." || raw === "-.") return;
      const num = Number(raw);
      if (Number.isFinite(num)) updateClipWeight(num, false, false);
    });
    clipValEl.addEventListener("change", () => {
      const num = Number(clipValEl.value);
      if (!Number.isFinite(num)) {
        clipValEl.value = loras[idx].clipStrength.toFixed(2);
        return;
      }
      updateClipWeight(num, true, true);
    });
    clipValEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") clipValEl.blur();
    });
    row.querySelector(".lm-clip-dec").addEventListener("click", () => updateClipWeight(loras[idx].clipStrength - 0.05, true, true));
    row.querySelector(".lm-clip-inc").addEventListener("click", () => updateClipWeight(loras[idx].clipStrength + 0.05, true, true));

    row.querySelector(".lm-entry-up").addEventListener("click", () => {
      if (idx <= 0) return;
      const next = [...loras];
      [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
      commit(next, true);
    });

    row.querySelector(".lm-entry-down").addEventListener("click", () => {
      if (idx >= loras.length - 1) return;
      const next = [...loras];
      [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
      commit(next, true);
    });

    row.querySelector(".lm-entry-remove").addEventListener("click", () => {
      const next = loras.filter((_, i) => i !== idx);
      commit(next, true);
    });

    list.appendChild(row);
    const thumbWrap = row.querySelector(".st-chatu8-lm-node-thumb");
    hydrateMountedRowThumb(thumbWrap, entry.name, displayName);
  });
}

export function areLoraEntryListsEqual(listA, listB) {
  const a = (Array.isArray(listA) ? listA : []).map(normalizeLoraEntry).filter(Boolean);
  const b = (Array.isArray(listB) ? listB : []).map(normalizeLoraEntry).filter(Boolean);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name.toLowerCase() !== b[i].name.toLowerCase()) return false;
    if (Boolean(a[i].active) !== Boolean(b[i].active)) return false;
    if (Math.abs(a[i].strength - b[i].strength) > 0.001) return false;
    if (Math.abs(a[i].clipStrength - b[i].clipStrength) > 0.001) return false;
  }
  return true;
}

export function getWorkflowLoraPresetStore(settings, workflowKey = "默认") {
  const key = String(workflowKey || "默认").trim() || "默认";
  if (!settings || typeof settings !== "object") {
    return { active: "", presets: {} };
  }
  if (!settings.lm_lora_presets || typeof settings.lm_lora_presets !== "object") {
    settings.lm_lora_presets = {};
  }
  const existing = settings.lm_lora_presets[key];
  if (!existing || typeof existing !== "object") {
    settings.lm_lora_presets[key] = { active: "", presets: {} };
  } else {
    if (typeof existing.active !== "string") existing.active = "";
    if (!existing.presets || typeof existing.presets !== "object") existing.presets = {};
  }
  return settings.lm_lora_presets[key];
}

export function listWorkflowLoraPresets(settings, workflowKey = "默认") {
  const store = getWorkflowLoraPresetStore(settings, workflowKey);
  const items = Object.entries(store.presets).map(([name, rawEntries]) => {
    const loras = (Array.isArray(rawEntries) ? rawEntries : [])
      .map(normalizeLoraEntry)
      .filter(Boolean);
    const activeCount = loras.filter((l) => l.active !== false).length;
    return {
      name,
      loras,
      activeCount,
      totalCount: loras.length,
    };
  });
  return {
    active: store.active || "",
    items,
  };
}

export function saveWorkflowLoraPreset(settings, workflowKey, presetName, loras) {
  const cleanName = String(presetName || "").trim();
  if (!cleanName || !settings || typeof settings !== "object") return false;
  const store = getWorkflowLoraPresetStore(settings, workflowKey);
  const normalized = (Array.isArray(loras) ? loras : [])
    .map(normalizeLoraEntry)
    .filter(Boolean)
    .map((item) => ({ ...item }));
  store.presets[cleanName] = normalized;
  store.active = cleanName;
  return true;
}

export function deleteWorkflowLoraPreset(settings, workflowKey, presetName) {
  const cleanName = String(presetName || "").trim();
  if (!cleanName || !settings || typeof settings !== "object") return false;
  const store = getWorkflowLoraPresetStore(settings, workflowKey);
  if (!Object.prototype.hasOwnProperty.call(store.presets, cleanName)) return false;
  delete store.presets[cleanName];
  if (store.active === cleanName) {
    store.active = "";
  }
  return true;
}

export function createLoraPresetBar(options = {}) {
  const settings = options.settings || getSettingsSafe();
  const wfKey = String(options.workflowKey || getCurrentWorkflowId() || "默认");
  const getCurrentLoras =
    typeof options.getCurrentLoras === "function" ? options.getCurrentLoras : () => [];
  const onApplyPresetLoras =
    typeof options.onApplyPresetLoras === "function" ? options.onApplyPresetLoras : () => {};
  const onPresetsMutated =
    typeof options.onPresetsMutated === "function" ? options.onPresetsMutated : () => {};
  const persistSettings =
    typeof options.saveSettings === "function"
      ? options.saveSettings
      : () => moduleCtx.saveSettings?.();

  const currentLoras = getCurrentLoras();
  const { active, items } = listWorkflowLoraPresets(settings, wfKey);

  // 判断当前节点内容与激活预设是否一致（若已微调则显示 * 提醒可覆盖更新）
  const activeItem = items.find((it) => it.name === active) || null;
  const matchedItem =
    (activeItem && areLoraEntryListsEqual(currentLoras, activeItem.loras) ? activeItem : null) ||
    items.find((it) => areLoraEntryListsEqual(currentLoras, it.loras)) ||
    null;
  const effectiveActiveName = matchedItem ? matchedItem.name : activeItem ? activeItem.name : "";
  const isDirtyVsActive = Boolean(activeItem && !areLoraEntryListsEqual(currentLoras, activeItem.loras));

  const box = document.createElement("div");
  box.className = "st-chatu8-lm-preset-box";

  const head = document.createElement("div");
  head.className = "st-chatu8-lm-preset-head";
  head.innerHTML = `
    <span class="st-chatu8-lm-preset-title">
      <i class="fa-solid fa-bookmark"></i>
      <span>快捷 LoRA 预设</span>
      ${
        items.length > 0
          ? `<span class="st-chatu8-lm-preset-count">${items.length}</span>`
          : ""
      }
    </span>
    <div class="st-chatu8-lm-preset-actions">
      <button type="button" class="st-chatu8-lm-preset-act-btn is-clear" data-act="clear-all" ${currentLoras.length === 0 ? "disabled" : ""} title="${currentLoras.length === 0 ? "当前节点已无挂载的 LoRA" : `一键清空当前节点全部 ${currentLoras.length} 个 LoRA`}">
        <i class="fa-solid fa-broom"></i><span>清空 LoRA</span>
      </button>
      <button type="button" class="st-chatu8-lm-preset-act-btn is-primary" data-act="save-as" title="把当前 LoRA 组合保存为新预设">
        <i class="fa-solid fa-plus"></i><span>存为预设</span>
      </button>
      ${
        effectiveActiveName
          ? `<button type="button" class="st-chatu8-lm-preset-act-btn ${isDirtyVsActive ? "is-dirty" : ""}" data-act="update" title="用当前 LoRA 列表覆盖更新预设「${escapeHtml(effectiveActiveName)}」">
              <i class="fa-solid fa-floppy-disk"></i><span>${isDirtyVsActive ? "更新*" : "更新"}</span>
            </button>
            <button type="button" class="st-chatu8-lm-preset-act-btn is-danger" data-act="delete" title="删除预设「${escapeHtml(effectiveActiveName)}」">
              <i class="fa-solid fa-trash"></i>
            </button>`
          : ""
      }
    </div>
  `;
  box.appendChild(head);

  if (items.length === 0) {
    const hint = document.createElement("div");
    hint.className = "st-chatu8-lm-preset-empty";
    hint.textContent = "将当前 LoRA 组合存为预设后，无需切换工作流即可一键在多套 LoRA 配置间快速切换。";
    box.appendChild(hint);
  } else {
    const pillsWrap = document.createElement("div");
    pillsWrap.className = "st-chatu8-lm-preset-pills";
    items.forEach((it) => {
      const pill = document.createElement("button");
      pill.type = "button";
      const isAct = it.name === effectiveActiveName;
      pill.className = `st-chatu8-lm-preset-pill${isAct ? " is-active" : ""}${isAct && isDirtyVsActive ? " is-dirty" : ""}`;
      pill.title = `点击切换到预设「${it.name}」（${it.activeCount}/${it.totalCount} 启用）`;
      pill.innerHTML = `
        <span class="pill-name">${escapeHtml(it.name)}${isAct && isDirtyVsActive ? "*" : ""}</span>
        <span class="pill-count">${it.activeCount}/${it.totalCount}</span>
      `;
      pill.addEventListener("click", () => {
        const store = getWorkflowLoraPresetStore(settings, wfKey);
        store.active = it.name;
        persistSettings();
        const cloned = it.loras.map((entry) => ({ ...entry }));
        onApplyPresetLoras(cloned, it.name);
        notifyToast(`已切换 LoRA 预设：${it.name}（${it.activeCount}/${it.totalCount} 启用）`, "success");
      });
      pillsWrap.appendChild(pill);
    });
    box.appendChild(pillsWrap);
  }

  head.querySelector('[data-act="clear-all"]')?.addEventListener("click", () => {
    const latestLoras = getCurrentLoras();
    if (!Array.isArray(latestLoras) || latestLoras.length === 0) return;
    const store = getWorkflowLoraPresetStore(settings, wfKey);
    store.active = "";
    persistSettings();
    onApplyPresetLoras([], "");
    notifyToast(`已一键清空当前节点 LoRA（共移除 ${latestLoras.length} 个）`, "info");
  });

  head.querySelector('[data-act="save-as"]')?.addEventListener("click", () => {
    const latestLoras = getCurrentLoras();
    const defaultSuggestion =
      latestLoras.length === 0
        ? "无 LoRA"
        : getLoraDisplayName(latestLoras.find((l) => l.active !== false)?.name || latestLoras[0].name) ||
          `配置 ${items.length + 1}`;
    const name = window.prompt(
      `为当前工作流「${wfKey}」保存 LoRA 预设（共 ${latestLoras.length} 个 LoRA）：`,
      defaultSuggestion
    );
    if (!name || !name.trim()) return;
    const cleanName = name.trim();
    const store = getWorkflowLoraPresetStore(settings, wfKey);
    if (
      Object.prototype.hasOwnProperty.call(store.presets, cleanName) &&
      !window.confirm(`预设「${cleanName}」已存在，是否覆盖？`)
    ) {
      return;
    }
    saveWorkflowLoraPreset(settings, wfKey, cleanName, latestLoras);
    persistSettings();
    notifyToast(`已保存 LoRA 预设：${cleanName}`, "success");
    onPresetsMutated();
  });

  head.querySelector('[data-act="update"]')?.addEventListener("click", () => {
    if (!effectiveActiveName) return;
    const latestLoras = getCurrentLoras();
    saveWorkflowLoraPreset(settings, wfKey, effectiveActiveName, latestLoras);
    persistSettings();
    notifyToast(`已更新 LoRA 预设：${effectiveActiveName}`, "success");
    onPresetsMutated();
  });

  head.querySelector('[data-act="delete"]')?.addEventListener("click", () => {
    if (!effectiveActiveName) return;
    if (!window.confirm(`确定删除 LoRA 预设「${effectiveActiveName}」吗？`)) return;
    deleteWorkflowLoraPreset(settings, wfKey, effectiveActiveName);
    persistSettings();
    notifyToast(`已删除 LoRA 预设：${effectiveActiveName}`, "info");
    onPresetsMutated();
  });

  return box;
}

// -------------------- 设置页独立管理面板 --------------------

export function refreshLoraManagerPanel() {
  if (typeof document === "undefined") return;
  const badge = document.getElementById("st-chatu8-lm-status-badge");
  const body = document.getElementById("st-chatu8-lm-panel-body");
  if (!badge || !body) return;

  const { workflowObj, error } = readCurrentWorkflowFromEditor();
  uiState.parsedWorkflowCache = workflowObj;
  uiState.parseError = error;

  const baseUrl = getNormalizedComfyUrl();
  const autoAppend = getAutoAppendTriggersSetting();
  const nodes = workflowObj ? findLoraManagerNodes(workflowObj) : [];

  if (error) {
    badge.className = "st-chatu8-lm-badge is-error";
    badge.textContent = "JSON 无效";
  } else if (nodes.length === 0) {
    badge.className = "st-chatu8-lm-badge is-warn";
    badge.textContent = "未识别到 LoraManager 节点";
  } else {
    badge.className = "st-chatu8-lm-badge is-ok";
    badge.textContent = `已识别 ${nodes.length} 个节点`;
  }

  body.innerHTML = "";

  // 顶部操作条（所有状态均显示）
  const toolbar = document.createElement("div");
  toolbar.className = "st-chatu8-lm-toolbar";
  toolbar.innerHTML = `
    <button type="button" class="st-chatu8-btn st-chatu8-lm-primary-btn" id="st_chatu8_lm_open_btn">
      <i class="fa-solid fa-layer-group"></i> 管理 LoRA / 投送到工作流
    </button>
    <button type="button" class="st-chatu8-btn" id="st_chatu8_lm_open_origin_btn" title="在新窗口打开 ${escapeHtml(baseUrl)}/loras">
      <i class="fa-solid fa-arrow-up-right-from-square"></i> 原版 /loras
    </button>
    <button type="button" class="st-chatu8-icon-btn" id="st_chatu8_lm_rescan_btn" title="重新扫描当前工作流节点">
      <i class="fa-solid fa-rotate"></i>
    </button>
  `;
  body.appendChild(toolbar);

  toolbar.querySelector("#st_chatu8_lm_open_btn").addEventListener("click", openLoraManagerModal);
  toolbar.querySelector("#st_chatu8_lm_open_origin_btn").addEventListener("click", () => {
    window.open(`${getNormalizedComfyUrl()}/loras`, "_blank", "noopener,noreferrer");
  });
  toolbar.querySelector("#st_chatu8_lm_rescan_btn").addEventListener("click", () => {
    refreshLoraManagerPanel();
    notifyToast("已重新识别当前工作流中的 LoraManager 节点", "info");
  });

  // 自动写入触发词设置行
  const triggerSwitchRow = document.createElement("div");
  triggerSwitchRow.className = "st-chatu8-lm-option-row";
  triggerSwitchRow.innerHTML = `
    <label class="st-chatu8-lm-checkbox-label">
      <input type="checkbox" id="st_chatu8_lm_auto_trigger_chk" ${autoAppend ? "checked" : ""}>
      <span>投送 LoRA 到工作流时，自动将触发词写入「固定正面提示词」</span>
    </label>
  `;
  triggerSwitchRow.querySelector("#st_chatu8_lm_auto_trigger_chk").addEventListener("change", (e) => {
    setAutoAppendTriggersSetting(e.target.checked);
    syncAutoTriggerCheckboxes();
  });
  body.appendChild(triggerSwitchRow);

  if (error) {
    const errBox = document.createElement("div");
    errBox.className = "st-chatu8-lm-hint is-error";
    errBox.textContent = `${error}。请先检查上方工作流 JSON 格式，仍可点上方按钮浏览本机 LoRA 库。`;
    body.appendChild(errBox);
    if (uiState.modalOpen) renderModalTargetBar();
    return;
  }

  if (nodes.length === 0) {
    const hintBox = document.createElement("div");
    hintBox.className = "st-chatu8-lm-hint";
    hintBox.innerHTML = `
      当前工作流未包含 <code>Lora Loader (LoraManager)</code>（或 <code>Lora Stacker</code> / <code>LoRA Text Loader</code>）节点。
      如果这是旧版 WeiLin 工作流，生图时会自动走 WeiLin 兼容逻辑；你也可以打开 LoRA 管理器浏览本机 LoRA、复制语法或生成触发替换规则。
    `;
    body.appendChild(hintBox);
    if (uiState.modalOpen) renderModalTargetBar();
    return;
  }

  const targetNodeId = getPreferredTargetNodeId(nodes);
  const targetNode = nodes.find((n) => n.id === targetNodeId) || nodes[0];
  uiState.selectedNodeId = targetNode.id;

  // 节点选择器（同时标识其为投送目标 & 发图动态路由接收节点）
  const nodeRow = document.createElement("div");
  nodeRow.className = "st-chatu8-lm-node-select-row";
  const selectEl = document.createElement("select");
  selectEl.className = "st-chatu8-select";
  selectEl.id = "st_chatu8_lm_node_select";

  nodes.forEach((node) => {
    const activeCount = node.loras.filter((l) => l.active !== false).length;
    const skipLabel = node.isSkipped ? " [已跳过]" : "";
    const opt = new Option(
      `#${node.id} ${node.title} (${node.classType}) · ${activeCount}/${node.loras.length} 启用${skipLabel}`,
      node.id
    );
    selectEl.add(opt);
  });
  selectEl.value = targetNode.id;
  selectEl.addEventListener("change", () => {
    setPreferredTargetNodeId(selectEl.value);
    refreshLoraManagerPanel();
  });

  const labelEl = document.createElement("label");
  labelEl.setAttribute("for", "st_chatu8_lm_node_select");
  labelEl.textContent = "目标节点 (投送 / 动态路由)";

  nodeRow.appendChild(labelEl);
  nodeRow.appendChild(selectEl);
  body.appendChild(nodeRow);

  // 同工作流快捷 LoRA 配置预设栏
  const presetBar = createLoraPresetBar({
    settings: getSettingsSafe(),
    workflowKey: getCurrentWorkflowId(),
    getCurrentLoras: () => readNodeLoras(targetNode.rawNode),
    onApplyPresetLoras: (presetLoras) => {
      writeNodeLoras(targetNode.rawNode, presetLoras);
      writeWorkflowBackToEditor(workflowObj);
      refreshLoraManagerPanel();
    },
    onPresetsMutated: () => {
      refreshLoraManagerPanel();
    },
  });
  body.appendChild(presetBar);

  const listWrap = document.createElement("div");
  listWrap.className = "st-chatu8-lm-node-list-wrap";
  body.appendChild(listWrap);
  renderNodeLorasList(listWrap, workflowObj, targetNode, () => refreshLoraManagerPanel());

  if (uiState.modalOpen) {
    renderModalTargetBar();
    updateGridMountedBadges();
  }
}

function syncAutoTriggerCheckboxes() {
  const checked = getAutoAppendTriggersSetting();
  document
    .querySelectorAll("#st_chatu8_lm_auto_trigger_chk, #st_chatu8_lm_modal_auto_trigger, #st_chatu8_lm_sheet_auto_trigger")
    .forEach((el) => {
      if (el) el.checked = checked;
    });
}

// -------------------- 投送核心方法 --------------------

function injectLoraIntoSelectedNode(loraPayload, options = {}) {
  const {
    name,
    strength = 1,
    clipStrength = strength,
    trainedWords = [],
    mode = "append",
    appendTriggerWords = getAutoAppendTriggersSetting(),
  } = loraPayload;

  const { workflowObj, error } = readCurrentWorkflowFromEditor();
  if (error || !workflowObj) {
    notifyToast(error || "当前工作流不可用", "error");
    return false;
  }
  const nodes = findLoraManagerNodes(workflowObj);
  if (nodes.length === 0) {
    notifyToast("当前工作流中没有 Lora Loader (LoraManager) 节点", "warning");
    return false;
  }

  const targetId = getPreferredTargetNodeId(nodes);
  const target = nodes.find((n) => n.id === targetId) || nodes[0];
  const currentEntries = readNodeLoras(target.rawNode);
  const incoming = [
    {
      name: normalizeLoraNameForManager(name),
      strength: roundWeight(strength, 1),
      clipStrength: roundWeight(clipStrength, strength),
      active: true,
      expanded: Math.abs(Number(strength) - Number(clipStrength)) > 0.001,
    },
  ];
  const nextEntries = mergeLoraEntries(currentEntries, incoming, mode);
  writeNodeLoras(target.rawNode, nextEntries);
  writeWorkflowBackToEditor(workflowObj);

  let addedTriggers = [];
  if (appendTriggerWords && trainedWords.length > 0) {
    addedTriggers = appendTriggerWordsToFixedPrompt(trainedWords);
  }

  refreshLoraManagerPanel();
  if (uiState.modalOpen) {
    renderModalTargetBar();
    updateGridMountedBadges();
    if (uiState.drawerOpen) {
      renderMountedDrawerBody();
    }
  }

  const actionText = mode === "replace" ? "已替换节点 LoRA 为" : "已投送";
  const trigTip = addedTriggers.length > 0 ? `，并写入 ${addedTriggers.length} 条触发词` : "";
  notifyToast(`${actionText} ${incoming[0].name} → #${target.id} ${target.title}${trigTip}`, "success");
  moduleCtx.addLog?.(
    `[LoraManager] ${actionText} <lora:${incoming[0].name}:${incoming[0].strength}> 到节点 #${target.id}${trigTip}`
  );
  return true;
}

// -------------------- 手机端适配 LoRA 管理器弹窗 --------------------

function ensureLoraManagerModal() {
  let modal = document.getElementById("st-chatu8-lm-modal");
  if (modal) return modal;

  modal = document.createElement("div");
  modal.id = "st-chatu8-lm-modal";
  modal.className = "st-chatu8-lm-modal-backdrop";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.style.display = "none";

  modal.innerHTML = `
    <div class="st-chatu8-lm-modal-shell">
      <header class="st-chatu8-lm-modal-header">
        <div class="st-chatu8-lm-modal-title-group">
          <i class="fa-solid fa-cubes-stacked"></i>
          <div>
            <h3>LoRA 管理器</h3>
            <span class="st-chatu8-lm-endpoint-text" id="st_chatu8_lm_endpoint_label"></span>
          </div>
        </div>
        <div class="st-chatu8-lm-modal-header-actions">
          <button type="button" class="st-chatu8-lm-header-btn" id="st_chatu8_lm_modal_open_orig" title="打开原版 Web 页面">
            <i class="fa-solid fa-arrow-up-right-from-square"></i><span>原版</span>
          </button>
          <button type="button" class="st-chatu8-lm-close-btn" id="st_chatu8_lm_modal_close" aria-label="关闭">&times;</button>
        </div>
      </header>

      <div class="st-chatu8-lm-controls-sticky">
        <div class="st-chatu8-lm-search-row">
          <div class="st-chatu8-lm-search-box">
            <i class="fa-solid fa-magnifying-glass"></i>
            <input type="search" id="st_chatu8_lm_search_input" placeholder="搜索 LoRA 名称 / 文件名 / 标签..." autocomplete="off">
            <button type="button" id="st_chatu8_lm_search_clear" title="清空搜索" style="display:none;">&times;</button>
          </div>
          <button type="button" class="st-chatu8-lm-filter-pill" id="st_chatu8_lm_fav_btn" title="仅看收藏">
            <i class="fa-solid fa-star"></i>
          </button>
          <button type="button" class="st-chatu8-lm-filter-pill" id="st_chatu8_lm_nsfw_btn" title="NSFW 预览模糊开关">
            <i class="fa-solid fa-eye"></i>
          </button>
          <button type="button" class="st-chatu8-lm-filter-pill" id="st_chatu8_lm_clear_cache_btn" title="清理本地预览缓存">
            <i class="fa-solid fa-broom"></i>
          </button>
          <button type="button" class="st-chatu8-lm-filter-pill" id="st_chatu8_lm_refresh_btn" title="同步扫描电脑端 LoRA 文件夹并刷新列表">
            <i class="fa-solid fa-rotate"></i>
          </button>
        </div>

        <div class="st-chatu8-lm-chips-scroll" id="st_chatu8_lm_basemodel_chips"></div>

        <div class="st-chatu8-lm-subfilter-row">
          <select id="st_chatu8_lm_folder_select" class="st-chatu8-lm-compact-select" aria-label="按文件夹筛选">
            <option value="">全部文件夹</option>
          </select>
          <select id="st_chatu8_lm_sort_select" class="st-chatu8-lm-compact-select" aria-label="排序方式">
            <option value="name:asc">名称 A-Z</option>
            <option value="name:desc">名称 Z-A</option>
            <option value="date:desc">最近修改</option>
            <option value="usage:desc">最常使用</option>
          </select>
          <span class="st-chatu8-lm-total-count" id="st_chatu8_lm_total_label">0 个</span>
        </div>

        <div class="st-chatu8-lm-target-bar" id="st_chatu8_lm_target_bar"></div>
      </div>

      <div class="st-chatu8-lm-modal-body" id="st_chatu8_lm_modal_body">
        <div class="st-chatu8-lm-breadcrumb" id="st_chatu8_lm_breadcrumb" style="display:none;"></div>
        <div class="st-chatu8-lm-grid" id="st_chatu8_lm_grid"></div>
        <div class="st-chatu8-lm-status-area" id="st_chatu8_lm_status_area"></div>
        <div class="st-chatu8-lm-load-more-wrap" id="st_chatu8_lm_load_more_wrap" style="display:none;">
          <button type="button" class="st-chatu8-lm-load-more-btn" id="st_chatu8_lm_load_more_btn">加载更多</button>
        </div>
      </div>

      <!-- 详情 / 投送 Bottom Sheet -->
      <div class="st-chatu8-lm-sheet-backdrop" id="st_chatu8_lm_detail_sheet" style="display:none;">
        <div class="st-chatu8-lm-sheet" id="st_chatu8_lm_detail_sheet_box"></div>
      </div>

      <!-- 当前节点已挂载 LoRA Bottom Sheet -->
      <div class="st-chatu8-lm-sheet-backdrop" id="st_chatu8_lm_mounted_sheet" style="display:none;">
        <div class="st-chatu8-lm-sheet" id="st_chatu8_lm_mounted_sheet_box"></div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);
  bindModalStaticEvents(modal);
  return modal;
}

function bindModalStaticEvents(modal) {
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeLoraManagerModal();
  });
  modal.querySelector("#st_chatu8_lm_modal_close").addEventListener("click", closeLoraManagerModal);
  modal.querySelector("#st_chatu8_lm_modal_open_orig").addEventListener("click", () => {
    window.open(`${getNormalizedComfyUrl()}/loras`, "_blank", "noopener,noreferrer");
  });

  const searchInput = modal.querySelector("#st_chatu8_lm_search_input");
  const clearBtn = modal.querySelector("#st_chatu8_lm_search_clear");
  searchInput.addEventListener("input", () => {
    uiState.search = searchInput.value;
    clearBtn.style.display = uiState.search ? "" : "none";
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      uiState.page = 1;
      uiState.loadedPages = 1;
      saveBrowseState({ scrollTop: 0, loadedPages: 1 });
      reloadModalLoras();
    }, 300);
  });
  clearBtn.addEventListener("click", () => {
    searchInput.value = "";
    uiState.search = "";
    clearBtn.style.display = "none";
    uiState.page = 1;
    uiState.loadedPages = 1;
    saveBrowseState({ scrollTop: 0, loadedPages: 1 });
    reloadModalLoras();
  });

  const favBtn = modal.querySelector("#st_chatu8_lm_fav_btn");
  favBtn.addEventListener("click", () => {
    uiState.favoritesOnly = !uiState.favoritesOnly;
    favBtn.classList.toggle("is-active", uiState.favoritesOnly);
    uiState.page = 1;
    uiState.loadedPages = 1;
    saveBrowseState({ scrollTop: 0, loadedPages: 1 });
    reloadModalLoras();
  });

  const nsfwBtn = modal.querySelector("#st_chatu8_lm_nsfw_btn");
  nsfwBtn.addEventListener("click", () => {
    uiState.blurNsfw = !uiState.blurNsfw;
    nsfwBtn.classList.toggle("is-active", uiState.blurNsfw);
    nsfwBtn.querySelector("i").className = uiState.blurNsfw ? "fa-solid fa-eye-slash" : "fa-solid fa-eye";
    saveBrowseState();
    renderLoraGrid();
  });

  modal.querySelector("#st_chatu8_lm_clear_cache_btn").addEventListener("click", async () => {
    const stats = await getIdbPreviewStats();
    const mb = (stats.totalBytes / (1024 * 1024)).toFixed(1);
    const confirmed = window.confirm(
      `当前设备已缓存 ${stats.count} 个 LoRA 预览（约 ${mb} MB），确认清空本地缓存并重新加载？`
    );
    if (!confirmed) return;
    await clearIdbPreviewCache();
    await refreshCacheButtonTooltip();
    notifyToast("已清空本地 LoRA 预览缓存", "success");
    renderLoraGrid();
  });

  const refreshBtn = modal.querySelector("#st_chatu8_lm_refresh_btn");
  refreshBtn.addEventListener("click", async () => {
    if (uiState.scanningServer) return;
    uiState.scanningServer = true;
    uiState.loading = true;
    uiState.errorText = "";
    uiState.page = 1;
    uiState.loadedPages = 1;
    saveBrowseState({ scrollTop: 0, loadedPages: 1 });

    refreshBtn.disabled = true;
    refreshBtn.classList.add("is-active");
    refreshBtn.querySelector("i")?.classList.add("fa-spin");
    renderModalStatus();

    let scanOk = false;
    let scanWarnMsg = "";
    try {
      const scanRes = await triggerServerLoraScan(false);
      scanOk = scanRes?.status !== "cancelled";
      if (scanRes?.status === "cancelled") {
        scanWarnMsg = "电脑端扫描已取消，已刷新当前列表";
      }
    } catch (err) {
      scanWarnMsg = `电脑端扫描未完成（${err.message}），已尝试重新拉取列表`;
    } finally {
      uiState.scanningServer = false;
    }

    try {
      await reloadModalLoras(true);
      if (!uiState.errorText) {
        if (scanOk) {
          notifyToast(`已同步扫描电脑端 LoRA 文件夹并刷新（当前 ${uiState.total} 个）`, "success");
        } else if (scanWarnMsg) {
          notifyToast(scanWarnMsg, "warning");
        }
      }
    } finally {
      refreshBtn.disabled = false;
      refreshBtn.classList.remove("is-active");
      refreshBtn.querySelector("i")?.classList.remove("fa-spin");
    }
  });

  modal.querySelector("#st_chatu8_lm_folder_select").addEventListener("change", (e) => {
    uiState.folder = normalizeFolderPath(e.target.value);
    uiState.page = 1;
    uiState.loadedPages = 1;
    saveBrowseState({ scrollTop: 0, loadedPages: 1 });
    reloadModalLoras();
  });

  modal.querySelector("#st_chatu8_lm_sort_select").addEventListener("change", (e) => {
    uiState.sortBy = e.target.value;
    uiState.page = 1;
    uiState.loadedPages = 1;
    saveBrowseState({ scrollTop: 0, loadedPages: 1 });
    reloadModalLoras();
  });

  modal.querySelector("#st_chatu8_lm_load_more_btn").addEventListener("click", () => {
    if (uiState.loadingMore || uiState.page >= uiState.totalPages) return;
    uiState.page += 1;
    loadMoreModalLoras();
  });

  const modalBody = modal.querySelector("#st_chatu8_lm_modal_body");
  if (modalBody) {
    modalBody.addEventListener(
      "scroll",
      () => {
        if (!uiState.modalOpen) return;
        uiState.savedScrollTop = Math.max(0, Math.round(modalBody.scrollTop || 0));
        clearTimeout(scrollSaveTimer);
        scrollSaveTimer = setTimeout(() => {
          saveBrowseState({ scrollTop: uiState.savedScrollTop });
        }, 250);
      },
      { passive: true }
    );
  }

  const flushOnLeave = () => {
    if (uiState.modalOpen) {
      saveBrowseState({ persistSettings: false });
    }
  };
  window.addEventListener("pagehide", flushOnLeave);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      flushOnLeave();
    }
  });

  modal.querySelector("#st_chatu8_lm_detail_sheet").addEventListener("click", (e) => {
    if (e.target.id === "st_chatu8_lm_detail_sheet") closeDetailSheet();
  });
  modal.querySelector("#st_chatu8_lm_mounted_sheet").addEventListener("click", (e) => {
    if (e.target.id === "st_chatu8_lm_mounted_sheet") closeMountedDrawer();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !uiState.modalOpen) return;
    if (uiState.activeDetailItem) {
      closeDetailSheet();
    } else if (uiState.drawerOpen) {
      closeMountedDrawer();
    } else {
      closeLoraManagerModal();
    }
  });
}

function applyBrowseStateToControls(modal, browseState) {
  uiState.folder = browseState.folder;
  uiState.baseModel = browseState.baseModel;
  uiState.sortBy = browseState.sortBy;
  uiState.favoritesOnly = browseState.favoritesOnly;
  uiState.blurNsfw = browseState.blurNsfw;
  uiState.search = browseState.search;
  uiState.loadedPages = browseState.loadedPages || 1;
  uiState.savedScrollTop = browseState.scrollTop || 0;

  const searchInput = modal.querySelector("#st_chatu8_lm_search_input");
  const clearBtn = modal.querySelector("#st_chatu8_lm_search_clear");
  if (searchInput) searchInput.value = uiState.search;
  if (clearBtn) clearBtn.style.display = uiState.search ? "" : "none";

  const favBtn = modal.querySelector("#st_chatu8_lm_fav_btn");
  if (favBtn) favBtn.classList.toggle("is-active", uiState.favoritesOnly);

  const nsfwBtn = modal.querySelector("#st_chatu8_lm_nsfw_btn");
  if (nsfwBtn) {
    nsfwBtn.classList.toggle("is-active", uiState.blurNsfw);
    const icon = nsfwBtn.querySelector("i");
    if (icon) icon.className = uiState.blurNsfw ? "fa-solid fa-eye-slash" : "fa-solid fa-eye";
  }

  const sortSel = modal.querySelector("#st_chatu8_lm_sort_select");
  if (sortSel) sortSel.value = uiState.sortBy;
}

export async function openLoraManagerModal(options = null) {
  const modal = ensureLoraManagerModal();
  const saved = loadPersistedBrowseState();
  applyBrowseStateToControls(modal, saved);

  uiState.pickerSession =
    options && options.pickerMode && typeof options.onPick === "function"
      ? {
          title: options.pickerTitle || "点击卡片选择要路由的 LoRA",
          onPick: options.onPick,
        }
      : null;

  uiState.modalOpen = true;
  uiState.page = 1;
  modal.style.display = "flex";
  modal.querySelector("#st_chatu8_lm_endpoint_label").textContent = getNormalizedComfyUrl();
  renderModalTargetBar();
  refreshCacheButtonTooltip().catch(() => {});

  await reloadModalLoras(false, {
    targetPages: saved.loadedPages || 1,
    restoreScrollTop: saved.scrollTop || 0,
  });
}

export function closeLoraManagerModal() {
  if (uiState.modalOpen) {
    saveBrowseState();
  }
  const modal = document.getElementById("st-chatu8-lm-modal");
  if (modal) modal.style.display = "none";
  uiState.modalOpen = false;
  uiState.activeDetailItem = null;
  uiState.drawerOpen = false;
  uiState.pickerSession = null;
  clearPreviewBlobCache();
}

function finishPickerSelection(payload) {
  const session = uiState.pickerSession;
  if (!session || typeof session.onPick !== "function") return;
  const callback = session.onPick;
  closeDetailSheet();
  closeLoraManagerModal();
  try {
    callback(payload);
  } catch (err) {
    console.warn("[LoraManager] picker callback error:", err);
  }
}

function navigateToFolder(nextFolder) {
  uiState.folder = normalizeFolderPath(nextFolder);
  uiState.baseModel = "";
  uiState.page = 1;
  uiState.loadedPages = 1;
  saveBrowseState({ scrollTop: 0, loadedPages: 1 });
  renderFilterChipsAndFolders();
  reloadModalLoras();
}

function getVisibleChildFoldersForCurrentView() {
  const nav = getFolderNavigationParts(uiState.folder);
  if (nav.depth < 2 || uiState.search.trim()) {
    return [];
  }
  return uiState.folderHierarchy.childrenByParent.get(nav.fullPath) || [];
}

function renderBreadcrumbBar() {
  const bar = document.getElementById("st_chatu8_lm_breadcrumb");
  if (!bar) return;
  const nav = getFolderNavigationParts(uiState.folder);
  if (nav.depth < 3) {
    bar.style.display = "none";
    bar.innerHTML = "";
    return;
  }

  bar.style.display = "flex";
  bar.innerHTML = "";

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "st-chatu8-lm-crumb-back";
  const parentName = nav.segments[nav.segments.length - 2] || "上级";
  backBtn.innerHTML = `<i class="fa-solid fa-arrow-left"></i> 返回 ${escapeHtml(parentName)}`;
  backBtn.addEventListener("click", () => navigateToFolder(nav.parentPath));
  bar.appendChild(backBtn);

  const pathWrap = document.createElement("div");
  pathWrap.className = "st-chatu8-lm-crumb-path";
  let acc = "";
  nav.segments.forEach((seg, idx) => {
    acc = idx === 0 ? seg : `${acc}/${seg}`;
    const targetPath = acc;
    if (idx > 0) {
      const sep = document.createElement("span");
      sep.className = "st-chatu8-lm-crumb-sep";
      sep.textContent = "/";
      pathWrap.appendChild(sep);
    }
    if (idx === nav.segments.length - 1) {
      const cur = document.createElement("span");
      cur.className = "st-chatu8-lm-crumb-current";
      cur.textContent = seg;
      pathWrap.appendChild(cur);
    } else {
      const segBtn = document.createElement("button");
      segBtn.type = "button";
      segBtn.className = "st-chatu8-lm-crumb-seg";
      segBtn.textContent = seg;
      segBtn.addEventListener("click", () => navigateToFolder(targetPath));
      pathWrap.appendChild(segBtn);
    }
  });
  bar.appendChild(pathWrap);
}

function renderFilterChipsAndFolders() {
  const chipsContainer = document.getElementById("st_chatu8_lm_basemodel_chips");
  const folderSelect = document.getElementById("st_chatu8_lm_folder_select");
  const nav = getFolderNavigationParts(uiState.folder);

  if (chipsContainer) {
    chipsContainer.innerHTML = "";
    const allChip = document.createElement("button");
    allChip.type = "button";
    allChip.className = `st-chatu8-lm-chip ${nav.rootFolder === "" ? "is-active" : ""}`;
    allChip.textContent = "全部";
    allChip.addEventListener("click", () => navigateToFolder(""));
    chipsContainer.appendChild(allChip);

    let activeChipEl = nav.rootFolder === "" ? allChip : null;
    uiState.folderHierarchy.topFolders.forEach((topName) => {
      const chip = document.createElement("button");
      chip.type = "button";
      const isAct = nav.rootFolder === topName;
      chip.className = `st-chatu8-lm-chip ${isAct ? "is-active" : ""}`;
      chip.textContent = topName;
      chip.addEventListener("click", () => {
        navigateToFolder(nav.rootFolder === topName ? "" : topName);
      });
      chipsContainer.appendChild(chip);
      if (isAct) activeChipEl = chip;
    });

    if (activeChipEl && typeof activeChipEl.scrollIntoView === "function") {
      requestAnimationFrame(() => {
        try {
          activeChipEl.scrollIntoView({ inline: "center", block: "nearest" });
        } catch {
          // ignore
        }
      });
    }
  }

  if (folderSelect) {
    if (!nav.rootFolder) {
      folderSelect.innerHTML = '<option value="">选择上方底模查看子目录</option>';
      folderSelect.value = "";
      folderSelect.disabled = true;
    } else {
      folderSelect.disabled = false;
      folderSelect.innerHTML = "";
      folderSelect.add(new Option(`全部 ${nav.rootFolder}`, nav.rootFolder));
      const level2Children = uiState.folderHierarchy.childrenByParent.get(nav.rootFolder) || [];
      level2Children.forEach((child) => {
        const label = child.hasChildren ? `${child.name} ▸` : child.name;
        folderSelect.add(new Option(label, child.path));
      });
      folderSelect.value = nav.level2Folder || nav.rootFolder;
    }
  }
}

function renderModalTargetBar() {
  const bar = document.getElementById("st_chatu8_lm_target_bar");
  if (!bar) return;

  if (uiState.pickerSession) {
    bar.innerHTML = `
      <div class="st-chatu8-lm-target-info is-picker">
        <i class="fa-solid fa-crosshairs"></i>
        <span>${escapeHtml(uiState.pickerSession.title)}</span>
      </div>
      <button type="button" class="st-chatu8-lm-mounted-btn" id="st_chatu8_lm_cancel_picker_btn">
        <i class="fa-solid fa-xmark"></i> 取消选择
      </button>
    `;
    bar.querySelector("#st_chatu8_lm_cancel_picker_btn")?.addEventListener("click", closeLoraManagerModal);
    return;
  }

  const { workflowObj, error } = readCurrentWorkflowFromEditor();
  const nodes = workflowObj ? findLoraManagerNodes(workflowObj) : [];
  const autoTrigger = getAutoAppendTriggersSetting();

  if (error || nodes.length === 0) {
    bar.innerHTML = `
      <div class="st-chatu8-lm-target-info is-warn">
        <i class="fa-solid fa-circle-info"></i>
        <span>${error ? "工作流 JSON 无效" : "当前工作流无 LoraManager 节点（可复制语法或生成触发规则）"}</span>
      </div>
      <label class="st-chatu8-lm-target-auto-trig">
        <input type="checkbox" id="st_chatu8_lm_modal_auto_trigger" ${autoTrigger ? "checked" : ""}>
        <span>自动写触发词</span>
      </label>
    `;
    bar.querySelector("#st_chatu8_lm_modal_auto_trigger").addEventListener("change", (e) => {
      setAutoAppendTriggersSetting(e.target.checked);
      syncAutoTriggerCheckboxes();
    });
    return;
  }

  const targetId = getPreferredTargetNodeId(nodes);
  const target = nodes.find((n) => n.id === targetId) || nodes[0];
  uiState.selectedNodeId = target.id;
  const activeCount = target.loras.filter((l) => l.active !== false).length;

  bar.innerHTML = `
    <div class="st-chatu8-lm-target-left">
      <span class="st-chatu8-lm-target-tag">投送至</span>
      <select id="st_chatu8_lm_modal_node_select" class="st-chatu8-lm-compact-select"></select>
    </div>
    <div class="st-chatu8-lm-target-right">
      <label class="st-chatu8-lm-target-auto-trig" title="投送时自动把触发词追加到固定正面提示词">
        <input type="checkbox" id="st_chatu8_lm_modal_auto_trigger" ${autoTrigger ? "checked" : ""}>
        <span>写触发词</span>
      </label>
      <button type="button" class="st-chatu8-lm-mounted-btn" id="st_chatu8_lm_open_mounted_btn">
        <i class="fa-solid fa-sliders"></i> 已挂载 (${activeCount}/${target.loras.length})
      </button>
    </div>
  `;

  const sel = bar.querySelector("#st_chatu8_lm_modal_node_select");
  nodes.forEach((n) => {
    sel.add(new Option(`#${n.id} ${n.title}`, n.id));
  });
  sel.value = target.id;
  sel.addEventListener("change", () => {
    setPreferredTargetNodeId(sel.value);
    refreshLoraManagerPanel();
    renderModalTargetBar();
    updateGridMountedBadges();
  });

  bar.querySelector("#st_chatu8_lm_modal_auto_trigger").addEventListener("change", (e) => {
    setAutoAppendTriggersSetting(e.target.checked);
    syncAutoTriggerCheckboxes();
  });

  bar.querySelector("#st_chatu8_lm_open_mounted_btn").addEventListener("click", openMountedDrawer);
}

async function reloadModalLoras(forceMeta = false, options = {}) {
  const targetPages = Math.min(10, Math.max(1, Number(options.targetPages) || 1));
  const restoreScrollTop = Math.max(0, Number(options.restoreScrollTop) || 0);

  uiState.loading = true;
  uiState.errorText = "";
  uiState.page = 1;
  renderModalStatus();
  const grid = document.getElementById("st_chatu8_lm_grid");
  if (grid) grid.innerHTML = "";
  const loadMoreWrap = document.getElementById("st_chatu8_lm_load_more_wrap");
  if (loadMoreWrap) loadMoreWrap.style.display = "none";

  try {
    await fetchLorasMetadataIfNeeded(forceMeta);
    let corrected = false;
    const allValid = uiState.folderHierarchy.allValidFolders;
    if (uiState.folder && (isExcludedVideoFolder(uiState.folder) || (allValid.size > 0 && !allValid.has(uiState.folder)))) {
      uiState.folder = "";
      corrected = true;
    }
    if (!uiState.folder && uiState.baseModel) {
      // 兼容旧版持久化中的 baseModel 字段，映射到同名或前缀匹配的底模目录
      const bmLower = uiState.baseModel.trim().toLowerCase();
      if (!VIDEO_BASE_MODEL_EXCLUDE_RE.test(bmLower)) {
        const matched = uiState.folderHierarchy.topFolders.find((tf) => {
          const tl = tf.toLowerCase();
          return tl === bmLower || bmLower.startsWith(tl);
        });
        if (matched) uiState.folder = matched;
      }
      uiState.baseModel = "";
      corrected = true;
    }
    if (corrected) {
      saveBrowseState({ scrollTop: 0, loadedPages: 1 });
    }
    renderFilterChipsAndFolders();
    await fetchLorasPage(false);
    uiState.loadedPages = 1;
    if (!corrected && targetPages > 1 && uiState.totalPages > 1) {
      const limit = Math.min(targetPages, uiState.totalPages);
      for (let p = 2; p <= limit; p++) {
        uiState.page = p;
        await fetchLorasPage(true);
        uiState.loadedPages = p;
      }
    }
    renderLoraGrid();
    if (!corrected && restoreScrollTop > 0) {
      const modalBody = document.getElementById("st_chatu8_lm_modal_body");
      if (modalBody) {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            modalBody.scrollTop = restoreScrollTop;
          });
        });
      }
    }
  } catch (err) {
    uiState.errorText = err.message;
  } finally {
    uiState.loading = false;
    renderModalStatus();
  }
}

async function loadMoreModalLoras() {
  uiState.loadingMore = true;
  const prevCount = uiState.items.length;
  const btn = document.getElementById("st_chatu8_lm_load_more_btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "加载中...";
  }
  try {
    await fetchLorasPage(true);
    uiState.loadedPages = Math.min(10, uiState.page);
    saveBrowseState({ loadedPages: uiState.loadedPages });
    renderLoraGrid(prevCount);
  } catch (err) {
    notifyToast(`加载更多失败: ${err.message}`, "error");
  } finally {
    uiState.loadingMore = false;
    renderModalStatus();
  }
}

function renderModalStatus() {
  const statusArea = document.getElementById("st_chatu8_lm_status_area");
  const totalLabel = document.getElementById("st_chatu8_lm_total_label");
  const loadMoreWrap = document.getElementById("st_chatu8_lm_load_more_wrap");
  const loadMoreBtn = document.getElementById("st_chatu8_lm_load_more_btn");
  const childFolders = getVisibleChildFoldersForCurrentView();

  if (totalLabel) {
    if (childFolders.length > 0 && uiState.total === 0) {
      totalLabel.textContent = `${childFolders.length} 个子目录`;
    } else if (childFolders.length > 0) {
      totalLabel.textContent = `${childFolders.length} 目录 · ${uiState.total} 个`;
    } else {
      totalLabel.textContent = `${uiState.total} 个`;
    }
  }

  if (statusArea) {
    if (uiState.scanningServer) {
      statusArea.innerHTML = `<div class="st-chatu8-lm-status-msg"><i class="fa-solid fa-spinner fa-spin"></i> 正在通知电脑端 ComfyUI 扫描新 LoRA 文件夹...</div>`;
    } else if (uiState.loading) {
      statusArea.innerHTML = `<div class="st-chatu8-lm-status-msg"><i class="fa-solid fa-spinner fa-spin"></i> 正在读取 ComfyUI LoRA 库...</div>`;
    } else if (uiState.errorText) {
      statusArea.innerHTML = `
        <div class="st-chatu8-lm-status-msg is-error">
          <i class="fa-solid fa-triangle-exclamation"></i>
          <div>
            <div>${escapeHtml(uiState.errorText)}</div>
            <div class="st-chatu8-lm-status-sub">请确认 ComfyUI 已安装 <code>ComfyUI-Lora-Manager</code> 且当前地址 <code>${escapeHtml(getNormalizedComfyUrl())}</code> 可访问。</div>
          </div>
        </div>
      `;
    } else if (uiState.items.length === 0 && childFolders.length === 0) {
      statusArea.innerHTML = `<div class="st-chatu8-lm-status-msg">没有匹配的 LoRA，试试调整搜索词或筛选条件。</div>`;
    } else {
      statusArea.innerHTML = "";
    }
  }

  if (loadMoreWrap && loadMoreBtn) {
    if (!uiState.loading && !uiState.errorText && uiState.page < uiState.totalPages) {
      loadMoreWrap.style.display = "flex";
      loadMoreBtn.disabled = false;
      loadMoreBtn.textContent = `加载更多 (${uiState.items.length} / ${uiState.total})`;
    } else {
      loadMoreWrap.style.display = "none";
    }
  }
}

function getCurrentTargetMountedSet() {
  const { workflowObj } = readCurrentWorkflowFromEditor();
  if (!workflowObj) return new Set();
  const nodes = findLoraManagerNodes(workflowObj);
  if (nodes.length === 0) return new Set();
  const targetId = getPreferredTargetNodeId(nodes);
  const target = nodes.find((n) => n.id === targetId) || nodes[0];
  return new Set(
    target.loras
      .filter((l) => l.active !== false)
      .map((l) => normalizeLoraNameForManager(l.name).toLowerCase())
  );
}

function isItemMounted(item, mountedSet) {
  if (!mountedSet || mountedSet.size === 0) return false;
  const full = buildLoraItemTargetName(item).toLowerCase();
  if (mountedSet.has(full)) return true;
  const base = getLoraBasenameLower(full);
  for (const key of mountedSet) {
    if (getLoraBasenameLower(key) === base) return true;
  }
  return false;
}

function updateGridMountedBadges() {
  const grid = document.getElementById("st_chatu8_lm_grid");
  if (!grid) return;
  const mountedSet = getCurrentTargetMountedSet();
  grid.querySelectorAll(".st-chatu8-lm-card").forEach((card) => {
    const full = (card.dataset.loraFullName || "").toLowerCase();
    const base = getLoraBasenameLower(full);
    let mounted = mountedSet.has(full);
    if (!mounted) {
      for (const k of mountedSet) {
        if (getLoraBasenameLower(k) === base) {
          mounted = true;
          break;
        }
      }
    }
    card.classList.toggle("is-mounted", mounted);
    const badge = card.querySelector(".st-chatu8-lm-mounted-flag");
    if (badge) badge.style.display = mounted ? "inline-flex" : "none";
  });
}

function createFolderPreviewCard(folderInfo) {
  const card = document.createElement("div");
  card.className = "st-chatu8-lm-card st-chatu8-lm-folder-card";
  card.innerHTML = `
    <div class="st-chatu8-lm-card-media st-chatu8-lm-folder-media">
      <div class="st-chatu8-lm-card-placeholder st-chatu8-lm-folder-placeholder">
        <i class="fa-solid fa-folder-open"></i>
      </div>
      <div class="st-chatu8-lm-folder-cover-overlay"></div>
      <span class="st-chatu8-lm-base-badge st-chatu8-lm-folder-badge">
        <i class="fa-solid fa-folder"></i> 文件夹
      </span>
    </div>
    <div class="st-chatu8-lm-card-body">
      <div class="st-chatu8-lm-card-title" title="${escapeHtml(folderInfo.name)}">${escapeHtml(folderInfo.name)}</div>
      <div class="st-chatu8-lm-card-sub" title="${escapeHtml(folderInfo.path)}">${escapeHtml(folderInfo.path)}</div>
      <div class="st-chatu8-lm-card-footer">
        <span class="st-chatu8-lm-card-meta st-chatu8-lm-folder-count">...</span>
        <button type="button" class="st-chatu8-lm-send-btn st-chatu8-lm-enter-btn">
          <i class="fa-solid fa-folder-open"></i> 进入
        </button>
      </div>
    </div>
  `;

  const openFolder = (e) => {
    if (e) e.stopPropagation();
    navigateToFolder(folderInfo.path);
  };
  card.addEventListener("click", openFolder);

  // 异步拉取子目录首条封面与数量
  fetchFolderPreviewMeta(folderInfo.path).then((meta) => {
    if (!card.isConnected) return;
    const countEl = card.querySelector(".st-chatu8-lm-folder-count");
    if (countEl) {
      countEl.textContent = meta.total > 0 ? `${meta.total} 个` : "目录";
    }
    const coverItem = meta.coverItem;
    if (coverItem && coverItem.preview_url) {
      const mediaBox = card.querySelector(".st-chatu8-lm-folder-media");
      const placeholderEl = card.querySelector(".st-chatu8-lm-folder-placeholder");
      if (mediaBox && placeholderEl) {
        const isNsfw = Number(coverItem.preview_nsfw_level || 0) > 2;
        if (uiState.blurNsfw && isNsfw) {
          mediaBox.classList.add("is-nsfw-blur");
        }
        const isVid = isVideoPreviewUrl(coverItem.preview_url);
        const mediaEl = isVid
          ? createVideoPreviewElement("st-chatu8-lm-card-video", folderInfo.name, false)
          : document.createElement("img");
        if (!isVid) {
          mediaEl.className = "st-chatu8-lm-card-img";
          mediaEl.loading = "lazy";
          mediaEl.alt = folderInfo.name;
        }
        placeholderEl.replaceWith(mediaEl);
        hydratePreviewMedia(mediaEl, coverItem, {
          className: "st-chatu8-lm-card-video",
          isDetail: false,
        });
      }
    }
  });

  return card;
}

function renderLoraGrid(startIndex = 0) {
  const grid = document.getElementById("st_chatu8_lm_grid");
  if (!grid) return;
  const fromIdx = Math.max(0, Number(startIndex) || 0);
  if (fromIdx === 0) {
    grid.innerHTML = "";
    renderBreadcrumbBar();
    const childFolders = getVisibleChildFoldersForCurrentView();
    childFolders.forEach((folderInfo) => {
      grid.appendChild(createFolderPreviewCard(folderInfo));
    });
  }

  const mountedSet = getCurrentTargetMountedSet();
  const hasWorkflowNodes = Boolean(uiState.parsedWorkflowCache && findLoraManagerNodes(uiState.parsedWorkflowCache).length > 0);

  uiState.items.slice(fromIdx).forEach((item) => {
    const fullName = buildLoraItemTargetName(item);
    const displayTitle = item.model_name || item.file_name || fullName;
    const tips = parseUsageTips(item.usage_tips);
    const defaultStrength = tips.strength ?? 1;
    const defaultClip = tips.clipStrength ?? defaultStrength;
    const trainedWords = extractTrainedWords(item);
    const mounted = isItemMounted(item, mountedSet);
    const isNsfw = Number(item.preview_nsfw_level || 0) > 2;

    const card = document.createElement("div");
    card.className = `st-chatu8-lm-card ${mounted ? "is-mounted" : ""}`;
    card.dataset.loraFullName = fullName;
    const isVideo = Boolean(item.preview_url && isVideoPreviewUrl(item.preview_url));

    let mediaHtml = `<div class="st-chatu8-lm-card-placeholder"><i class="fa-solid fa-image"></i></div>`;
    if (item.preview_url) {
      mediaHtml = isVideo
        ? `<video class="st-chatu8-lm-card-video" muted loop autoplay playsinline webkit-playsinline preload="metadata" aria-label="${escapeHtml(displayTitle)}"></video>`
        : `<img class="st-chatu8-lm-card-img" loading="lazy" alt="${escapeHtml(displayTitle)}">`;
    }

    card.innerHTML = `
      <div class="st-chatu8-lm-card-media ${uiState.blurNsfw && isNsfw ? "is-nsfw-blur" : ""}">
        ${mediaHtml}
        <span class="st-chatu8-lm-base-badge">${escapeHtml(item.base_model || "Unknown")}</span>
        ${isVideo ? '<span class="st-chatu8-lm-video-flag" title="视频预览"><i class="fa-solid fa-film"></i></span>' : ""}
        <span class="st-chatu8-lm-mounted-flag" style="${mounted ? "display:inline-flex" : "display:none"}">
          <i class="fa-solid fa-check"></i> 已挂载
        </span>
        ${item.favorite ? '<span class="st-chatu8-lm-fav-flag"><i class="fa-solid fa-star"></i></span>' : ""}
      </div>
      <div class="st-chatu8-lm-card-body">
        <div class="st-chatu8-lm-card-title" title="${escapeHtml(displayTitle)}">${escapeHtml(displayTitle)}</div>
        <div class="st-chatu8-lm-card-sub" title="${escapeHtml(fullName)}">${escapeHtml(item.file_name || fullName)}</div>
        <div class="st-chatu8-lm-card-footer">
          <span class="st-chatu8-lm-card-meta">
            ${trainedWords.length > 0 ? `<i class="fa-solid fa-key"></i> ${trainedWords.length}` : ""}
            ${tips.strength != null ? `<span>w:${defaultStrength}</span>` : ""}
          </span>
          <button type="button" class="st-chatu8-lm-send-btn">
            <i class="fa-solid ${uiState.pickerSession ? "fa-check" : hasWorkflowNodes ? "fa-paper-plane" : "fa-copy"}"></i>
            ${uiState.pickerSession ? "选用" : hasWorkflowNodes ? "投送" : "复制"}
          </button>
        </div>
      </div>
    `;

    grid.appendChild(card);

    const mediaEl = card.querySelector(".st-chatu8-lm-card-img, .st-chatu8-lm-card-video");
    if (mediaEl && item.preview_url) {
      hydratePreviewMedia(mediaEl, item, {
        className: "st-chatu8-lm-card-video",
        isDetail: false,
      });
    }

    card.querySelector(".st-chatu8-lm-card-media").addEventListener("click", () => openDetailSheet(item));
    card.querySelector(".st-chatu8-lm-card-title").addEventListener("click", () => openDetailSheet(item));

    card.querySelector(".st-chatu8-lm-send-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      if (uiState.pickerSession) {
        finishPickerSelection({
          name: fullName,
          targetName: fullName,
          displayName: getLoraDisplayName(fullName),
          strength: defaultStrength,
          clipStrength: defaultClip,
          trainedWords,
          item,
        });
        return;
      }
      if (hasWorkflowNodes) {
        injectLoraIntoSelectedNode({
          name: fullName,
          strength: defaultStrength,
          clipStrength: defaultClip,
          trainedWords,
          mode: "append",
        });
      } else {
        copyTextToClipboard(`<lora:${fullName}:${defaultStrength}>`);
      }
    });
  });
}

// -------------------- 详情与高级投送 Bottom Sheet --------------------

function openDetailSheet(item) {
  uiState.activeDetailItem = item;
  const backdrop = document.getElementById("st_chatu8_lm_detail_sheet");
  const box = document.getElementById("st_chatu8_lm_detail_sheet_box");
  if (!backdrop || !box) return;

  const fullName = buildLoraItemTargetName(item);
  const displayTitle = item.model_name || item.file_name || fullName;
  const tips = parseUsageTips(item.usage_tips);
  let strength = tips.strength ?? 1;
  let clipStrength = tips.clipStrength ?? strength;
  let separateClip = Math.abs(strength - clipStrength) > 0.001;
  const trainedWords = extractTrainedWords(item);
  const tags = Array.isArray(item.tags) ? item.tags : [];
  const { workflowObj } = readCurrentWorkflowFromEditor();
  const hasWorkflowNodes = Boolean(workflowObj && findLoraManagerNodes(workflowObj).length > 0);
  const autoTrigger = getAutoAppendTriggersSetting();

  const isDetailVideo = Boolean(item.preview_url && isVideoPreviewUrl(item.preview_url));
  let detailMediaHtml = `<div class="st-chatu8-lm-card-placeholder"><i class="fa-solid fa-image"></i></div>`;
  if (item.preview_url) {
    detailMediaHtml = isDetailVideo
      ? `<video class="st-chatu8-lm-detail-video" muted loop autoplay controls playsinline webkit-playsinline preload="metadata" aria-label="${escapeHtml(displayTitle)}"></video>`
      : `<img class="st-chatu8-lm-detail-img" alt="${escapeHtml(displayTitle)}">`;
  }

  box.innerHTML = `
    <div class="st-chatu8-lm-sheet-handle"></div>
    <div class="st-chatu8-lm-sheet-header">
      <div class="st-chatu8-lm-sheet-title">${escapeHtml(displayTitle)}</div>
      <button type="button" class="st-chatu8-lm-close-btn" id="st_chatu8_lm_sheet_close">&times;</button>
    </div>
    <div class="st-chatu8-lm-sheet-scroll">
      <div class="st-chatu8-lm-detail-top">
        <div class="st-chatu8-lm-detail-media">
          ${detailMediaHtml}
        </div>
        <div class="st-chatu8-lm-detail-info">
          <div><strong>文件名：</strong><code>${escapeHtml(fullName)}</code></div>
          <div><strong>底模：</strong>${escapeHtml(item.base_model || "Unknown")}</div>
          <div><strong>目录：</strong>${escapeHtml(item.folder || "/")}</div>
          ${tips.strength != null ? `<div><strong>推荐权重：</strong>${tips.strength}</div>` : ""}
          ${tags.length > 0 ? `<div class="st-chatu8-lm-tags-wrap">${tags.slice(0, 12).map((t) => `<span class="st-chatu8-lm-tag">${escapeHtml(t)}</span>`).join("")}</div>` : ""}
        </div>
      </div>

      ${
        trainedWords.length > 0
          ? `
        <div class="st-chatu8-lm-detail-block">
          <div class="st-chatu8-lm-detail-block-head">
            <span>触发词 (${trainedWords.length}) - 点击可复制</span>
            <button type="button" class="st-chatu8-lm-mini-btn" id="st_chatu8_lm_copy_all_triggers">复制全部</button>
          </div>
          <div class="st-chatu8-lm-trigger-chips" id="st_chatu8_lm_trigger_chips"></div>
        </div>
      `
          : ""
      }

      ${
        item.notes
          ? `<div class="st-chatu8-lm-detail-block"><strong>备注：</strong><div class="st-chatu8-lm-notes">${escapeHtml(item.notes)}</div></div>`
          : ""
      }

      <div class="st-chatu8-lm-detail-block">
        <div class="st-chatu8-lm-weight-row">
          <span class="st-chatu8-lm-weight-label">Model</span>
          <button type="button" class="st-chatu8-lm-step-btn" id="lm_sheet_m_dec">-</button>
          <input type="range" class="st-chatu8-lm-slider" id="lm_sheet_m_range" min="${LORA_SLIDER_MIN}" max="${LORA_SLIDER_MAX}" step="0.05" value="${clampLoraSliderValue(strength)}">
          <button type="button" class="st-chatu8-lm-step-btn" id="lm_sheet_m_inc">+</button>
          <input type="number" class="st-chatu8-lm-weight-input" id="lm_sheet_m_val" step="0.05" value="${strength.toFixed(2)}" title="点击手动输入权重（支持超出 -0.5 ~ 1.5 范围）">
        </div>

        <label class="st-chatu8-lm-checkbox-label" style="margin-top:8px;">
          <input type="checkbox" id="lm_sheet_sep_clip" ${separateClip ? "checked" : ""}>
          <span>单独设置 CLIP 权重</span>
        </label>

        <div class="st-chatu8-lm-weight-row" id="lm_sheet_clip_row" style="margin-top:6px; ${separateClip ? "" : "display:none;"}">
          <span class="st-chatu8-lm-weight-label">CLIP</span>
          <button type="button" class="st-chatu8-lm-step-btn" id="lm_sheet_c_dec">-</button>
          <input type="range" class="st-chatu8-lm-slider" id="lm_sheet_c_range" min="${LORA_SLIDER_MIN}" max="${LORA_SLIDER_MAX}" step="0.05" value="${clampLoraSliderValue(clipStrength)}">
          <button type="button" class="st-chatu8-lm-step-btn" id="lm_sheet_c_inc">+</button>
          <input type="number" class="st-chatu8-lm-weight-input" id="lm_sheet_c_val" step="0.05" value="${clipStrength.toFixed(2)}" title="点击手动输入 CLIP 权重（支持超出 -0.5 ~ 1.5 范围）">
        </div>

        <label class="st-chatu8-lm-checkbox-label" style="margin-top:10px;">
          <input type="checkbox" id="st_chatu8_lm_sheet_auto_trigger" ${autoTrigger ? "checked" : ""}>
          <span>投送时自动将触发词写入「固定正面提示词」</span>
        </label>
      </div>
    </div>

    <div class="st-chatu8-lm-sheet-actions">
      ${
        uiState.pickerSession
          ? `
        <button type="button" class="st-chatu8-lm-sheet-btn primary" id="lm_sheet_pick_btn">
          <i class="fa-solid fa-check"></i> 选用此 LoRA 填入路由规则
        </button>
      `
          : `
        ${
          hasWorkflowNodes
            ? `
          <button type="button" class="st-chatu8-lm-sheet-btn primary" id="lm_sheet_append_btn">
            <i class="fa-solid fa-plus"></i> 追加到工作流
          </button>
          <button type="button" class="st-chatu8-lm-sheet-btn" id="lm_sheet_replace_btn">
            <i class="fa-solid fa-repeat"></i> 替换节点 LoRA
          </button>
        `
            : ""
        }
        <button type="button" class="st-chatu8-lm-sheet-btn" id="lm_sheet_rule_btn">
          <i class="fa-solid fa-bolt"></i> 写入自动触发规则
        </button>
      `
      }
      <button type="button" class="st-chatu8-lm-sheet-btn" id="lm_sheet_copy_btn">
        <i class="fa-solid fa-copy"></i> 复制语法
      </button>
    </div>
  `;

  const detailMediaEl = box.querySelector(".st-chatu8-lm-detail-img, .st-chatu8-lm-detail-video");
  if (detailMediaEl && item.preview_url) {
    hydratePreviewMedia(detailMediaEl, item, {
      className: "st-chatu8-lm-detail-video",
      isDetail: true,
    });
  }

  box.querySelector("#st_chatu8_lm_sheet_close").addEventListener("click", closeDetailSheet);

  if (trainedWords.length > 0) {
    const chipsWrap = box.querySelector("#st_chatu8_lm_trigger_chips");
    trainedWords.forEach((word) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "st-chatu8-lm-trigger-chip";
      chip.textContent = word;
      chip.addEventListener("click", () => copyTextToClipboard(word));
      chipsWrap.appendChild(chip);
    });
    box.querySelector("#st_chatu8_lm_copy_all_triggers").addEventListener("click", () => {
      copyTextToClipboard(trainedWords.join(", "));
    });
  }

  const mRange = box.querySelector("#lm_sheet_m_range");
  const mVal = box.querySelector("#lm_sheet_m_val");
  const cRange = box.querySelector("#lm_sheet_c_range");
  const cVal = box.querySelector("#lm_sheet_c_val");
  const sepClipChk = box.querySelector("#lm_sheet_sep_clip");
  const clipRow = box.querySelector("#lm_sheet_clip_row");

  const syncWeights = (opts = {}) => {
    mRange.value = String(clampLoraSliderValue(strength));
    if (opts.syncModelInput !== false) mVal.value = strength.toFixed(2);
    cRange.value = String(clampLoraSliderValue(clipStrength));
    if (opts.syncClipInput !== false) cVal.value = clipStrength.toFixed(2);
  };

  mRange.addEventListener("input", (e) => {
    strength = roundWeight(e.target.value, 1);
    if (!separateClip) clipStrength = strength;
    syncWeights();
  });
  mVal.addEventListener("focus", () => mVal.select());
  mVal.addEventListener("input", () => {
    const raw = mVal.value.trim();
    if (raw === "" || raw === "-" || raw === "." || raw === "-.") return;
    const num = Number(raw);
    if (!Number.isFinite(num)) return;
    strength = roundWeight(num, 1);
    if (!separateClip) clipStrength = strength;
    syncWeights({ syncModelInput: false });
  });
  mVal.addEventListener("change", () => {
    const num = Number(mVal.value);
    if (Number.isFinite(num)) {
      strength = roundWeight(num, 1);
      if (!separateClip) clipStrength = strength;
    }
    syncWeights();
  });
  mVal.addEventListener("keydown", (e) => {
    if (e.key === "Enter") mVal.blur();
  });
  box.querySelector("#lm_sheet_m_dec").addEventListener("click", () => {
    strength = roundWeight(strength - 0.05, 1);
    if (!separateClip) clipStrength = strength;
    syncWeights();
  });
  box.querySelector("#lm_sheet_m_inc").addEventListener("click", () => {
    strength = roundWeight(strength + 0.05, 1);
    if (!separateClip) clipStrength = strength;
    syncWeights();
  });

  sepClipChk.addEventListener("change", () => {
    separateClip = sepClipChk.checked;
    clipRow.style.display = separateClip ? "" : "none";
    if (!separateClip) {
      clipStrength = strength;
      syncWeights();
    }
  });
  cRange.addEventListener("input", (e) => {
    clipStrength = roundWeight(e.target.value, 1);
    syncWeights();
  });
  cVal.addEventListener("focus", () => cVal.select());
  cVal.addEventListener("input", () => {
    const raw = cVal.value.trim();
    if (raw === "" || raw === "-" || raw === "." || raw === "-.") return;
    const num = Number(raw);
    if (!Number.isFinite(num)) return;
    clipStrength = roundWeight(num, 1);
    syncWeights({ syncClipInput: false });
  });
  cVal.addEventListener("change", () => {
    const num = Number(cVal.value);
    if (Number.isFinite(num)) {
      clipStrength = roundWeight(num, 1);
    }
    syncWeights();
  });
  cVal.addEventListener("keydown", (e) => {
    if (e.key === "Enter") cVal.blur();
  });
  box.querySelector("#lm_sheet_c_dec").addEventListener("click", () => {
    clipStrength = roundWeight(clipStrength - 0.05, 1);
    syncWeights();
  });
  box.querySelector("#lm_sheet_c_inc").addEventListener("click", () => {
    clipStrength = roundWeight(clipStrength + 0.05, 1);
    syncWeights();
  });

  const sheetAutoTrigChk = box.querySelector("#st_chatu8_lm_sheet_auto_trigger");
  sheetAutoTrigChk.addEventListener("change", () => {
    setAutoAppendTriggersSetting(sheetAutoTrigChk.checked);
    syncAutoTriggerCheckboxes();
  });

  if (uiState.pickerSession) {
    box.querySelector("#lm_sheet_pick_btn")?.addEventListener("click", () => {
      finishPickerSelection({
        name: fullName,
        targetName: fullName,
        displayName: getLoraDisplayName(fullName),
        strength,
        clipStrength: separateClip ? clipStrength : strength,
        trainedWords,
        item,
      });
    });
  } else {
    if (hasWorkflowNodes) {
      box.querySelector("#lm_sheet_append_btn")?.addEventListener("click", () => {
        const ok = injectLoraIntoSelectedNode({
          name: fullName,
          strength,
          clipStrength,
          trainedWords,
          mode: "append",
          appendTriggerWords: sheetAutoTrigChk.checked,
        });
        if (ok) closeDetailSheet();
      });

      box.querySelector("#lm_sheet_replace_btn")?.addEventListener("click", () => {
        const ok = injectLoraIntoSelectedNode({
          name: fullName,
          strength,
          clipStrength,
          trainedWords,
          mode: "replace",
          appendTriggerWords: sheetAutoTrigChk.checked,
        });
        if (ok) closeDetailSheet();
      });
    }

    box.querySelector("#lm_sheet_rule_btn")?.addEventListener("click", () => {
      const defaultKeyword = trainedWords[0] || item.file_name || fullName;
      const kw = window.prompt("输入用于自动触发此 LoRA 的关键词（将写入 ComfyUI 提示词替换规则）：", defaultKeyword);
      if (!kw || !kw.trim()) return;
      const added = appendRuleToPromptReplace(kw.trim(), fullName, strength);
      notifyToast(added ? `已写入触发规则: ${kw.trim()} → <lora:${fullName}:${strength}>` : "该触发规则已存在", added ? "success" : "info");
    });
  }

  box.querySelector("#lm_sheet_copy_btn").addEventListener("click", () => {
    const tag = separateClip && Math.abs(strength - clipStrength) > 0.001
      ? `<lora:${fullName}:${strength}:${clipStrength}>`
      : `<lora:${fullName}:${strength}>`;
    copyTextToClipboard(tag);
  });

  backdrop.style.display = "flex";
}

function closeDetailSheet() {
  uiState.activeDetailItem = null;
  const backdrop = document.getElementById("st_chatu8_lm_detail_sheet");
  if (backdrop) backdrop.style.display = "none";
}

// -------------------- 已挂载节点管理 Bottom Sheet --------------------

function openMountedDrawer() {
  uiState.drawerOpen = true;
  renderMountedDrawerBody();
  const backdrop = document.getElementById("st_chatu8_lm_mounted_sheet");
  if (backdrop) backdrop.style.display = "flex";
}

function closeMountedDrawer() {
  uiState.drawerOpen = false;
  const backdrop = document.getElementById("st_chatu8_lm_mounted_sheet");
  if (backdrop) backdrop.style.display = "none";
}

function renderMountedDrawerBody() {
  const box = document.getElementById("st_chatu8_lm_mounted_sheet_box");
  if (!box) return;

  const { workflowObj } = readCurrentWorkflowFromEditor();
  const nodes = workflowObj ? findLoraManagerNodes(workflowObj) : [];
  if (nodes.length === 0) {
    closeMountedDrawer();
    return;
  }
  const targetId = getPreferredTargetNodeId(nodes);
  const target = nodes.find((n) => n.id === targetId) || nodes[0];

  box.innerHTML = `
    <div class="st-chatu8-lm-sheet-handle"></div>
    <div class="st-chatu8-lm-sheet-header">
      <div class="st-chatu8-lm-sheet-title">已挂载 LoRA · #${escapeHtml(target.id)} ${escapeHtml(target.title)}</div>
      <div style="display:flex;gap:8px;align-items:center;">
        <button type="button" class="st-chatu8-lm-mini-btn danger" id="st_chatu8_lm_clear_node_btn">清空</button>
        <button type="button" class="st-chatu8-lm-close-btn" id="st_chatu8_lm_mounted_close">&times;</button>
      </div>
    </div>
    <div class="st-chatu8-lm-sheet-scroll" id="st_chatu8_lm_mounted_list"></div>
  `;

  box.querySelector("#st_chatu8_lm_mounted_close").addEventListener("click", closeMountedDrawer);
  box.querySelector("#st_chatu8_lm_clear_node_btn").addEventListener("click", () => {
    writeNodeLoras(target.rawNode, []);
    writeWorkflowBackToEditor(workflowObj);
    refreshLoraManagerPanel();
    renderMountedDrawerBody();
  });

  const listWrap = box.querySelector("#st_chatu8_lm_mounted_list");
  renderNodeLorasList(listWrap, workflowObj, target, () => renderMountedDrawerBody());
}

// -------------------- 入口初始化 --------------------

export function initLoraManagerUI(settingsModal, ctx) {
  if (ctx && typeof ctx === "object") {
    moduleCtx = { ...moduleCtx, ...ctx };
  }
  uiState.settingsModal = settingsModal;

  const workerEl = typeof document !== "undefined" ? document.getElementById("worker") : null;
  if (workerEl && !workerEl.dataset.lmWatched) {
    workerEl.dataset.lmWatched = "1";
    const scheduleRefresh = () => {
      if (workerEl.dataset.lmInternalUpdate === "1") return;
      clearTimeout(workerWatchTimer);
      workerWatchTimer = setTimeout(() => {
        refreshLoraManagerPanel();
      }, 180);
    };
    workerEl.addEventListener("input", scheduleRefresh);
    workerEl.addEventListener("change", scheduleRefresh);
    if (typeof window !== "undefined" && window.jQuery) {
      window.jQuery(workerEl).on("input.stChatu8Lm change.stChatu8Lm", scheduleRefresh);
    }
  }

  uiState.initialized = true;
  refreshLoraManagerPanel();
}
