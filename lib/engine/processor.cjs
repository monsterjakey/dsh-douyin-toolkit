'use strict';
/**
 * processor.cjs — 原创化滤镜图（从原软件移植，只保留本插件实际用到的分支）
 *
 * 保留：裁切 / 缩放 / 镜像 / 微旋 / 变速 / 去头尾 / 帧率抖动 /
 *       色彩 / 锐化 / 噪声 / 音量 / 音频噪声 / 统一分辨率。
 * 去掉（本插件从不启用，输出不变）：画中画、贴纸/边框、光效、变调、
 *       抽帧丢帧、MD5/SHA256 尾部补强、分镜模式。
 */
const crypto = require('crypto');

function prng(seed) {
  let n = crypto.createHash('sha256').update(String(seed)).digest().readUInt32LE();
  return () => {
    n = (n + 0x6d2b79f5) >>> 0;
    let t = n;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (n, a, b) => Math.min(b, Math.max(a, Number(n)));
const LEVELS = ['light', 'medium', 'strong'];

/** 把 proc.orig 解析成一次处理使用的参数（含随机化）。 */
function parameters(proc = {}, seed) {
  const o = proc.orig || {};
  const on = (key) => o[`orig${key}`] === true;
  const val = (key, alias, def) => o[alias] ?? (on(key) ? o[`orig${key}Val`] ?? def : null);
  const randomize = !!(o.randomize || o.origRandomize);
  const choose = (key, values, current) =>
    randomize ? values[Math.floor(prng(`${seed}:${key}`)() * values.length)] : current;

  if (o.origMaster === false) return { speed: 1, trimStart: 0, trimEnd: 0 };

  const p = {
    crop: val('Crop', 'crop', 3),
    zoom: val('Zoom', 'zoom', 0.02),
    color: val('Color', 'color', 'medium'),
    sharpen: val('Sharpen', 'sharpen', 'medium'),
    noise: val('Noise', 'noise', 'medium'),
    mirror: !!(o.mirror || on('Mirror')),
    rotate: o.rotate ?? (on('Rotate') ? Number(o.origRotateVal || 2) * (o.origRotateDir === 'ccw' ? -1 : 1) : null),
    speed: o.speed ?? (on('Speed') ? Number(o.origSpeedVal || 1) : 1),
    trimStart: Number(o.trimStart ?? (on('Trim') ? o.origTrimStart || 0 : 0)),
    trimEnd: Number(o.trimEnd ?? (on('Trim') ? o.origTrimEnd || 0 : 0)),
    audioNoise: !!(o.audioNoise || on('AudioNoise')),
    volume: o.volume ?? (on('Volume') ? Number(o.origVolumeVal ?? 14) : null),
    hq: !!(o.hq || on('Hq')),
    randomize,
  };

  if (on('FpsJitter')) p.fpsJitter = 1 + (prng(`${seed}:fpsJitter`)() - 0.5) * 0.006;

  if (p.crop != null) {
    if (o.crop != null) p.crop *= 100;
    p.crop = choose('crop', [1, 2, 3, 5, 8], clamp(p.crop, 1, 8));
  }
  for (const key of ['color', 'noise', 'sharpen']) {
    if (p[key] != null) p[key] = choose(key, LEVELS, p[key]);
  }
  if (p.zoom != null) p.zoom = choose('zoom', [0.01, 0.02, 0.03, 0.05, 0.08], clamp(p.zoom, 0.01, 0.08));
  if (p.rotate) p.rotate = choose('rotate', [-3, -2, -1, 1, 2, 3], clamp(p.rotate, -3, 3));
  if (p.speed !== 1) {
    const options = Array.from({ length: 31 }, (_, index) => Number((0.9 + index * 0.01).toFixed(2)));
    p.speed = choose('speed', options, clamp(p.speed, 0.9, 1.2));
  }
  if (p.volume != null) {
    p.volume = Number.isFinite(Number(p.volume)) ? Number(p.volume) : 14;
    if (randomize) p.volume *= 0.9 + prng(`${seed}:volumeJitter`)() * 0.2;
    p.volume = Number(clamp(p.volume, -10, 20).toFixed(1));
  }

  p.zoomPeriod = 3 + prng(`${seed}:zoomPeriod`)() * 3;
  p.noiseSeed = Math.floor(prng(`${seed}:noise`)() * 2147483647);
  p.noiseAmplitude = 0.001 + prng(`${seed}:audioNoise`)() * 0.005;
  if (p.crop != null) p.crop = clamp(p.crop + (prng(`${seed}:cropJitter`)() - 0.5), 1, 8);
  p.colorJitter = Array.from({ length: 3 }, (_, index) => 0.8 + prng(`${seed}:colorJitter${index}`)() * 0.4);
  p.sharpenJitter = 0.8 + prng(`${seed}:sharpenJitter`)() * 0.4;
  p.noiseJitter = 0.8 + prng(`${seed}:noiseJitter`)() * 0.4;
  return p;
}

/* ---- 纯参数 → 滤镜片段 ---- */
const trim = (start, end) => `trim=start=${start}:end=${end},setpts=PTS-STARTPTS`;
const speed = (value) => `setpts=PTS/${value}`;
const rotate = (deg, w, h, factor = 1.12) =>
  `scale=trunc(iw*${factor}/2)*2:trunc(ih*${factor}/2)*2,rotate=${deg}*PI/180:ow=iw:oh=ih:c=black,scale=${w}:${h}`;
const mirror = () => 'hflip';
const crop = (percent, w, h) =>
  `crop=trunc(iw*(1-2*${percent}/100)/2)*2:trunc(ih*(1-2*${percent}/100)/2)*2:x=iw*${percent}/100:y=ih*${percent}/100,scale=${w}:${h}`;
const zoom = (amount, period, w, h) =>
  `scale=eval=frame:w=trunc(iw*(1+${amount}*abs(sin(2*PI*t/${period})))/2)*2:h=trunc(ih*(1+${amount}*abs(sin(2*PI*t/${period})))/2)*2,crop=w=${w}:h=${h}:x=(iw-${w})/2:y=(ih-${h})/2`;
const EQ = {
  light: 'eq=brightness=0.01:contrast=1.02:saturation=1.03',
  medium: 'eq=brightness=0.02:contrast=1.05:saturation=1.06',
  strong: 'eq=brightness=0.03:contrast=1.08:saturation=1.10',
};
const color = (level, jitter = [1, 1, 1]) =>
  EQ[level].replace(/(brightness|contrast|saturation)=([0-9.]+)/g, (_match, key, value) => {
    const index = ['brightness', 'contrast', 'saturation'].indexOf(key);
    return `${key}=${key === 'brightness' ? Number(value) * jitter[index] : 1 + (Number(value) - 1) * jitter[index]}`;
  });
const sharpen = (level, jitter = 1) => `unsharp=5:5:${{ light: 0.3, medium: 0.6, strong: 1 }[level] * jitter}`;
const noise = (level, seed, jitter = 1) => `noise=alls=${{ light: 8, medium: 15, strong: 25 }[level] * jitter}:allf=t+u:all_seed=${seed}`;
const audioNoise = (amplitude, duration, seed) =>
  `anoisesrc=color=pink:amplitude=${amplitude}:duration=${duration}:seed=${seed}`;

/** 生成一次处理的完整滤镜图。 */
function build(proc, meta, seed) {
  const p = parameters(proc, seed);
  const w = Math.floor(meta.width / 2) * 2;
  const h = Math.floor(meta.height / 2) * 2;
  const duration = (meta.duration - p.trimStart - p.trimEnd) / (p.speed || 1);
  if (duration <= 0) throw new Error('去头尾时长超过源视频');

  const size = { '1080p': [1920, 1080], '720p': [1280, 720], '2k': [2560, 1440] }[proc.resolution];
  const sizeFilters = [];
  if (size) {
    if (meta.height > meta.width) size.reverse();
    sizeFilters.push(
      `scale=${size[0]}:${size[1]}:force_original_aspect_ratio=decrease,pad=${size[0]}:${size[1]}:(ow-iw)/2:(oh-ih)/2`,
    );
  }
  if (p.fpsJitter) {
    const base = proc.fps && proc.fps !== 'keep' ? Number(proc.fps) : meta.fps;
    if (!Number.isFinite(base) || base <= 0) throw new Error('帧率重采样需要有效源帧率或目标帧率');
    sizeFilters.push(`fps=${(base * p.fpsJitter).toFixed(3)}`);
  } else if (proc.fps && proc.fps !== 'keep') {
    sizeFilters.push(`fps=${proc.fps}`);
  }

  const chain = [];
  if (p.trimStart || p.trimEnd) chain.push(trim(p.trimStart, meta.duration - p.trimEnd));
  if (p.speed !== 1) chain.push(speed(p.speed));
  if (p.rotate) chain.push(rotate(p.rotate, w, h));
  if (p.mirror) chain.push(mirror());
  if (p.crop != null) chain.push(crop(p.crop, w, h));
  if (p.zoom != null) chain.push(zoom(p.zoom, p.zoomPeriod, w, h));
  chain.push(...sizeFilters);

  const graph = [`[0:v]${chain.join(',') || 'null'}[base]`];
  const post = [];
  if (p.color) post.push(color(p.color, p.colorJitter));
  if (p.sharpen) post.push(sharpen(p.sharpen, p.sharpenJitter));
  if (p.noise) post.push(noise(p.noise, p.noiseSeed, p.noiseJitter));
  post.push('format=yuv420p');
  graph.push(`[base]${post.join(',')}[v]`);

  if (meta.hasAudio) {
    const audio = [];
    if (p.trimStart || p.trimEnd) audio.push(`atrim=start=${p.trimStart}:end=${meta.duration - p.trimEnd},asetpts=PTS-STARTPTS`);
    if (p.volume != null) audio.push(`volume=${p.volume}dB`);
    if (p.speed !== 1) audio.push(`atempo=${p.speed}`);
    graph.push(`[0:a]${audio.join(',') || 'anull'}[audio]`);
    if (p.audioNoise) {
      graph.push(`${audioNoise(p.noiseAmplitude, duration, p.noiseSeed)}[an]`);
      graph.push('[audio][an]amix=inputs=2:duration=first:normalize=0[a]');
    } else {
      graph.push('[audio]anull[a]');
    }
  }

  const filters = Boolean(
    chain.length || post.length > 1 || (meta.hasAudio && p.volume != null) || p.audioNoise,
  );
  return {
    parameters: p,
    inputs: [],
    graph: graph.join(';'),
    duration,
    filters,
    tail: Buffer.alloc(0),
  };
}

module.exports = { parameters, build, prng };
