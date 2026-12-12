/**
 * 智绘姬设置窗口布局增强模块
 * 1. 设置窗口全屏 / 默认窗口切换，并持久记忆上一次选择
 * 2. 各标签页内所有功能模块统一支持折叠/展开，并持久记忆折叠状态
 * 3. 各标签页内功能模块上下位移（↑ / ↓）排序，并持久记忆每页顺序
 */

const FULLSCREEN_STORAGE_KEY = "st_chatu8_window_fullscreen_v1";
const SECTION_ORDERS_STORAGE_KEY = "st_chatu8_section_orders_v1";
const COLLAPSE_STORAGE_PREFIX = "st_chatu8_section_collapsed_";
const SKIP_TAB_IDS = new Set(["about"]);

// -------------------- 纯工具函数（无 DOM 依赖，可独立单测） --------------------

export function resolveOrderedKeys(defaultKeys, savedKeys) {
  const base = Array.isArray(defaultKeys) ? defaultKeys.filter(Boolean) : [];
  if (!Array.isArray(savedKeys) || savedKeys.length === 0) {
    return [...base];
  }
  const baseSet = new Set(base);
  const seen = new Set();
  const result = [];
  for (const key of savedKeys) {
    if (baseSet.has(key) && !seen.has(key)) {
      seen.add(key);
      result.push(key);
    }
  }
  for (const key of base) {
    if (!seen.has(key)) {
      seen.add(key);
      result.push(key);
    }
  }
  return result;
}

export function computeMovedOrder(keys, targetKey, direction, visibleSet = null) {
  const list = Array.isArray(keys) ? [...keys] : [];
  const idx = list.indexOf(targetKey);
  if (idx < 0 || !direction) {
    return { changed: false, nextKeys: list };
  }
  const step = direction < 0 ? -1 : 1;
  let neighborIdx = idx + step;
  while (neighborIdx >= 0 && neighborIdx < list.length) {
    if (!visibleSet || visibleSet.has(list[neighborIdx])) {
      break;
    }
    neighborIdx += step;
  }
  if (neighborIdx < 0 || neighborIdx >= list.length) {
    return { changed: false, nextKeys: list };
  }
  const [moved] = list.splice(idx, 1);
  // 若目标向上移到 neighborIdx，原 neighborIdx 右移 1 位，直接插在 neighborIdx 之前；
  // 若目标向下移，删除 idx 后 neighborIdx 左移 1 位，插在 neighborIdx 之后即插入到 neighborIdx 位置。
  list.splice(neighborIdx, 0, moved);
  return { changed: true, nextKeys: list };
}

export function isOrderCustomized(defaultKeys, currentKeys) {
  if (!Array.isArray(defaultKeys) || !Array.isArray(currentKeys)) return false;
  if (defaultKeys.length !== currentKeys.length) return true;
  for (let i = 0; i < defaultKeys.length; i += 1) {
    if (defaultKeys[i] !== currentKeys[i]) return true;
  }
  return false;
}

function safeStorageGet(storage, key) {
  try {
    return storage?.getItem?.(key) ?? null;
  } catch {
    return null;
  }
}

function safeStorageSet(storage, key, value) {
  try {
    storage?.setItem?.(key, value);
  } catch {
    // 忽略隐私模式或配额异常
  }
}

export function readFullscreenPreference(settings, storage = typeof localStorage !== "undefined" ? localStorage : null) {
  if (settings && typeof settings.window_fullscreen === "boolean") {
    return settings.window_fullscreen;
  }
  if (settings && (settings.window_fullscreen === "true" || settings.window_fullscreen === "false")) {
    return settings.window_fullscreen === "true";
  }
  const raw = safeStorageGet(storage, FULLSCREEN_STORAGE_KEY);
  return raw === "true";
}

export function writeFullscreenPreference(
  isFullscreen,
  settings,
  storage = typeof localStorage !== "undefined" ? localStorage : null
) {
  const value = Boolean(isFullscreen);
  if (settings && typeof settings === "object") {
    settings.window_fullscreen = value;
  }
  safeStorageSet(storage, FULLSCREEN_STORAGE_KEY, value ? "true" : "false");
  return value;
}

