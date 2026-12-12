/**
 * SD-WebUI 风格 ComfyUI 工作流参数可视化编辑模块
 * - 将任意 ComfyUI API JSON 自动归纳为移动端友好的 WebUI 分组卡片：
 *   采样参数 / 尺寸与画幅 / LoRA / 模型与编码器 / 提示词节点 / 其他节点
 * - 对接现有 objectInfo 缓存与实时 /object_info 拉取、占位符系统与 LoraManager LoRA 库
 */

import {
  LORA_MANAGER_NODE_TYPES,
  readNodeLoras,
  writeNodeLoras,
  normalizeLoraNameForManager,
  getLoraDisplayName,
  hydrateMountedRowThumb,
  openLoraManagerModal,
  createLoraPresetBar,
} from "./lora-manager.js";

export const PLACEHOLDER_SETTING_MAP = Object.freeze({
  "%steps%": { key: "comfyui_steps", domId: "comfyui_steps", type: "int", label: "生成步数" },
  "%cfg_scale%": { key: "cfg_comfyui", domId: "cfg_comfyui", type: "float", label: "CFG" },
  "%sampler_name%": { key: "comfyuisamplerName", domId: "comfyuisamplerName", type: "string", label: "采样器" },
  "%scheduler%": { key: "comfyui_scheduler", domId: "comfyui_scheduler", type: "string", label: "调度器" },
  "%width%": { key: "comfyui_width", domId: "comfyui_width", type: "int", label: "宽度" },
  "%height%": { key: "comfyui_height", domId: "comfyui_height", type: "int", label: "高度" },
  "%seed%": { key: "comfyui_seed", domId: "comfyui_seed", type: "int", label: "种子" },
  "%MODEL_NAME%": { key: "MODEL_NAME", domId: "MODEL_NAME", type: "string", label: "模型" },
  "%vae%": { key: "comfyui_vae", domId: "comfyui_vae", type: "string", label: "VAE" },
  "%clip%": { key: "comfyuiCLIPName", domId: "comfyuiCLIPName", type: "string", label: "CLIP" },
});

const PROTECTED_WORKFLOW_NAMES = new Set(["默认", "默认人物一致", "面部细化"]);

const SAMPLER_FALLBACKS = [
  "euler",
  "euler_cfg_pp",
  "euler_ancestral",
  "euler_ancestral_cfg_pp",
  "heun",
  "heunpp2",
  "dpm_2",
  "dpm_2_ancestral",
  "lms",
  "dpm_fast",
  "dpm_adaptive",
  "dpmpp_2s_ancestral",
  "dpmpp_sde",
  "dpmpp_sde_gpu",
  "dpmpp_2m",
  "dpmpp_2m_sde",
  "dpmpp_2m_sde_gpu",
  "dpmpp_3m_sde",
  "dpmpp_3m_sde_gpu",
  "ddpm",
  "lcm",
  "ipndm",
  "ipndm_v",
  "deis",
  "res_multistep",
  "res_multistep_cfg_pp",
  "gradient_estimation",
  "ddim",
  "uni_pc",
  "uni_pc_bh2",
];

const SCHEDULER_FALLBACKS = [
  "simple",
  "normal",
  "karras",
  "exponential",
  "sgm_uniform",
  "ddim_uniform",
  "beta",
  "linear_quadratic",
  "kl_optimal",
];

export const RESOLUTION_MP_PRESETS = Object.freeze([0.5, 1, 1.5, 2, 2.5, 3, 4]);

export const ASPECT_RATIO_PRESETS = Object.freeze([
  { id: "1:1", label: "1:1", sub: "方图", rw: 1, rh: 1 },
  { id: "3:4", label: "3:4", sub: "竖图", rw: 3, rh: 4 },
  { id: "4:3", label: "4:3", sub: "横图", rw: 4, rh: 3 },
  { id: "2:3", label: "2:3", sub: "竖图", rw: 2, rh: 3 },
  { id: "3:2", label: "3:2", sub: "横图", rw: 3, rh: 2 },
  { id: "9:16", label: "9:16", sub: "手机", rw: 9, rh: 16 },
  { id: "16:9", label: "16:9", sub: "宽屏", rw: 16, rh: 9 },
  { id: "1:2", label: "1:2", sub: "长竖", rw: 1, rh: 2 },
  { id: "2:1", label: "2:1", sub: "超宽", rw: 2, rh: 1 },
]);

const ONE_MP_CLASSIC_MAP = Object.freeze({
  "1:1": [1024, 1024],
  "3:4": [896, 1152],
  "4:3": [1152, 896],
  "2:3": [832, 1216],
  "3:2": [1216, 832],
  "9:16": [768, 1344],
  "16:9": [1344, 768],
  "1:2": [704, 1408],
  "2:1": [1408, 704],
});

export function computeResolutionForMpAndAspect(mp, rw, rh, align = 16) {
  const safeMp = Number.isFinite(Number(mp)) && Number(mp) > 0 ? Number(mp) : 1;
  const safeRw = Number.isFinite(Number(rw)) && Number(rw) > 0 ? Number(rw) : 1;
  const safeRh = Number.isFinite(Number(rh)) && Number(rh) > 0 ? Number(rh) : 1;
  const step = Math.max(8, Number.isFinite(Number(align)) && Number(align) >= 8 ? Number(align) : 16);

  const key = `${safeRw}:${safeRh}`;
  if (Math.abs(safeMp - 1) < 1e-6 && ONE_MP_CLASSIC_MAP[key] && 64 % step === 0) {
    const [w, h] = ONE_MP_CLASSIC_MAP[key];
    return {
      width: w,
      height: h,
      actualMp: Math.round(((w * h) / 1_000_000) * 100) / 100,
    };
  }

  const targetPixels = safeMp * 1024 * 1024;
  const rawW = Math.sqrt((targetPixels * safeRw) / safeRh);
  const rawH = Math.sqrt((targetPixels * safeRh) / safeRw);
  const width = Math.max(64, Math.round(rawW / step) * step);
  const height = Math.max(64, Math.round(rawH / step) * step);
  return {
    width,
    height,
    actualMp: Math.round(((width * height) / 1_000_000) * 100) / 100,
  };
}

export function detectClosestMpPreset(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 1;
  const curMp = (w * h) / (1024 * 1024);
  let best = RESOLUTION_MP_PRESETS[0];
  let bestDiff = Math.abs(curMp - best);
  for (const mp of RESOLUTION_MP_PRESETS) {
    const diff = Math.abs(curMp - mp);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = mp;
    }
  }
  return best;
}

export function getStepperDelta(inputName, bounds = null, schema = null, isInt = false) {
  const lower = String(inputName || "").toLowerCase();
  if (lower === "width" || lower === "height") {
    const rawStep = Number(bounds?.step || schema?.step);
    if (Number.isFinite(rawStep) && rawStep >= 8 && rawStep <= 64) {
      return rawStep;
    }
    return 16;
  }
  if (lower === "steps" || lower === "batch_size") return 1;
  if (lower === "denoise") return 0.05;
  if (bounds && Number.isFinite(Number(bounds.step)) && Number(bounds.step) > 0) {
    return Number(bounds.step);
  }
  if (schema && Number.isFinite(Number(schema.step)) && Number(schema.step) > 0) {
    return Number(schema.step);
  }
  return isInt ? 1 : 0.05;
}

const SECTION_META = [
  { key: "sampling", title: "采样参数", icon: "fa-solid fa-gear", defaultExpanded: true },
  { key: "resolution", title: "尺寸与画幅", icon: "fa-solid fa-up-right-and-down-left-from-center", defaultExpanded: true },
  { key: "lora", title: "LoRA", icon: "fa-solid fa-puzzle-piece", defaultExpanded: true },
  { key: "models", title: "模型与编码器", icon: "fa-solid fa-cubes", defaultExpanded: false },
  { key: "prompts", title: "提示词节点", icon: "fa-solid fa-comment-dots", defaultExpanded: false },
  { key: "other", title: "其他节点与高级参数", icon: "fa-solid fa-sliders", defaultExpanded: false },
];

const SAMPLER_CLASS_SET = new Set([
  "KSampler",
  "KSamplerAdvanced",
  "SamplerCustom",
  "SamplerCustomAdvanced",
  "KSamplerSelect",
  "BasicScheduler",
  "KarrasScheduler",
  "RandomNoise",
  "CFGGuider",
  "SplitSigmas",
]);

const SAMPLING_MODIFIER_SET = new Set([
  "ModelSamplingAuraFlow",
  "ModelSamplingSD3",
  "ModelSamplingFlux",
  "ModelSamplingDiscrete",
  "ModelSamplingContinuousEDM",
  "ModelSamplingContinuousV",
  "FluxGuidance",
  "CFGZeroStar",
  "FreeU",
  "FreeU_V2",
  "PerturbedAttentionGuidance",
  "SAG",
  "Mahiro",
]);

const RESOLUTION_CLASS_RE = /^(?:Empty.*Latent|SDXLEmptyLatentSizePicker|.*LatentSizePicker)/i;

const MODEL_LOADER_EXACT_SET = new Set([
  "CheckpointLoader",
  "CheckpointLoaderSimple",
  "unCLIPCheckpointLoader",
  "UNETLoader",
  "UnetLoaderGGUF",
  "VAELoader",
  "CLIPLoader",
  "CLIPLoaderGGUF",
  "DualCLIPLoader",
  "DualCLIPLoaderGGUF",
  "TripleCLIPLoader",
  "QuadrupleCLIPLoader",
  "MOSSImageUNETLoader",
  "MOSSImageCLIPLoader",
  "MOSSImageHFLoader",
  "MOSSImageHFDiTLoader",
  "MOSSImageHFTextEncoderLoader",
  "MOSSImageHFVAELoader",
  "ControlNetLoader",
  "DiffControlNetLoader",
  "UpscaleModelLoader",
  "ModelPatchLoader",
  "CLIPVisionLoader",
  "IPAdapterModelLoader",
  "StyleModelLoader",
  "GLIGENLoader",
]);

const PROMPT_CLASS_RE = /^(?:CLIPTextEncode|TextEncode|WeiLinPromptUI|ShowText|StringLiteral|BNK_CLIPTextEncode|ADE_)/i;

// -------------------- 纯逻辑函数（无 DOM 依赖，可独立单测） --------------------

export function isConnectionValue(val) {
  return (
    Array.isArray(val) &&
    val.length === 2 &&
    (typeof val[0] === "string" || typeof val[0] === "number") &&
    typeof val[1] === "number"
  );
}

export function isPlaceholderValue(val) {
  if (typeof val !== "string") return false;
  return /^%[A-Za-z0-9_]+%$/.test(val.trim());
}

export function extractInputSchema(objectInfo, classType, inputName) {
  const nodeDef = objectInfo && typeof objectInfo === "object" ? objectInfo[classType] : null;
  const inputDefObj = nodeDef?.input || {};
  const rawDef =
    inputDefObj.required?.[inputName] ??
    inputDefObj.optional?.[inputName] ??
    null;

  if (!rawDef) {
    return { kind: "unknown" };
  }

  const typeOrChoices = Array.isArray(rawDef) ? rawDef[0] : rawDef;
  const config =
    Array.isArray(rawDef) && rawDef[1] && typeof rawDef[1] === "object"
      ? rawDef[1]
      : {};

  // 兼容经典 [["a", "b"], cfg] 与新版 ComfyUI v3 ["COMBO", { options: [...] }]
  if (Array.isArray(typeOrChoices)) {
    return {
      kind: "combo",
      options: typeOrChoices.map((v) => String(v)),
      default: config.default,
      tooltip: config.tooltip,
    };
  }

  if (typeOrChoices === "COMBO" && Array.isArray(config.options)) {
    return {
      kind: "combo",
      options: config.options.map((v) => String(v)),
      default: config.default,
      tooltip: config.tooltip,
    };
  }

  switch (typeOrChoices) {
    case "INT":
      return {
        kind: "int",
        min: typeof config.min === "number" ? config.min : undefined,
        max: typeof config.max === "number" ? config.max : undefined,
        step: typeof config.step === "number" && config.step > 0 ? config.step : 1,
        default: typeof config.default === "number" ? config.default : undefined,
        tooltip: config.tooltip,
      };
    case "FLOAT":
      return {
        kind: "float",
        min: typeof config.min === "number" ? config.min : undefined,
        max: typeof config.max === "number" ? config.max : undefined,
        step: typeof config.step === "number" && config.step > 0 ? config.step : 0.05,
        default: typeof config.default === "number" ? config.default : undefined,
        tooltip: config.tooltip,
      };
    case "BOOLEAN":
      return {
        kind: "boolean",
        default: typeof config.default === "boolean" ? config.default : undefined,
        tooltip: config.tooltip,
      };
    case "STRING":
      return {
        kind: "string",
        multiline: Boolean(config.multiline),
        default: typeof config.default === "string" ? config.default : undefined,
        tooltip: config.tooltip,
      };
    default:
      return { kind: "unknown", tooltip: config.tooltip };
  }
}

function ceilNice(val, stepUnit) {
  if (!Number.isFinite(val) || val <= 0) return stepUnit;
  return Math.ceil(val / stepUnit) * stepUnit;
}

