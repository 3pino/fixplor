// Windows の索引サービスの版（windows/index/revisions.txt）が、サービスの中身と合っているかを確かめる。
//   node scripts/ntfs-service-revision.mjs check [基準のコミット]   CI 用。基準にある行が変わっていないことも見る
//   node scripts/ntfs-service-revision.mjs bump [基準のコミット]    中身を変えたあとに実行する（既定の基準は origin/main）
//
// 1 行が「版 中身の SHA-256」。アプリは最後の行の版を持ち、入っているサービスの版がそれより小さいときのみ「更新があります」を出す。
// 基準に載った行は配ったものとみなす。中身を変えたら、書き換えずに次の版の行を足す。
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const DIR = 'windows/index';
const FILE = `${DIR}/revisions.txt`;
/** 配るもの（サービスと MSI）に入るファイル。試験や計測の道具は含めない */
const SOURCES = ['access.cpp', 'access.hpp', 'base.hpp', 'build.ps1', 'catalog.cpp', 'catalog.hpp', 'fixplor-ntfs-index.wxs', 'index.hpp', 'protocol.hpp', 'service.cpp', 'text.hpp'];

const rows = (text) => text.split(/\r?\n/).filter((l) => /^\d+ [0-9a-f]{64}$/.test(l));
const revisionOf = (row) => Number(row.split(' ')[0]);

function contentHash() {
  const hash = createHash('sha256');
  for (const name of SOURCES) hash.update(`${name}\n${readFileSync(`${DIR}/${name}`, 'utf8').replaceAll('\r\n', '\n')}\n`);
  return hash.digest('hex');
}

function released(base) {
  try {
    execFileSync('git', ['cat-file', '-e', `${base}^{commit}`], { stdio: 'ignore' });
  } catch {
    throw new Error(`基準のコミット ${base} がありません`);
  }
  try {
    return rows(execFileSync('git', ['show', `${base}:${FILE}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return []; // 基準には、まだサービスが無い
  }
}

const [command, base] = process.argv.slice(2);
const text = readFileSync(FILE, 'utf8');
const current = rows(text);
const hash = contentHash();

if (command === 'bump') {
  const kept = released(base ?? 'origin/main');
  if (kept.at(-1)?.endsWith(` ${hash}`)) {
    console.log(`変更はありません（版 ${revisionOf(kept.at(-1))}）`);
  } else {
    const next = (kept.length ? revisionOf(kept.at(-1)) : 0) + 1;
    const comments = text.split(/\r?\n/).filter((l) => l.startsWith('#'));
    writeFileSync(FILE, [...comments, ...kept, `${next} ${hash}`, ''].join('\n'));
    console.log(`サービスの版: ${next}`);
  }
} else if (command === 'check') {
  const problems = [];
  if (!current.at(-1)?.endsWith(` ${hash}`)) problems.push('サービスの中身が変わっているのに、版が上がっていません。');
  if (current.some((row, i) => revisionOf(row) !== i + 1)) problems.push('版は 1 から順に並べます。');
  if (base) {
    released(base).forEach((row, i) => {
      if (current[i] !== row) problems.push(`配った版 ${revisionOf(row)} の行が書き換えられています。`);
    });
  }
  if (problems.length > 0) {
    console.error(`${FILE}: ${problems.join('')}\n「node scripts/ntfs-service-revision.mjs bump」で次の版の行を足してください。`);
    process.exit(1);
  }
  console.log(`サービスの版 ${revisionOf(current.at(-1))} は中身と合っています`);
} else {
  console.error('使い方: node scripts/ntfs-service-revision.mjs check|bump [基準のコミット]');
  process.exit(2);
}
