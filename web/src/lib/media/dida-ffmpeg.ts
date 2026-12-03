/**
 * dida 宿主 ffmpeg 的兼容层：让影策的两处媒体处理改用宿主内置的 ffmpeg，
 * 不再自带 `ffmpeg-core.wasm`（31MB，且 wasm 版性能比原生二进制差一个量级）。
 *
 * 为什么要做兼容层而不是直接改调用点：`@ffmpeg/ffmpeg` 的 API 是
 * 「内存文件系统 + exec(args)」的形态（writeFile / exec / readFile / deleteFile），
 * 而宿主的 `window.dida.media` 是「真实文件 + 命令行」形态。两边语义不同，
 * 用一层适配把差异吃掉，调用点几乎不用改。
 *
 * 宿主内置的是 LGPL 构建：转封装 / 抽帧 / 拼接 / 字幕 / 转码都可用；
 * 缺的是「编码 H.264」（需 GPL 的 libx264）。影策的剪辑链路用的是
 * mpeg4/内置编码器，不受影响。
 */

/** 与 `@ffmpeg/ffmpeg` 的 FFmpeg 类形状对齐（调用点按这个类型用）。 */
export interface DidaFFmpegLike {
  load(options?: unknown): Promise<boolean>;
  writeFile(name: string, data: Uint8Array): Promise<boolean>;
  exec(args: string[], timeoutMs?: number): Promise<number>;
  readFile(name: string): Promise<Uint8Array>;
  deleteFile(name: string): Promise<boolean>;
  terminate(): void;
  on(event: string, handler: (payload: unknown) => void): void;
  off(event: string, handler: (payload: unknown) => void): void;
}

type Listener = (payload: unknown) => void;

/** 宿主 media 能力（dida 插件 preload 注入；不在插件环境里为 undefined）。 */
interface DidaMedia {
  info(): Promise<{
    available: boolean;
    version?: string;
    path?: string;
    reason?: string;
  }>;
  run(
    args: string[],
    opts?: { timeoutMs?: number },
  ): Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>;
  probe(file: string): Promise<{
    ok: boolean;
    duration?: number;
    width?: number;
    height?: number;
    raw?: unknown;
    error?: string;
  }>;
  thumbnail(
    input: string,
    output: string,
    opts?: { at?: number; width?: number },
  ): Promise<{ ok: boolean; path?: string; error?: string }>;
  writeFile(
    file: string,
    data: Uint8Array,
  ): Promise<{ ok: boolean; path?: string; error?: string }>;
  readFile(file: string): Promise<{ ok: boolean; data?: string; error?: string }>;
  deleteFile(file: string): Promise<{ ok: boolean; error?: string }>;
}

declare global {
  interface Window {
    dida?: { media?: DidaMedia };
  }
}

/** 宿主 media 能力是否可用。 */
export function hasDidaMedia(): boolean {
  return typeof window !== 'undefined' && Boolean(window.dida?.media);
}

/**
 * 造一个与 `@ffmpeg/ffmpeg` 的 FFmpeg 形状对齐的实例 backed by 宿主 ffmpeg。
 *
 * 文件模型差异的处理：wasm 版用「内存文件名」，这里把每个逻辑文件名映射到
 * 插件数据目录下的一个真实文件（`<tmp>/<name>`），这样 ffmpeg 的参数里把
 * 逻辑名替换成真实路径即可。
 */
export function createDidaFFmpeg(workDir: string): DidaFFmpegLike {
  const listeners = new Map<string, Set<Listener>>();
  const files = new Map<string, string>();
  let terminated = false;

  const emit = (event: string, payload: unknown): void => {
    listeners.get(event)?.forEach((handler) => {
      try {
        handler(payload);
      } catch {
        /* 监听器抛错不该中断转码 */
      }
    });
  };

  const realPath = (name: string): string => {
    const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_');
    return `${workDir}/${safe}`;
  };

  return {
    async load(): Promise<boolean> {
      const media = window.dida?.media;
      if (!media) throw new Error('宿主未提供 ffmpeg 能力');
      const info = await media.info();
      if (!info.available) {
        throw new Error(info.reason ?? '宿主内置 ffmpeg 不可用');
      }
      return true;
    },

    async writeFile(name: string, data: Uint8Array): Promise<boolean> {
      const media = window.dida?.media;
      if (!media) throw new Error('宿主未提供 ffmpeg 能力');
      const target = realPath(name);
      const res = await media.writeFile(target, data);
      if (!res.ok) throw new Error(res.error ?? '写入失败');
      files.set(name, target);
      return true;
    },

    async exec(args: string[]): Promise<number> {
      const media = window.dida?.media;
      if (!media) throw new Error('宿主未提供 ffmpeg 能力');
      // 把逻辑文件名换成真实路径
      const realArgs = args.map((arg) => {
        const hit = files.get(arg);
        return hit ?? arg;
      });
      const res = await media.run(realArgs);
      if (res.stderr) emit('log', { message: res.stderr });
      emit('progress', { progress: 1, time: 0 });
      return res.code;
    },

    async readFile(name: string): Promise<Uint8Array> {
      const media = window.dida?.media;
      if (!media) throw new Error('宿主未提供 ffmpeg 能力');
      const target = files.get(name) ?? realPath(name);
      const res = await media.readFile(target);
      if (!res.ok || !res.data) throw new Error(res.error ?? '读取失败');
      const binary = atob(res.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return bytes;
    },

    async deleteFile(name: string): Promise<boolean> {
      const media = window.dida?.media;
      const target = files.get(name);
      if (media && target) await media.deleteFile(target);
      files.delete(name);
      return true;
    },

    terminate(): void {
      terminated = true;
      listeners.clear();
    },

    on(event: string, handler: Listener): void {
      if (terminated) return;
      const set = listeners.get(event) ?? new Set<Listener>();
      set.add(handler);
      listeners.set(event, set);
    },

    off(event: string, handler: Listener): void {
      listeners.get(event)?.delete(handler);
    },
  };
}
