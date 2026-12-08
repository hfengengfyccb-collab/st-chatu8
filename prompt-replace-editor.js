import {
  normalizeLoraNameForManager,
  getLoraDisplayName,
  extractLoraTagsFromPrompt,
  hydrateMountedRowThumb,
  openLoraManagerModal,
  searchLorasForPicker,
  lookupLoraDetailsByName,
  getActiveLoraManagerTargetSummary,
} from "./lora-manager.js";

// ============================================================================
// 可视化提示词替换 & LoRA 动态路由规则编辑器
// 100% 兼容原项目 `触发词=操作类型|内容 [@if(...)]` 底层存储与导入导出格式
// ============================================================================

export const LORA_ROUTE_SLIDER_MIN = -0.5;
export const LORA_ROUTE_SLIDER_MAX = 1.5;

export const PROMPT_REPLACE_TYPES = Object.freeze([
  {
    id: "lora_route",
    label: "路由 LoRA",
    shortLabel: "路由 LoRA",
    icon: "fa-bolt",
    isLoraRoute: true,
    hint: "命中左侧触发词时自动补全 <lora:...> 并路由到工作流 LoraManager 节点，同时可自动替换或附带 LoRA 触发词。",
  },
  {
    id: "替换",
    label: "替换",
    shortLabel: "替换",
    icon: "fa-right-left",
    isLoraRoute: false,
    triggerPlaceholder: "触发词（| 分隔）",
    valuePlaceholder: "替换内容（空=删除）",
    hint: "命中左侧触发词时，直接替换为右侧内容（右侧留空则删除该触发词）。多个触发词可用 | 分隔。",
  },
  {
    id: "前置前",
    label: "前置前",
    shortLabel: "前置前",
    icon: "fa-angles-left",
    isLoraRoute: false,
    triggerPlaceholder: "触发词（| 分隔）",
    valuePlaceholder: "插在所有正面词最前",
    hint: "命中触发词时，将右侧内容插入到所有正面提示词的最前面。",
  },
  {
    id: "前置后",
    label: "前置后",
    shortLabel: "前置后",
    icon: "fa-angle-left",
    isLoraRoute: false,
    triggerPlaceholder: "触发词（| 分隔）",
    valuePlaceholder: "插在固定正面词之后",
    hint: "命中触发词时，将右侧内容插入到固定正面提示词之后、AI 提示词之前。",
  },
  {
    id: "后置前",
    label: "后置前",
    shortLabel: "后置前",
    icon: "fa-angle-right",
    isLoraRoute: false,
    triggerPlaceholder: "触发词（| 分隔）",
    valuePlaceholder: "插在后置固定词之前",
    hint: "命中触发词时，将右侧内容插入到后置固定提示词之前。",
  },
  {
    id: "后置后",
    label: "后置后",
    shortLabel: "后置后",
    icon: "fa-angles-right",
    isLoraRoute: false,
    triggerPlaceholder: "触发词（| 分隔）",
    valuePlaceholder: "插在后置固定词之后",
    hint: "命中触发词时，将右侧内容插入到后置固定提示词之后。",
  },
  {
    id: "最后置",
    label: "最后置",
    shortLabel: "最后置",
    icon: "fa-forward-step",
    isLoraRoute: false,
    triggerPlaceholder: "触发词（| 分隔）",
    valuePlaceholder: "追加在正面词最末尾",
    hint: "命中触发词时，将右侧内容追加到全部正面提示词（含质量预设）的最末尾。",
  },
  {
    id: "替换分角色",
    label: "替换分角色",
    shortLabel: "分角色",
    icon: "fa-users",
    isLoraRoute: false,
    triggerPlaceholder: "分角色提示词中的触发词",
    valuePlaceholder: "替换后的分角色内容",
    hint: "仅分角色模式生效：替换各角色独立提示词中的触发词。",
  },
]);

const STANDARD_TYPE_SET = new Set(
  PROMPT_REPLACE_TYPES.filter((t) => !t.isLoraRoute).map((t) => t.id)
);
const LORA_ROUTABLE_TYPE_SET = new Set(["替换", "前置前", "前置后", "后置前", "后置后", "最后置"]);

let ruleUidCounter = 1;
function nextRuleId() {
  return `pr_rule_${Date.now().toString(36)}_${ruleUidCounter++}`;
}

function roundWeight(val, fallback = 1) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(num * 100) / 100;
}

function clampSliderWeight(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return 1;
  return Math.max(LORA_ROUTE_SLIDER_MIN, Math.min(LORA_ROUTE_SLIDER_MAX, num));
}

function formatCompactWeight(val) {
  const rounded = roundWeight(val, 1);
  return String(Number(rounded.toFixed(2)));
}

function escapeHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// -------------------- 与 index.js 对齐的规则行解析 / 序列化 --------------------

function extractIfConditionCompat(rawValue) {
  if (typeof rawValue !== "string") return { value: "", condition: "" };
  const match = rawValue.match(/@if\s*\(([\s\S]*)\)\s*$/i);
  if (!match) return { value: rawValue, condition: "" };
  const idx = match.index;
  const value = rawValue.slice(0, idx).replace(/\s+$/, "");
  const condition = String(match[1] || "").trim();
  return { value, condition };
}

function splitRuleLineCompat(line) {
  if (!line || typeof line !== "string") return null;
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (/^re\s*\(/i.test(trimmed)) {
    let parenDepth = 0;
    let inBracket = false;
    let reEndIndex = -1;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (ch === "\\") {
        i++;
        continue;
      }
      if (inBracket) {
        if (ch === "]") inBracket = false;
        continue;
      }
      if (ch === "[") {
        inBracket = true;
      } else if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        parenDepth--;
        if (parenDepth === 0) {
          reEndIndex = i;
          break;
        }
      }
    }
    if (reEndIndex !== -1) {
      const equalIndex = trimmed.indexOf("=", reEndIndex + 1);
      if (equalIndex !== -1) {
        return [
          trimmed.substring(0, equalIndex).trim(),
          trimmed.substring(equalIndex + 1).trim(),
        ];
      }
    }
  }
  const firstEqual = trimmed.indexOf("=");
  if (firstEqual === -1) return null;
  return [
    trimmed.substring(0, firstEqual).trim(),
    trimmed.substring(firstEqual + 1).trim(),
  ];
}

