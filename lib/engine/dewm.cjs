'use strict';
/* 暗水印抑制引擎（净影对标 · v1）
 *
 * 定位：抑制「静止暗纹水印」+ 干扰跨帧指纹对齐，不做「去除干净」的承诺。
 * 四层（按执行顺序）：
 *   L1 时域模板减法：逐帧空间高通 → 时域中值，提取「跨帧不动的偏移结构」→ 逐帧减回。
 *                     对半透明水印的面状偏移敏感（背景运动逐帧变号、中值≈0，水印偏移存活）。
 *                     只对「跨帧不动」的结构生效（台标/暗纹/固定字幕同命运）。
 *   L2 频域抑制：dctdnoiz 逐帧 2D-DCT 低通，压掉水印嵌入的中高频能量。
 *   L3 位平面清零：lutyuv 低 2~3 bit 抹平（LSB 域水印在重编码后本就基本失效，这里显式兜底）。
 *   L4 防回捞：亚像素级帧间漂移（crop 位移 + 回缩放，破坏块网格与跨帧平均对齐）+ 逐帧不相关噪声。
 *   L5 粒子满铺（可选，见 grain.js）：全屏铺满有直径、逐帧独立的颗粒纹理。
 *       L2~L4 是「把水印压下去」，L5 是「在水印原位置铺一层更高的本底」——
 *       检测端靠多帧平均提信噪比，粒子时间上不相关，平均后水印反而更钝。
 *
 * 红线：
 *   - 默认关闭；关闭时调用方不进入本模块，字节级输出不变。
 *   - 检测不到静止暗纹时 L1 自动跳过（防误伤无水印素材）。
 *   - 所有随机量走 PRNG(seed)，同 seed 可复现。
 *   - 效果表述只用「抑制 / 干扰 / 降低」。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const media = require('./ffmpeg.cjs');
const grain = require('./grain.cjs');

const DEFAULTS = Object.freeze({
  templateScale: 1.0,      // 模板提取分辨率系数（必须 1.0：降采样模板放大后与像素对不上，会整帧削错）
  sampleCount: 15,         // 中值模板抽样帧数（奇数）
  minMarkEnergy: 2.0,      // 时域中值高通能量下限
  minMarkRatio: 0.0008,    // 候选暗纹像素占比下限（0.08%），低于此判「无静止暗纹」
  ampThresh: 4,            // 单像素时域中值高通幅度门限：只有偏离够大才可能是水印笔画
  staticStd: 2.5,          // 逐像素时域标准差门的绝对下限（实际门 = max(此值, motionGateRatio×全画面运动)）
  motionGateRatio: 1.2,    // 自适应门系数：半透明笔画 std≈(1−α)×背景运动，须随画面运动水平放宽
  hpRadius: 3,             // 空间高通半径：须大于笔画粗细，笔画内部的面状偏移才捕获得到
  maxCap: 32,              // 单像素最大修正幅度（限制误伤）
  gain: 1.0,               // 模板减法增益
  l1: true, l2: true, l3: true, l4: true,
  dctSigma: 10,            // L2 强度（6 轻 / 10 中 / 14 重）
  lsbBits: 2,              // L3 清零位数（1~3）
  driftPx: 2,              // L4 帧间漂移幅度（px，0=关）
  noiseAmp: 4,             // L4 逐帧噪声 alls（0=关）
  grain: null,             // L5 粒子层（grain.LEVELS 的某一档数组；null=关）
});

const LEVELS = Object.freeze({
  light:  { l1: false, l2: true,  l3: true, l4: false, dctSigma: 6,  lsbBits: 1, driftPx: 0, noiseAmp: 0 },
  medium: { l1: true,  l2: true,  l3: true, l4: true,  dctSigma: 10, lsbBits: 2, driftPx: 2, noiseAmp: 3 },
  strong: { l1: true,  l2: true,  l3: true, l4: true,  dctSigma: 14, lsbBits: 3, driftPx: 4, noiseAmp: 6 },
});

const even = n => Math.max(2, Math.floor(n / 2) * 2);
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

function prng(seed) {
  let n = crypto.createHash('sha256').update(String(seed)).digest().readUInt32LE();
  return () => { n = (n + 0x6D2B79F5) >>> 0; let t = n; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/* ---------- 帧搬运：rawvideo 落文件（media.run 的 stdout 走字符串，不能承载二进制） ---------- */
