/// <reference types="vite/client" />

declare const __APP_VERSION__: string;
/** dida 插件构建：宿主内置 ffmpeg，前端不携带 ffmpeg-core.wasm（构建期常量）。 */
declare const __DIDA_HOST_FFMPEG__: boolean;
declare const __APP_CHANGELOG__: string;

interface ImportMetaEnv {
    readonly VITE_APP_VERSION?: string;
    readonly VITE_BUILD_COMMIT?: string;
    readonly VITE_BUILD_TIME?: string;
}
