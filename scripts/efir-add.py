#!/usr/bin/env python3
"""Радио архивига ёзув қўшиш: MP3 (≤64 kbps — ўзи, бошқаси → AAC 64 kbps моно m4a) → Workers KV (1 МиБ бўлаклар) → src/content/efir/*.yaml

Фойдаланиш:
    CLOUDFLARE_API_TOKEN=... python3 scripts/efir-add.py FM90_2026-11-30_07-00.mp3 [...]

Файл номи: FM90_ЙЙЙЙ-ОО-КК_СС-ДД.mp3 (Тошкент вақти) — сана, вақт ва сарлавҳа шундан олинади.
Токенга «Workers KV Storage: Edit» ҳуқуқи керак. ffmpeg/ffprobe ўрнатилган бўлиши керак.
Ёзув сайтда push'дан кейин (Workers Builds) пайдо бўлади; номи/тавсифи Keystatic → Радио архиви'да ўзгартирилади.
Сайт аудиони src/lib/efir-audio.ts орқали беради.
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ACCOUNT = 'f2db1074cbe5cf627920f642d73c5c09'
NAMESPACE = '59e387fda3834f00b4baab098dea4592'  # qunduzxon-radio (wrangler.jsonc → RADIO_KV)
CHUNK = 1 << 20  # src/lib/efir-audio.ts шу ўлчамни meta'дан ўқийди
STATION = 'Hit FM 90.8'
ROOT = Path(__file__).resolve().parent.parent
BASE = f'https://api.cloudflare.com/client/v4/accounts/{ACCOUNT}/storage/kv/namespaces/{NAMESPACE}/values/'
NAME_RE = re.compile(r'FM90_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})')


def kv_put(key: str, data: bytes, ctype: str = 'application/octet-stream') -> None:
    headers = {'content-type': ctype}
    token = os.environ.get('CLOUDFLARE_API_TOKEN')
    if token:
        headers['authorization'] = f'Bearer {token}'
    url = BASE + urllib.parse.quote(key, safe='')
    for attempt in range(5):
        try:
            req = urllib.request.Request(url, data=data, method='PUT', headers=headers)
            with urllib.request.urlopen(req, timeout=120) as r:
                if json.load(r).get('success'):
                    return
        except Exception as e:  # noqa: BLE001
            print(f'  қайта уриниш {key}: {e}', file=sys.stderr)
        time.sleep(3 * (attempt + 1))
    sys.exit(f'юклаб бўлмади: {key}')


def bitrate(path: Path) -> int:
    out = subprocess.run(
        ['ffprobe', '-v', 'error', '-show_entries', 'format=bit_rate', '-of', 'csv=p=0', str(path)],
        check=True, capture_output=True, text=True,
    )
    return int(out.stdout.strip() or 0)


def prepare(src: Path) -> tuple[Path, str, str]:
    """(файл, кенгайтма, MIME). Паст битрейтли MP3 қайта сиқилмайди — сифат тушмасин."""
    if src.suffix.lower() == '.m4a':
        return src, 'm4a', 'audio/mp4'
    if src.suffix.lower() == '.mp3' and 0 < bitrate(src) <= 64000:
        return src, 'mp3', 'audio/mpeg'
    out = src.with_suffix('.m4a')
    if not out.exists():
        subprocess.run(
            ['ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-i', str(src), '-map', '0:a', '-ac', '1',
             '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart', '-map_metadata', '-1', str(out)],
            check=True,
        )
    return out, 'm4a', 'audio/mp4'


def duration(path: Path) -> int:
    out = subprocess.run(
        ['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', str(path)],
        check=True, capture_output=True, text=True,
    )
    return round(float(out.stdout.strip()))


def main(paths: list[str]) -> None:
    if not paths:
        sys.exit(__doc__)
    for p in map(Path, paths):
        m = NAME_RE.search(p.name)
        if not m:
            print(f'ўтказиб юборилди (номи FM90_ЙЙЙЙ-ОО-КК_СС-ДД эмас): {p.name}')
            continue
        y, mo, d, h, mi = m.groups()
        audio, ext, mime = prepare(p)
        raw = audio.read_bytes()
        name = f'FM90_{y}-{mo}-{d}_{h}-{mi}.{ext}'
        n = (len(raw) + CHUNK - 1) // CHUNK
        for i in range(n):
            kv_put(f'{name}:{i}', raw[i * CHUNK:(i + 1) * CHUNK])
        meta = {'size': len(raw), 'chunk': CHUNK, 'type': mime, 'etag': hashlib.md5(raw).hexdigest()[:16]}
        kv_put(f'{name}:meta', json.dumps(meta).encode(), 'application/json')  # охирида: тўлиқ юклангач кўринади

        entry = ROOT / 'src' / 'content' / 'efir' / f'fm90-{y}-{mo}-{d}-{h}{mi}.yaml'
        if not entry.exists():
            entry.write_text(
                f'title: "Эфир {d}.{mo}.{y} {h}:{mi}"\n'
                'titleRu: ""\n'
                f'date: "{y}-{mo}-{d}T{h}:{mi}"\n'
                f'station: "{STATION}"\n'
                f'file: "{name}"\n'
                f'duration: {duration(audio)}\n'
                'note: { uz: "", ru: "" }\n'
                'draft: false\n',
                encoding='utf-8',
            )
        print(f'✓ {name}: {len(raw) / 1e6:.1f} МБ, {n} бўлак → {entry.relative_to(ROOT)}')


if __name__ == '__main__':
    main(sys.argv[1:])