function readAllLocalSectionOrders(storage) {
  const raw = safeStorageGet(storage, SECTION_ORDERS_STORAGE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readSectionOrderPreference(
  containerKey,
  settings,
  storage = typeof localStorage !== "undefined" ? localStorage : null
) {
  if (!containerKey) return null;
  const fromSettings = settings?.section_orders?.[containerKey];
  if (Array.isArray(fromSettings) && fromSettings.length > 0) {
    return fromSettings;
  }
  const localAll = readAllLocalSectionOrders(storage);
  const fromLocal = localAll[containerKey];
  if (Array.isArray(fromLocal) && fromLocal.length > 0) {
    return fromLocal;
  }
  return null;
}

export function writeSectionOrderPreference(
  containerKey,
  orderKeys,
  settings,
  storage = typeof localStorage !== "undefined" ? localStorage : null
) {
  if (!containerKey) return;
  const clean = Array.isArray(orderKeys) ? orderKeys.filter(Boolean) : [];
  if (settings && typeof settings === "object") {
    if (!settings.section_orders || typeof settings.section_orders !== "object" || Array.isArray(settings.section_orders)) {
      settings.section_orders = {};
    }
    if (clean.length > 0) {
      settings.section_orders[containerKey] = clean;
    } else {
      delete settings.section_orders[containerKey];
    }
  }
  const localAll = readAllLocalSectionOrders(storage);
  if (clean.length > 0) {
    localAll[containerKey] = clean;
  } else {
    delete localAll[containerKey];
  }
  safeStorageSet(storage, SECTION_ORDERS_STORAGE_KEY, JSON.stringify(localAll));
}

export function buildAutoCollapseId(containerKey, moduleKey) {
  const cleanContainer = String(containerKey || "tab").trim();
  const cleanModule = String(moduleKey || "sec").trim();
  return `auto_${cleanContainer}_${cleanModule}`;
}

export function readSectionCollapsedPreference(
  sectionId,
  defaultCollapsed = false,
  storage = typeof localStorage !== "undefined" ? localStorage : null
) {
  if (!sectionId) return Boolean(defaultCollapsed);
  const saved = safeStorageGet(storage, COLLAPSE_STORAGE_PREFIX + sectionId);
  if (saved !== null) {
    return saved === "true";
  }
  return Boolean(defaultCollapsed);
}

export function writeSectionCollapsedPreference(
  sectionId,
  collapsed,
  storage = typeof localStorage !== "undefined" ? localStorage : null
) {
  if (!sectionId) return;
  safeStorageSet(storage, COLLAPSE_STORAGE_PREFIX + sectionId, collapsed ? "true" : "false");
}

// -------------------- 模块上下文与 DOM 逻辑 --------------------

const layoutCtx = {
  modalEl: null,
  getSettings: () => ({}),
  saveSettings: () => {},
  onFullscreenChange: () => {},
  showToast: () => {},
  controllers: [],
  fullscreenBtn: null,
};

function unwrapDomElement(elOrJquery) {
  if (!elOrJquery) return null;
  if (typeof elOrJquery.get === "function") return elOrJquery.get(0) || null;
  if (elOrJquery[0] && elOrJquery[0].nodeType === 1) return elOrJquery[0];
  return elOrJquery.nodeType === 1 ? elOrJquery : null;
}

function getDirectSections(container) {
  return Array.from(container.children).filter(
    (child) => child.nodeType === 1 && child.classList.contains("st-chatu8-settings-section")
  );
}

function isSectionVisible(sectionEl) {
  if (!sectionEl) return false;
  if (sectionEl.hidden) return false;
  if (sectionEl.style && sectionEl.style.display === "none") return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const style = window.getComputedStyle(sectionEl);
      if (style && style.display === "none") return false;
    } catch {
      // 忽略异常
    }
  }
  return true;
}

function extractHeadingText(el) {
  if (!el) return "";
  return String(el.textContent || "")
    .replace(/\s+/g, " ")
    .trim();
}

function findDirectHeading(sectionEl) {
  for (const child of Array.from(sectionEl.children)) {
    if (child.tagName === "H3" || child.tagName === "H4") {
      return child;
    }
  }
  return null;
}