export function parsePromptReplaceText(text) {
  if (!text || typeof text !== "string") return [];
  const lines = text.split(/\r?\n/);
  const rules = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const splitRes = splitRuleLineCompat(trimmed);
    if (!splitRes) {
      rules.push({ id: nextRuleId(), kind: "raw", rawLine: trimmed });
      continue;
    }

    const [triggerPart, ruleContent] = splitRes;
    const pipeIndex = ruleContent.indexOf("|");
    if (!triggerPart || pipeIndex === -1) {
      rules.push({ id: nextRuleId(), kind: "raw", rawLine: trimmed });
      continue;
    }

    const type = ruleContent.substring(0, pipeIndex).trim();
    if (!STANDARD_TYPE_SET.has(type)) {
      rules.push({ id: nextRuleId(), kind: "raw", rawLine: trimmed });
      continue;
    }

    const rawValue = ruleContent.substring(pipeIndex + 1);
    const { value, condition } = extractIfConditionCompat(rawValue);

    const isRegexTrigger = /^re\s*\(/i.test(triggerPart);
    const isRegexValue = /^re\s*\(/i.test(value.trim());

    if (!isRegexTrigger && !isRegexValue && LORA_ROUTABLE_TYPE_SET.has(type)) {
      const extracted = extractLoraTagsFromPrompt(value);
      if (extracted.loras.length === 1) {
        const lora = extracted.loras[0];
        const strength = roundWeight(lora.strength, 1);
        const clipStrength = roundWeight(lora.clipStrength, strength);
        rules.push({
          id: nextRuleId(),
          kind: "lora_route",
          trigger: triggerPart,
          routeAction: type === "替换" ? "replace" : "prepend",
          originalType: type,
          loraName: lora.name,
          strength,
          clipStrength,
          separateClip: Math.abs(strength - clipStrength) > 0.001,
          extraPrompt: extracted.cleanedText,
          condition,
          autoFilledTriggers: false,
        });
        continue;
      }
    }

    rules.push({
      id: nextRuleId(),
      kind: "rule",
      type,
      trigger: triggerPart,
      value,
      condition,
    });
  }

  return rules;
}

export function formatLoraRouteLine(rule) {
  if (!rule || rule.kind !== "lora_route") return "";
  const trigger = String(rule.trigger || "").trim();
  const cleanName = normalizeLoraNameForManager(rule.loraName || "");
  if (!trigger || !cleanName) return "";

  const strength = roundWeight(rule.strength, 1);
  const clipStrength = rule.separateClip ? roundWeight(rule.clipStrength, strength) : strength;
  const loraTag =
    rule.separateClip && Math.abs(strength - clipStrength) > 0.001
      ? `<lora:${cleanName}:${formatCompactWeight(strength)}:${formatCompactWeight(clipStrength)}>`
      : `<lora:${cleanName}:${formatCompactWeight(strength)}>`;

  const extra = String(rule.extraPrompt || "").trim();
  const rhs = extra ? `${loraTag}, ${extra}` : loraTag;

  let outType = "替换";
  if (rule.routeAction === "prepend") {
    outType =
      rule.originalType && rule.originalType !== "替换" && LORA_ROUTABLE_TYPE_SET.has(rule.originalType)
        ? rule.originalType
        : "前置前";
  }

  const cond = String(rule.condition || "").trim();
  const condSuffix = cond ? ` @if(${cond})` : "";
  return `${trigger}=${outType}|${rhs}${condSuffix}`;
}

export function formatStandardRuleLine(rule) {
  if (!rule || rule.kind !== "rule") return "";
  const trigger = String(rule.trigger || "").trim();
  if (!trigger || !STANDARD_TYPE_SET.has(rule.type)) return "";
  const value = rule.value == null ? "" : String(rule.value);
  const cond = String(rule.condition || "").trim();
  const condSuffix = cond ? ` @if(${cond})` : "";
  return `${trigger}=${rule.type}|${value}${condSuffix}`;
}

export function serializePromptReplaceRules(rules) {
  if (!Array.isArray(rules) || rules.length === 0) return "";
  const lines = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") continue;
    if (rule.kind === "raw") {
      const raw = String(rule.rawLine || "").trim();
      if (raw) lines.push(raw);
    } else if (rule.kind === "lora_route") {
      const line = formatLoraRouteLine(rule);
      if (line) lines.push(line);
    } else if (rule.kind === "rule") {
      const line = formatStandardRuleLine(rule);
      if (line) lines.push(line);
    }
  }
  return lines.join("\n");
}

export function createEmptyRuleForType(typeId) {
  if (typeId === "lora_route") {
    return {
      id: nextRuleId(),
      kind: "lora_route",
      trigger: "",
      routeAction: "replace",
      originalType: "替换",
      loraName: "",
      strength: 1,
      clipStrength: 1,
      separateClip: false,
      extraPrompt: "",
      condition: "",
      autoFilledTriggers: false,
    };
  }
  const safeType = STANDARD_TYPE_SET.has(typeId) ? typeId : "替换";
  return {
    id: nextRuleId(),
    kind: "rule",
    type: safeType,
    trigger: "",
    value: "",
    condition: "",
  };
}

export function applyAutoLoraCompletion(rule, loraRecord, options = {}) {
  if (!rule || rule.kind !== "lora_route" || !loraRecord) return rule;
  const targetName = normalizeLoraNameForManager(loraRecord.targetName || loraRecord.name || "");
  if (targetName) {
    rule.loraName = targetName;
  }

  const nextStrength = roundWeight(loraRecord.strength, rule.strength ?? 1);
  const nextClip = roundWeight(loraRecord.clipStrength, nextStrength);
  if (options.applyRecommendedWeight !== false) {
    rule.strength = nextStrength;
    rule.clipStrength = nextClip;
    rule.separateClip = Math.abs(nextStrength - nextClip) > 0.001;
  }

  const trainedWords = Array.isArray(loraRecord.trainedWords)
    ? loraRecord.trainedWords.map((w) => String(w || "").trim()).filter(Boolean)
    : [];

  if (options.forceTriggers || !String(rule.extraPrompt || "").trim() || rule.autoFilledTriggers) {
    if (trainedWords.length > 0) {
      rule.extraPrompt = trainedWords.join(", ");
      rule.autoFilledTriggers = true;
    } else if (rule.autoFilledTriggers) {
      rule.extraPrompt = "";
      rule.autoFilledTriggers = false;
    }
  }

  if (!String(rule.trigger || "").trim()) {
    const suggestedTrigger =
      getLoraDisplayName(targetName) ||
      trainedWords[0] ||
      "";
    if (suggestedTrigger) {
      rule.trigger = suggestedTrigger;
    }
  }

  return rule;
}

// -------------------- 编辑器实例管理（支持 4 个 Tab 同步） --------------------

const mountedEditors = new Map();
let globalSyncBound = false;
let moduleCtx = {
  showToast: null,
};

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

function getTypeMeta(typeId) {
  return PROMPT_REPLACE_TYPES.find((t) => t.id === typeId) || PROMPT_REPLACE_TYPES[1];
}