export function computeSliderBounds(inputName, schema = {}, currentValue) {
  const lower = String(inputName || "").toLowerCase();
  if (lower === "seed" || lower === "noise_seed") {
    return null;
  }

  const parsedCurrent = Number(currentValue);
  const val = Number.isFinite(parsedCurrent)
    ? parsedCurrent
    : Number.isFinite(Number(schema?.default))
      ? Number(schema.default)
      : 0;

  if (lower === "steps") {
    return {
      min: 1,
      max: Math.max(100, ceilNice(val, 10)),
      step: 1,
    };
  }

  if (lower === "cfg" || lower === "cfg_scale") {
    const hasFineDecimal = Number.isFinite(val) && Math.abs((val * 2) - Math.round(val * 2)) > 0.01;
    return {
      min: 0,
      max: Math.max(20, ceilNice(val, 5)),
      step: hasFineDecimal ? 0.1 : 0.5,
    };
  }

  if (lower === "denoise") {
    return {
      min: 0,
      max: Math.max(1, val),
      step: 0.01,
    };
  }

  if (lower === "shift") {
    return {
      min: 0,
      max: Math.max(10, ceilNice(val, 2)),
      step: 0.1,
    };
  }

  if (lower === "guidance") {
    return {
      min: 0,
      max: Math.max(15, ceilNice(val, 5)),
      step: 0.1,
    };
  }

  if (lower === "width" || lower === "height") {
    const step = schema?.step && schema.step >= 8 ? schema.step : 16;
    return {
      min: Math.min(256, val > 0 ? val : 256),
      max: Math.max(2048, ceilNice(val, 256)),
      step,
    };
  }

  if (lower === "strength_model" || lower === "strength_clip") {
    return {
      min: -0.5,
      max: 1.5,
      step: 0.05,
      lockRange: true,
    };
  }

  if (
    lower === "strength" ||
    lower === "weight" ||
    lower === "image_strength"
  ) {
    return {
      min: Math.min(-2, val),
      max: Math.max(2, val),
      step: 0.05,
    };
  }

  if (lower === "batch_size") {
    return {
      min: 1,
      max: Math.max(8, val),
      step: 1,
    };
  }

  const kind =
    schema?.kind === "int" || schema?.kind === "float"
      ? schema.kind
      : typeof currentValue === "number"
        ? Number.isInteger(currentValue)
          ? "int"
          : "float"
        : "unknown";

  if (kind !== "int" && kind !== "float") {
    return null;
  }

  const hasMin = typeof schema?.min === "number" && Number.isFinite(schema.min);
  const hasMax = typeof schema?.max === "number" && Number.isFinite(schema.max);

  if (hasMin && hasMax) {
    const span = schema.max - schema.min;
    if (span <= 0) return null;
    if (span <= 1000) {
      const defaultStep = kind === "int" ? 1 : span <= 2 ? 0.01 : 0.05;
      return {
        min: Math.min(schema.min, val),
        max: Math.max(schema.max, val),
        step: schema.step && schema.step > 0 ? schema.step : defaultStep,
      };
    }
    if (span > 1e6) {
      return null;
    }
  }

  // 范围未知或跨度较大（1000..1e6）时，按当前值构造实用局部范围
  if (kind === "int") {
    const baseMax = val > 0 ? Math.max(100, ceilNice(val * 2, 10)) : 100;
    const baseMin = hasMin ? schema.min : val < 0 ? val * 2 : 0;
    return {
      min: Math.min(baseMin, val),
      max: Math.max(baseMax, val),
      step: 1,
    };
  }

  const baseFloatMax = val > 1 ? Math.max(10, ceilNice(val * 2, 1)) : 2;
  const baseFloatMin = hasMin ? schema.min : val < 0 ? -Math.max(2, Math.abs(val) * 2) : 0;
  return {
    min: Math.min(baseFloatMin, val),
    max: Math.max(baseFloatMax, val),
    step: schema?.step && schema.step > 0 ? schema.step : 0.05,
  };
}

function isLoraNodeClass(classType) {
  if (!classType) return false;
  if (Object.prototype.hasOwnProperty.call(LORA_MANAGER_NODE_TYPES, classType)) return true;
  if (/LoraLoader|LoRALoader|Power Lora Loader/i.test(classType)) return true;
  return false;
}

function classifySingleNode(nodeId, nodeData, objectInfo = {}) {
  const classType = String(nodeData?.class_type || "");
  const inputs = nodeData?.inputs && typeof nodeData.inputs === "object" ? nodeData.inputs : {};
  const editableKeys = Object.keys(inputs).filter((k) => !isConnectionValue(inputs[k]));

  if (Object.prototype.hasOwnProperty.call(LORA_MANAGER_NODE_TYPES, classType)) {
    return { category: "lora", role: "lora_manager", editableKeys };
  }

  if (isLoraNodeClass(classType)) {
    return { category: "lora", role: "lora_standard", editableKeys };
  }

  if (SAMPLER_CLASS_SET.has(classType)) {
    return { category: "sampling", role: "sampler", editableKeys };
  }

  if (SAMPLING_MODIFIER_SET.has(classType)) {
    return { category: "sampling", role: "sampling_modifier", editableKeys };
  }

  // 通用采样节点启发式：包含 primitive steps 且含 cfg / sampler_name / scheduler
  if (
    Object.prototype.hasOwnProperty.call(inputs, "steps") &&
    !isConnectionValue(inputs.steps) &&
    (Object.prototype.hasOwnProperty.call(inputs, "cfg") ||
      Object.prototype.hasOwnProperty.call(inputs, "sampler_name") ||
      Object.prototype.hasOwnProperty.call(inputs, "scheduler"))
  ) {
    return { category: "sampling", role: "sampler", editableKeys };
  }

  const hasWidth = Object.prototype.hasOwnProperty.call(inputs, "width") && !isConnectionValue(inputs.width);
  const hasHeight = Object.prototype.hasOwnProperty.call(inputs, "height") && !isConnectionValue(inputs.height);
  if (RESOLUTION_CLASS_RE.test(classType) || (hasWidth && hasHeight && !/Layout|Crop|Resize|Scale/i.test(classType))) {
    return { category: "resolution", role: "latent_size", editableKeys };
  }

  if (
    MODEL_LOADER_EXACT_SET.has(classType) ||
    (/(?:Checkpoint|UNET|Unet|DiffusionModel|CLIP|VAE|ControlNet|Upscale|ModelPatch|IPAdapter).*Loader/i.test(classType) &&
      editableKeys.length > 0)
  ) {
    return { category: "models", role: "model_loader", editableKeys };
  }

  const promptVal = inputs.text ?? inputs.prompt;
  if (
    PROMPT_CLASS_RE.test(classType) ||
    (typeof promptVal === "string" && (promptVal.includes("%prompt%") || promptVal.includes("%negative_prompt%")))
  ) {
    return { category: "prompts", role: "prompt_node", editableKeys };
  }

  // 既不是 LoRA，也没有任何非连线参数（如 VAEDecode） -> 跳过杂项渲染，只计入总节点数
  if (editableKeys.length === 0) {
    return { category: null, role: "passthrough", editableKeys: [] };
  }

  // 确保 objectInfo 可选参数也被保留逻辑知悉（未配置在 node.inputs 中的不强制展开以免 clutter）
  void objectInfo;
  return { category: "other", role: "other", editableKeys };
}

function compareNodeIds(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return String(a).localeCompare(String(b));
}

export function classifyWorkflowForWebUI(workflowObj, objectInfo = {}) {
  const sections = {
    sampling: [],
    resolution: [],
    lora: [],
    models: [],
    prompts: [],
    other: [],
  };
  const connections = [];
  let nodeCount = 0;
  let skippedCount = 0;

  if (!workflowObj || typeof workflowObj !== "object" || Array.isArray(workflowObj)) {
    return { sections, connections, nodeCount: 0, skippedCount: 0 };
  }

  const sortedIds = Object.keys(workflowObj).sort(compareNodeIds);

  for (const nodeId of sortedIds) {
    const nodeData = workflowObj[nodeId];
    if (!nodeData || typeof nodeData !== "object") continue;
    nodeCount++;
    if (nodeData._skip) skippedCount++;

    const inputs = nodeData.inputs && typeof nodeData.inputs === "object" ? nodeData.inputs : {};
    for (const [inputKey, val] of Object.entries(inputs)) {
      if (isConnectionValue(val)) {
        connections.push({
          from: String(val[0]),
          fromOutput: val[1],
          to: String(nodeId),
          toInput: inputKey,
        });
      }
    }

    const { category, role, editableKeys } = classifySingleNode(nodeId, nodeData, objectInfo);
    if (!category) continue;

    sections[category].push({
      id: String(nodeId),
      classType: nodeData.class_type || "未知",
      title: nodeData._meta?.title || nodeData.class_type || `节点 #${nodeId}`,
      role,
      isSkipped: Boolean(nodeData._skip),
      editableKeys,
      rawNode: nodeData,
    });
  }

  // sampling 分组内保证主采样节点（sampler）排在修饰节点（sampling_modifier）之前
  sections.sampling.sort((a, b) => {
    const aOrder = a.role === "sampler" ? 0 : 1;
    const bOrder = b.role === "sampler" ? 0 : 1;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return compareNodeIds(a.id, b.id);
  });

  // lora 分组内保持 LoraManager 节点优先，随后标准节点按 ID 排序
  sections.lora.sort((a, b) => {
    const aOrder = a.role === "lora_manager" ? 0 : 1;
    const bOrder = b.role === "lora_manager" ? 0 : 1;
    if (aOrder !== bOrder) return aOrder - bOrder;
    return compareNodeIds(a.id, b.id);
  });

  return { sections, connections, nodeCount, skippedCount };
}

function resolveDisplayValue(rawValue, settings = {}) {
  if (typeof rawValue === "string" && isPlaceholderValue(rawValue)) {
    const mapping = PLACEHOLDER_SETTING_MAP[rawValue.trim()];
    if (mapping && settings && settings[mapping.key] !== undefined && settings[mapping.key] !== "") {
      return settings[mapping.key];
    }
  }
  return rawValue;
}

function stripExtAndPath(fileStr) {
  const s = String(fileStr || "").replace(/\\/g, "/");
  const lastSlash = s.lastIndexOf("/");
  const base = lastSlash >= 0 ? s.slice(lastSlash + 1) : s;
  return base.replace(/\.(?:safetensors|ckpt|pt|bin|gguf)$/i, "");
}

export function buildSectionSummary(sectionKey, nodes, workflowObj, settings = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return "无";
  }

  if (sectionKey === "sampling") {
    const primary =
      nodes.find((n) => n.role === "sampler" && !n.isSkipped) ||
      nodes.find((n) => n.role === "sampler") ||
      nodes[0];
    const inputs = primary?.rawNode?.inputs || {};
    const parts = [];
    if (inputs.steps !== undefined && !isConnectionValue(inputs.steps)) {
      const stepsVal = resolveDisplayValue(inputs.steps, settings);
      parts.push(`${stepsVal}步`);
    }
    if (inputs.cfg !== undefined && !isConnectionValue(inputs.cfg)) {
      const cfgVal = resolveDisplayValue(inputs.cfg, settings);
      parts.push(`cfg${cfgVal}`);
    }
    if (inputs.sampler_name !== undefined && !isConnectionValue(inputs.sampler_name)) {
      const samplerVal = resolveDisplayValue(inputs.sampler_name, settings);
      parts.push(String(samplerVal));
    }
    return parts.join(" ") || `${nodes.length} 个采样节点`;
  }

  if (sectionKey === "resolution") {
    const primary = nodes.find((n) => !n.isSkipped) || nodes[0];
    const inputs = primary?.rawNode?.inputs || {};
    const w = resolveDisplayValue(inputs.width, settings);
    const h = resolveDisplayValue(inputs.height, settings);
    const batch = inputs.batch_size !== undefined ? Number(inputs.batch_size) : 1;
    if (w !== undefined && h !== undefined) {
      return batch > 1 ? `${w}×${h} ×${batch}` : `${w}×${h}`;
    }
    return `${nodes.length} 个尺寸节点`;
  }

  if (sectionKey === "lora") {
    let activeCount = 0;
    for (const n of nodes) {
      if (n.role === "lora_manager") {
        if (n.isSkipped) continue;
        const entries = readNodeLoras(n.rawNode);
        activeCount += entries.filter((item) => item.active !== false).length;
      } else if (!n.isSkipped) {
        activeCount += 1;
      }
    }
    return `${activeCount} 个启用`;
  }

  if (sectionKey === "models") {
    const preferred =
      nodes.find((n) => !n.isSkipped && /Checkpoint|UNET|Unet|Diffusion/i.test(n.classType)) ||
      nodes.find((n) => !n.isSkipped) ||
      nodes[0];
    const inputs = preferred?.rawNode?.inputs || {};
    const rawModel =
      inputs.ckpt_name ??
      inputs.unet_name ??
      inputs.model_name ??
      inputs.clip_name ??
      inputs.vae_name;
    if (rawModel && !isConnectionValue(rawModel)) {
      const resolved = resolveDisplayValue(rawModel, settings);
      const short = stripExtAndPath(resolved);
      if (short) {
        return short.length > 22 ? `${short.slice(0, 20)}...` : short;
      }
    }
    return `${nodes.length} 个模型节点`;
  }

  if (sectionKey === "prompts") {
    return `${nodes.length} 个文本节点`;
  }

  return `${nodes.length} 个节点`;
}

