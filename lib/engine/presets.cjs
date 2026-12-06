'use strict';
/* 三档处理预设（净影对标）
 *
 * 与竞品的对应关系（净影官网口径 → 我们的实现）：
 *   clarity  最清晰   ：抖动/位移/去对齐全关、码率不限      → dewm light（只做频域+位平面，不动几何）
 *   balanced 推荐     ：抖动关、位移 2px、去对齐 4px、码率跟源 → dewm medium + 轻度几何扰动
 *   shield   防回捞   ：抖动 1.2 级、位移 2px、去对齐 4px     → dewm strong + 分镜级几何/噪声扰动
 *
 * 差异点如实标注：竞品用「分区局部 warp + 块网格去对齐」，我们用
 * 「整帧亚像素漂移 + 逐镜微旋 + 逐帧不相关噪声」做等效干扰，不声称等价。
 *
 * 三件事的组合口径（业主 2026-10-20 定）：
 *   暗水印 = dewm L1~L4（压下去）
 *   指纹   = proc.orig 的几何层（镜像/裁切/变速/分镜）+ L5 粒子（打散跨帧对齐）
 *   粒子满铺 = dewm L5（grain.js，全屏铺满、逐帧独立）
 *   L5 只对 balanced/shield 开；clarity 保留纯净画质（客户明确要"最清晰"时不能偷偷加颗粒）。
 *
 * 红线：三档都只是「抑制/干扰」，不给「过审保证」；引擎侧开关默认关闭，
 *       未显式选档时行为与旧版字节级一致。
 */

const grain = require('./grain.cjs');

const PRESETS = Object.freeze({
  clarity: {
    id: 'clarity',
    label: '最清晰',
    hint: '画质优先：只压暗纹与频域水印，不动几何，适合本身已接近原创的素材',
    dewm: { level: 'light' },
    proc: {
      encoder: 'auto',
      resolution: 'keep',
      fps: 'keep',
      orig: {
        originalMaster: true,
        hq: true,
        origCrop: false,
        origZoom: false,
        origMirror: false,
        origRotate: false,
        origNoise: false,
        origFpsJitter: false,
      },
    },
  },
  balanced: {
    id: 'balanced',
    label: '推荐',
    hint: '画质与差异平衡：清洗 + 轻微裁切/帧率微移，多数素材建议这档',
    dewm: { level: 'medium', grain: grain.LEVELS.medium },
    proc: {
      encoder: 'auto',
      resolution: 'keep',
      fps: 'keep',
      orig: {
        originalMaster: true,
        hq: false,
        crop: 1,
        origCrop: true,
        origCropVal: 1,
        origNoise: true,
        origNoiseVal: 'light',
        origFpsJitter: true,
      },
    },
  },
  shield: {
    id: 'shield',
    label: '防回捞',
    hint: '差异优先：强清洗 + 裁切/缩放/微旋/噪声全开，画面观感会有轻微变化',
    dewm: { level: 'strong', grain: grain.LEVELS.strong, opts: { driftPx: 4, noiseAmp: 6 } },
    proc: {
      encoder: 'auto',
      resolution: 'keep',
      fps: 'keep',
      orig: {
        originalMaster: true,
        hq: false,
        crop: 3,
        origCrop: true,
        origCropVal: 3,
        origZoom: true,
        origZoomVal: 0.02,
        origColor: true,
        origColorVal: 'medium',
        // 业主 2026-10-20 拍板：L5 grain strong 已是强满铺团块颗粒，
        // 细噪点（origNoise）再开会偏花，shield 档关闭（交接文档待办④）。
        origNoise: false,
        origRotate: true,
        origRotateVal: 1,
        origFpsJitter: true,
        origAudioNoise: true,
      },
    },
  },
});

const ORDER = ['clarity', 'balanced', 'shield'];

function get(id) {
  const p = PRESETS[id];
  if (!p) throw new Error(`未知档位 ${id}，可选：${ORDER.join(' / ')}`);
  return p;
}

// 引擎可直接使用的 proc 对象（浅拷贝，避免 UI 侧改到常量）
function toProc(id, extra = {}) {
  const p = get(id);
  return { ...p.proc, ...extra, orig: { ...p.proc.orig, ...(extra.orig || {}) } };
}

// 供 dewm.wash 直接使用的 opts（level 单独传，其余进 opts）
function dewmOpts(id) {
  const d = get(id).dewm || {};
  const { level, opts: inner, ...rest } = d;
  return { level: level || 'medium', opts: { ...rest, ...(inner || {}) } };
}

function list() {
  return ORDER.map(id => ({ id, label: PRESETS[id].label, hint: PRESETS[id].hint }));
}

module.exports = { PRESETS, ORDER, get, toProc, dewmOpts, list };