function getRulesCountByType(rules) {
  const counts = {};
  PROMPT_REPLACE_TYPES.forEach((t) => {
    counts[t.id] = 0;
  });
  for (const r of rules) {
    if (r.kind === "lora_route") {
      counts.lora_route = (counts.lora_route || 0) + 1;
    } else if (r.kind === "rule" && counts[r.type] !== undefined) {
      counts[r.type] += 1;
    }
  }
  return counts;
}

function getVisibleRulesForType(rules, activeType) {
  if (activeType === "lora_route") {
    return rules.filter((r) => r.kind === "lora_route");
  }
  return rules.filter((r) => r.kind === "rule" && r.type === activeType);
}

class PromptReplaceVisualEditor {
  constructor(textareaEl, mode) {
    this.textarea = textareaEl;
    this.mode = mode;
    this.fieldCol = textareaEl.closest(".st-chatu8-field-col");
    this.activeType = mode === "comfyui" ? "lora_route" : "替换";
    this.showSource = false;
    this.rules = parsePromptReplaceText(textareaEl.value || "");
    this.lastSyncedText = textareaEl.value || "";
    this.isInternalSync = false;
    this.openCondIds = new Set();
    this.loraSuggestionsCache = new Map();
    this.activeDropdownCloser = null;

    this.root = document.createElement("div");
    this.root.className = "st-chatu8-pre-root";
    this.root.dataset.mode = mode;

    this.textarea.classList.add("st-chatu8-pre-source-textarea");
    this.textarea.style.display = "none";
    this.textarea.parentNode.insertBefore(this.root, this.textarea);

    this.bindTextareaEvents();
    this.render();
  }

  bindTextareaEvents() {
    this.textarea.addEventListener("input", () => {
      if (this.isInternalSync) return;
      this.syncFromTextarea(false);
    });
    this.textarea.addEventListener("change", () => {
      if (this.isInternalSync) return;
      this.syncFromTextarea(true);
    });
  }

  syncFromTextarea(force = false) {
    const raw = this.textarea.value || "";
    if (!force && raw === this.lastSyncedText) {
      this.updateSaveButtonState();
      this.updateTargetNodeBanner();
      return;
    }
    this.lastSyncedText = raw;
    this.rules = parsePromptReplaceText(raw);
    this.render();
  }

  commitRulesToTextarea(options = {}) {
    const serialized = serializePromptReplaceRules(this.rules);
    this.lastSyncedText = serialized;

    this.isInternalSync = true;
    try {
      this.textarea.value = serialized;
      this.textarea.dispatchEvent(new Event("input", { bubbles: true }));
    } finally {
      this.isInternalSync = false;
    }

    // 同步其他 Tab 中共享同一套预设的 prompt_replace_text* 框
    mountedEditors.forEach((otherEditor, otherId) => {
      if (otherEditor === this) return;
      otherEditor.isInternalSync = true;
      try {
        otherEditor.textarea.value = serialized;
        otherEditor.textarea.dispatchEvent(new Event("input", { bubbles: true }));
        otherEditor.lastSyncedText = serialized;
        otherEditor.rules = parsePromptReplaceText(serialized);
        otherEditor.render();
      } finally {
        otherEditor.isInternalSync = false;
      }
      void otherId;
    });

    if (options.refreshTabs !== false) {
      this.updateTypeTabBadges();
    }
    this.updateSaveButtonState();
  }

  isDirty() {
    const warning = this.fieldCol?.querySelector(".st-chatu8-unsaved-warning");
    if (!warning) return false;
    return window.getComputedStyle(warning).display !== "none";
  }

  updateSaveButtonState() {
    const saveBtn = this.root.querySelector(".st-chatu8-pre-save-btn");
    if (!saveBtn) return;
    const dirty = this.isDirty();
    saveBtn.classList.toggle("is-dirty", dirty);
    saveBtn.innerHTML = dirty
      ? `<i class="fa-solid fa-save"></i><span>保存*</span>`
      : `<i class="fa-solid fa-check"></i><span>已保存</span>`;
  }

  triggerSavePreset() {
    const suffix = this.mode === "sd" ? "" : `_${this.mode}`;
    const btn = document.getElementById(`prompt_replace_update_style${suffix}`);
    if (btn) {
      btn.click();
      setTimeout(() => this.updateSaveButtonState(), 250);
    }
  }

  updateTypeTabBadges() {
    const counts = getRulesCountByType(this.rules);
    this.root.querySelectorAll(".st-chatu8-pre-type-tab").forEach((tabBtn) => {
      const tid = tabBtn.dataset.typeId;
      const cnt = counts[tid] || 0;
      const badge = tabBtn.querySelector(".st-chatu8-pre-type-count");
      if (badge) {
        badge.textContent = String(cnt);
        badge.style.display = cnt > 0 ? "inline-flex" : "none";
      }
    });
  }

  updateTargetNodeBanner() {
    const banner = this.root.querySelector(".st-chatu8-pre-lm-target");
    if (!banner) return;
    const summary = getActiveLoraManagerTargetSummary();
    if (summary.hasNode) {
      banner.className = "st-chatu8-pre-lm-target is-ready";
      banner.innerHTML = `
        <i class="fa-solid fa-circle-check"></i>
        <span>当前路由目标：<strong>#${escapeHtml(summary.nodeId)} ${escapeHtml(summary.title)}</strong>（生图时自动动态挂载，无需提前加入工作流）</span>
      `;
    } else {
      banner.className = "st-chatu8-pre-lm-target is-warn";
      banner.innerHTML = `
        <i class="fa-solid fa-circle-info"></i>
        <span>当前工作流未检测到 LoraManager 节点；规则仍会写入标准 <code>&lt;lora:...&gt;</code>（兼容 WeiLin），添加 <code>Lora Loader (LoraManager)</code> 后即可自动路由。</span>
      `;
    }
  }

  closeAnyAutocomplete() {
    if (typeof this.activeDropdownCloser === "function") {
      this.activeDropdownCloser();
      this.activeDropdownCloser = null;
    }
  }

  addNewRule(prefillLora = null) {
    const newRule = createEmptyRuleForType(this.activeType);
    if (prefillLora && newRule.kind === "lora_route") {
      applyAutoLoraCompletion(newRule, prefillLora, {
        applyRecommendedWeight: true,
        forceTriggers: true,
      });
    }
    this.rules.push(newRule);
    if (prefillLora) {
      this.commitRulesToTextarea({ refreshTabs: false });
    }
    this.render({ focusRuleId: newRule.id });
  }

  deleteRule(ruleId) {
    const idx = this.rules.findIndex((r) => r.id === ruleId);
    if (idx === -1) return;
    this.rules.splice(idx, 1);
    this.openCondIds.delete(ruleId);
    this.commitRulesToTextarea({ refreshTabs: false });
    this.render();
  }