function findCustomHeaderDiv(sectionEl) {
  const firstEl = sectionEl.firstElementChild;
  if (!firstEl || firstEl.tagName !== "DIV") return null;
  if (
    firstEl.classList.contains("st-chatu8-section-header") ||
    firstEl.classList.contains("st-chatu8-lm-header") ||
    firstEl.classList.contains("st-chatu8-field") ||
    firstEl.classList.contains("st-chatu8-field-col") ||
    firstEl.classList.contains("st-chatu8-send-data-layout") ||
    firstEl.classList.contains("st-chatu8-flex-container")
  ) {
    return null;
  }
  const heading = Array.from(firstEl.children).find(
    (child) => child.tagName === "H3" || child.tagName === "H4"
  );
  if (!heading) return null;
  return { headerEl: firstEl, headingEl: heading };
}

function inferCompactSectionLabel(sectionEl) {
  if (sectionEl.querySelector(":scope > .st-chatu8-send-data-layout, :scope > .st-chatu8-flex-container")) {
    return "世界书与条目选择";
  }
  const firstSelectOrInput = sectionEl.querySelector("select[id], input[id], textarea[id]");
  const firstId = firstSelectOrInput?.id || "";
  if (/^AQT_|^UCP_/i.test(firstId)) {
    return "质量预设";
  }
  const firstLabel = sectionEl.querySelector(".st-chatu8-field > label, label");
  const labelText = extractHeadingText(firstLabel);
  if (labelText) {
    return labelText.length > 14 ? `${labelText.slice(0, 14)}…` : labelText;
  }
  return "功能模块";
}

function computeSectionBaseKey(sectionEl, index) {
  const sectionId = sectionEl.dataset?.sectionId || sectionEl.getAttribute("data-section-id");
  if (sectionId && sectionId.trim() && !sectionId.startsWith("auto_")) {
    return `sec:${sectionId.trim()}`;
  }
  if (sectionEl.id && sectionEl.id.trim()) {
    return `id:${sectionEl.id.trim()}`;
  }
  const customHeader = findCustomHeaderDiv(sectionEl);
  const headerHeading =
    sectionEl.querySelector(":scope > .st-chatu8-section-header .st-chatu8-section-title") ||
    sectionEl.querySelector(":scope > .st-chatu8-section-header h3, :scope > .st-chatu8-section-header h4") ||
    sectionEl.querySelector(":scope > .st-chatu8-lm-header h3, :scope > .st-chatu8-lm-header h4") ||
    customHeader?.headingEl ||
    findDirectHeading(sectionEl);
  const titleText = extractHeadingText(headerHeading);
  if (titleText) {
    return `title:${titleText}`;
  }
  const firstControl = sectionEl.querySelector("select[id], input[id], textarea[id]");
  if (firstControl?.id) {
    return `field:${firstControl.id}`;
  }
  return `idx:${index}`;
}

function createToggleSpan() {
  const toggleSpan = document.createElement("span");
  toggleSpan.className = "st-chatu8-section-toggle";
  toggleSpan.title = "点击折叠 / 展开";
  toggleSpan.innerHTML = '<i class="fa-solid fa-chevron-down st-chatu8-section-toggle-icon"></i>';
  return toggleSpan;
}

function createMoveControls(onMove) {
  const group = document.createElement("div");
  group.className = "st-chatu8-mod-move-group";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "调整模块顺序");

  const upBtn = document.createElement("button");
  upBtn.type = "button";
  upBtn.className = "st-chatu8-mod-move-btn";
  upBtn.dataset.dir = "-1";
  upBtn.title = "上移此模块";
  upBtn.setAttribute("aria-label", "上移此模块");
  upBtn.innerHTML = '<i class="fa-solid fa-arrow-up"></i>';

  const downBtn = document.createElement("button");
  downBtn.type = "button";
  downBtn.className = "st-chatu8-mod-move-btn";
  downBtn.dataset.dir = "1";
  downBtn.title = "下移此模块";
  downBtn.setAttribute("aria-label", "下移此模块");
  downBtn.innerHTML = '<i class="fa-solid fa-arrow-down"></i>';

  const handleClick = (dir) => (e) => {
    e.preventDefault();
    e.stopPropagation();
    onMove(dir);
  };

  upBtn.addEventListener("click", handleClick(-1));
  downBtn.addEventListener("click", handleClick(1));

  group.appendChild(upBtn);
  group.appendChild(downBtn);
  return { group, upBtn, downBtn };
}

