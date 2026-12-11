// 名前と種類（mime）から、ファイルの種類を見分ける。本体が別の見分け方を持たないときの既定（ExplorerHost.isImage・viewerKind に渡せる）。

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|avif|svg|ico)$/i;
const ALPHA_IMAGE_EXT = /\.(svg|png|webp|gif|avif|ico)$/i;
const AUDIO_EXT = /\.(mp3|m4a|flac|wav|ogg|opus|aac)$/i;
const VIDEO_EXT = /\.(mp4|m4v|webm|mov|ogv|mkv|avi)$/i;
const ARCHIVE_EXT = /\.(zip|7z)$/i;
const TEXT_EXT = /\.(txt|md|markdown|json|jsonc|ya?ml|toml|ini|cfg|conf|log|csv|tsv|xml|html?|css|scss|less|js|mjs|cjs|ts|mts|cts|jsx|tsx|svelte|vue|rs|py|rb|go|java|kt|c|h|cpp|hpp|cs|sh|bash|zsh|fish|ps1|bat|sql|gitignore|env|lock)$/i;

/** SVG か（<img> で描くときは、スクリプトは動かず、currentColor は黒になる。透けるので、下に市松模様を敷く） */
export function isSvgName(name: string, mime?: string | null): boolean {
  return mime === 'image/svg+xml' || /\.svg$/i.test(name);
}

/** 透過を持ち得る画像か（SVG・PNG・WebP・GIF・AVIF・ICO。市松模様の上に描く） */
export function isAlphaImageName(name: string, mime?: string | null): boolean {
  if (mime && mime !== 'application/octet-stream') {
    if (mime === 'image/svg+xml' || mime === 'image/png' || mime === 'image/webp' || mime === 'image/gif' || mime === 'image/avif' || mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon') return true;
  }
  return ALPHA_IMAGE_EXT.test(name);
}

export function isImageName(name: string, mime?: string | null): boolean {
  if (mime && mime !== 'application/octet-stream') return mime.startsWith('image/');
  return IMAGE_EXT.test(name);
}

export function isPdfName(name: string, mime?: string | null): boolean {
  if (mime && mime !== 'application/octet-stream') return mime === 'application/pdf';
  return /\.pdf$/i.test(name);
}

export function isAudioName(name: string, mime?: string | null): boolean {
  if (mime && mime !== 'application/octet-stream') return mime.startsWith('audio/');
  return AUDIO_EXT.test(name);
}

export function isVideoName(name: string, mime?: string | null): boolean {
  if (mime && mime !== 'application/octet-stream') return mime.startsWith('video/');
  return VIDEO_EXT.test(name);
}

export function isArchiveName(name: string): boolean {
  return ARCHIVE_EXT.test(name);
}

export function isExeName(name: string): boolean {
  return /\.exe$/i.test(name);
}

export function isTextPreviewName(name: string, mime?: string | null): boolean {
  if (mime && mime !== 'application/octet-stream') {
    if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || mime === 'application/javascript') return true;
  }
  return TEXT_EXT.test(name);
}

export function basicViewerKind(name: string, mime?: string | null): 'image' | 'pdf' | null {
  if (isImageName(name, mime)) return 'image';
  if (isPdfName(name, mime)) return 'pdf';
  return null;
}

export function basicPreviewKind(name: string, mime?: string | null): 'image' | 'pdf' | 'audio' | 'video' | 'text' | null {
  if (isImageName(name, mime)) return 'image';
  if (isPdfName(name, mime)) return 'pdf';
  if (isAudioName(name, mime)) return 'audio';
  if (isVideoName(name, mime)) return 'video';
  if (isTextPreviewName(name, mime)) return 'text';
  return null;
}