export function resolveNegativeOneSeedsInWorkflow(workflowObj, seedGenerator) {
  if (!workflowObj || typeof workflowObj !== "object") return 0;
  const gen =
    typeof seedGenerator === "function"
      ? seedGenerator
      : () => Math.floor(Math.random() * 1e10);
  let replaced = 0;
  for (const node of Object.values(workflowObj)) {
    if (!node || typeof node !== "object" || !node.inputs || typeof node.inputs !== "object") {
      continue;
    }
    for (const key of ["seed", "noise_seed"]) {
      if (!Object.prototype.hasOwnProperty.call(node.inputs, key)) continue;
      const val = node.inputs[key];
      if (val === -1 || (typeof val === "string" && val.trim() === "-1")) {
        node.inputs[key] = Number(gen());
        replaced++;
      }
    }
  }
  return replaced;
}

// -------------------- 模块运行时状态与工具 --------------------

let wfModuleCtx = {
  getSettings: () => ({}),
  saveSettings: () => {},
  getComfyUrl: () => "http://127.0.0.1:8188",
  getObjectInfo: async () => ({}),
  getFallbackCache: async () => ({}),
  saveFullComfyCache: async () => {},
  checkNodeSkippable: () => ({ canSkip: true, supportsTypeMatch: false }),
  stylInput: async (msg, def = "") => (typeof window !== "undefined" ? window.prompt(msg, def) : def),
  stylishConfirm: async (msg) => (typeof window !== "undefined" ? window.confirm(msg) : true),
  openOriginalVisualizer: null,
  placeholderMap: [],
  showToast: () => {},
};

const wfUiState = {
  initialized: false,
  modalOpen: false,
  originalSnapshotStr: "",
  originalWorkflow: null,
  workingWorkflow: null,
  objectInfo: {},
  fallbackCache: {},
  loraNameCache: [],
  loraApiCacheByUrl: new Map(),
  selectedLmNodeId: null,
  selectedMpByNode: new Map(),
  pendingSettingOverrides: {},
  lastFixedSeedByField: new Map(),
  sectionExpanded: {
    sampling: true,
    resolution: true,
    lora: true,
    models: false,
    prompts: false,
    other: false,
  },
  isFetchingObjectInfo: false,
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getNormalizedComfyUrl() {
  const raw = wfModuleCtx.getComfyUrl?.() || "http://127.0.0.1:8188";
  return String(raw).trim().replace(/\/+$/, "") || "http://127.0.0.1:8188";
}

function deepCloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function isWorkflowDirty() {
  if (!wfUiState.workingWorkflow) return false;
  if (Object.keys(wfUiState.pendingSettingOverrides).length > 0) return true;
  try {
    return JSON.stringify(wfUiState.workingWorkflow) !== wfUiState.originalSnapshotStr;
  } catch {
    return true;
  }
}

function getEffectiveValue(rawValue) {
  if (typeof rawValue === "string" && isPlaceholderValue(rawValue)) {
    const trimmed = rawValue.trim();
    const mapping = PLACEHOLDER_SETTING_MAP[trimmed];
    if (mapping) {
      if (Object.prototype.hasOwnProperty.call(wfUiState.pendingSettingOverrides, mapping.key)) {
        return {
          value: wfUiState.pendingSettingOverrides[mapping.key],
          placeholder: trimmed,
          mapping,
        };
      }
      const settings = wfModuleCtx.getSettings?.() || {};
      if (settings[mapping.key] !== undefined && settings[mapping.key] !== "") {
        return {
          value: settings[mapping.key],
          placeholder: trimmed,
          mapping,
        };
      }
    }
    return { value: rawValue, placeholder: trimmed, mapping: mapping || null };
  }
  return { value: rawValue, placeholder: null, mapping: null };
}

function formatSliderRangeFill(rangeEl) {
  if (!rangeEl) return;
  const min = Number(rangeEl.min);
  const max = Number(rangeEl.max);
  const val = Number(rangeEl.value);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    rangeEl.style.setProperty("--wfui-pct", "0%");
    return;
  }
  const pct = Math.max(0, Math.min(100, ((val - min) / (max - min)) * 100));
  rangeEl.style.setProperty("--wfui-pct", `${pct.toFixed(2)}%`);
}

function collectKnownLoraNames() {
  const set = new Set();
  const addList = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === "string" && item.trim()) {
        set.add(normalizeLoraNameForManager(item));
      } else if (item && typeof item === "object") {
        const cand = item.relative_path || item.file_name || item.model_name;
        if (cand) set.add(normalizeLoraNameForManager(cand));
      }
    }
  };

  addList(extractInputSchema(wfUiState.objectInfo, "LoraLoader", "lora_name").options);
  addList(extractInputSchema(wfUiState.objectInfo, "LoraLoaderModelOnly", "lora_name").options);
  addList(wfUiState.fallbackCache?.loras);

  const apiList = wfUiState.loraApiCacheByUrl.get(getNormalizedComfyUrl());
  addList(apiList);

  // 当前工作流里已经出现的也纳入建议
  if (wfUiState.workingWorkflow) {
    for (const node of Object.values(wfUiState.workingWorkflow)) {
      if (!node || typeof node !== "object") continue;
      if (Object.prototype.hasOwnProperty.call(LORA_MANAGER_NODE_TYPES, node.class_type)) {
        for (const entry of readNodeLoras(node)) {
          set.add(entry.name);
        }
      } else if (typeof node.inputs?.lora_name === "string" && node.inputs.lora_name.trim()) {
        set.add(normalizeLoraNameForManager(node.inputs.lora_name));
      }
    }
  }

  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

async function ensureLoraListLoadedFromApi(force = false) {
  const baseUrl = getNormalizedComfyUrl();
  if (!force && wfUiState.loraApiCacheByUrl.has(baseUrl)) {
    return wfUiState.loraApiCacheByUrl.get(baseUrl);
  }
  try {
    const res = await fetch(`${baseUrl}/api/lm/loras/list?page=1&page_size=200&sort_by=name`);
    if (!res.ok) return [];
    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    const names = items
      .map((it) => {
        if (it.folder && it.file_name) return normalizeLoraNameForManager(`${it.folder}/${it.file_name}`);
        return normalizeLoraNameForManager(it.file_name || it.model_name || "");
      })
      .filter(Boolean);
    wfUiState.loraApiCacheByUrl.set(baseUrl, names);
    return names;
  } catch {
    return [];
  }
}

function getComboOptionsWithFallbacks(inputName, schema) {
  if (schema?.options && schema.options.length > 0) {
    return schema.options;
  }
  const lower = String(inputName || "").toLowerCase();
  if (lower === "sampler_name" || lower === "sampler") {
    const cached = Array.isArray(wfUiState.fallbackCache?.samplers) ? wfUiState.fallbackCache.samplers : [];
    return cached.length > 0 ? cached : SAMPLER_FALLBACKS;
  }
  if (lower === "scheduler") {
    const cached = Array.isArray(wfUiState.fallbackCache?.schedulers) ? wfUiState.fallbackCache.schedulers : [];
    return cached.length > 0 ? cached : SCHEDULER_FALLBACKS;
  }
  if (lower === "ckpt_name" || lower === "unet_name") {
    const models = Array.isArray(wfUiState.fallbackCache?.models) ? wfUiState.fallbackCache.models : [];
    return models
      .map((m) => {
        const val = typeof m === "string" ? m : m?.value;
        if (!val) return "";
        if (lower === "unet_name" && /^UNet:\s*/i.test(val)) return val.replace(/^UNet:\s*/i, "");
        return val;
      })
      .filter(Boolean);
  }
  if (lower === "vae_name" || lower === "vae") {
    return Array.isArray(wfUiState.fallbackCache?.vaes) ? wfUiState.fallbackCache.vaes : [];
  }
  if (lower === "clip_name" || lower === "clip_name1" || lower === "clip_name2") {
    return Array.isArray(wfUiState.fallbackCache?.CLIPs) ? wfUiState.fallbackCache.CLIPs : [];
  }
  if (lower === "lora_name") {
    const known = collectKnownLoraNames();
    return known;
  }
  return [];
}

function getFriendlyFieldLabel(inputName, classType = "") {
  const lower = String(inputName || "").toLowerCase();
  switch (lower) {
    case "steps":
      return "步数 Steps";
    case "cfg":
    case "cfg_scale":
      return "CFG";
    case "sampler_name":
    case "sampler":
      return "采样器";
    case "scheduler":
      return "调度器";
    case "denoise":
      return "重绘幅度 Denoise";
    case "seed":
    case "noise_seed":
      return "种子 (-1 = 随机)";
    case "shift":
      if (classType === "ModelSamplingAuraFlow") return "Shift (AuraFlow)";
      if (classType === "ModelSamplingSD3") return "Shift (SD3)";
      if (classType === "ModelSamplingFlux") return "Shift (Flux)";
      return "Shift";
    case "guidance":
      return "引导强度 Guidance";
    case "width":
      return "宽度 Width";
    case "height":
      return "高度 Height";
    case "batch_size":
      return "生成批次 Batch Size";
    case "lora_name":
      return "LoRA 模型";
    case "strength_model":
      return "模型权重";
    case "strength_clip":
      return "CLIP 权重";
    case "ckpt_name":
      return "主模型 Checkpoint";
    case "unet_name":
      return "UNet 扩散模型";
    case "vae_name":
      return "VAE 模型";
    case "clip_name":
      return "CLIP 文本编码器";
    case "clip_name1":
      return "CLIP 1";
    case "clip_name2":
      return "CLIP 2";
    case "text":
      return "文本 Text";
    case "prompt":
      return "提示词 Prompt";
    case "filename_prefix":
      return "文件名前缀";
    default:
      return inputName;
  }
}

// -------------------- 占位符选择菜单 --------------------

function closePlaceholderPopover() {
  const old = document.querySelector(".st-chatu8-wfui-ph-menu");
  if (old) old.remove();
}

function openPlaceholderPopover(anchorBtn, inputName, currentRawValue, schema, onApplyValue) {
  closePlaceholderPopover();

  const menu = document.createElement("div");
  menu.className = "st-chatu8-wfui-ph-menu";

  const isPlaceholder = isPlaceholderValue(currentRawValue);
  if (isPlaceholder) {
    const resolved = getEffectiveValue(currentRawValue).value;
    const detachItem = document.createElement("button");
    detachItem.type = "button";
    detachItem.className = "st-chatu8-wfui-ph-item is-detach";
    detachItem.innerHTML = `
      <span class="ph-code"><i class="fa-solid fa-link-slash"></i> 转为工作流固定值</span>
      <span class="ph-label">写入具体值 (${escapeHtml(String(resolved ?? ""))}) 并断开全局联动</span>
    `;
    detachItem.addEventListener("click", (e) => {
      e.stopPropagation();
      let concreteVal = resolved;
      if (isPlaceholderValue(concreteVal)) {
        concreteVal = schema?.default ?? "";
      }
      if (schema?.kind === "int") concreteVal = parseInt(concreteVal, 10) || 0;
      if (schema?.kind === "float") concreteVal = parseFloat(concreteVal) || 0;
      onApplyValue(concreteVal, { detachPlaceholder: true });
      closePlaceholderPopover();
    });
    menu.appendChild(detachItem);
  }

  const list = Array.isArray(wfModuleCtx.placeholderMap) && wfModuleCtx.placeholderMap.length > 0
    ? wfModuleCtx.placeholderMap
    : Object.entries(PLACEHOLDER_SETTING_MAP).map(([ph, info]) => ({
        placeholder: ph,
        label: info.label,
        matchKeys: [info.key],
      }));

  const lowerName = String(inputName || "").toLowerCase();
  list.forEach((item) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const isRec = Array.isArray(item.matchKeys) &&
      item.matchKeys.some((k) => lowerName === k.toLowerCase() || lowerName.includes(k.toLowerCase()));
    btn.className = `st-chatu8-wfui-ph-item${isRec ? " is-recommended" : ""}`;
    btn.innerHTML = `
      <span class="ph-code">${escapeHtml(item.placeholder)}</span>
      <span class="ph-label">${escapeHtml(item.label || "")}</span>
    `;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onApplyValue(item.placeholder, { bindPlaceholder: true });
      closePlaceholderPopover();
    });
    menu.appendChild(btn);
  });

  document.body.appendChild(menu);

  const rect = anchorBtn.getBoundingClientRect();
  const menuW = Math.min(260, window.innerWidth - 20);
  const menuH = Math.min(320, menu.scrollHeight || 320);
  let left = rect.right - menuW;
  let top = rect.bottom + 6;
  if (left < 10) left = 10;
  if (left + menuW > window.innerWidth - 10) left = window.innerWidth - menuW - 10;
  if (top + menuH > window.innerHeight - 10) {
    top = Math.max(10, rect.top - menuH - 6);
  }
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.width = `${menuW}px`;

  const outsideClick = (ev) => {
    if (!menu.contains(ev.target) && ev.target !== anchorBtn) {
      closePlaceholderPopover();
      document.removeEventListener("click", outsideClick, true);
    }
  };
  setTimeout(() => document.addEventListener("click", outsideClick, true), 0);
}

// -------------------- 控件构建 --------------------

function writeNodeInputValue(nodeId, inputName, nextValue, placeholderMapping = null) {
  const node = wfUiState.workingWorkflow?.[nodeId];
  if (!node || !node.inputs) return;

  const raw = node.inputs[inputName];
  // 如果是已绑定到全局设置的占位符，直接修改对应 pendingSettingOverrides，保留工作流里的 %placeholder% 语法
  if (typeof raw === "string" && isPlaceholderValue(raw) && placeholderMapping && !isPlaceholderValue(nextValue)) {
    wfUiState.pendingSettingOverrides[placeholderMapping.key] = nextValue;
  } else {
    node.inputs[inputName] = nextValue;
  }
}