function wrapRemainingChildrenIntoBody(sectionEl, headerEl) {
  let bodyEl = sectionEl.querySelector(":scope > .st-chatu8-section-body");
  if (!bodyEl) {
    bodyEl = document.createElement("div");
    bodyEl.className = "st-chatu8-section-body";
    const nodesToMove = [];
    let node = sectionEl.firstChild;
    while (node) {
      const next = node.nextSibling;
      if (node !== headerEl) {
        nodesToMove.push(node);
      }
      node = next;
    }
    for (const child of nodesToMove) {
      bodyEl.appendChild(child);
    }
    sectionEl.appendChild(bodyEl);
  }
  return bodyEl;
}

/**
 * 将任意 .st-chatu8-settings-section 统一升级为可折叠模块，并按需在标题栏右侧挂载 ↑ ↓ 位移按钮。
 */
function enhanceSectionCollapsibleAndOrder(sectionEl, { collapseId, onMove }) {
  const existingMoveGroup = sectionEl.querySelector(
    ":scope > .st-chatu8-section-header .st-chatu8-mod-move-group"
  );
  if (existingMoveGroup) {
    return {
      group: existingMoveGroup,
      upBtn: existingMoveGroup.querySelector('[data-dir="-1"]'),
      downBtn: existingMoveGroup.querySelector('[data-dir="1"]'),
    };
  }

  const moveControls = typeof onMove === "function" ? createMoveControls(onMove) : null;
  if (moveControls) {
    sectionEl.classList.add("st-chatu8-reorderable-section");
  }

  const wasNativeCollapsible = sectionEl.classList.contains("st-chatu8-collapsible-section");
  let headerEl = sectionEl.querySelector(":scope > .st-chatu8-section-header");

  if (wasNativeCollapsible && headerEl) {
    // 1) 原生可折叠模块（如固定提示词、提示词替换、LLM 折叠块）
    if (moveControls) {
      let rightBox = headerEl.querySelector(":scope > .st-chatu8-section-header-right");
      const toggleEl = headerEl.querySelector(":scope > .st-chatu8-section-toggle");
      if (!rightBox) {
        rightBox = document.createElement("div");
        rightBox.className = "st-chatu8-section-header-right";
        if (toggleEl) {
          headerEl.insertBefore(rightBox, toggleEl);
          rightBox.appendChild(moveControls.group);
          rightBox.appendChild(toggleEl);
        } else {
          rightBox.appendChild(moveControls.group);
          headerEl.appendChild(rightBox);
        }
      } else {
        rightBox.insertBefore(moveControls.group, rightBox.firstChild);
      }
    }
    return moveControls;
  }

  // 下面处理原本不可折叠的模块，统一升级为 .st-chatu8-collapsible-section
  const lmHeader = sectionEl.querySelector(":scope > .st-chatu8-lm-header");
  const customHeader = !lmHeader ? findCustomHeaderDiv(sectionEl) : null;
  const directHeading = !lmHeader && !customHeader ? findDirectHeading(sectionEl) : null;

  if (lmHeader) {
    // 2) LoraManager 节点管理面板
    headerEl = lmHeader;
    headerEl.classList.add("st-chatu8-section-header");
    const hEl = headerEl.querySelector(":scope > h3, :scope > h4");
    if (hEl) hEl.classList.add("st-chatu8-section-title");

    const badgeEl = headerEl.querySelector(":scope > .st-chatu8-lm-badge");
    const rightBox = document.createElement("div");
    rightBox.className = "st-chatu8-section-header-right";
    if (badgeEl) rightBox.appendChild(badgeEl);
    if (moveControls) rightBox.appendChild(moveControls.group);
    rightBox.appendChild(createToggleSpan());
    headerEl.appendChild(rightBox);

    wrapRemainingChildrenIntoBody(sectionEl, headerEl);
  } else if (customHeader) {
    // 3) 自带标题+操作按钮的 flex 顶栏（如 LLM API 配置、角色实时预览）
    headerEl = customHeader.headerEl;
    headerEl.classList.add("st-chatu8-section-header", "st-chatu8-custom-section-header");
    customHeader.headingEl.classList.add("st-chatu8-section-title");

    const extraChildren = Array.from(headerEl.children).filter(
      (child) => child !== customHeader.headingEl
    );
    const rightBox = document.createElement("div");
    rightBox.className = "st-chatu8-section-header-right";
    for (const extra of extraChildren) {
      rightBox.appendChild(extra);
    }
    if (moveControls) rightBox.appendChild(moveControls.group);
    rightBox.appendChild(createToggleSpan());
    headerEl.appendChild(rightBox);

    wrapRemainingChildrenIntoBody(sectionEl, headerEl);
  } else if (directHeading) {
    // 4) 普通带直接 <h3> / <h4> 的设置模块
    headerEl = document.createElement("div");
    headerEl.className = `st-chatu8-section-header ${
      directHeading.tagName === "H4" ? "is-sub-heading" : ""
    }`;
    directHeading.classList.add("st-chatu8-section-title");
    headerEl.appendChild(directHeading);

    const rightBox = document.createElement("div");
    rightBox.className = "st-chatu8-section-header-right";
    if (moveControls) rightBox.appendChild(moveControls.group);
    rightBox.appendChild(createToggleSpan());
    headerEl.appendChild(rightBox);

    sectionEl.insertBefore(headerEl, sectionEl.firstChild);
    wrapRemainingChildrenIntoBody(sectionEl, headerEl);
  } else {
    // 5) 无标题模块（如正/负面质量预设、世界书选择）
    headerEl = document.createElement("div");
    headerEl.className = "st-chatu8-section-header st-chatu8-compact-section-header";
    const titleEl = document.createElement("h4");
    titleEl.className = "st-chatu8-section-title st-chatu8-module-compact-title";
    titleEl.textContent = inferCompactSectionLabel(sectionEl);
    headerEl.appendChild(titleEl);

    const rightBox = document.createElement("div");
    rightBox.className = "st-chatu8-section-header-right";
    if (moveControls) rightBox.appendChild(moveControls.group);
    rightBox.appendChild(createToggleSpan());
    headerEl.appendChild(rightBox);

    sectionEl.insertBefore(headerEl, sectionEl.firstChild);
    wrapRemainingChildrenIntoBody(sectionEl, headerEl);
  }

  sectionEl.classList.add("st-chatu8-collapsible-section", "st-chatu8-auto-collapsible");

  const finalCollapseId = sectionEl.getAttribute("data-section-id") || collapseId;
  if (finalCollapseId) {
    sectionEl.setAttribute("data-section-id", finalCollapseId);
    if (typeof window !== "undefined" && typeof window.$ === "function") {
      try {
        window.$(sectionEl).data("section-id", finalCollapseId);
      } catch {
        // 忽略 jQuery 异常
      }
    }
    const shouldCollapse = readSectionCollapsedPreference(finalCollapseId, false);
    sectionEl.classList.toggle("is-collapsed", shouldCollapse);
  }

  return moveControls;
}