async function grabGray(file, atSec, w, h, tmpDir, signal) {
  const raw = path.join(tmpDir, `g_${process.pid}_${crypto.randomBytes(4).toString('hex')}.raw`);
  try {
    await media.run(['-y', '-ss', Number(atSec.toFixed(3)), '-i', file, '-frames:v', '1',
      '-vf', `scale=${w}:${h},format=gray`, '-f', 'rawvideo', raw], null, signal);
    const buf = fs.readFileSync(raw);
    return buf.length === w * h ? buf : null;
  } catch { return null; } finally { try { fs.unlinkSync(raw); } catch {} }
}

/* ---------- 中值帧 + 高频模板 ---------- */
function medianFrame(frames, w, h) {
  const n = frames.length, out = Buffer.alloc(w * h), col = new Uint8Array(n);
  for (let i = 0; i < w * h; i++) {
    for (let k = 0; k < n; k++) col[k] = frames[k][i];
    // 小数组插入排序足够快（n≈21）
    for (let a = 1; a < n; a++) { const v = col[a]; let b = a - 1; while (b >= 0 && col[b] > v) { col[b + 1] = col[b]; b--; } col[b + 1] = v; }
    out[i] = col[n >> 1];
  }
  return out;
}

/* 浮点版中值（v2 检测用：逐帧空间高通是带符号浮点，不能走 Uint8 中值） */
function medianF(frames, w, h) {
  const n = frames.length, out = new Float32Array(w * h), col = new Float32Array(n);
  for (let i = 0; i < w * h; i++) {
    for (let k = 0; k < n; k++) col[k] = frames[k][i];
    for (let a = 1; a < n; a++) { const v = col[a]; let b = a - 1; while (b >= 0 && col[b] > v) { col[b + 1] = col[b]; b--; } col[b + 1] = v; }
    out[i] = col[n >> 1];
  }
  return out;
}

function medianOf(arr) {
  const col = Float32Array.from(arr);
  Array.prototype.sort.call(col, (a, b) => a - b);
  return col[col.length >> 1];
}

function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  const win = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    let sum = 0;
    for (let x = -r; x <= r; x++) sum += src[y * w + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = sum / win;
      sum += src[y * w + clamp(x + r + 1, 0, w - 1)] - src[y * w + clamp(x - r, 0, w - 1)];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -r; y <= r; y++) sum += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / win;
      sum += tmp[clamp(y + r + 1, 0, h - 1) * w + x] - tmp[clamp(y - r, 0, h - 1) * w + x];
    }
  }
  return out;
}

/* 分析：返回 {hasMark, hpEnergy, mad, markRatio, w, h, templateY}
 *
 * 检测口径 v2（2026-10-20 实测修正）：「逐帧空间高通 → 时域中值」，不是旧版「时域中值 → 空间高通」。
 *   原因：半透明水印的像素值 = α·水印 + (1−α)·背景，背景一动它就跟着动——
 *   旧法先取时域中值再高通，半透明笔画的面状偏移被高通滤掉、只剩边缘，
 *   且逐像素时域标准差判据（staticStd）会把随背景运动的半透明笔画整体排除
 *   （实测 mandelbrot+白字夹具：掩码只覆盖实际笔画的 ~15%，L1 减了个寂寞）。
 *   v2：背景边缘逐帧变号、时域中值≈0；水印偏移恒定、在中值里存活（含笔画内部），
 *   时域标准差只作自适应门（随画面整体运动水平放宽），不再一票否决。
 * templateY = 128 + 中值高通偏移（限幅 ±maxCap × 掩码平滑），供 blend 逐像素减法。 */