  render(options = {}) {
    this.closeAnyAutocomplete();
    const counts = getRulesCountByType(this.rules);
    const activeMeta = getTypeMeta(this.activeType);
    const visibleRules = getVisibleRulesForType(this.rules, this.activeType);
    const rawCount = this.rules.filter((r) => r.kind === "raw").length;

    this.textarea.style.display = this.showSource ? "" : "none";

    this.root.innerHTML = `
      <div class="st-chatu8-pre-type-bar" role="tablist" aria-label="替换规则编辑类型">
        ${PROMPT_REPLACE_TYPES.map((t) => {
          const cnt = counts[t.id] || 0;
          const isAct = t.id === this.activeType;
          return `
            <button
              type="button"
              role="tab"
              aria-selected="${isAct ? "true" : "false"}"
              class="st-chatu8-pre-type-tab ${isAct ? "is-active" : ""} ${t.isLoraRoute ? "is-lora-tab" : ""}"
              data-type-id="${escapeHtml(t.id)}"
            >
              <i class="fa-solid ${escapeHtml(t.icon)}"></i>
              <span>${escapeHtml(t.shortLabel)}</span>
              <span class="st-chatu8-pre-type-count" style="${cnt > 0 ? "display:inline-flex" : "display:none"}">${cnt}</span>
            </button>
          `;
        }).join("")}
      </div>

      <div class="st-chatu8-pre-toolbar">
        <div class="st-chatu8-pre-hint">${escapeHtml(activeMeta.hint)}</div>
        <div class="st-chatu8-pre-toolbar-actions">
          <button type="button" class="st-chatu8-pre-btn is-primary st-chatu8-pre-add-btn" title="在当前编辑类型下新增一条规则">
            <i class="fa-solid fa-plus"></i>
            <span>${activeMeta.isLoraRoute ? "添加路由" : "添加规则"}</span>
          </button>
          ${
            activeMeta.isLoraRoute
              ? `<button type="button" class="st-chatu8-pre-btn st-chatu8-pre-pick-add-btn" title="打开 LoRA 管理器图库，选择一个 LoRA 自动生成路由规则">
                  <i class="fa-solid fa-images"></i>
                  <span>选库</span>
                </button>`
              : ""
          }
          <button type="button" class="st-chatu8-pre-btn st-chatu8-pre-save-btn" title="保存当前提示词替换预设">
            <i class="fa-solid fa-save"></i>
            <span>保存</span>
          </button>
          <button type="button" class="st-chatu8-pre-btn st-chatu8-pre-source-btn ${this.showSource ? "is-active" : ""}" title="展开或收起原始规则文本">
            <i class="fa-solid fa-code"></i>
            <span>${this.showSource ? "收起" : "源码"}</span>
          </button>
        </div>
      </div>

      ${activeMeta.isLoraRoute ? `<div class="st-chatu8-pre-lm-target"></div>` : ""}

      <div class="st-chatu8-pre-list"></div>

      ${
        rawCount > 0
          ? `<div class="st-chatu8-pre-raw-note">
              <i class="fa-solid fa-circle-info"></i>
              <span>检测到 ${rawCount} 行自定义/非标准文本行，已在源码中完整保留不会丢失。</span>
            </div>`
          : ""
      }
    `;

    // 绑定类型切换
    this.root.querySelectorAll(".st-chatu8-pre-type-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextType = btn.dataset.typeId;
        if (!nextType || nextType === this.activeType) return;
        this.activeType = nextType;
        this.render();
      });
    });

    // 绑定工具栏操作
    this.root.querySelector(".st-chatu8-pre-add-btn")?.addEventListener("click", () => {
      this.addNewRule(null);
    });

    this.root.querySelector(".st-chatu8-pre-pick-add-btn")?.addEventListener("click", () => {
      openLoraManagerModal({
        pickerMode: true,
        pickerTitle: "选择要添加为动态路由规则的 LoRA",
        onPick: (picked) => {
          this.addNewRule(picked);
          notifyToast(`已添加 LoRA 路由：${picked.displayName || picked.name}`, "success");
        },
      });
    });

    this.root.querySelector(".st-chatu8-pre-save-btn")?.addEventListener("click", () => {
      this.triggerSavePreset();
    });

    this.root.querySelector(".st-chatu8-pre-source-btn")?.addEventListener("click", () => {
      this.showSource = !this.showSource;
      this.textarea.style.display = this.showSource ? "" : "none";
      const btn = this.root.querySelector(".st-chatu8-pre-source-btn");
      if (btn) {
        btn.classList.toggle("is-active", this.showSource);
        btn.innerHTML = `<i class="fa-solid fa-code"></i><span>${this.showSource ? "收起" : "源码"}</span>`;
      }
    });

    if (activeMeta.isLoraRoute) {
      this.updateTargetNodeBanner();
    }
    this.updateSaveButtonState();

    // 渲染当前类型规则列表
    const listEl = this.root.querySelector(".st-chatu8-pre-list");
    if (visibleRules.length === 0) {
      listEl.innerHTML = `
        <div class="st-chatu8-pre-empty">
          <i class="fa-solid ${escapeHtml(activeMeta.icon)}"></i>
          <span>当前「${escapeHtml(activeMeta.label)}」还没有规则，点击上方 <strong>+</strong> 添加。</span>
        </div>
      `;
      return;
    }

    if (!activeMeta.isLoraRoute) {
      const headerRow = document.createElement("div");
      headerRow.className = "st-chatu8-pre-pair-header";
      headerRow.innerHTML = `
        <span>读取的触发词</span>
        <span class="st-chatu8-pre-pair-arrow-head"></span>
        <span>${activeMeta.id === "替换" || activeMeta.id === "替换分角色" ? "替换后的内容" : "插入的内容"}</span>
        <span class="st-chatu8-pre-pair-act-head"></span>
      `;
      listEl.appendChild(headerRow);
    }

    let focusTargetEl = null;
    for (const rule of visibleRules) {
      const card =
        rule.kind === "lora_route"
          ? this.buildLoraRouteCard(rule)
          : this.buildStandardRuleRow(rule, activeMeta);
      listEl.appendChild(card);
      if (options.focusRuleId && rule.id === options.focusRuleId) {
        focusTargetEl =
          card.querySelector(".st-chatu8-pre-trigger-input") ||
          card.querySelector(".st-chatu8-pre-lora-name-input");
      }
    }

    if (focusTargetEl) {
      requestAnimationFrame(() => {
        try {
          focusTargetEl.focus();
          focusTargetEl.scrollIntoView({ block: "nearest", behavior: "smooth" });
        } catch {
          // ignore
        }
      });
    }
  }

  buildStandardRuleRow(rule, typeMeta) {
    const hasCond = Boolean(rule.condition) || this.openCondIds.has(rule.id);
    const wrap = document.createElement("div");
    wrap.className = "st-chatu8-pre-row-card";
    wrap.dataset.ruleId = rule.id;

    wrap.innerHTML = `
      <div class="st-chatu8-pre-pair-grid">
        <input
          type="text"
          class="st-chatu8-pre-input st-chatu8-pre-trigger-input"
          value="${escapeHtml(rule.trigger)}"
          placeholder="${escapeHtml(typeMeta.triggerPlaceholder || "读取的触发词")}"
          autocomplete="off"
        />
        <span class="st-chatu8-pre-arrow" aria-hidden="true"><i class="fa-solid fa-arrow-right"></i></span>
        <input
          type="text"
          class="st-chatu8-pre-input st-chatu8-pre-value-input"
          value="${escapeHtml(rule.value)}"
          placeholder="${escapeHtml(typeMeta.valuePlaceholder || "替换后的内容")}"
          autocomplete="off"
        />
        <div class="st-chatu8-pre-row-actions">
          <button
            type="button"
            class="st-chatu8-pre-icon-btn st-chatu8-pre-cond-toggle ${hasCond ? "is-active" : ""}"
            title="附加 @if 条件（可选）"
          >
            <i class="fa-solid fa-filter"></i>
          </button>
          <button type="button" class="st-chatu8-pre-icon-btn is-danger st-chatu8-pre-del-btn" title="删除该规则">
            <i class="fa-solid fa-trash"></i>
          </button>
        </div>
      </div>
      <div class="st-chatu8-pre-cond-row" style="${hasCond ? "" : "display:none;"}">
        <span class="st-chatu8-pre-cond-label">@if</span>
        <input
          type="text"
          class="st-chatu8-pre-input st-chatu8-pre-cond-input"
          value="${escapeHtml(rule.condition || "")}"
          placeholder="可选条件，如: 1girl && !outdoors"
          autocomplete="off"
        />
      </div>
    `;

    const triggerInput = wrap.querySelector(".st-chatu8-pre-trigger-input");
    const valueInput = wrap.querySelector(".st-chatu8-pre-value-input");
    const condRow = wrap.querySelector(".st-chatu8-pre-cond-row");
    const condInput = wrap.querySelector(".st-chatu8-pre-cond-input");
    const condToggle = wrap.querySelector(".st-chatu8-pre-cond-toggle");

    triggerInput.addEventListener("input", () => {
      rule.trigger = triggerInput.value;
      this.commitRulesToTextarea();
    });
    valueInput.addEventListener("input", () => {
      rule.value = valueInput.value;
      this.commitRulesToTextarea();
    });
    condInput.addEventListener("input", () => {
      rule.condition = condInput.value.trim();
      this.commitRulesToTextarea();
    });
    condToggle.addEventListener("click", () => {
      const willOpen = condRow.style.display === "none";
      condRow.style.display = willOpen ? "" : "none";
      condToggle.classList.toggle("is-active", willOpen);
      if (willOpen) {
        this.openCondIds.add(rule.id);
        condInput.focus();
      } else {
        this.openCondIds.delete(rule.id);
      }
    });
    wrap.querySelector(".st-chatu8-pre-del-btn").addEventListener("click", () => {
      this.deleteRule(rule.id);
    });

    return wrap;
  }

  buildLoraRouteCard(rule) {
    const hasCond = Boolean(rule.condition) || this.openCondIds.has(rule.id);
    const displayName = getLoraDisplayName(rule.loraName) || rule.loraName || "";
    const previewLine = formatLoraRouteLine(rule);

    const card = document.createElement("div");
    card.className = "st-chatu8-pre-lora-card";
    card.dataset.ruleId = rule.id;

    card.innerHTML = `
      <div class="st-chatu8-pre-lora-top">
        <div class="st-chatu8-pre-lora-thumb" title="${escapeHtml(rule.loraName || "未选择 LoRA")}">
          <div class="st-chatu8-pre-lora-thumb-placeholder"><i class="fa-solid fa-layer-group"></i></div>
        </div>
        <div class="st-chatu8-pre-lora-main">
          <div class="st-chatu8-pre-lora-search-row">
            <div class="st-chatu8-pre-lora-input-wrap">
              <input
                type="text"
                class="st-chatu8-pre-input st-chatu8-pre-lora-name-input"
                value="${escapeHtml(rule.loraName)}"
                placeholder="输入 LoRA 名称搜索并自动补全..."
                autocomplete="off"
              />
              <div class="st-chatu8-pre-lora-suggest" style="display:none;"></div>
            </div>
            <button type="button" class="st-chatu8-pre-icon-btn st-chatu8-pre-match-btn" title="按输入名称自动匹配 LoRA 路径、权重与触发词">
              <i class="fa-solid fa-wand-magic-sparkles"></i>
            </button>
            <button type="button" class="st-chatu8-pre-icon-btn is-accent st-chatu8-pre-pick-btn" title="从 LoRA 管理器图库挑选">
              <i class="fa-solid fa-images"></i>
            </button>
            <button type="button" class="st-chatu8-pre-icon-btn is-danger st-chatu8-pre-del-btn" title="删除该路由规则">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>

          <div class="st-chatu8-pre-lora-mode-row">
            <div class="st-chatu8-pre-action-seg" role="group" aria-label="路由触发方式">
              <button type="button" class="st-chatu8-pre-seg-btn ${rule.routeAction === "replace" ? "is-active" : ""}" data-action="replace" title="把左侧触发词替换为右侧内容并挂载 LoRA">
                替换触发词
              </button>
              <button type="button" class="st-chatu8-pre-seg-btn ${rule.routeAction === "prepend" ? "is-active" : ""}" data-action="prepend" title="保留原触发词，同时挂载 LoRA 并前置附带触发词">
                保留原词挂载
              </button>
            </div>
            <button
              type="button"
              class="st-chatu8-pre-mini-btn st-chatu8-pre-cond-toggle ${hasCond ? "is-active" : ""}"
              title="附加 @if 条件"
            >
              <i class="fa-solid fa-filter"></i> @if
            </button>
          </div>
        </div>
      </div>

      <div class="st-chatu8-pre-lora-pair">
        <div class="st-chatu8-pre-lora-field">
          <span class="st-chatu8-pre-mini-label">读取的触发词</span>
          <input
            type="text"
            class="st-chatu8-pre-input st-chatu8-pre-trigger-input"
            value="${escapeHtml(rule.trigger)}"
            placeholder="例如：沈幼楚 或 nsfw|坐姿"
            autocomplete="off"
          />
        </div>
        <span class="st-chatu8-pre-arrow" aria-hidden="true"><i class="fa-solid fa-arrow-right"></i></span>
        <div class="st-chatu8-pre-lora-field">
          <span class="st-chatu8-pre-mini-label">${rule.routeAction === "replace" ? "自动替换的触发词（可留空）" : "附带前置触发词（可留空）"}</span>
          <input
            type="text"
            class="st-chatu8-pre-input st-chatu8-pre-extra-input"
            value="${escapeHtml(rule.extraPrompt || "")}"
            placeholder="选中 LoRA 后自动填入 trainedWords"
            autocomplete="off"
          />
        </div>
      </div>

      <div class="st-chatu8-pre-weight-block">
        <div class="st-chatu8-pre-weight-row">
          <span class="st-chatu8-pre-weight-label">Model</span>
          <button type="button" class="st-chatu8-lm-step-btn st-chatu8-pre-m-dec">-</button>
          <input
            type="range"
            class="st-chatu8-lm-slider st-chatu8-pre-m-range"
            min="${LORA_ROUTE_SLIDER_MIN}"
            max="${LORA_ROUTE_SLIDER_MAX}"
            step="0.05"
            value="${clampSliderWeight(rule.strength)}"
          />
          <button type="button" class="st-chatu8-lm-step-btn st-chatu8-pre-m-inc">+</button>
          <input
            type="number"
            class="st-chatu8-lm-weight-input st-chatu8-pre-m-num"
            step="0.05"
            value="${roundWeight(rule.strength, 1).toFixed(2)}"
            title="点击手动输入权重（支持超出 -0.5 ~ 1.5 范围）"
          />
          <button
            type="button"
            class="st-chatu8-pre-clip-btn ${rule.separateClip ? "is-active" : ""}"
            title="单独调整 CLIP 权重"
          >
            CLIP
          </button>
        </div>

        <div class="st-chatu8-pre-weight-row st-chatu8-pre-clip-row" style="${rule.separateClip ? "" : "display:none;"}">
          <span class="st-chatu8-pre-weight-label">CLIP</span>
          <button type="button" class="st-chatu8-lm-step-btn st-chatu8-pre-c-dec">-</button>
          <input
            type="range"
            class="st-chatu8-lm-slider st-chatu8-pre-c-range"
            min="${LORA_ROUTE_SLIDER_MIN}"
            max="${LORA_ROUTE_SLIDER_MAX}"
            step="0.05"
            value="${clampSliderWeight(rule.clipStrength)}"
          />
          <button type="button" class="st-chatu8-lm-step-btn st-chatu8-pre-c-inc">+</button>
          <input
            type="number"
            class="st-chatu8-lm-weight-input st-chatu8-pre-c-num"
            step="0.05"
            value="${roundWeight(rule.clipStrength, 1).toFixed(2)}"
            title="点击手动输入 CLIP 权重（支持超出 -0.5 ~ 1.5 范围）"
          />
          <span class="st-chatu8-pre-clip-spacer"></span>
        </div>
      </div>

      <div class="st-chatu8-pre-cond-row" style="${hasCond ? "" : "display:none;"}">
        <span class="st-chatu8-pre-cond-label">@if</span>
        <input
          type="text"
          class="st-chatu8-pre-input st-chatu8-pre-cond-input"
          value="${escapeHtml(rule.condition || "")}"
          placeholder="可选条件，如: 1girl && !outdoors"
          autocomplete="off"
        />
      </div>

      <div class="st-chatu8-pre-preview-bar ${previewLine ? "" : "is-incomplete"}">
        <span class="st-chatu8-pre-preview-tag">${previewLine ? "已补全" : "待补全"}</span>
        <code class="st-chatu8-pre-preview-code">${
          previewLine
            ? escapeHtml(previewLine)
            : "请填写左侧「读取的触发词」和上方「LoRA 名称」以自动生成路由规则"
        }</code>
      </div>
    `;

    const thumbEl = card.querySelector(".st-chatu8-pre-lora-thumb");
    const loraNameInput = card.querySelector(".st-chatu8-pre-lora-name-input");
    const suggestBox = card.querySelector(".st-chatu8-pre-lora-suggest");
    const triggerInput = card.querySelector(".st-chatu8-pre-trigger-input");
    const extraInput = card.querySelector(".st-chatu8-pre-extra-input");
    const extraLabel = card.querySelectorAll(".st-chatu8-pre-mini-label")[1];
    const previewBar = card.querySelector(".st-chatu8-pre-preview-bar");
    const previewTag = card.querySelector(".st-chatu8-pre-preview-tag");
    const previewCode = card.querySelector(".st-chatu8-pre-preview-code");
    const mRange = card.querySelector(".st-chatu8-pre-m-range");
    const mNum = card.querySelector(".st-chatu8-pre-m-num");
    const cRange = card.querySelector(".st-chatu8-pre-c-range");
    const cNum = card.querySelector(".st-chatu8-pre-c-num");
    const clipBtn = card.querySelector(".st-chatu8-pre-clip-btn");
    const clipRow = card.querySelector(".st-chatu8-pre-clip-row");
    const condRow = card.querySelector(".st-chatu8-pre-cond-row");
    const condInput = card.querySelector(".st-chatu8-pre-cond-input");
    const condToggle = card.querySelector(".st-chatu8-pre-cond-toggle");

    const refreshThumb = () => {
      const clean = normalizeLoraNameForManager(rule.loraName);
      thumbEl.title = clean || "未选择 LoRA";
      if (!clean) {
        thumbEl.innerHTML = `<div class="st-chatu8-pre-lora-thumb-placeholder"><i class="fa-solid fa-layer-group"></i></div>`;
        return;
      }
      requestAnimationFrame(() => {
        hydrateMountedRowThumb(thumbEl, clean, getLoraDisplayName(clean));
      });
    };

    const refreshPreview = () => {
      const nextLine = formatLoraRouteLine(rule);
      previewBar.classList.toggle("is-incomplete", !nextLine);
      previewTag.textContent = nextLine ? "已补全" : "待补全";
      previewCode.textContent =
        nextLine || "请填写左侧「读取的触发词」和上方「LoRA 名称」以自动生成路由规则";
    };

    const syncWeightInputs = (opts = {}) => {
      mRange.value = String(clampSliderWeight(rule.strength));
      if (opts.syncModelInput !== false) {
        mNum.value = roundWeight(rule.strength, 1).toFixed(2);
      }
      cRange.value = String(clampSliderWeight(rule.clipStrength));
      if (opts.syncClipInput !== false) {
        cNum.value = roundWeight(rule.clipStrength, 1).toFixed(2);
      }
      clipBtn.classList.toggle("is-active", Boolean(rule.separateClip));
      clipRow.style.display = rule.separateClip ? "" : "none";
      refreshPreview();
    };

    const applyPickedRecord = (record, opts = {}) => {
      if (!record) return;
      applyAutoLoraCompletion(rule, record, {
        applyRecommendedWeight: opts.applyRecommendedWeight !== false,
        forceTriggers: Boolean(opts.forceTriggers),
      });
      loraNameInput.value = rule.loraName;
      triggerInput.value = rule.trigger;
      extraInput.value = rule.extraPrompt || "";
      syncWeightInputs();
      refreshThumb();
      this.commitRulesToTextarea();
    };

    if (displayName) {
      refreshThumb();
    }

    // 联想下拉逻辑
    let suggestTimer = null;
    let suggestSeq = 0;
    const hideSuggest = () => {
      suggestBox.style.display = "none";
      suggestBox.innerHTML = "";
    };

    const renderSuggestions = (records) => {
      if (!card.isConnected) return;
      if (!records || records.length === 0) {
        suggestBox.innerHTML = `<div class="st-chatu8-pre-suggest-empty">未在 LoRA 库中找到匹配项（仍可手动输入名称）</div>`;
        suggestBox.style.display = "block";
        return;
      }
      suggestBox.innerHTML = "";
      records.forEach((rec) => {
        const itemBtn = document.createElement("button");
        itemBtn.type = "button";
        itemBtn.className = "st-chatu8-pre-suggest-item";
        const triggerPreview = rec.trainedWords.length > 0 ? rec.trainedWords.slice(0, 3).join(", ") : "";
        itemBtn.innerHTML = `
          <div class="st-chatu8-pre-suggest-thumb">
            <div class="st-chatu8-pre-lora-thumb-placeholder"><i class="fa-solid fa-layer-group"></i></div>
          </div>
          <div class="st-chatu8-pre-suggest-info">
            <div class="st-chatu8-pre-suggest-title">${escapeHtml(rec.displayName)}</div>
            <div class="st-chatu8-pre-suggest-sub">
              ${rec.folder ? `<span>${escapeHtml(rec.folder)}</span>` : ""}
              <span>w:${formatCompactWeight(rec.strength)}</span>
              ${triggerPreview ? `<span class="st-chatu8-pre-suggest-trig"><i class="fa-solid fa-key"></i> ${escapeHtml(triggerPreview)}</span>` : ""}
            </div>
          </div>
        `;
        itemBtn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          hideSuggest();
          applyPickedRecord(rec, { applyRecommendedWeight: true, forceTriggers: true });
          notifyToast(
            rec.trainedWords.length > 0
              ? `已补全 ${rec.displayName} 及 ${rec.trainedWords.length} 个触发词`
              : `已补全 LoRA：${rec.displayName}`,
            "success"
          );
        });
        suggestBox.appendChild(itemBtn);
        const sThumb = itemBtn.querySelector(".st-chatu8-pre-suggest-thumb");
        requestAnimationFrame(() => hydrateMountedRowThumb(sThumb, rec.targetName, rec.displayName));
      });
      suggestBox.style.display = "block";
      this.activeDropdownCloser = hideSuggest;
    };

    const runSearchSuggest = (query) => {
      const seq = ++suggestSeq;
      suggestBox.innerHTML = `<div class="st-chatu8-pre-suggest-empty"><i class="fa-solid fa-spinner fa-spin"></i> 正在检索 LoRA 库...</div>`;
      suggestBox.style.display = "block";
      this.activeDropdownCloser = hideSuggest;
      searchLorasForPicker(query, 10)
        .then((records) => {
          if (seq !== suggestSeq) return;
          renderSuggestions(records);
        })
        .catch(() => {
          if (seq !== suggestSeq) return;
          hideSuggest();
        });
    };

    loraNameInput.addEventListener("focus", () => {
      runSearchSuggest(loraNameInput.value.trim());
    });

    loraNameInput.addEventListener("input", () => {
      rule.loraName = loraNameInput.value.trim();
      refreshPreview();
      this.commitRulesToTextarea();
      if (suggestTimer) clearTimeout(suggestTimer);
      suggestTimer = setTimeout(() => {
        runSearchSuggest(loraNameInput.value.trim());
      }, 220);
    });

    loraNameInput.addEventListener("blur", () => {
      setTimeout(async () => {
        hideSuggest();
        const raw = loraNameInput.value.trim();
        if (!raw) {
          refreshThumb();
          return;
        }
        const matched = await lookupLoraDetailsByName(raw);
        if (matched && card.isConnected && loraNameInput.value.trim() === raw) {
          applyPickedRecord(matched, { applyRecommendedWeight: false, forceTriggers: false });
        } else {
          refreshThumb();
        }
      }, 150);
    });

    // 魔棒精准匹配按钮
    card.querySelector(".st-chatu8-pre-match-btn").addEventListener("click", async () => {
      const raw = loraNameInput.value.trim();
      if (!raw) {
        notifyToast("请先输入 LoRA 名称再匹配", "info");
        loraNameInput.focus();
        return;
      }
      const matched = await lookupLoraDetailsByName(raw);
      if (!matched) {
        notifyToast(`未在 LoRA 库中找到「${raw}」`, "warning");
        return;
      }
      applyPickedRecord(matched, { applyRecommendedWeight: true, forceTriggers: true });
      notifyToast(
        matched.trainedWords.length > 0
          ? `已自动补全 ${matched.displayName} 与触发词`
          : `已补全路径 ${matched.targetName}（该 LoRA 无内置触发词）`,
        "success"
      );
    });

    // 从 LoRA 管理器图库挑选
    card.querySelector(".st-chatu8-pre-pick-btn").addEventListener("click", () => {
      openLoraManagerModal({
        pickerMode: true,
        pickerTitle: "选择要路由的 LoRA（选中后自动补全路径与触发词）",
        onPick: (picked) => {
          applyPickedRecord(picked, { applyRecommendedWeight: true, forceTriggers: true });
          notifyToast(`已填入 LoRA：${picked.displayName || picked.name}`, "success");
        },
      });
    });

    // 触发动作模式切换（替换触发词 vs 保留原词挂载）
    card.querySelectorAll(".st-chatu8-pre-seg-btn").forEach((segBtn) => {
      segBtn.addEventListener("click", () => {
        const nextAct = segBtn.dataset.action === "prepend" ? "prepend" : "replace";
        if (rule.routeAction === nextAct) return;
        rule.routeAction = nextAct;
        rule.originalType = nextAct === "replace" ? "替换" : "前置前";
        card.querySelectorAll(".st-chatu8-pre-seg-btn").forEach((b) => {
          b.classList.toggle("is-active", b.dataset.action === nextAct);
        });
        if (extraLabel) {
          extraLabel.textContent =
            nextAct === "replace" ? "自动替换的触发词（可留空）" : "附带前置触发词（可留空）";
        }
        refreshPreview();
        this.commitRulesToTextarea();
      });
    });

    // 左右输入绑定
    triggerInput.addEventListener("input", () => {
      rule.trigger = triggerInput.value;
      refreshPreview();
      this.commitRulesToTextarea();
    });
    extraInput.addEventListener("input", () => {
      rule.extraPrompt = extraInput.value;
      rule.autoFilledTriggers = false;
      refreshPreview();
      this.commitRulesToTextarea();
    });

    // 权重滑块 & 数值手动输入（-0.5 ~ 1.5 滑块 + 任意手动输入）
    mRange.addEventListener("input", () => {
      rule.strength = roundWeight(mRange.value, 1);
      if (!rule.separateClip) rule.clipStrength = rule.strength;
      syncWeightInputs();
      this.commitRulesToTextarea();
    });
    mNum.addEventListener("focus", () => mNum.select());
    mNum.addEventListener("input", () => {
      const raw = mNum.value.trim();
      if (raw === "" || raw === "-" || raw === "." || raw === "-.") return;
      const num = Number(raw);
      if (!Number.isFinite(num)) return;
      rule.strength = roundWeight(num, 1);
      if (!rule.separateClip) rule.clipStrength = rule.strength;
      syncWeightInputs({ syncModelInput: false });
      this.commitRulesToTextarea();
    });
    mNum.addEventListener("change", () => {
      const num = Number(mNum.value);
      if (Number.isFinite(num)) {
        rule.strength = roundWeight(num, 1);
        if (!rule.separateClip) rule.clipStrength = rule.strength;
      }
      syncWeightInputs();
      this.commitRulesToTextarea();
    });
    mNum.addEventListener("keydown", (e) => {
      if (e.key === "Enter") mNum.blur();
    });
    card.querySelector(".st-chatu8-pre-m-dec").addEventListener("click", () => {
      rule.strength = roundWeight(rule.strength - 0.05, 1);
      if (!rule.separateClip) rule.clipStrength = rule.strength;
      syncWeightInputs();
      this.commitRulesToTextarea();
    });
    card.querySelector(".st-chatu8-pre-m-inc").addEventListener("click", () => {
      rule.strength = roundWeight(rule.strength + 0.05, 1);
      if (!rule.separateClip) rule.clipStrength = rule.strength;
      syncWeightInputs();
      this.commitRulesToTextarea();
    });

    clipBtn.addEventListener("click", () => {
      rule.separateClip = !rule.separateClip;
      if (!rule.separateClip) rule.clipStrength = rule.strength;
      syncWeightInputs();
      this.commitRulesToTextarea();
    });
    cRange.addEventListener("input", () => {
      rule.clipStrength = roundWeight(cRange.value, 1);
      syncWeightInputs();
      this.commitRulesToTextarea();
    });
    cNum.addEventListener("focus", () => cNum.select());
    cNum.addEventListener("input", () => {
      const raw = cNum.value.trim();
      if (raw === "" || raw === "-" || raw === "." || raw === "-.") return;
      const num = Number(raw);
      if (!Number.isFinite(num)) return;
      rule.clipStrength = roundWeight(num, 1);
      syncWeightInputs({ syncClipInput: false });
      this.commitRulesToTextarea();
    });
    cNum.addEventListener("change", () => {
      const num = Number(cNum.value);
      if (Number.isFinite(num)) {
        rule.clipStrength = roundWeight(num, 1);
      }
      syncWeightInputs();
      this.commitRulesToTextarea();
    });
    cNum.addEventListener("keydown", (e) => {
      if (e.key === "Enter") cNum.blur();
    });
    card.querySelector(".st-chatu8-pre-c-dec").addEventListener("click", () => {
      rule.clipStrength = roundWeight(rule.clipStrength - 0.05, 1);
      syncWeightInputs();
      this.commitRulesToTextarea();
    });
    card.querySelector(".st-chatu8-pre-c-inc").addEventListener("click", () => {
      rule.clipStrength = roundWeight(rule.clipStrength + 0.05, 1);
      syncWeightInputs();
      this.commitRulesToTextarea();
    });

    // @if 条件
    condInput.addEventListener("input", () => {
      rule.condition = condInput.value.trim();
      refreshPreview();
      this.commitRulesToTextarea();
    });
    condToggle.addEventListener("click", () => {
      const willOpen = condRow.style.display === "none";
      condRow.style.display = willOpen ? "" : "none";
      condToggle.classList.toggle("is-active", willOpen);
      if (willOpen) {
        this.openCondIds.add(rule.id);
        condInput.focus();
      } else {
        this.openCondIds.delete(rule.id);
      }
    });

    card.querySelector(".st-chatu8-pre-del-btn").addEventListener("click", () => {
      this.deleteRule(rule.id);
    });

    return card;
  }
}