function buildFieldHeader(
  labelText,
  nodeId,
  inputName,
  rawValue,
  schema,
  onReplacePlaceholder,
  extraRightControl = null
) {
  const top = document.createElement("div");
  top.className = "st-chatu8-wfui-field-head";

  const left = document.createElement("div");
  left.className = "st-chatu8-wfui-field-label-wrap";

  const lbl = document.createElement("label");
  lbl.className = "st-chatu8-wfui-label";
  lbl.textContent = labelText;
  if (schema?.tooltip) {
    lbl.title = schema.tooltip;
  }
  left.appendChild(lbl);

  if (isPlaceholderValue(rawValue)) {
    const phBtn = document.createElement("button");
    phBtn.type = "button";
    phBtn.className = "st-chatu8-wfui-ph-badge";
    phBtn.title = "当前使用全局占位符联动，点击可转为固定值或切换";
    phBtn.innerHTML = `<i class="fa-solid fa-link"></i> ${escapeHtml(rawValue.trim())}`;
    phBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openPlaceholderPopover(phBtn, inputName, rawValue, schema, onReplacePlaceholder);
    });
    left.appendChild(phBtn);
  } else {
    const codeBtn = document.createElement("button");
    codeBtn.type = "button";
    codeBtn.className = "st-chatu8-wfui-code-btn";
    codeBtn.title = "替换为占位符";
    codeBtn.innerHTML = '<i class="fa-solid fa-code"></i>';
    codeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openPlaceholderPopover(codeBtn, inputName, rawValue, schema, onReplacePlaceholder);
    });
    left.appendChild(codeBtn);
  }

  top.appendChild(left);

  if (extraRightControl) {
    const right = document.createElement("div");
    right.className = "st-chatu8-wfui-field-actions";
    right.appendChild(extraRightControl);
    top.appendChild(right);
  }

  return top;
}

function createNumericStepper(numBox, stepDelta, onStep) {
  const wrap = document.createElement("div");
  wrap.className = "st-chatu8-wfui-stepper";

  const decBtn = document.createElement("button");
  decBtn.type = "button";
  decBtn.className = "st-chatu8-wfui-step-btn";
  decBtn.innerHTML = '<i class="fa-solid fa-minus"></i>';
  decBtn.title = `减少 ${stepDelta}`;
  decBtn.setAttribute("aria-label", `减少 ${stepDelta}`);
  decBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    onStep(-stepDelta);
  });

  const incBtn = document.createElement("button");
  incBtn.type = "button";
  incBtn.className = "st-chatu8-wfui-step-btn";
  incBtn.innerHTML = '<i class="fa-solid fa-plus"></i>';
  incBtn.title = `增加 ${stepDelta}`;
  incBtn.setAttribute("aria-label", `增加 ${stepDelta}`);
  incBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    onStep(stepDelta);
  });

  wrap.appendChild(decBtn);
  wrap.appendChild(numBox);
  wrap.appendChild(incBtn);
  return wrap;
}

function updateLiveResolutionBadgesForNode(nodeId) {
  const node = wfUiState.workingWorkflow?.[nodeId];
  if (!node?.inputs) return;
  const w = Number(getEffectiveValue(node.inputs.width).value);
  const h = Number(getEffectiveValue(node.inputs.height).value);
  const badge = document.querySelector(`[data-wfui-mp-live="${nodeId}"]`);
  if (badge && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    const mpVal = ((w * h) / 1_000_000).toFixed(2);
    badge.textContent = `当前 ${mpVal} MP · ${w}×${h}`;
  }
  document.querySelectorAll(`[data-wfui-aspect-node="${nodeId}"]`).forEach((btn) => {
    const bw = Number(btn.dataset.width);
    const bh = Number(btn.dataset.height);
    btn.classList.toggle("is-active", bw === w && bh === h);
  });
}

function createSliderNumberField(nodeId, inputName, classType, customLabel = null) {
  const node = wfUiState.workingWorkflow[nodeId];
  const rawValue = node.inputs[inputName];
  const { value: effectiveVal, placeholder, mapping } = getEffectiveValue(rawValue);
  const schema = extractInputSchema(wfUiState.objectInfo, classType, inputName);

  // 如果是未映射的占位符（如自定义占位符），渲染文本输入
  if (placeholder && !mapping) {
    return createGenericInputField(nodeId, inputName, classType, customLabel);
  }

  const bounds = computeSliderBounds(inputName, schema, effectiveVal);
  if (!bounds) {
    return createGenericInputField(nodeId, inputName, classType, customLabel);
  }

  const field = document.createElement("div");
  field.className = "st-chatu8-wfui-field";

  const onPlaceholderReplace = (newVal) => {
    node.inputs[inputName] = newVal;
    if (mapping && !isPlaceholderValue(newVal)) {
      delete wfUiState.pendingSettingOverrides[mapping.key];
    }
    rerenderSectionForNode(nodeId);
    updateModalFooterState();
  };

  const lower = String(inputName).toLowerCase();
  const isInt =
    schema.kind === "int" ||
    lower === "steps" ||
    lower === "width" ||
    lower === "height" ||
    lower === "batch_size";

  const numericVal = Number.isFinite(Number(effectiveVal))
    ? Number(effectiveVal)
    : bounds.min;

  const range = document.createElement("input");
  range.type = "range";
  range.className = "st-chatu8-wfui-range";
  range.min = String(bounds.min);
  range.max = String(bounds.max);
  range.step = String(bounds.step);
  range.value = String(
    bounds.lockRange
      ? Math.max(bounds.min, Math.min(bounds.max, numericVal))
      : numericVal
  );
  formatSliderRangeFill(range);

  const numBox = document.createElement("input");
  numBox.type = "number";
  numBox.className = "st-chatu8-wfui-num-input";
  if (schema.min !== undefined) numBox.min = String(schema.min);
  if (schema.max !== undefined) numBox.max = String(schema.max);
  numBox.step = isInt ? "1" : String(Math.min(bounds.step, 0.01));
  numBox.value = String(numericVal);

  const stepDelta = getStepperDelta(inputName, bounds, schema, isInt);

  const getHardMin = () => {
    if (lower === "width" || lower === "height") return Math.max(64, Number(schema.min) || 64);
    if (lower === "steps" || lower === "batch_size") return Math.max(1, Number(schema.min) || 1);
    if (lower === "denoise") return 0;
    if (!bounds.lockRange && schema.min !== undefined && Number.isFinite(Number(schema.min))) {
      return Number(schema.min);
    }
    return -Infinity;
  };

  const getHardMax = () => {
    if (lower === "denoise") return 1;
    if (!bounds.lockRange && schema.max !== undefined && Number.isFinite(Number(schema.max))) {
      return Number(schema.max);
    }
    return Infinity;
  };

  const commitNum = (parsed, syncInput = false) => {
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.max(getHardMin(), Math.min(getHardMax(), parsed));
    const finalNum = isInt ? Math.round(clamped) : Math.round(clamped * 10000) / 10000;
    writeNodeInputValue(nodeId, inputName, finalNum, mapping);
    if (syncInput) {
      numBox.value = String(finalNum);
    }
    if (bounds.lockRange) {
      range.value = String(Math.max(bounds.min, Math.min(bounds.max, finalNum)));
    } else {
      if (finalNum > Number(range.max)) range.max = String(finalNum);
      if (finalNum < Number(range.min)) range.min = String(finalNum);
      range.value = String(finalNum);
    }
    formatSliderRangeFill(range);
    if (lower === "width" || lower === "height") {
      updateLiveResolutionBadgesForNode(nodeId);
    }
    updateSectionSummaryOnly(getNodeCategory(nodeId));
    updateModalFooterState();
  };

  const stepper = createNumericStepper(numBox, stepDelta, (delta) => {
    const cur = Number(numBox.value);
    const base = Number.isFinite(cur) ? cur : numericVal;
    commitNum(base + delta, true);
  });

  field.appendChild(
    buildFieldHeader(
      customLabel || getFriendlyFieldLabel(inputName, classType),
      nodeId,
      inputName,
      rawValue,
      schema,
      onPlaceholderReplace,
      stepper
    )
  );

  range.addEventListener("input", () => {
    const val = isInt ? parseInt(range.value, 10) : parseFloat(range.value);
    numBox.value = String(val);
    formatSliderRangeFill(range);
    commitNum(val, false);
  });

  numBox.addEventListener("focus", () => numBox.select());
  numBox.addEventListener("input", () => {
    if (numBox.value === "" || numBox.value === "-") return;
    const val = isInt ? parseInt(numBox.value, 10) : parseFloat(numBox.value);
    commitNum(val, false);
  });

  numBox.addEventListener("change", () => {
    const val = isInt ? parseInt(numBox.value, 10) : parseFloat(numBox.value);
    if (!Number.isFinite(val)) {
      numBox.value = range.value;
      return;
    }
    commitNum(val, true);
  });

  const row = document.createElement("div");
  row.className = "st-chatu8-wfui-slider-row";
  row.appendChild(range);
  field.appendChild(row);
  return field;
}

function createSelectField(nodeId, inputName, classType, customLabel = null) {
  const node = wfUiState.workingWorkflow[nodeId];
  const rawValue = node.inputs[inputName];
  const { value: effectiveVal, placeholder, mapping } = getEffectiveValue(rawValue);
  const schema = extractInputSchema(wfUiState.objectInfo, classType, inputName);

  if (placeholder && !mapping) {
    return createGenericInputField(nodeId, inputName, classType, customLabel);
  }

  const options = getComboOptionsWithFallbacks(inputName, schema);
  if (options.length === 0) {
    return createGenericInputField(nodeId, inputName, classType, customLabel);
  }

  const field = document.createElement("div");
  field.className = "st-chatu8-wfui-field";

  field.appendChild(
    buildFieldHeader(
      customLabel || getFriendlyFieldLabel(inputName, classType),
      nodeId,
      inputName,
      rawValue,
      schema,
      (newVal) => {
        node.inputs[inputName] = newVal;
        if (mapping && !isPlaceholderValue(newVal)) {
          delete wfUiState.pendingSettingOverrides[mapping.key];
        }
        rerenderSectionForNode(nodeId);
        updateModalFooterState();
      }
    )
  );

  const select = document.createElement("select");
  select.className = "st-chatu8-wfui-select";

  const currentStr = String(effectiveVal ?? "");
  let hasMatch = false;
  options.forEach((optVal) => {
    const opt = document.createElement("option");
    opt.value = optVal;
    opt.textContent = optVal;
    if (optVal === currentStr) {
      opt.selected = true;
      hasMatch = true;
    }
    select.appendChild(opt);
  });

  if (!hasMatch && currentStr) {
    const currentOpt = document.createElement("option");
    currentOpt.value = currentStr;
    currentOpt.textContent = `${currentStr} (当前值)`;
    currentOpt.selected = true;
    select.insertBefore(currentOpt, select.firstChild);
  }

  select.addEventListener("change", () => {
    writeNodeInputValue(nodeId, inputName, select.value, mapping);
    updateSectionSummaryOnly(getNodeCategory(nodeId));
    updateModalFooterState();
  });

  field.appendChild(select);
  return field;
}

function createSeedField(nodeId, inputName, classType) {
  const node = wfUiState.workingWorkflow[nodeId];
  const rawValue = node.inputs[inputName];
  const { value: effectiveVal, placeholder, mapping } = getEffectiveValue(rawValue);
  const schema = extractInputSchema(wfUiState.objectInfo, classType, inputName);

  const field = document.createElement("div");
  field.className = "st-chatu8-wfui-field";

  field.appendChild(
    buildFieldHeader(
      "种子 (-1 = 随机)",
      nodeId,
      inputName,
      rawValue,
      schema,
      (newVal) => {
        node.inputs[inputName] = newVal;
        if (mapping && !isPlaceholderValue(newVal)) {
          delete wfUiState.pendingSettingOverrides[mapping.key];
        }
        rerenderSectionForNode(nodeId);
        updateModalFooterState();
      }
    )
  );

  const row = document.createElement("div");
  row.className = "st-chatu8-wfui-seed-row";

  const input = document.createElement("input");
  input.type = "number";
  input.step = "1";
  input.className = "st-chatu8-wfui-text-input";
  const initialNum = Number.isFinite(Number(effectiveVal)) ? parseInt(effectiveVal, 10) : -1;
  input.value = String(initialNum);

  const fieldKey = `${nodeId}:${inputName}`;
  if (initialNum >= 0) {
    wfUiState.lastFixedSeedByField.set(fieldKey, initialNum);
  }

  const commitSeed = (nextNum) => {
    const finalSeed = Number.isFinite(nextNum) ? Math.trunc(nextNum) : -1;
    if (finalSeed >= 0) {
      wfUiState.lastFixedSeedByField.set(fieldKey, finalSeed);
    }
    input.value = String(finalSeed);
    writeNodeInputValue(nodeId, inputName, finalSeed, mapping);
    updateModalFooterState();
  };

  input.addEventListener("input", () => {
    if (input.value === "" || input.value === "-") return;
    const parsed = parseInt(input.value, 10);
    if (Number.isFinite(parsed)) {
      if (parsed >= 0) wfUiState.lastFixedSeedByField.set(fieldKey, parsed);
      writeNodeInputValue(nodeId, inputName, parsed, mapping);
      updateModalFooterState();
    }
  });

  input.addEventListener("change", () => {
    const parsed = parseInt(input.value, 10);
    commitSeed(Number.isFinite(parsed) ? parsed : -1);
  });

  const randomBtn = document.createElement("button");
  randomBtn.type = "button";
  randomBtn.className = "st-chatu8-wfui-seed-btn";
  randomBtn.title = "设为随机 (-1)";
  randomBtn.innerHTML = '<i class="fa-solid fa-dice"></i>';
  randomBtn.addEventListener("click", () => commitSeed(-1));

  const fixedBtn = document.createElement("button");
  fixedBtn.type = "button";
  fixedBtn.className = "st-chatu8-wfui-seed-btn";
  fixedBtn.title = "生成新固定种子 / 恢复上次种子";
  fixedBtn.innerHTML = '<i class="fa-solid fa-recycle"></i>';
  fixedBtn.addEventListener("click", () => {
    const cur = parseInt(input.value, 10);
    if (cur === -1 && wfUiState.lastFixedSeedByField.has(fieldKey)) {
      commitSeed(wfUiState.lastFixedSeedByField.get(fieldKey));
    } else {
      const generated = Math.floor(100000000000000 + Math.random() * 899999999999999);
      commitSeed(generated);
    }
  });

  row.appendChild(input);
  row.appendChild(randomBtn);
  row.appendChild(fixedBtn);
  field.appendChild(row);
  return field;
}

