'use strict';
/**
 * ffmpeg.cjs — 去重引擎的本地 ffmpeg 运行时（macOS/Linux 适配版）
 *
 * 原软件里的 media.js 绑定 Windows（where.exe / ffmpeg.exe / 硬编探测），
 * 这里保留引擎需要的四个接口：probe / run / execute / resolveBin，
 * 其余（硬编、封面、装饰图、QC 转码）不参与「去重」主线，不移植。
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const TIMEOUT_MS = 30 * 60 * 1000;
const STDERR_TAIL_LINES = 12;

let explicitPath = '';
let cached = null;

const KNOWN_CANDIDATES = [
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/usr/bin/ffmpeg',
];

function looksLikePath(value) {
  return value.includes('/') || value.includes('\\');
}

function stderrTail(text, lines = STDERR_TAIL_LINES) {
  return String(text || '')
    .replace(/\r/g, '')
    .trim()
    .split('\n')
    .filter((line) => line.trim())
    .slice(-lines)
    .join('\n');
}

function parseVersion(text) {
  const match = String(text || '').match(/ffmpeg version\s+(\S+)/i);
  return match ? match[1] : null;
}

function versionOf(command) {
  try {
    const result = require('child_process').execFileSync(command, ['-version'], {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return parseVersion(result) || 'unknown';
  } catch {
    return null;
  }
}

/** 设置/覆盖 ffmpeg 可执行文件路径（插件 config.ffmpegPath）。 */
function setFfmpegPath(value) {
  explicitPath = typeof value === 'string' ? value.trim() : '';
  cached = null;
}

/** 解析 ffmpeg：显式路径 > 环境变量 > 插件 vendor/ffmpeg > 常见安装位置 > PATH。 */
function resolveBin() {
  if (cached) return cached;
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  for (const key of ['DOUYIN_KIT_FFMPEG', 'FFMPEG']) {
    const value = typeof process.env[key] === 'string' ? process.env[key].trim() : '';
    if (value) candidates.push(value);
  }
  candidates.push(path.resolve(__dirname, '..', '..', 'vendor', 'ffmpeg'));
  candidates.push(...KNOWN_CANDIDATES);
  candidates.push('ffmpeg');

  for (const candidate of candidates) {
    if (looksLikePath(candidate) && !fs.existsSync(candidate)) continue;
    const version = versionOf(candidate);
    if (!version) continue;
    const dir = looksLikePath(candidate) ? path.dirname(candidate) : '';
    const ffprobeCandidate = dir ? path.join(dir, 'ffprobe') : 'ffprobe';
    const ffprobe = fs.existsSync(ffprobeCandidate) ? ffprobeCandidate : null;
    cached = { ok: true, path: candidate, version, ffprobe };
    return cached;
  }
  cached = { ok: false, path: null, version: null, ffprobe: null };
  return cached;
}

function binError() {
  const error = new Error('未找到 ffmpeg：请在插件设置里配置 ffmpegPath，或把 ffmpeg 放到 PATH');
  error.code = 'ffmpeg_missing';
  return error;
}

function ffmpegExitError(file, args, code, stderr) {
  const error = new Error(
    `ffmpeg 退出码 ${code}：${stderrTail(stderr)}\n命令：${path.basename(file)} ${args.join(' ').slice(0, 1200)}`,
  );
  error.code = 'ffmpeg_failed';
  error.stderr = stderrTail(stderr, 40);
  return error;
}

/** 执行任意可执行文件（ffmpeg / ffprobe），带进度解析、stderr 尾部和可中断。 */
function execute(file, args, { signal, onProgress, onStderr } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('已停止'));
    let child;
    try {
      child = spawn(file, args, {
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return reject(error);
    }
    let stdout = '';
    let stderr = '';
    let pending = '';
    let settled = false;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, TIMEOUT_MS);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const abort = () => {
      try { child.kill('SIGKILL'); } catch {}
    };
    if (signal) signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      pending += chunk;
      let index;
      while ((index = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, index).trim();
        pending = pending.slice(index + 1);
        if (line.startsWith('out_time_us=')) {
          const seconds = Number(line.split('=')[1]) / 1000000;
          if (Number.isFinite(seconds)) onProgress && onProgress(seconds);
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-64000);
      if (onStderr) onStderr(chunk.toString());
    });
    child.on('error', (error) => {
      if (signal) signal.removeEventListener('abort', abort);
      finish(reject, error);
    });
    child.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', abort);
      if (signal && signal.aborted) return finish(reject, new Error('已停止'));
      if (code !== 0) return finish(reject, ffmpegExitError(file, args, code, stderr));
      finish(resolve, stdout);
    });
  });
}