function discoverSectionContainers(modalEl) {
  const contentEl = modalEl.querySelector(".st-chatu8-content");
  if (!contentEl) return [];

  const found = [];
  const tabs = Array.from(contentEl.querySelectorAll(":scope > .st-chatu8-tab-content"));

  for (const tabEl of tabs) {
    const tabId = String(tabEl.id || "").replace(/^st-chatu8-tab-/, "");
    if (!tabId || SKIP_TAB_IDS.has(tabId)) continue;

    // 1) 子标签页容器（如角色管理、资料库）
    const subTabs = Array.from(tabEl.querySelectorAll(".st-chatu8-sub-tab-content"));
    subTabs.forEach((subEl, subIdx) => {
      const sections = getDirectSections(subEl);
      if (sections.length >= 1) {
        const subKey = subEl.id || `sub_${subIdx}`;
        found.push({
          containerKey: `${tabId}:${subKey}`,
          containerEl: subEl,
          reorderable: sections.length >= 2,
        });
      }
    });

    // 2) 直接挂载在 tabEl 下的 section（如 banana.html、send_data.html）
    const directTabSections = getDirectSections(tabEl);
    if (directTabSections.length >= 1) {
      found.push({
        containerKey: tabId,
        containerEl: tabEl,
        reorderable: directTabSections.length >= 2,
      });
      continue;
    }

    // 3) 常规包裹层 <div id="ch-tab-xxx">
    const wrappers = Array.from(tabEl.children).filter(
      (child) => child.nodeType === 1 && !child.classList.contains("st-chatu8-sub-tab-content")
    );
    for (const wrapper of wrappers) {
      const sections = getDirectSections(wrapper);
      if (sections.length >= 1) {
        found.push({
          containerKey: tabId,
          containerEl: wrapper,
          reorderable: sections.length >= 2,
        });
        break;
      }
    }
  }

  return found;
}