function createGenericInputField(nodeId, inputName, classType, customLabel = null) {
  const node = wfUiState.workingWorkflow[nodeId];
  const rawValue = node.inputs[inputName];
  const { value: effectiveVal, placeholder, mapping } = getEffectiveValue(rawValue);
  const schema = extractInputSchema(wfUiState.objectInfo, classType, inputName);

  const onPlaceholderReplace = (newVal) => {
    node.inputs[inputName] = newVal;
    if (mapping && !isPlaceholderValue(newVal)) {
      delete wfUiState.pendingSettingOverrides[mapping.key];
    }
    rerenderSectionForNode(nodeId);
    updateModalFooterState();
  };

  if (schema.kind === "combo") {
    return createSelectField(nodeId, inputName, classType, customLabel);
  }

  const lower = String(inputName).toLowerCase();
  if (lower === "seed" || lower === "noise_seed") {
    return createSeedField(nodeId, inputName, classType);
  }

  // 有界数值优先使用滑块控件
  if (
    !placeholder &&
    (schema.kind === "int" || schema.kind === "float" || typeof effectiveVal === "number")
  ) {
    const bounds = computeSliderBounds(inputName, schema, effectiveVal);
    if (bounds) {
      return createSliderNumberField(nodeId, inputName, classType, customLabel);
    }
  }

  const field = document.createElement("div");
  field.className = "st-chatu8-wfui-field";

  // 布尔开关
  if (!placeholder && (schema.kind === "boolean" || typeof effectiveVal === "boolean")) {
    const boolRow = document.createElement("div");
    boolRow.className = "st-chatu8-wfui-bool-row";

    const lbl = document.createElement("span");
    lbl.className = "st-chatu8-wfui-label";
    lbl.textContent = customLabel || getFriendlyFieldLabel(inputName, classType);
    if (schema?.tooltip) lbl.title = schema.tooltip;

    const toggleLabel = document.createElement("label");
    toggleLabel.className = "st-chatu8-wfui-switch";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = Boolean(effectiveVal);
    const sliderSpan = document.createElement("span");
    sliderSpan.className = "st-chatu8-wfui-switch-slider";
    toggleLabel.appendChild(checkbox);
    toggleLabel.appendChild(sliderSpan);

    checkbox.addEventListener("change", () => {
      writeNodeInputValue(nodeId, inputName, checkbox.checked, mapping);
      updateModalFooterState();
    });

    boolRow.appendChild(lbl);
    boolRow.appendChild(toggleLabel);
    field.appendChild(boolRow);
    return field;
  }

  field.appendChild(
    buildFieldHeader(
      customLabel || getFriendlyFieldLabel(inputName, classType),
      nodeId,
      inputName,
      rawValue,
      schema,
      onPlaceholderReplace
    )
  );

  // 字符串（长文本用 textarea）或无滑块大整数
  if (schema.kind === "int" || schema.kind === "float" || typeof effectiveVal === "number") {
    const numInput = document.createElement("input");
    numInput.type = "number";
    numInput.className = "st-chatu8-wfui-num-input";
    const isInt = schema.kind === "int" || Number.isInteger(Number(effectiveVal));
    const stepDelta = getStepperDelta(inputName, null, schema, isInt);
    numInput.step = isInt ? "1" : String(schema.step || 0.01);
    const initNum = Number(effectiveVal ?? schema.default ?? 0);
    numInput.value = String(Number.isFinite(initNum) ? initNum : 0);

    const commitPlain = (val, sync = false) => {
      if (!Number.isFinite(val)) return;
      const finalVal = isInt ? Math.round(val) : Math.round(val * 10000) / 10000;
      if (sync) numInput.value = String(finalVal);
      writeNodeInputValue(nodeId, inputName, finalVal, mapping);
      updateSectionSummaryOnly(getNodeCategory(nodeId));
      updateModalFooterState();
    };

    numInput.addEventListener("focus", () => numInput.select());
    numInput.addEventListener("change", () => {
      const val = isInt ? parseInt(numInput.value, 10) : parseFloat(numInput.value);
      commitPlain(val, true);
    });

    const stepper = createNumericStepper(numInput, stepDelta, (delta) => {
      const cur = Number(numInput.value);
      const base = Number.isFinite(cur) ? cur : 0;
      commitPlain(base + delta, true);
    });

    field.innerHTML = "";
    field.appendChild(
      buildFieldHeader(
        customLabel || getFriendlyFieldLabel(inputName, classType),
        nodeId,
        inputName,
        rawValue,
        schema,
        onPlaceholderReplace,
        stepper
      )
    );
    return field;
  }

  const strVal = String(effectiveVal ?? schema.default ?? "");
  const isMultiline =
    schema.multiline ||
    lower === "text" ||
    lower === "prompt" ||
    strVal.length > 48 ||
    strVal.includes("\n");

  if (isMultiline) {
    const ta = document.createElement("textarea");
    ta.className = "st-chatu8-wfui-textarea";
    ta.rows = Math.min(6, Math.max(2, strVal.split("\n").length));
    ta.value = strVal;
    ta.addEventListener("input", () => {
      writeNodeInputValue(nodeId, inputName, ta.value, mapping);
      updateModalFooterState();
    });
    field.appendChild(ta);
  } else {
    const txt = document.createElement("input");
    txt.type = "text";
    txt.className = "st-chatu8-wfui-text-input";
    txt.value = strVal;
    txt.addEventListener("input", () => {
      writeNodeInputValue(nodeId, inputName, txt.value, mapping);
      updateSectionSummaryOnly(getNodeCategory(nodeId));
      updateModalFooterState();
    });
    field.appendChild(txt);
  }

  return field;
}

function getNodeCategory(nodeId) {
  const analysis = classifyWorkflowForWebUI(wfUiState.workingWorkflow, wfUiState.objectInfo);
  for (const [secKey, list] of Object.entries(analysis.sections)) {
    if (list.some((item) => item.id === String(nodeId))) return secKey;
  }
  return "other";
}

function buildNodeSkipHeader(nodeInfo, analysis) {
  const header = document.createElement("div");
  header.className = "st-chatu8-wfui-subnode-head";

  const titleWrap = document.createElement("div");
  titleWrap.className = "st-chatu8-wfui-subnode-title";
  titleWrap.innerHTML = `<span class="node-id-badge">#${escapeHtml(nodeInfo.id)}</span><span>${escapeHtml(nodeInfo.title)}</span>`;
  header.appendChild(titleWrap);

  const skipCheck = wfModuleCtx.checkNodeSkippable?.(
    nodeInfo.id,
    wfUiState.workingWorkflow,
    analysis.connections,
    wfUiState.objectInfo
  ) || { canSkip: true };

  if (skipCheck.canSkip || nodeInfo.isSkipped) {
    const toggleWrap = document.createElement("label");
    toggleWrap.className = "st-chatu8-wfui-switch is-sm";
    toggleWrap.title = nodeInfo.isSkipped ? "已旁路跳过（点击启用）" : "启用中（点击跳过此节点）";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !nodeInfo.isSkipped;

    const slider = document.createElement("span");
    slider.className = "st-chatu8-wfui-switch-slider";
    toggleWrap.appendChild(cb);
    toggleWrap.appendChild(slider);

    cb.addEventListener("change", () => {
      const enabled = cb.checked;
      wfUiState.workingWorkflow[nodeInfo.id]._skip = !enabled;
      rerenderSectionForNode(nodeInfo.id);
      updateModalFooterState();
    });
    header.appendChild(toggleWrap);
  }

  return header;
}

// -------------------- 各主题卡片内容渲染 --------------------

function renderSamplingBody(container, nodes, analysis) {
  container.innerHTML = "";
  const samplers = nodes.filter((n) => n.role === "sampler");
  const modifiers = nodes.filter((n) => n.role === "sampling_modifier");

  const renderSamplerNode = (nodeInfo, showNodeBanner) => {
    const block = document.createElement("div");
    block.className = `st-chatu8-wfui-node-group${nodeInfo.isSkipped ? " is-skipped" : ""}`;
    if (showNodeBanner) {
      block.appendChild(buildNodeSkipHeader(nodeInfo, analysis));
    }
    const inputs = nodeInfo.rawNode.inputs || {};
    const keys = nodeInfo.editableKeys;

    const rendered = new Set();
    const renderKeyIfExist = (key, fn) => {
      if (keys.includes(key) && !rendered.has(key)) {
        rendered.add(key);
        block.appendChild(fn(nodeInfo.id, key, nodeInfo.classType));
      }
    };

    renderKeyIfExist("steps", createSliderNumberField);
    renderKeyIfExist("cfg", createSliderNumberField);

    // 采样器 & 调度器并排 2 列（对应图3排版）
    const hasSampler = keys.includes("sampler_name") && !rendered.has("sampler_name");
    const hasScheduler = keys.includes("scheduler") && !rendered.has("scheduler");
    if (hasSampler || hasScheduler) {
      const grid2 = document.createElement("div");
      grid2.className = "st-chatu8-wfui-grid-2";
      if (hasSampler) {
        rendered.add("sampler_name");
        grid2.appendChild(createSelectField(nodeInfo.id, "sampler_name", nodeInfo.classType));
      }
      if (hasScheduler) {
        rendered.add("scheduler");
        grid2.appendChild(createSelectField(nodeInfo.id, "scheduler", nodeInfo.classType));
      }
      block.appendChild(grid2);
    }

    renderKeyIfExist("denoise", createSliderNumberField);

    // 剩余非 seed 参数（如 add_noise / start_at_step / end_at_step）
    for (const k of keys) {
      if (rendered.has(k)) continue;
      if (k === "seed" || k === "noise_seed") continue;
      rendered.add(k);
      block.appendChild(createGenericInputField(nodeInfo.id, k, nodeInfo.classType));
    }

    // 只有一个主采样器时，把 Shift / Guidance 修饰节点插在种子前面，贴合图3视觉顺序
    if (samplers.length === 1 && modifiers.length > 0) {
      modifiers.forEach((modNode) => {
        const modWrap = document.createElement("div");
        modWrap.className = `st-chatu8-wfui-modifier-wrap${modNode.isSkipped ? " is-skipped" : ""}`;
        modNode.editableKeys.forEach((mk) => {
          modWrap.appendChild(createGenericInputField(modNode.id, mk, modNode.classType));
        });
        block.appendChild(modWrap);
      });
    }

    renderKeyIfExist("seed", createSeedField);
    renderKeyIfExist("noise_seed", createSeedField);

    container.appendChild(block);
  };

  samplers.forEach((sNode) => renderSamplerNode(sNode, samplers.length > 1));

  // 若有多个采样器或没有主采样器，独立展示修饰节点
  if (samplers.length !== 1 && modifiers.length > 0) {
    modifiers.forEach((modNode) => {
      const block = document.createElement("div");
      block.className = `st-chatu8-wfui-node-group${modNode.isSkipped ? " is-skipped" : ""}`;
      block.appendChild(buildNodeSkipHeader(modNode, analysis));
      modNode.editableKeys.forEach((mk) => {
        block.appendChild(createGenericInputField(modNode.id, mk, modNode.classType));
      });
      container.appendChild(block);
    });
  }
}

