'use strict';
/* 粒子满铺层（grain / L5）
 *
 * 定位：全屏铺满「大小可辨、逐帧刷新」的粒子纹理，同时服务两件事——
 *   ① 压暗水印残余：暗水印是「低幅度 + 跨帧稳定」的高频信号，检测端普遍靠多帧平均提信噪比。
 *      粒子幅度略高于水印且时间上不相关 → 平均之后水印被淹没在粒子本底里。
 *   ② 打散指纹对齐：每像素每帧都在变 → 帧哈希、块网格、跨帧配准都失去稳定参照。
 *
 * 与「直接加噪」的区别（这是本层存在的理由）：
 *   普通 noise 是高密度细噪点：肉眼像雪花、观感掉档，且被平台二次压缩优先抹掉。
 *   本层用「低分辨率噪声源 → 放大」造出有直径的团块颗粒（胶片颗粒感），
 *   配合编码端 -tune grain，编码器会把它当纹理保留，二次压缩后不易被抹平。
 *
 * 红线：
 *   - 默认关闭（LAYERS 为空即不插入任何滤镜），关闭时输出字节级不变。
 *   - 只加纹理、不改几何、不改时长、不改音轨。
 *   - 同 seed 可复现；opacity 上限 0.4，避免把画面糊成噪点墙。
 */

const MAX_GAIN = 0.4;

/* 幅度换算（全部实测，别凭感觉调）：
 *   noise alls=N 的实际 σ ≈ N/4.6；
 *   混合方式选线性加法 `A+(B-128)*k` 而不是 softlight——softlight 中间调传递率只有
 *   0.34 且随亮度漂移（实测 alls=80/k=0.32 只得到 σ=1.84），无法定量；线性加法 σ_out = σ_layer × k。
 *   三档按「目标残差 σ」反推：light≈1.5 → medium≈4.4 → strong≈6.5（≈32dB，胶片颗粒感）。
 *   下限取 1.5：暗水印残留幅度通常 1~3 灰阶，低于这个量级压不住。 */
const DEFAULTS = Object.freeze({
  div: 4,          // 粒子直径系数：噪声源按 1/div 分辨率生成后放大，div 越大颗粒越粗
  amp: 100,        // 噪声幅度（noise alls，σ ≈ amp/4.6）；ffmpeg alls 硬上限 100，超了会直接报错
  gain: 0.16,      // 线性叠加增益（残差 σ = 层 σ × gain）
  seed: null,      // 不传则自动生成（可复现需显式传）
});

/* 三档：细颗粒 → 细+粗双尺度。跟去暗水印三档同名，UI 上一个档位可同时选两边。 */
const LEVELS = Object.freeze({
  light:  [{ div: 6, amp: 100, gain: 0.08 }],
  medium: [{ div: 4, amp: 100, gain: 0.16 }],
  strong: [{ div: 4, amp: 100, gain: 0.22 }, { div: 12, amp: 100, gain: 0.08 }],
});

const even = n => Math.max(2, Math.floor(n / 2) * 2);
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

function normLayers(input) {
  const list = Array.isArray(input) ? input : (input ? [input] : []);
  return list.map((l, i) => ({
    div: clamp(Math.round(Number(l.div) || DEFAULTS.div), 2, 32),
    amp: clamp(Math.round(Number(l.amp ?? DEFAULTS.amp)), 2, 100), // 100 = ffmpeg alls 硬上限
    gain: clamp(Number(l.gain ?? l.opacity ?? DEFAULTS.gain), 0.01, MAX_GAIN),
    seed: Number.isFinite(Number(l.seed)) ? Math.floor(Number(l.seed)) : 20261020 + i * 7919,
  }));
}

/**
 * 生成滤镜片段（供 filter_complex 拼装）。
 * @param {object} p
 * @param {number} p.w @param {number} p.h 目标分辨率（必须偶数）
 * @param {number} p.fps @param {number} p.dur 帧率与时长（color 源要显式给，否则无限长）
 * @param {string} p.in 输入标签（不含方括号）
 * @param {string} p.out 输出标签
 * @param {Array}  p.layers 见 LEVELS
 * @returns {{parts: string[], out: string, layers: number}}
 */
function graph({ w, h, fps, dur, in: inLabel = 'src', out = 'grain', layers } = {}) {
  const W = even(w), H = even(h);
  const F = Math.max(1, Number(fps) || 25);
  const D = Math.max(0.1, Number(dur) || 1);
  const ls = normLayers(layers);
  if (!ls.length) return { parts: [], out: inLabel, layers: 0 };

  const parts = [];
  let label = inLabel;
  ls.forEach((l, i) => {
    const gw = even(W / l.div), gh = even(H / l.div);
    const t = `${out}_src${i}`;
    // 中性灰当底（softlight 对 128 是恒等），加噪后放大 → 有直径的颗粒；色度清零避免色噪
    parts.push(
      `color=c=gray:s=${gw}x${gh}:r=${F}:d=${D},format=yuv420p,` +
      `noise=alls=${l.amp}:allf=t+u:all_seed=${l.seed},` +
      `lutyuv=u=128:v=128,scale=${W}:${H}:flags=neighbor,gblur=sigma=1:steps=1[${t}]`
    );
    const o = `${out}_m${i}`;
    // 线性加法：残差幅度 = 层幅度 × gain，可精确定量（softlight 是非线性，不可控）
    parts.push(`[${label}][${t}]blend=all_expr='clip(A+(B-128)*${l.gain.toFixed(3)}\\,0\\,255)':shortest=1[${o}]`);
    label = o;
  });
  return { parts, out: label, layers: ls.length };
}

/**
 * 只做粒子满铺（不动暗水印），供单独调用与验收使用。
 */
async function apply(source, outPath, { level = 'medium', layers, seed, fps, duration } = {}, signal) {
  const media = require('./ffmpeg.cjs');
  const fs = require('fs');
  const path = require('path');
  const meta = await media.probe(source, signal);
  const ls = normLayers(layers || LEVELS[level] || LEVELS.medium)
    .map((l, i) => ({ ...l, seed: Number.isFinite(Number(seed)) ? Math.floor(Number(seed)) + i * 7919 : l.seed }));
  const g = graph({
    w: meta.width, h: meta.height,
    fps: fps || meta.fps || 25,
    dur: duration ?? meta.duration,
    in: '0:v', out: 'v', layers: ls,
  });
  const args = ['-y', '-i', source, '-filter_complex', g.parts.join(';'), '-map', `[${g.out}]`];
  if (meta.hasAudio) args.push('-map', '0:a?', '-c:a', 'copy');
  // -tune grain：让 x264 把颗粒当纹理保留，否则 CRF 会优先把粒子抹平（这层就白做了）
  args.push('-c:v', 'libx264', '-crf', '16', '-preset', 'medium', '-tune', 'grain',
    '-pix_fmt', 'yuv420p', '-map_metadata', '-1', outPath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const t0 = Date.now();
  await media.run(args, null, signal);
  const om = await media.probe(outPath, signal);
  return {
    output: outPath, level, layers: ls, elapsedMs: Date.now() - t0,
    out: { width: om.width, height: om.height, duration: Number(om.duration.toFixed(3)), bitrate: om.bitrate, size: om.size },
  };
}

module.exports = { DEFAULTS, LEVELS, MAX_GAIN, normLayers, graph, apply };