export function syncAllPromptReplaceVisualEditors(force = true) {
  mountedEditors.forEach((editor) => {
    if (editor.textarea && editor.textarea.isConnected) {
      editor.syncFromTextarea(force);
    }
  });
}

export function initPromptReplaceEditors(settingsModal, ctx = {}) {
  moduleCtx = { ...moduleCtx, ...ctx };
  const container =
    settingsModal && typeof settingsModal.get === "function"
      ? settingsModal.get(0)
      : settingsModal || document;
  if (!container) return;

  const targets = [
    { id: "prompt_replace_text_comfyui", mode: "comfyui" },
    { id: "prompt_replace_text", mode: "sd" },
    { id: "prompt_replace_text_novelai", mode: "novelai" },
    { id: "prompt_replace_text_runninghub", mode: "runninghub" },
  ];

  targets.forEach(({ id, mode }) => {
    const textarea = container.querySelector(`#${id}`) || document.getElementById(id);
    if (!textarea) return;
    const existing = mountedEditors.get(id);
    if (existing && existing.textarea === textarea && existing.root.isConnected) {
      existing.syncFromTextarea(true);
      return;
    }
    const editor = new PromptReplaceVisualEditor(textarea, mode);
    mountedEditors.set(id, editor);
  });

  // 监听 ComfyUI 工作流变化，实时刷新「路由 LoRA」页签里的目标节点徽标
  const workerEl = container.querySelector("#worker") || document.getElementById("worker");
  if (workerEl && !workerEl.dataset.preTargetBound) {
    workerEl.dataset.preTargetBound = "1";
    const onWorkerChange = () => {
      mountedEditors.forEach((editor) => editor.updateTargetNodeBanner());
    };
    workerEl.addEventListener("input", onWorkerChange);
    workerEl.addEventListener("change", onWorkerChange);
  }

  if (!globalSyncBound && typeof window !== "undefined") {
    globalSyncBound = true;
    window.addEventListener("st-chatu8:prompt-replace-sync", () => {
      syncAllPromptReplaceVisualEditors(true);
    });
  }
}