function renderResolutionBody(container, nodes, analysis) {
  container.innerHTML = "";
  nodes.forEach((nodeInfo) => {
    const block = document.createElement("div");
    block.className = `st-chatu8-wfui-node-group${nodeInfo.isSkipped ? " is-skipped" : ""}`;
    if (nodes.length > 1) {
      block.appendChild(buildNodeSkipHeader(nodeInfo, analysis));
    }

    const inputs = nodeInfo.rawNode.inputs || {};
    const hasWidth = nodeInfo.editableKeys.includes("width");
    const hasHeight = nodeInfo.editableKeys.includes("height");

    if (hasWidth && hasHeight) {
      const curW = Number(getEffectiveValue(inputs.width).value);
      const curH = Number(getEffectiveValue(inputs.height).value);
      const widthSchema = extractInputSchema(wfUiState.objectInfo, nodeInfo.classType, "width");
      const alignStep =
        widthSchema?.step && widthSchema.step >= 8 && widthSchema.step <= 64
          ? widthSchema.step
          : 16;

      if (!wfUiState.selectedMpByNode.has(nodeInfo.id)) {
        wfUiState.selectedMpByNode.set(nodeInfo.id, detectClosestMpPreset(curW, curH));
      }
      const selectedMp = wfUiState.selectedMpByNode.get(nodeInfo.id);

      const selectorWrap = document.createElement("div");
      selectorWrap.className = "st-chatu8-wfui-res-selector";

      // 第一步：选择总像素（MP）
      const mpHead = document.createElement("div");
      mpHead.className = "st-chatu8-wfui-res-subhead";
      const curMpText =
        Number.isFinite(curW) && Number.isFinite(curH) && curW > 0 && curH > 0
          ? `当前 ${((curW * curH) / 1_000_000).toFixed(2)} MP · ${curW}×${curH}`
          : "选择总像素";
      mpHead.innerHTML = `
        <span class="st-chatu8-wfui-res-step-title">1. 总像素 (MP)</span>
        <span class="st-chatu8-wfui-res-live-mp" data-wfui-mp-live="${escapeHtml(nodeInfo.id)}">${escapeHtml(curMpText)}</span>
      `;
      selectorWrap.appendChild(mpHead);

      const mpBar = document.createElement("div");
      mpBar.className = "st-chatu8-wfui-mp-chips";
      RESOLUTION_MP_PRESETS.forEach((mp) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `st-chatu8-wfui-preset-chip st-chatu8-wfui-mp-chip${selectedMp === mp ? " is-active" : ""}`;
        chip.textContent = `${mp} MP`;
        chip.addEventListener("click", () => {
          wfUiState.selectedMpByNode.set(nodeInfo.id, mp);
          rerenderSection("resolution");
        });
        mpBar.appendChild(chip);
      });
      selectorWrap.appendChild(mpBar);

      // 第二步：按已选 MP 选择画幅比例
      const aspectHead = document.createElement("div");
      aspectHead.className = "st-chatu8-wfui-res-subhead";
      const aspectTitle = document.createElement("span");
      aspectTitle.className = "st-chatu8-wfui-res-step-title";
      aspectTitle.textContent = `2. 画幅比例 (${selectedMp} MP)`;
      aspectHead.appendChild(aspectTitle);

      const swapBtn = document.createElement("button");
      swapBtn.type = "button";
      swapBtn.className = "st-chatu8-wfui-swap-btn";
      swapBtn.innerHTML = '<i class="fa-solid fa-arrows-left-right"></i> 宽高互换';
      swapBtn.addEventListener("click", () => {
        const wInfo = getEffectiveValue(inputs.width);
        const hInfo = getEffectiveValue(inputs.height);
        const wNum = Number(wInfo.value);
        const hNum = Number(hInfo.value);
        if (Number.isFinite(wNum) && Number.isFinite(hNum)) {
          writeNodeInputValue(nodeInfo.id, "width", hNum, wInfo.mapping);
          writeNodeInputValue(nodeInfo.id, "height", wNum, hInfo.mapping);
          rerenderSection("resolution");
          updateModalFooterState();
        }
      });
      aspectHead.appendChild(swapBtn);
      selectorWrap.appendChild(aspectHead);

      const aspectGrid = document.createElement("div");
      aspectGrid.className = "st-chatu8-wfui-aspect-grid";
      ASPECT_RATIO_PRESETS.forEach((ratio) => {
        const dims = computeResolutionForMpAndAspect(selectedMp, ratio.rw, ratio.rh, alignStep);
        const btn = document.createElement("button");
        btn.type = "button";
        const active = curW === dims.width && curH === dims.height;
        btn.className = `st-chatu8-wfui-aspect-btn${active ? " is-active" : ""}`;
        btn.dataset.wfuiAspectNode = nodeInfo.id;
        btn.dataset.width = String(dims.width);
        btn.dataset.height = String(dims.height);
        btn.innerHTML = `
          <span class="aspect-ratio-label">${escapeHtml(ratio.label)}</span>
          <span class="aspect-ratio-dims">${dims.width}×${dims.height}</span>
        `;
        btn.title = `${selectedMp} MP · ${ratio.label} ${ratio.sub} (${dims.width}×${dims.height})`;
        btn.addEventListener("click", () => {
          const wInfo = getEffectiveValue(inputs.width);
          const hInfo = getEffectiveValue(inputs.height);
          writeNodeInputValue(nodeInfo.id, "width", dims.width, wInfo.mapping);
          writeNodeInputValue(nodeInfo.id, "height", dims.height, hInfo.mapping);
          rerenderSection("resolution");
          updateModalFooterState();
        });
        aspectGrid.appendChild(btn);
      });
      selectorWrap.appendChild(aspectGrid);

      block.appendChild(selectorWrap);
    }

    if (hasWidth) block.appendChild(createSliderNumberField(nodeInfo.id, "width", nodeInfo.classType));
    if (hasHeight) block.appendChild(createSliderNumberField(nodeInfo.id, "height", nodeInfo.classType));

    for (const k of nodeInfo.editableKeys) {
      if (k === "width" || k === "height") continue;
      block.appendChild(createGenericInputField(nodeInfo.id, k, nodeInfo.classType));
    }

    container.appendChild(block);
  });
}

function syncLmTargetFromModalToEditor(nodeId) {
  const settings = wfModuleCtx.getSettings?.();
  if (!settings) return;
  const wfId = settings.workerid || "默认";
  if (!settings.lm_target_node_map || typeof settings.lm_target_node_map !== "object") {
    settings.lm_target_node_map = {};
  }
  settings.lm_target_node_map[wfId] = nodeId;
}

function renderLoraBody(container, nodes, analysis) {
  container.innerHTML = "";
  const lmNodes = nodes.filter((n) => n.role === "lora_manager");
  const stdNodes = nodes.filter((n) => n.role === "lora_standard");

  if (lmNodes.length > 0) {
    if (!wfUiState.selectedLmNodeId || !lmNodes.some((n) => n.id === wfUiState.selectedLmNodeId)) {
      const settings = wfModuleCtx.getSettings?.() || {};
      const preferred = settings.lm_target_node_map?.[settings.workerid || "默认"];
      wfUiState.selectedLmNodeId =
        (preferred && lmNodes.find((n) => n.id === String(preferred))?.id) || lmNodes[0].id;
    }

    const activeLmNode = lmNodes.find((n) => n.id === wfUiState.selectedLmNodeId) || lmNodes[0];

    if (lmNodes.length > 1) {
      const selRow = document.createElement("div");
      selRow.className = "st-chatu8-wfui-node-pick-row";
      const lbl = document.createElement("span");
      lbl.textContent = "目标 LoRA 节点";
      const sel = document.createElement("select");
      sel.className = "st-chatu8-wfui-select";
      lmNodes.forEach((n) => {
        const opt = document.createElement("option");
        opt.value = n.id;
        opt.textContent = `#${n.id} ${n.title} (${readNodeLoras(n.rawNode).length})`;
        if (n.id === activeLmNode.id) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener("change", () => {
        wfUiState.selectedLmNodeId = sel.value;
        syncLmTargetFromModalToEditor(sel.value);
        rerenderSection("lora");
      });
      selRow.appendChild(lbl);
      selRow.appendChild(sel);
      container.appendChild(selRow);
    }

    // 同工作流快捷 LoRA 配置预设栏（与设置面板共享同一预设库）
    const settingsObj = wfModuleCtx.getSettings?.() || {};
    const wfKey = settingsObj.workerid || "默认";
    const presetBar = createLoraPresetBar({
      settings: settingsObj,
      workflowKey: wfKey,
      saveSettings: () => wfModuleCtx.saveSettings?.(),
      getCurrentLoras: () => readNodeLoras(activeLmNode.rawNode),
      onApplyPresetLoras: (presetLoras) => {
        writeNodeLoras(activeLmNode.rawNode, presetLoras);
        rerenderSection("lora");
        updateModalFooterState();
      },
      onPresetsMutated: () => {
        rerenderSection("lora");
      },
    });
    container.appendChild(presetBar);

    // 搜索并快速添加栏（对应图3）
    const addBar = document.createElement("div");
    addBar.className = "st-chatu8-wfui-lora-addbar";

    const searchWrap = document.createElement("div");
    searchWrap.className = "st-chatu8-wfui-lora-search-wrap";
    const searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.className = "st-chatu8-wfui-text-input";
    searchInput.placeholder = "搜索并添加 LoRA...";
    const suggestBox = document.createElement("div");
    suggestBox.className = "st-chatu8-wfui-lora-suggest";
    suggestBox.style.display = "none";

    const addLoraByName = (rawName) => {
      const cleaned = normalizeLoraNameForManager(rawName);
      if (!cleaned) return;
      const list = readNodeLoras(activeLmNode.rawNode);
      const existingIdx = list.findIndex(
        (it) => it.name.toLowerCase() === cleaned.toLowerCase()
      );
      if (existingIdx >= 0) {
        list[existingIdx].active = true;
        list[existingIdx].strength = 1;
        list[existingIdx].clipStrength = 1;
      } else {
        list.push({
          name: cleaned,
          strength: 1,
          clipStrength: 1,
          active: true,
          expanded: false,
          locked: false,
        });
      }
      writeNodeLoras(activeLmNode.rawNode, list);
      searchInput.value = "";
      suggestBox.style.display = "none";
      rerenderSection("lora");
      updateModalFooterState();
    };

    const renderSuggestions = (queryText) => {
      const q = String(queryText || "").trim().toLowerCase();
      const allNames = collectKnownLoraNames();
      const filtered = q
        ? allNames.filter((n) => n.toLowerCase().includes(q)).slice(0, 25)
        : allNames.slice(0, 20);
      if (filtered.length === 0) {
        suggestBox.style.display = "none";
        return;
      }
      suggestBox.innerHTML = "";
      filtered.forEach((name) => {
        const optBtn = document.createElement("button");
        optBtn.type = "button";
        optBtn.className = "st-chatu8-wfui-lora-suggest-item";
        optBtn.textContent = name;
        optBtn.addEventListener("mousedown", (e) => {
          e.preventDefault();
          addLoraByName(name);
        });
        suggestBox.appendChild(optBtn);
      });
      suggestBox.style.display = "block";
    };

    searchInput.addEventListener("focus", () => {
      ensureLoraListLoadedFromApi().then(() => {
        if (document.activeElement === searchInput) {
          renderSuggestions(searchInput.value);
        }
      });
      renderSuggestions(searchInput.value);
    });
    searchInput.addEventListener("input", () => renderSuggestions(searchInput.value));
    searchInput.addEventListener("blur", () => {
      setTimeout(() => {
        suggestBox.style.display = "none";
      }, 150);
    });
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && searchInput.value.trim()) {
        e.preventDefault();
        addLoraByName(searchInput.value);
      }
    });

    searchWrap.appendChild(searchInput);
    searchWrap.appendChild(suggestBox);

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "st-chatu8-wfui-btn";
    addBtn.innerHTML = '<i class="fa-solid fa-plus"></i> 添加';
    addBtn.addEventListener("click", () => {
      if (searchInput.value.trim()) {
        addLoraByName(searchInput.value);
      } else {
        searchInput.focus();
      }
    });

    addBar.appendChild(searchWrap);
    addBar.appendChild(addBtn);
    container.appendChild(addBar);

    // 操作条：📚 LoRA 库 / ↗ 管理 / 全开 / 全关（完全对应图3）
    const actionsRow = document.createElement("div");
    actionsRow.className = "st-chatu8-wfui-lora-actions";

    const libBtn = document.createElement("button");
    libBtn.type = "button";
    libBtn.className = "st-chatu8-wfui-pill-btn is-accent";
    libBtn.innerHTML = '<i class="fa-solid fa-layer-group"></i> LoRA 库';
    libBtn.addEventListener("click", async () => {
      // 确保目标节点先记入设置，再打开现有移动端 LoraManager 弹窗（z-index 12000 位于上方）
      syncLmTargetFromModalToEditor(activeLmNode.id);
      await openLoraManagerModal();
    });

    const extLink = document.createElement("a");
    extLink.className = "st-chatu8-wfui-link-action";
    extLink.href = `${getNormalizedComfyUrl()}/loras`;
    extLink.target = "_blank";
    extLink.rel = "noopener noreferrer";
    extLink.innerHTML = '<i class="fa-solid fa-arrow-up-right-from-square"></i> 管理';

    const allOnBtn = document.createElement("button");
    allOnBtn.type = "button";
    allOnBtn.className = "st-chatu8-wfui-link-action";
    allOnBtn.textContent = "全开";
    allOnBtn.addEventListener("click", () => {
      const list = readNodeLoras(activeLmNode.rawNode).map((item) => ({ ...item, active: true }));
      writeNodeLoras(activeLmNode.rawNode, list);
      rerenderSection("lora");
      updateModalFooterState();
    });

    const allOffBtn = document.createElement("button");
    allOffBtn.type = "button";
    allOffBtn.className = "st-chatu8-wfui-link-action";
    allOffBtn.textContent = "全关";
    allOffBtn.addEventListener("click", () => {
      const list = readNodeLoras(activeLmNode.rawNode).map((item) => ({ ...item, active: false }));
      writeNodeLoras(activeLmNode.rawNode, list);
      rerenderSection("lora");
      updateModalFooterState();
    });

    actionsRow.appendChild(libBtn);
    actionsRow.appendChild(extLink);
    actionsRow.appendChild(allOnBtn);
    actionsRow.appendChild(allOffBtn);
    container.appendChild(actionsRow);

    // LoraManager LoRA 条目卡片列表（左缩略图 + 右侧上下两行）
    const entries = readNodeLoras(activeLmNode.rawNode);
    const listWrap = document.createElement("div");
    listWrap.className = "st-chatu8-wfui-lora-list";
    container.appendChild(listWrap);

    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "st-chatu8-wfui-empty-hint";
      empty.textContent = "当前节点尚未挂载 LoRA，可通过上方搜索框或点击「LoRA 库」添加";
      listWrap.appendChild(empty);
    } else {
      entries.forEach((entry, idx) => {
        const card = document.createElement("div");
        card.className = `st-chatu8-wfui-lora-item${entry.active === false ? " is-inactive" : ""}`;
        const displayName = getLoraDisplayName(entry.name) || entry.name;

        const topRow = document.createElement("div");
        topRow.className = "st-chatu8-wfui-lora-item-top";

        const thumbWrap = document.createElement("div");
        thumbWrap.className = "st-chatu8-lm-node-thumb";
        thumbWrap.title = entry.name;
        thumbWrap.innerHTML = `<div class="st-chatu8-lm-node-thumb-placeholder"><i class="fa-solid fa-image"></i></div>`;

        const mainCol = document.createElement("div");
        mainCol.className = "st-chatu8-wfui-lora-main";

        const nameEl = document.createElement("div");
        nameEl.className = "st-chatu8-wfui-lora-name";
        nameEl.textContent = displayName;
        nameEl.title = entry.name;

        const controlsRow = document.createElement("div");
        controlsRow.className = "st-chatu8-wfui-lora-controls";

        const toggleLbl = document.createElement("label");
        toggleLbl.className = "st-chatu8-wfui-switch is-sm";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = entry.active !== false;
        const sliderSpan = document.createElement("span");
        sliderSpan.className = "st-chatu8-wfui-switch-slider";
        toggleLbl.appendChild(cb);
        toggleLbl.appendChild(sliderSpan);
        cb.addEventListener("change", () => {
          entries[idx].active = cb.checked;
          writeNodeLoras(activeLmNode.rawNode, entries);
          card.classList.toggle("is-inactive", !cb.checked);
          updateSectionSummaryOnly("lora");
          updateModalFooterState();
        });

        const rightActions = document.createElement("div");
        rightActions.className = "st-chatu8-wfui-lora-right-actions";

        const clipBtn = document.createElement("button");
        clipBtn.type = "button";
        const splitClip = entry.expanded || Math.abs(entry.strength - entry.clipStrength) > 0.001;
        clipBtn.className = `st-chatu8-wfui-clip-chip${splitClip ? " is-active" : ""}`;
        clipBtn.textContent = "CLIP";
        clipBtn.title = "展开/收起独立 CLIP 权重";
        clipBtn.addEventListener("click", () => {
          entries[idx].expanded = !splitClip;
          if (!entries[idx].expanded) {
            entries[idx].clipStrength = entries[idx].strength;
          }
          writeNodeLoras(activeLmNode.rawNode, entries);
          rerenderSection("lora");
          updateModalFooterState();
        });

        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "st-chatu8-wfui-remove-btn";
        removeBtn.innerHTML = "&times;";
        removeBtn.title = "移除此 LoRA";
        removeBtn.addEventListener("click", () => {
          entries.splice(idx, 1);
          writeNodeLoras(activeLmNode.rawNode, entries);
          rerenderSection("lora");
          updateModalFooterState();
        });

        rightActions.appendChild(clipBtn);
        rightActions.appendChild(removeBtn);
        controlsRow.appendChild(toggleLbl);
        controlsRow.appendChild(rightActions);
        mainCol.appendChild(nameEl);
        mainCol.appendChild(controlsRow);

        topRow.appendChild(thumbWrap);
        topRow.appendChild(mainCol);
        card.appendChild(topRow);

        const buildLoraWeightRow = (weightKey, labelTag) => {
          const wRow = document.createElement("div");
          wRow.className = "st-chatu8-wfui-slider-row";
          if (labelTag) {
            const tag = document.createElement("span");
            tag.className = "st-chatu8-wfui-sub-tag";
            tag.textContent = labelTag;
            wRow.appendChild(tag);
          }

          const curVal = Number(entry[weightKey] ?? entry.strength ?? 1);
          const LORA_MIN = -0.5;
          const LORA_MAX = 1.5;
          const clampSlider = (v) => Math.max(LORA_MIN, Math.min(LORA_MAX, v));

          const range = document.createElement("input");
          range.type = "range";
          range.className = "st-chatu8-wfui-range";
          range.min = String(LORA_MIN);
          range.max = String(LORA_MAX);
          range.step = "0.05";
          range.value = String(clampSlider(curVal));
          formatSliderRangeFill(range);

          const numBox = document.createElement("input");
          numBox.type = "number";
          numBox.className = "st-chatu8-wfui-num-input";
          numBox.step = "0.05";
          numBox.value = String(curVal);
          numBox.title = "点击手动输入权重（支持超出 -0.5 ~ 1.5 范围）";

          const applyWeight = (val) => {
            if (!Number.isFinite(val)) return;
            const rounded = Math.round(val * 1000) / 1000;
            entries[idx][weightKey] = rounded;
            if (weightKey === "strength" && !splitClip) {
              entries[idx].clipStrength = rounded;
            }
            writeNodeLoras(activeLmNode.rawNode, entries);
            range.value = String(clampSlider(rounded));
            formatSliderRangeFill(range);
            updateModalFooterState();
          };

          range.addEventListener("input", () => {
            const v = parseFloat(range.value);
            numBox.value = String(v);
            formatSliderRangeFill(range);
            applyWeight(v);
          });

          numBox.addEventListener("input", () => {
            if (numBox.value === "" || numBox.value === "-") return;
            applyWeight(parseFloat(numBox.value));
          });

          numBox.addEventListener("change", () => {
            const v = parseFloat(numBox.value);
            if (!Number.isFinite(v)) {
              numBox.value = range.value;
              return;
            }
            applyWeight(v);
          });

          wRow.appendChild(range);
          wRow.appendChild(numBox);
          return wRow;
        };

        card.appendChild(buildLoraWeightRow("strength", splitClip ? "Model" : ""));
        if (splitClip) {
          card.appendChild(buildLoraWeightRow("clipStrength", "CLIP"));
        }

        listWrap.appendChild(card);
        hydrateMountedRowThumb(thumbWrap, entry.name, displayName);
      });
    }
  }

  // 原生 ComfyUI LoRA 节点（如 LoraLoaderModelOnly / LoraLoader）
  if (stdNodes.length > 0) {
    const stdWrap = document.createElement("div");
    stdWrap.className = "st-chatu8-wfui-std-lora-group";
    if (lmNodes.length > 0) {
      const dividerTitle = document.createElement("div");
      dividerTitle.className = "st-chatu8-wfui-divider-title";
      dividerTitle.textContent = "工作流内置 LoRA 节点";
      stdWrap.appendChild(dividerTitle);
    }

    stdNodes.forEach((nodeInfo) => {
      const block = document.createElement("div");
      block.className = `st-chatu8-wfui-node-group${nodeInfo.isSkipped ? " is-skipped" : ""}`;
      block.appendChild(buildNodeSkipHeader(nodeInfo, analysis));
      nodeInfo.editableKeys.forEach((k) => {
        block.appendChild(createGenericInputField(nodeInfo.id, k, nodeInfo.classType));
      });
      stdWrap.appendChild(block);
    });

    container.appendChild(stdWrap);
  }
}