function createContainerController(containerKey, containerEl, reorderable) {
  const initialSections = getDirectSections(containerEl);
  const keyCounts = new Map();
  const keyToSection = new Map();
  const keyToControls = new Map();
  const defaultOrder = [];

  initialSections.forEach((sec, idx) => {
    let key = sec.dataset.chatu8ModKey || computeSectionBaseKey(sec, idx);
    const seenCount = keyCounts.get(key) || 0;
    keyCounts.set(key, seenCount + 1);
    if (seenCount > 0) {
      key = `${key}#${seenCount + 1}`;
    }
    sec.dataset.chatu8ModKey = key;
    defaultOrder.push(key);
    keyToSection.set(key, sec);
  });

  // 仅包含 1 个模块的标签页（如悬浮球、主题设置、图片缓存、发送数据）：仅升级为可折叠，不添加排序条
  if (!reorderable) {
    for (const key of defaultOrder) {
      const sec = keyToSection.get(key);
      enhanceSectionCollapsibleAndOrder(sec, {
        collapseId: buildAutoCollapseId(containerKey, key),
        onMove: null,
      });
    }
    return {
      containerKey,
      defaultOrder,
      syncFromPreference: () => {},
      updateButtonStates: () => {},
    };
  }

  // 底部「恢复本页默认顺序」条（仅当排序与默认不同时显示）
  let resetBar = containerEl.querySelector(":scope > .st-chatu8-order-reset-bar");
  if (!resetBar) {
    resetBar = document.createElement("div");
    resetBar.className = "st-chatu8-order-reset-bar";
    resetBar.style.display = "none";
    resetBar.innerHTML = `
      <button type="button" class="st-chatu8-order-reset-btn" title="将本页所有功能模块恢复为默认排列顺序">
        <i class="fa-solid fa-rotate-left"></i><span>恢复本页默认模块顺序</span>
      </button>
    `;
    containerEl.appendChild(resetBar);
  }

  const getCurrentOrder = () =>
    getDirectSections(containerEl)
      .map((sec) => sec.dataset.chatu8ModKey)
      .filter((k) => k && keyToSection.has(k));

  const updateButtonStates = () => {
    const sections = getDirectSections(containerEl).filter((s) => keyToSection.has(s.dataset.chatu8ModKey));
    const visibleSections = sections.filter(isSectionVisible);
    const firstVisible = visibleSections[0] || null;
    const lastVisible = visibleSections[visibleSections.length - 1] || null;

    for (const sec of sections) {
      const ctrl = keyToControls.get(sec.dataset.chatu8ModKey);
      if (!ctrl) continue;
      const isVis = isSectionVisible(sec);
      if (ctrl.upBtn) {
        ctrl.upBtn.disabled = !isVis || sec === firstVisible;
      }
      if (ctrl.downBtn) {
        ctrl.downBtn.disabled = !isVis || sec === lastVisible;
      }
    }

    const currentOrder = getCurrentOrder();
    const customized = isOrderCustomized(defaultOrder, currentOrder);
    resetBar.style.display = customized ? "flex" : "none";
    if (customized && containerEl.lastElementChild !== resetBar) {
      containerEl.appendChild(resetBar);
    }
  };

  const applyOrderToDom = (targetOrder, highlightKey = null) => {
    const resolved = resolveOrderedKeys(defaultOrder, targetOrder);
    const anchor = resetBar.parentElement === containerEl ? resetBar : null;
    for (const key of resolved) {
      const sec = keyToSection.get(key);
      if (!sec) continue;
      if (anchor) {
        containerEl.insertBefore(sec, anchor);
      } else {
        containerEl.appendChild(sec);
      }
    }
    updateButtonStates();

    if (highlightKey) {
      const movedSec = keyToSection.get(highlightKey);
      if (movedSec) {
        movedSec.classList.remove("st-chatu8-module-moved");
        void movedSec.offsetWidth;
        movedSec.classList.add("st-chatu8-module-moved");
        window.setTimeout(() => {
          movedSec.classList.remove("st-chatu8-module-moved");
        }, 520);
        try {
          movedSec.scrollIntoView({ block: "nearest", behavior: "smooth" });
        } catch {
          // 忽略低版本浏览器参数错误
        }
      }
    }
  };

  const moveSection = (key, direction) => {
    const currentOrder = getCurrentOrder();
    const visibleSet = new Set(
      getDirectSections(containerEl)
        .filter(isSectionVisible)
        .map((s) => s.dataset.chatu8ModKey)
    );
    const { changed, nextKeys } = computeMovedOrder(currentOrder, key, direction, visibleSet);
    if (!changed) return;

    applyOrderToDom(nextKeys, key);

    const settings = layoutCtx.getSettings?.();
    const customized = isOrderCustomized(defaultOrder, nextKeys);
    writeSectionOrderPreference(containerKey, customized ? nextKeys : [], settings);
    layoutCtx.saveSettings?.();
  };

  // 为每个模块统一启用可折叠 + ↑ ↓ 位移控件
  for (const key of defaultOrder) {
    const sec = keyToSection.get(key);
    const controls = enhanceSectionCollapsibleAndOrder(sec, {
      collapseId: buildAutoCollapseId(containerKey, key),
      onMove: (dir) => moveSection(key, dir),
    });
    if (controls) {
      keyToControls.set(key, controls);
    }
  }

  // 绑定恢复默认顺序按钮
  const resetBtn = resetBar.querySelector(".st-chatu8-order-reset-btn");
  if (resetBtn && !resetBtn.dataset.bound) {
    resetBtn.dataset.bound = "1";
    resetBtn.addEventListener("click", () => {
      applyOrderToDom(defaultOrder);
      const settings = layoutCtx.getSettings?.();
      writeSectionOrderPreference(containerKey, [], settings);
      layoutCtx.saveSettings?.();
      layoutCtx.showToast?.("已恢复本页默认模块顺序", "info");
    });
  }

  // 监听同容器内模块显隐切换（如 NovelAI 的氛围/角色参考区动态显示隐藏），及时更新 ↑ ↓ 禁用态
  let rafId = 0;
  const scheduleRefresh = () => {
    if (rafId) return;
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      updateButtonStates();
    });
  };

  if (typeof MutationObserver !== "undefined") {
    const observer = new MutationObserver(scheduleRefresh);
    for (const sec of initialSections) {
      observer.observe(sec, { attributes: true, attributeFilter: ["style", "class", "hidden"] });
    }
  }

  const syncFromPreference = () => {
    const settings = layoutCtx.getSettings?.();
    const saved = readSectionOrderPreference(containerKey, settings);
    applyOrderToDom(saved || defaultOrder);
  };

  syncFromPreference();

  return {
    containerKey,
    defaultOrder,
    syncFromPreference,
    updateButtonStates,
  };
}