async function analyze(source, meta, opts = {}, signal) {
  const o = { ...DEFAULTS, ...opts };
  const scale = clamp(Number(o.templateScale) || 1, 0.5, 1);
  const w = even(meta.width * scale), h = even(meta.height * scale);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dewm-'));
  try {
    const n = clamp(Math.round(o.sampleCount) | 1, 5, 41); // 强制奇数
    const dur = Math.max(0.1, meta.duration);
    const frames = [];
    for (let i = 0; i < n; i++) {
      if (signal?.aborted) throw new Error('已停止');
      const buf = await grabGray(source, dur * (i + 0.5) / n, w, h, tmpDir, signal);
      if (buf) frames.push(buf);
    }
    if (frames.length < 5) throw new Error('抽样帧不足，无法建立时域模板');
    const m = frames.length, px = w * h;
    const median = medianFrame(frames, w, h);

    // 逐像素时域统计（标准差）：自适应门要参考画面整体运动水平
    const mean = new Float32Array(px), sq = new Float32Array(px);
    for (const f of frames) for (let i = 0; i < px; i++) { mean[i] += f[i]; sq[i] += f[i] * f[i]; }
    for (let i = 0; i < px; i++) { mean[i] /= m; sq[i] = Math.sqrt(Math.max(0, sq[i] / m - mean[i] * mean[i])); }
    const motion = medianOf(sq); // 全画面典型运动水平

    // 时域平均绝对差（仅报告用）
    let mad = 0;
    for (const f of frames) { let t = 0; for (let i = 0; i < px; i++) t += Math.abs(f[i] - median[i]); mad += t / px; }
    mad /= m;

    // v2 核心：逐帧空间高通 → 时域中值
    const hpRadius = clamp(Math.round(o.hpRadius) || 3, 1, 8);
    const hpFrames = frames.map(f => {
      const b = boxBlur(f, w, h, hpRadius), out = new Float32Array(px);
      for (let i = 0; i < px; i++) out[i] = f[i] - b[i];
      return out;
    });
    const medianHp = medianF(hpFrames, w, h);

    const ampThresh = Number(o.ampThresh);
    // 自适应门：静止判据随画面运动水平放宽（半透明笔画 std ≈ (1−α)×背景运动）
    const gate = Math.max(Number(o.staticStd), Number(o.motionGateRatio ?? 1.2) * motion);
    const mask = new Float32Array(px);
    let energy = 0, masked = 0;
    for (let i = 0; i < px; i++) {
      energy += Math.abs(medianHp[i]);
      if (Math.abs(medianHp[i]) >= ampThresh && sq[i] <= gate) { mask[i] = 1; masked++; }
    }
    energy /= px;
    // 掩码平滑（3×3 均值）：避免笔画边缘出现硬缝
    const smooth = boxBlur(mask, w, h, 1);
    const markRatio = masked / px;
    /* v3 模板：背景填充法。高通模板只能减「边缘」，减不掉笔画内部的平坦偏移
     * （模糊窗内笔画自占，高通幅度只剩零头——实测 30 灰阶的偏移只能逮到 ~9）。
     * 正确做法：把中值帧在掩码（膨胀 2px）区域用周边像素洋葱剥皮内插出「背景估计」，
     * 偏移 = 中值帧 − 背景估计，平坦内部的整体偏移也能拿到。 */
    const dilated = new Float32Array(px);
    const dBlur = boxBlur(mask, w, h, 2);
    for (let i = 0; i < px; i++) dilated[i] = dBlur[i] > 0 ? 1 : 0;
    // 洋葱剥皮填充：从未知区域边界向内，逐层用已知邻居均值填充
    const fill = Float32Array.from(median);
    const known = new Uint8Array(px);
    for (let i = 0; i < px; i++) known[i] = dilated[i] ? 0 : 1;
    let remaining = px - known.reduce((s, v) => s + v, 0);
    const nb = [-1, 1, -w, w];
    while (remaining > 0) {
      let progressed = 0;
      const updates = [];
      for (let i = 0; i < px; i++) {
        if (known[i]) continue;
        let s = 0, c = 0;
        for (const d of nb) {
          const j = i + d;
          if (j < 0 || j >= px) continue;
          if ((d === -1 && i % w === 0) || (d === 1 && i % w === w - 1)) continue;
          if (known[j]) { s += fill[j]; c++; }
        }
        if (c >= 2) updates.push(i, s / c);
      }
      for (let k = 0; k < updates.length; k += 2) { fill[updates[k]] = updates[k + 1]; known[updates[k]] = 1; remaining--; progressed++; }
      if (!progressed) break; // 孤立区域（理论不可达，防御）
    }
    // 偏移 = 中值帧 − 背景估计。分析域是 full-range gray（format=gray 展开），
    // blend 域是 limited YUV：差值按 219/255 折算，否则会过量减 ~16%。
    const rangeScale = Number(o.rangeScale ?? 219 / 255);
    const cap = Number(o.maxCap);
    const offset = new Float32Array(px);
    for (let i = 0; i < px; i++) {
      offset[i] = clamp(dilated[i] ? (median[i] - fill[i]) * rangeScale : 0, -cap, cap);
    }
    const templateY = Buffer.alloc(px);
    for (let i = 0; i < px; i++) {
      templateY[i] = clamp(Math.round(128 + offset[i] * smooth[i]), 0, 255);
    }
    // 掩码内平均幅度（用填充偏移，未平滑）与空间连贯性：
    // 水印 = 成片笔画块（连贯 + 有幅度）；运动残差 = 孤立散点（不连贯 + 幅度贴门限）。
    let ampSum = 0, cohSum = 0;
    for (let i = 0; i < px; i++) {
      if (!mask[i]) continue;
      ampSum += Math.abs(offset[i]);
      cohSum += smooth[i];
    }
    const maskedAmp = masked ? ampSum / masked : 0;
    const coherence = masked ? cohSum / masked : 0;
    const hasMark = markRatio >= Number(o.minMarkRatio)
      && maskedAmp >= Number(o.minMarkAmp ?? 8)
      && coherence >= Number(o.minCoherence ?? 0.45);
    return {
      hasMark, hpEnergy: Number(energy.toFixed(3)), mad: Number(mad.toFixed(3)),
      markRatio: Number(markRatio.toFixed(5)), maskedAmp: Number(maskedAmp.toFixed(2)), coherence: Number(coherence.toFixed(3)),
      w, h, sampleCount: m, templateSize: `${w}x${h}`, templateY,
    };
  } finally { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
}

/* yuv420p raw：Y 平面放 128+hp，U/V 平面全 128（中性），blend 对三平面统一公式时色度不受影响 */
function writeTemplateRaw(file, analysis) {
  const { w, h, templateY } = analysis;
  const chroma = Buffer.alloc((w / 2) * (h / 2), 128);
  fs.writeFileSync(file, Buffer.concat([templateY, chroma, chroma]));
}

/* ---------- 四层滤镜图 ---------- */
function buildGraph(w, h, o, seed) {
  const r = prng(seed);
  const parts = [];
  let label = 'src';
  if (o.l1) {
    parts.push(`[1:v]scale=${w}:${h}:flags=bicubic,format=yuv420p[tpl]`);
    parts.push(`[0:v][tpl]blend=all_expr='clip(A-${Number(o.gain).toFixed(3)}*(B-128)\\,0\\,255)'[l1]`);
    label = 'l1';
  }
  if (o.l2) { parts.push(`[${label}]dctdnoiz=sigma=${Number(o.dctSigma)}[l2]`); label = 'l2'; }
  if (o.l3) {
    const mask = 255 << (Number(o.lsbBits) & 3);
    parts.push(`[${label}]lutyuv=y='bitand(val\\,${mask})':u='bitand(val\\,${mask})':v='bitand(val\\,${mask})'[l3]`);
    label = 'l3';
  }
  if (o.l4) {
    const px = clamp(Math.round(o.driftPx), 0, 8);
    if (px > 0) {
      // 相位随帧号漂移：幅度 px，周期取互质数，避免固定位移被反算
      const ax = (0.55 + r() * 0.45).toFixed(3), ay = (0.55 + r() * 0.45).toFixed(3);
      const tx = (5 + Math.floor(r() * 6)), ty = (7 + Math.floor(r() * 6));
      parts.push(`[${label}]crop=w=iw-${px * 2}:h=ih-${px * 2}:x='${px}+${ax}*${px}*sin(n/${tx})':y='${px}+${ay}*${px}*cos(n/${ty})',scale=${w}:${h}:flags=bicubic,setsar=1[l4]`);
      label = 'l4';
    }
    if (o.noiseAmp > 0) {
      parts.push(`[${label}]noise=alls=${Math.round(o.noiseAmp)}:allf=t+u:all_seed=${Math.floor(r() * 2147483647)}[l4n]`);
      label = 'l4n';
    }
  }
  if (Array.isArray(o.grain) && o.grain.length) {
    const g5 = grain.graph({ w, h, fps: o.fps || 25, dur: o.dur || 10, in: label, out: 'l5', layers: o.grain });
    if (g5.parts.length) { parts.push(...g5.parts); label = g5.out; }
  }
  if (label === 'src') parts.push('[0:v]null[v]');
  else parts.push(`[${label}]format=yuv420p[v]`);
  return {
    graph: parts.join(';'),
    layers: ['l1', 'l2', 'l3', 'l4'].filter(k => o[k]).concat(Array.isArray(o.grain) && o.grain.length ? ['l5'] : []),
  };
}

async function wash(source, outPath, { level = 'medium', opts = {}, seed, duration, hasAudio = true, onProgress = null } = {}, signal) {
  const meta = await media.probe(source, signal);
  const preset = LEVELS[level] || LEVELS.medium;
  const o = { ...DEFAULTS, ...preset, ...opts };
  const w = even(meta.width), h = even(meta.height);
  const anime = await analyze(source, meta, o, signal);
  if (!anime.hasMark) o.l1 = false; // 无静止暗纹 → L1 自动跳过，避免误伤
  if (!anime.hasMark && !o.l2 && !o.l3 && !o.l4) throw new Error('未检测到静止暗纹，且 L2/L3/L4 全关，无需处理');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dewm-run-'));
  const tplRaw = path.join(tmpDir, 'tpl.yuv');
  const { graph, layers } = buildGraph(w, h, { ...o, fps: meta.fps || 25, dur: duration ?? meta.duration }, seed ?? crypto.randomInt(1, 2147483647));
  const args = ['-y', '-i', source];
  if (o.l1) { writeTemplateRaw(tplRaw, anime); args.push('-stream_loop', '-1', '-t', String(duration ?? meta.duration), '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${anime.w}x${anime.h}`, '-i', tplRaw); }
  args.push('-filter_complex', graph, '-map', '[v]');
  if (hasAudio && meta.hasAudio) args.push('-map', '0:a?', '-c:a', 'copy');
  // 带粒子层时必须高保真编码：CRF20 会把颗粒当噪声优先抹掉，L5 就白做了
  const hasGrain = Array.isArray(o.grain) && o.grain.length > 0;
  args.push('-c:v', 'libx264', '-crf', hasGrain ? '16' : '20', '-preset', 'medium');
  if (hasGrain) args.push('-tune', 'grain');
  args.push('-pix_fmt', 'yuv420p', '-map_metadata', '-1', outPath);
  try {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const t0 = Date.now();
    await media.run(args, onProgress, signal);
    const outMeta = await media.probe(outPath, signal);
    return {
      output: outPath, level, layers, analysis: { hasMark: anime.hasMark, hpEnergy: anime.hpEnergy, mad: anime.mad, markRatio: anime.markRatio, sampleCount: anime.sampleCount, templateSize: `${anime.w}x${anime.h}` },
      params: { dctSigma: o.dctSigma, lsbBits: o.lsbBits, driftPx: o.driftPx, noiseAmp: o.noiseAmp, gain: o.gain, grainLayers: hasGrain ? o.grain.length : 0 },
      out: { width: outMeta.width, height: outMeta.height, duration: Number(outMeta.duration.toFixed(3)), bitrate: outMeta.bitrate, size: outMeta.size },
      elapsedMs: Date.now() - t0,
    };
  } finally { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} }
}

module.exports = { DEFAULTS, LEVELS, analyze, buildGraph, wash, process: wash, writeTemplateRaw, medianFrame, boxBlur };

if (require.main === module) {
  const [src, out, level] = process.argv.slice(2);
  if (!src || !out) { console.error('用法: node dewm.js <源视频> <输出视频> [light|medium|strong]'); process.exit(2); }
  wash(src, out, { level: level || 'medium' })
    .then(r => { console.log(JSON.stringify(r, null, 2)); })
    .catch(e => { console.error('抑制失败:', e.message); process.exit(1); });
}