function renderGenericNodesBody(container, nodes, analysis) {
  container.innerHTML = "";
  nodes.forEach((nodeInfo) => {
    const block = document.createElement("div");
    block.className = `st-chatu8-wfui-node-group${nodeInfo.isSkipped ? " is-skipped" : ""}`;
    block.appendChild(buildNodeSkipHeader(nodeInfo, analysis));
    nodeInfo.editableKeys.forEach((k) => {
      block.appendChild(createGenericInputField(nodeInfo.id, k, nodeInfo.classType));
    });
    container.appendChild(block);
  });
}

function renderSectionBody(sectionKey, bodyEl, nodes, analysis) {
  switch (sectionKey) {
    case "sampling":
      return renderSamplingBody(bodyEl, nodes, analysis);
    case "resolution":
      return renderResolutionBody(bodyEl, nodes, analysis);
    case "lora":
      return renderLoraBody(bodyEl, nodes, analysis);
    default:
      return renderGenericNodesBody(bodyEl, nodes, analysis);
  }
}

// -------------------- 弹窗结构与局部重绘 --------------------

function updateSectionSummaryOnly(sectionKey) {
  const modal = document.getElementById("st-chatu8-wfui-modal");
  if (!modal || !wfUiState.workingWorkflow) return;
  const card = modal.querySelector(`.st-chatu8-wfui-card[data-section="${sectionKey}"]`);
  if (!card) return;
  const sumEl = card.querySelector(".st-chatu8-wfui-card-summary");
  if (!sumEl) return;

  const analysis = classifyWorkflowForWebUI(wfUiState.workingWorkflow, wfUiState.objectInfo);
  const settings = {
    ...(wfModuleCtx.getSettings?.() || {}),
    ...wfUiState.pendingSettingOverrides,
  };
  sumEl.textContent = buildSectionSummary(
    sectionKey,
    analysis.sections[sectionKey] || [],
    wfUiState.workingWorkflow,
    settings
  );
}

function rerenderSection(sectionKey) {
  const modal = document.getElementById("st-chatu8-wfui-modal");
  if (!modal || !wfUiState.workingWorkflow) return;
  const card = modal.querySelector(`.st-chatu8-wfui-card[data-section="${sectionKey}"]`);
  if (!card) return;
  const body = card.querySelector(".st-chatu8-wfui-card-body");
  if (!body) return;

  const analysis = classifyWorkflowForWebUI(wfUiState.workingWorkflow, wfUiState.objectInfo);
  const nodes = analysis.sections[sectionKey] || [];
  renderSectionBody(sectionKey, body, nodes, analysis);
  updateSectionSummaryOnly(sectionKey);
}

function rerenderSectionForNode(nodeId) {
  rerenderSection(getNodeCategory(nodeId));
}

function updateModalFooterState() {
  const modal = document.getElementById("st-chatu8-wfui-modal");
  if (!modal) return;
  const statusEl = modal.querySelector("#st_chatu8_wfui_dirty_label");
  const saveBtn = modal.querySelector("#st_chatu8_wfui_save_btn");
  const resetBtn = modal.querySelector("#st_chatu8_wfui_reset_btn");

  const dirty = isWorkflowDirty();
  if (statusEl) {
    statusEl.textContent = dirty ? "参数已修改 · 待保存" : "与工作流同步";
    statusEl.classList.toggle("is-dirty", dirty);
  }
  if (saveBtn) {
    saveBtn.classList.toggle("is-dirty", dirty);
  }
  if (resetBtn) {
    resetBtn.disabled = !dirty;
  }
}

function renderAllCards() {
  const modal = document.getElementById("st-chatu8-wfui-modal");
  if (!modal || !wfUiState.workingWorkflow) return;

  const listContainer = modal.querySelector("#st_chatu8_wfui_cards");
  if (!listContainer) return;
  listContainer.innerHTML = "";

  const analysis = classifyWorkflowForWebUI(wfUiState.workingWorkflow, wfUiState.objectInfo);
  const settings = {
    ...(wfModuleCtx.getSettings?.() || {}),
    ...wfUiState.pendingSettingOverrides,
  };

  const presetPill = modal.querySelector("#st_chatu8_wfui_preset_pill");
  if (presetPill) {
    const presetName = settings.workerid || "当前工作流";
    const objCount = Object.keys(wfUiState.objectInfo || {}).length;
    presetPill.textContent = objCount > 0 ? `${presetName} · ${analysis.nodeCount}节点` : `${presetName} · 离线兼容模式`;
  }

  let hasAnyCard = false;
  SECTION_META.forEach((meta) => {
    const nodes = analysis.sections[meta.key] || [];
    if (nodes.length === 0) return;
    hasAnyCard = true;

    const expanded = wfUiState.sectionExpanded[meta.key] ?? meta.defaultExpanded;
    const card = document.createElement("section");
    card.className = `st-chatu8-wfui-card${expanded ? " is-expanded" : ""}`;
    card.dataset.section = meta.key;

    const head = document.createElement("button");
    head.type = "button";
    head.className = "st-chatu8-wfui-card-head";

    const titleSide = document.createElement("span");
    titleSide.className = "st-chatu8-wfui-card-title";
    titleSide.innerHTML = `<i class="${meta.icon}"></i><span>${meta.title}</span>`;

    const rightSide = document.createElement("span");
    rightSide.className = "st-chatu8-wfui-card-meta";
    const summarySpan = document.createElement("span");
    summarySpan.className = "st-chatu8-wfui-card-summary";
    summarySpan.textContent = buildSectionSummary(meta.key, nodes, wfUiState.workingWorkflow, settings);
    const chevron = document.createElement("i");
    chevron.className = "fa-solid fa-chevron-down st-chatu8-wfui-chevron";
    rightSide.appendChild(summarySpan);
    rightSide.appendChild(chevron);

    head.appendChild(titleSide);
    head.appendChild(rightSide);

    const body = document.createElement("div");
    body.className = "st-chatu8-wfui-card-body";
    if (!expanded) {
      body.style.display = "none";
    } else {
      renderSectionBody(meta.key, body, nodes, analysis);
    }

    head.addEventListener("click", () => {
      const nextOpen = !card.classList.contains("is-expanded");
      wfUiState.sectionExpanded[meta.key] = nextOpen;
      card.classList.toggle("is-expanded", nextOpen);
      if (nextOpen) {
        if (!body.hasChildNodes()) {
          renderSectionBody(meta.key, body, nodes, analysis);
        }
        body.style.display = "block";
      } else {
        body.style.display = "none";
      }
    });

    card.appendChild(head);
    card.appendChild(body);
    listContainer.appendChild(card);
  });

  if (!hasAnyCard) {
    const empty = document.createElement("div");
    empty.className = "st-chatu8-wfui-empty-hint";
    empty.textContent = "未检测到可编辑节点参数，请检查工作流 JSON 是否为 ComfyUI API 格式。";
    listContainer.appendChild(empty);
  }

  updateModalFooterState();
}