// -------------------- 独立预览环境折叠点击兜底（无 jQuery 时启用） --------------------

function bindFallbackCollapseHandlerIfNoJquery(modalEl) {
  if (typeof window !== "undefined" && typeof window.$ === "function") {
    // 酒馆环境中 index.js 的 initCollapsibleSections 已绑定 $(document).on("click.chatu8Collapsible", ...)
    return;
  }
  if (modalEl.dataset.chatu8FallbackCollapseBound) return;
  modalEl.dataset.chatu8FallbackCollapseBound = "1";

  modalEl.addEventListener("click", (e) => {
    const header = e.target.closest(".st-chatu8-collapsible-section > .st-chatu8-section-header");
    if (!header) return;
    if (e.target.closest("button, select, input, a, .st-chatu8-preset-box-wrapper")) return;
    const sec = header.closest(".st-chatu8-collapsible-section");
    if (!sec) return;
    const nextCollapsed = !sec.classList.contains("is-collapsed");
    sec.classList.toggle("is-collapsed", nextCollapsed);
    const sid = sec.getAttribute("data-section-id");
    if (sid) {
      writeSectionCollapsedPreference(sid, nextCollapsed);
    }
  });
}

// -------------------- 全屏窗口控制 --------------------

function applyFullscreenUI(isFullscreen) {
  const modalEl = layoutCtx.modalEl;
  if (!modalEl) return;
  const active = Boolean(isFullscreen);
  modalEl.classList.toggle("st-chatu8-modal-fullscreen", active);

  const btn = layoutCtx.fullscreenBtn;
  if (btn) {
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
    btn.title = active ? "退出全屏（将记住此窗口模式）" : "全屏显示（将记住此窗口模式）";
    btn.innerHTML = active
      ? '<i class="fa-solid fa-compress"></i>'
      : '<i class="fa-solid fa-expand"></i>';
  }
}