/** 用 ffprobe（存在时）或 `ffmpeg -i` 读取媒体信息。 */
async function probe(file, signal) {
  const bin = resolveBin();
  if (!bin.ok) throw binError();
  if (!fs.existsSync(file)) throw Object.assign(new Error('文件不存在：' + file), { code: 'not_found' });

  if (bin.ffprobe) {
    const json = JSON.parse(
      await execute(bin.ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-print_format', 'json', file], { signal }),
    );
    const video = json.streams.find((stream) => stream.codec_type === 'video');
    if (!video) throw new Error('文件不含视频流');
    const rate = (value) => {
      const [a, b] = String(value || '0/1').split('/').map(Number);
      return b ? a / b : 0;
    };
    const [num, den] = (video.avg_frame_rate || '0/1').split('/').map(Number);
    return {
      duration: Number(json.format.duration) || 0,
      width: video.width,
      height: video.height,
      fps: den ? num / den : 0,
      size: fs.statSync(file).size,
      hasAudio: json.streams.some((stream) => stream.codec_type === 'audio'),
      rFps: rate(video.r_frame_rate),
      avgFps: rate(video.avg_frame_rate),
      vfr: Math.abs(rate(video.r_frame_rate) - rate(video.avg_frame_rate)) > 0.01,
      codec: video.codec_name,
      pixFmt: video.pix_fmt,
      bitrate: Number(video.bit_rate || json.format.bit_rate) || 0,
      sar: video.sample_aspect_ratio,
      r_frame_rate: video.r_frame_rate,
      avg_frame_rate: video.avg_frame_rate,
      nb_frames: video.nb_frames,
    };
  }

  // 无 ffprobe：解析 `ffmpeg -i` 的 stderr（`-i` 本身以退出码 1 结束）。
  let stderr = '';
  await execute(bin.path, ['-hide_banner', '-i', file], {
    signal,
    onStderr: (chunk) => { stderr = (stderr + chunk).slice(-200000); },
  }).catch((error) => { if (!error.stderr) throw error; stderr = error.stderr; });

  const durationMatch = stderr.match(/Duration:\s+(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const videoLine = (stderr.match(/Stream #[^\n]*Video:[^\n]*/) || [''])[0];
  const audioLine = (stderr.match(/Stream #[^\n]*Audio:[^\n]*/) || [''])[0];
  const sizeMatch = videoLine.match(/(\d{2,5})x(\d{2,5})/);
  const fpsMatch = videoLine.match(/([\d.]+)\s*fps/);
  const bitrateMatch = videoLine.match(/(\d+)\s*kb\/s/);
  const overallMatch = stderr.match(/bitrate:\s*(\d+)\s*kb\/s/);
  if (!sizeMatch) throw new Error('无法解析视频信息（可能不是视频文件）：' + file);
  const duration = durationMatch
    ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
    : 0;
  const fps = fpsMatch ? Number(fpsMatch[1]) : 0;
  return {
    duration,
    width: Number(sizeMatch[1]),
    height: Number(sizeMatch[2]),
    fps,
    size: fs.statSync(file).size,
    hasAudio: Boolean(audioLine),
    rFps: fps,
    avgFps: fps,
    vfr: false,
    codec: (videoLine.match(/Video:\s*([a-z0-9_]+)/i) || [null, ''])[1],
    pixFmt: (videoLine.match(/(yuv[a-z0-9]+)[,( ]/i) || [null, ''])[1],
    bitrate: (bitrateMatch ? Number(bitrateMatch[1]) : overallMatch ? Number(overallMatch[1]) : 0) * 1000,
  };
}

/** 跑 ffmpeg（统一加 -nostdin -v error -progress pipe:1）。 */
async function run(args, onProgress, signal) {
  const bin = resolveBin();
  if (!bin.ok) throw binError();
  return execute(bin.path, ['-nostdin', '-v', 'error', '-progress', 'pipe:1', ...args], { signal, onProgress });
}

/** 取帧（去重引擎分析暗纹时会调用）。 */
async function frame(file, outPng, atSec = 0, signal) {
  await run(['-y', '-ss', String(atSec), '-i', file, '-frames:v', '1', '-update', '1', outPng], null, signal);
}

module.exports = {
  setFfmpegPath,
  resolveBin,
  probe,
  run,
  execute,
  frame,
  stderrTail,
};