async function refreshObjectInfoFromServer() {
  if (wfUiState.isFetchingObjectInfo) return;
  const modal = document.getElementById("st-chatu8-wfui-modal");
  const refreshBtn = modal?.querySelector("#st_chatu8_wfui_refresh_schema_btn");
  const baseUrl = getNormalizedComfyUrl();

  wfUiState.isFetchingObjectInfo = true;
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.querySelector("i")?.classList.add("fa-spin");
  }

  try {
    const res = await fetch(`${baseUrl}/object_info`);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const responseData = await res.json();
    wfUiState.objectInfo = responseData || {};

    // 同步更新本地缓存，保持与 testComfyui 相同数据结构
    const loralist = responseData?.LoraLoader?.input?.required?.lora_name?.[0] || [];
    const ckpts = (responseData?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] || []).map((it) => ({ value: it, text: it }));
    const unets = (responseData?.UNETLoader?.input?.required?.unet_name?.[0] || []).map((it) => ({ value: it, text: `UNet: ${it}` }));
    const ggufs = (responseData?.UnetLoaderGGUF?.input?.required?.unet_name?.[0] || []).map((it) => ({ value: it, text: `GGUF: ${it}` }));
    const ModelList = [...ckpts, ...unets, ...ggufs];
    const samplerList = responseData?.KSampler?.input?.required?.sampler_name?.[0] || [];
    const schedulerList = responseData?.KSampler?.input?.required?.scheduler?.[0] || [];
    const vaeList = responseData?.VAELoader?.input?.required?.vae_name?.[0] || [];
    const CLIPLoaderList = responseData?.CLIPLoader?.input?.required?.clip_name?.[0] || [];
    const CLIPLoaderGGUFList = responseData?.CLIPLoaderGGUF?.input?.required?.clip_name?.[0]?.map((it) => `GGUF: ${it}`) || [];
    const cacheData = {
      loras: loralist,
      models: ModelList,
      samplers: samplerList,
      schedulers: schedulerList,
      vaes: vaeList,
      CLIPs: [...CLIPLoaderList, ...CLIPLoaderGGUFList],
      objectInfo: responseData,
    };
    wfUiState.fallbackCache = cacheData;
    await wfModuleCtx.saveFullComfyCache?.(cacheData);
    renderAllCards();
    wfModuleCtx.showToast?.("已刷新 ComfyUI 节点参数选项", "success");
  } catch (err) {
    wfModuleCtx.showToast?.(`刷新节点信息失败: ${err.message}`, "warning");
  } finally {
    wfUiState.isFetchingObjectInfo = false;
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.querySelector("i")?.classList.remove("fa-spin");
    }
  }
}

async function saveWorkflowWebUIChanges() {
  const settings = wfModuleCtx.getSettings?.() || {};
  const workerEl = document.getElementById("worker");
  if (!workerEl || !wfUiState.workingWorkflow) return;

  const skippedCount = Object.values(wfUiState.workingWorkflow).filter((n) => n && n._skip).length;
  const workflowJson = JSON.stringify(wfUiState.workingWorkflow, null, 2);

  workerEl.value = workflowJson;
  workerEl.dispatchEvent(new Event("input", { bubbles: true }));
  if (typeof window !== "undefined" && window.jQuery) {
    window.jQuery(workerEl).trigger("input");
  }

  let targetPreset = settings.workerid;
  if (!targetPreset || PROTECTED_WORKFLOW_NAMES.has(targetPreset)) {
    const newName = await wfModuleCtx.stylInput?.(
      "默认工作流不能被直接修改，请输入新的配置名称：",
      targetPreset ? `${targetPreset}-自定义` : "我的工作流"
    );
    if (!newName || !String(newName).trim()) {
      return;
    }
    targetPreset = String(newName).trim();
    const selectEl = document.getElementById("workerid");
    if (selectEl) {
      if (!settings.workers || !Object.prototype.hasOwnProperty.call(settings.workers, targetPreset)) {
        const opt = new Option(targetPreset, targetPreset);
        opt.title = targetPreset;
        selectEl.add(opt);
      }
      selectEl.value = targetPreset;
    }
    if (!settings.workers || typeof settings.workers !== "object") {
      settings.workers = {};
    }
    settings.workerid = targetPreset;
  }

  if (settings.workers && typeof settings.workers === "object") {
    settings.workers[targetPreset] = workflowJson;
  }
  settings.worker = workflowJson;

  // 若用户在 WebUI 面板修改了 %steps% 等占位符映射参数，同步回对应全局配置字段及设置 DOM
  for (const [settingKey, val] of Object.entries(wfUiState.pendingSettingOverrides)) {
    settings[settingKey] = val;
    const matchEntry = Object.values(PLACEHOLDER_SETTING_MAP).find((m) => m.key === settingKey);
    if (matchEntry?.domId) {
      const domEl = document.getElementById(matchEntry.domId);
      if (domEl) {
        domEl.value = String(val);
        domEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
  }

  wfModuleCtx.saveSettings?.();

  wfUiState.pendingSettingOverrides = {};
  wfUiState.originalWorkflow = deepCloneJson(wfUiState.workingWorkflow);
  wfUiState.originalSnapshotStr = JSON.stringify(wfUiState.originalWorkflow);
  renderAllCards();

  if (skippedCount > 0) {
    wfModuleCtx.showToast?.(`工作流 "${targetPreset}" 已保存（含 ${skippedCount} 个跳过节点）`, "success");
  } else {
    wfModuleCtx.showToast?.(`工作流 "${targetPreset}" 已保存`, "success");
  }
}

async function requestCloseWorkflowWebUI() {
  if (isWorkflowDirty()) {
    const ok = await wfModuleCtx.stylishConfirm?.("存在未保存的参数修改，确定要放弃修改并关闭吗？");
    if (!ok) return false;
  }
  closePlaceholderPopover();
  const modal = document.getElementById("st-chatu8-wfui-modal");
  if (modal) modal.style.display = "none";
  wfUiState.modalOpen = false;
  return true;
}

function ensureWorkflowWebUIModal() {
  let modal = document.getElementById("st-chatu8-wfui-modal");
  if (modal) return modal;

  modal = document.createElement("div");
  modal.id = "st-chatu8-wfui-modal";
  modal.className = "st-chatu8-wfui-backdrop";
  modal.style.display = "none";

  modal.innerHTML = `
    <div class="st-chatu8-wfui-dialog" role="dialog" aria-modal="true" aria-label="SD-WebUI 风格工作流参数">
      <div class="st-chatu8-wfui-header">
        <div class="st-chatu8-wfui-header-left">
          <i class="fa-solid fa-sliders st-chatu8-wfui-title-icon"></i>
          <div>
            <div class="st-chatu8-wfui-title">工作流参数可视化</div>
            <div class="st-chatu8-wfui-subtitle" id="st_chatu8_wfui_preset_pill">-</div>
          </div>
        </div>
        <div class="st-chatu8-wfui-header-actions">
          <button type="button" class="st-chatu8-wfui-icon-btn" id="st_chatu8_wfui_refresh_schema_btn" title="从 ComfyUI 刷新节点列表与选项">
            <i class="fa-solid fa-arrows-rotate"></i>
          </button>
          <button type="button" class="st-chatu8-wfui-header-btn" id="st_chatu8_wfui_nodegraph_btn" title="切换到节点连线视图">
            <i class="fa-solid fa-diagram-project"></i><span>节点图</span>
          </button>
          <button type="button" class="st-chatu8-wfui-close-btn" id="st_chatu8_wfui_close_btn" title="关闭">&times;</button>
        </div>
      </div>

      <div class="st-chatu8-wfui-scroll" id="st_chatu8_wfui_cards"></div>

      <div class="st-chatu8-wfui-footer">
        <span class="st-chatu8-wfui-dirty-label" id="st_chatu8_wfui_dirty_label">与工作流同步</span>
        <div class="st-chatu8-wfui-footer-btns">
          <button type="button" class="st-chatu8-wfui-btn" id="st_chatu8_wfui_reset_btn" disabled>重置</button>
          <button type="button" class="st-chatu8-wfui-btn is-primary" id="st_chatu8_wfui_save_btn">
            <i class="fa-solid fa-floppy-disk"></i> 保存修改
          </button>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  modal.addEventListener("click", (e) => {
    if (e.target === modal) {
      requestCloseWorkflowWebUI();
    }
  });
  modal.querySelector("#st_chatu8_wfui_close_btn").addEventListener("click", () => {
    requestCloseWorkflowWebUI();
  });
  modal.querySelector("#st_chatu8_wfui_refresh_schema_btn").addEventListener("click", () => {
    refreshObjectInfoFromServer();
  });
  modal.querySelector("#st_chatu8_wfui_nodegraph_btn").addEventListener("click", async () => {
    const closed = await requestCloseWorkflowWebUI();
    if (closed && typeof wfModuleCtx.openOriginalVisualizer === "function") {
      wfModuleCtx.openOriginalVisualizer();
    }
  });
  modal.querySelector("#st_chatu8_wfui_reset_btn").addEventListener("click", () => {
    if (!wfUiState.originalWorkflow) return;
    wfUiState.workingWorkflow = deepCloneJson(wfUiState.originalWorkflow);
    wfUiState.pendingSettingOverrides = {};
    renderAllCards();
  });
  modal.querySelector("#st_chatu8_wfui_save_btn").addEventListener("click", () => {
    saveWorkflowWebUIChanges();
  });

  // 监听 LoraManager 库推送修改：保持 WebUI 弹窗中的其他未保存编辑同时同步 LoRA 节点
  window.addEventListener("st-chatu8-lm-workflow-updated", (ev) => {
    if (!wfUiState.modalOpen || !wfUiState.workingWorkflow) return;
    const updatedWf = ev?.detail?.workflowObj;
    if (!updatedWf || typeof updatedWf !== "object") return;

    const wasDirtyBeforeSync = isWorkflowDirty();
    let changed = false;
    for (const [nodeId, updatedNode] of Object.entries(updatedWf)) {
      if (
        updatedNode &&
        Object.prototype.hasOwnProperty.call(LORA_MANAGER_NODE_TYPES, updatedNode.class_type) &&
        wfUiState.workingWorkflow[nodeId]
      ) {
        wfUiState.workingWorkflow[nodeId].inputs = deepCloneJson(updatedNode.inputs || {});
        if (!wasDirtyBeforeSync && wfUiState.originalWorkflow?.[nodeId]) {
          wfUiState.originalWorkflow[nodeId].inputs = deepCloneJson(updatedNode.inputs || {});
        }
        changed = true;
      }
    }
    if (changed) {
      if (!wasDirtyBeforeSync && wfUiState.originalWorkflow) {
        wfUiState.originalSnapshotStr = JSON.stringify(wfUiState.originalWorkflow);
      }
      rerenderSection("lora");
      updateModalFooterState();
    }
  });

  // 监听 LoRA 管理器触发服务端扫描：清理前端缓存，使参数可视化内的 LoRA 搜索也能立刻读到新 LoRA
  window.addEventListener("st-chatu8:lm-library-scanned", () => {
    wfUiState.loraApiCacheByUrl.clear();
  });

  return modal;
}

export async function openWorkflowWebUI() {
  const workerEl = typeof document !== "undefined" ? document.getElementById("worker") : null;
  const rawJson = workerEl ? workerEl.value.trim() : wfModuleCtx.getSettings?.()?.worker || "";
  if (!rawJson) {
    wfModuleCtx.showToast?.("没有工作流可以编辑，请先选择或输入工作流 JSON。", "warning");
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("工作流 JSON 必须是节点映射对象");
    }
  } catch (err) {
    wfModuleCtx.showToast?.(`工作流 JSON 格式不正确: ${err.message}`, "error");
    return;
  }

  wfUiState.originalWorkflow = deepCloneJson(parsed);
  wfUiState.originalSnapshotStr = JSON.stringify(wfUiState.originalWorkflow);
  wfUiState.workingWorkflow = deepCloneJson(parsed);
  wfUiState.pendingSettingOverrides = {};
  wfUiState.selectedLmNodeId = null;
  wfUiState.selectedMpByNode.clear();

  try {
    const [objInfo, fallbackCache] = await Promise.all([
      wfModuleCtx.getObjectInfo?.() || {},
      wfModuleCtx.getFallbackCache?.() || {},
    ]);
    wfUiState.objectInfo = objInfo && typeof objInfo === "object" ? objInfo : {};
    wfUiState.fallbackCache = fallbackCache && typeof fallbackCache === "object" ? fallbackCache : {};
  } catch {
    wfUiState.objectInfo = {};
    wfUiState.fallbackCache = {};
  }

  const modal = ensureWorkflowWebUIModal();
  renderAllCards();
  modal.style.display = "flex";
  wfUiState.modalOpen = true;
}

export function initWorkflowWebUI(settingsModal, ctx) {
  if (ctx && typeof ctx === "object") {
    wfModuleCtx = { ...wfModuleCtx, ...ctx };
  }
  wfUiState.initialized = true;
}