function setupFullscreenButton(modalEl) {
  const headerEl = modalEl.querySelector(".st-chatu8-modal-header");
  const closeEl = modalEl.querySelector("#ch-settings-modal-close");
  if (!headerEl || !closeEl) return null;

  let actionsWrap = headerEl.querySelector(".st-chatu8-modal-header-actions");
  if (!actionsWrap) {
    actionsWrap = document.createElement("div");
    actionsWrap.className = "st-chatu8-modal-header-actions";
    headerEl.insertBefore(actionsWrap, closeEl);
    actionsWrap.appendChild(closeEl);
  }

  let fsBtn = actionsWrap.querySelector("#ch-settings-modal-fullscreen");
  if (!fsBtn) {
    fsBtn = document.createElement("button");
    fsBtn.type = "button";
    fsBtn.id = "ch-settings-modal-fullscreen";
    fsBtn.className = "st-chatu8-modal-fullscreen-btn";
    actionsWrap.insertBefore(fsBtn, closeEl);

    fsBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const next = !modalEl.classList.contains("st-chatu8-modal-fullscreen");
      const settings = layoutCtx.getSettings?.();
      writeFullscreenPreference(next, settings);
      layoutCtx.saveSettings?.();
      applyFullscreenUI(next);
      layoutCtx.onFullscreenChange?.(next);
      layoutCtx.showToast?.(
        next ? "已切换为全屏显示（已记住设置）" : "已恢复默认窗口大小（已记住设置）",
        "info"
      );
    });
  }

  return fsBtn;
}

// -------------------- 公共入口 --------------------

export function refreshWindowLayout() {
  if (!layoutCtx.modalEl) return;
  const settings = layoutCtx.getSettings?.();
  const isFs = readFullscreenPreference(settings);
  applyFullscreenUI(isFs);
  layoutCtx.onFullscreenChange?.(isFs);
  for (const ctrl of layoutCtx.controllers) {
    ctrl.syncFromPreference();
  }
}

export function initWindowLayout(settingsModalOrEl, options = {}) {
  const modalEl = unwrapDomElement(settingsModalOrEl);
  if (!modalEl) return;

  layoutCtx.modalEl = modalEl;
  if (typeof options.getSettings === "function") layoutCtx.getSettings = options.getSettings;
  if (typeof options.saveSettings === "function") layoutCtx.saveSettings = options.saveSettings;
  if (typeof options.onFullscreenChange === "function") layoutCtx.onFullscreenChange = options.onFullscreenChange;
  if (typeof options.showToast === "function") layoutCtx.showToast = options.showToast;

  // 1. 全屏切换按钮 + 恢复记忆状态
  layoutCtx.fullscreenBtn = setupFullscreenButton(modalEl);
  const initialFullscreen = readFullscreenPreference(layoutCtx.getSettings?.());
  applyFullscreenUI(initialFullscreen);

  // 2. 初始化各标签页模块折叠 + 排序控制器
  const containers = discoverSectionContainers(modalEl);
  layoutCtx.controllers = containers.map(({ containerKey, containerEl, reorderable }) =>
    createContainerController(containerKey, containerEl, reorderable)
  );

  // 3. 非 jQuery 环境兜底折叠点击事件
  bindFallbackCollapseHandlerIfNoJquery(modalEl);

  // 切换标签页时刷新可见模块的 ↑ ↓ 禁用状态
  if (!modalEl.dataset.chatu8LayoutTabBound) {
    modalEl.dataset.chatu8LayoutTabBound = "1";
    modalEl.addEventListener("click", (e) => {
      if (e.target.closest(".st-chatu8-nav-link, .st-chatu8-sub-nav-link")) {
        window.requestAnimationFrame(() => {
          for (const ctrl of layoutCtx.controllers) {
            ctrl.updateButtonStates();
          }
        });
      }
    });
  }
}
