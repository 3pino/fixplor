# 試験のファイル

## APK（`apk_icon.rs`）

`icon.apk` は aapt2（build-tools 36.0.0）で作った、アイコンのみの APK です。mdpi・xxxhdpi・日本語の xxxhdpi の PNG、アダプティブアイコンの XML、アイコンを別の名前で指す `mipmap/alias` を持ちます。`icon-xxxhdpi.png` が取れるはずの画像です。

- `icon-compact.apk`: `--enable-compact-entries --enable-sparse-encoding` を付けて作ったもの
- `icon-deflated.apk`: `icon.apk` の中身を、すべて圧縮して詰め直したもの

## AppImage（`appimage_icon.rs`）

`appimage-*.sqfs` は、AppImage の実行部の後ろに付く部分のみです。`appimage-icon.png` を `usr/share/icons/hicolor/256x256/apps/fx.png` に置き、`.DirIcon` → `fx.png` → その画像、とリンクしたフォルダから作りました。

```sh
O="-noappend -nopad -all-root -no-xattrs -mkfs-time 0 -all-time 0"
mksquashfs root appimage-zstd.sqfs $O -comp zstd
mksquashfs root appimage-gzip.sqfs $O -comp gzip -b 4096
mksquashfs root appimage-xz.sqfs $O -comp xz -b 4096 -no-fragments
```
