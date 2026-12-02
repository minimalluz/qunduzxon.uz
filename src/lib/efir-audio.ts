import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';

/**
 * Радио архиви аудиолари: /efir/FM90_2026-11-30_07-00.m4a ёки .mp3 (маршрутлар src/pages/efir/[name].{m4a,mp3}.ts).
 * HTTP Range (206) билан беради — Safari/iOS аудиони фақат шундай ўйнатади, бошқалар эса шу билан seek қилади.
 *
 * Омбор:
 *  1) R2 (binding RADIO) — бор бўлса шу ишлатилади;
 *  2) Workers KV (binding RADIO_KV, namespace qunduzxon-radio) — файл 1 МиБ бўлакларга бўлинган:
 *       `<файл>:meta` → {"size":…, "chunk":1048576, "type":"audio/mp4"}
 *       `<файл>:0`, `<файл>:1`, … → бўлаклар
 *     Юклаш: scripts/efir-upload.sh
 */
type R2Range = { offset?: number; length?: number; suffix?: number };
interface R2Obj {
  size: number;
  httpEtag: string;
  range?: R2Range;
  body?: ReadableStream;
  writeHttpMetadata(h: Headers): void;
}
interface R2BucketLike {
  get(key: string, opts?: { range?: Headers; onlyIf?: Headers }): Promise<R2Obj | null>;
  head(key: string): Promise<R2Obj | null>;
}
interface KVLike {
  get(key: string, type: 'json'): Promise<unknown>;
  get(key: string, opts: { type: 'arrayBuffer'; cacheTtl?: number }): Promise<ArrayBuffer | null>;
  get(key: string, opts: { type: 'json'; cacheTtl?: number }): Promise<unknown>;
}
type Meta = { size: number; chunk: number; type?: string; etag?: string };

const bindings = env as unknown as { RADIO?: R2BucketLike; RADIO_KV?: KVLike };
const CACHE_TTL = 86400; // KV бўлаклари ўзгармайди — edge кэшда сақлансин

export type Ext = 'm4a' | 'mp3';
const TYPES: Record<Ext, string> = { m4a: 'audio/mp4', mp3: 'audio/mpeg' };
const keyOf = (name: string | undefined, ext: Ext) => {
  const key = `${name ?? ''}.${ext}`;
  return /^[\w-]+\.(m4a|mp3)$/.test(key) ? key : null;
};

function headersFor(size: number, etag: string, type: string) {
  return new Headers({
    'content-type': type,
    etag,
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=2592000',
    'content-length': String(size),
  });
}

/** "bytes=a-b" | "bytes=a-" | "bytes=-n" → [start, end] ёки null (Range йўқ) ёки 'bad' */
function parseRange(header: string | null, size: number): [number, number] | null | 'bad' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return 'bad';
  let start: number, end: number;
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  return start > end || start >= size ? 'bad' : [start, end];
}

/* ---------- R2 ---------- */
async function fromR2(r2: R2BucketLike, key: string, type: string, request: Request, head: boolean) {
  if (head) {
    const obj = await r2.head(key);
    return obj ? new Response(null, { status: 200, headers: headersFor(obj.size, obj.httpEtag, type) }) : null;
  }
  let obj: R2Obj | null;
  try {
    obj = await r2.get(key, { range: request.headers, onlyIf: request.headers });
  } catch {
    const h = await r2.head(key);
    return h ? new Response(null, { status: 416, headers: { 'content-range': `bytes */${h.size}` } }) : null;
  }
  if (!obj) return null;
  const headers = headersFor(obj.size, obj.httpEtag, type);
  if (!obj.body) return new Response(null, { status: 304, headers });
  const r = obj.range;
  if (request.headers.has('range') && r) {
    const offset = r.suffix !== undefined ? Math.max(0, obj.size - r.suffix) : (r.offset ?? 0);
    const length = r.suffix !== undefined ? obj.size - offset : (r.length ?? obj.size - offset);
    headers.set('content-range', `bytes ${offset}-${offset + length - 1}/${obj.size}`);
    headers.set('content-length', String(length));
    return new Response(obj.body, { status: 206, headers });
  }
  return new Response(obj.body, { status: 200, headers });
}

/* ---------- KV (бўлаклар) ---------- */
async function fromKV(kv: KVLike, key: string, type: string, request: Request, head: boolean) {
  const meta = (await kv.get(`${key}:meta`, { type: 'json', cacheTtl: CACHE_TTL })) as Meta | null;
  if (!meta?.size || !meta.chunk) return null;
  const etag = `"${meta.etag ?? `${meta.size}`}"`;
  const headers = headersFor(meta.size, etag, meta.type ?? type);
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });

  const range = parseRange(request.headers.get('range'), meta.size);
  if (range === 'bad') return new Response(null, { status: 416, headers: { 'content-range': `bytes */${meta.size}` } });
  const [start, end] = range ?? [0, meta.size - 1];
  if (range) {
    headers.set('content-range', `bytes ${start}-${end}/${meta.size}`);
    headers.set('content-length', String(end - start + 1));
  }
  const status = range ? 206 : 200;
  if (head) return new Response(null, { status, headers });

  // Бўлакларни тингловчи ўқиган сари олиб келамиз (seek қилинса — оқим бекор бўлади, ортиқча ўқиш йўқ)
  const first = Math.floor(start / meta.chunk);
  const last = Math.floor(end / meta.chunk);
  let i = first;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i > last) return controller.close();
      const buf = await kv.get(`${key}:${i}`, { type: 'arrayBuffer', cacheTtl: CACHE_TTL });
      if (!buf) return controller.error(new Error(`chunk ${i} missing`));
      const base = i * meta.chunk;
      const from = i === first ? start - base : 0;
      const to = i === last ? end - base + 1 : buf.byteLength;
      controller.enqueue(new Uint8Array(buf, from, to - from));
      i++;
    },
  });
  // FixedLengthStream — жавобда Content-Length бўлсин (Safari/iOS медиа учун шуни кутади)
  const Fixed = (globalThis as unknown as { FixedLengthStream?: new (n: number) => TransformStream<Uint8Array, Uint8Array> })
    .FixedLengthStream;
  if (!Fixed) return new Response(body, { status, headers });
  const fixed = new Fixed(end - start + 1);
  body.pipeTo(fixed.writable).catch(() => {}); // тингловчи узилса — оқим бекор бўлади
  return new Response(fixed.readable, { status, headers });
}

const handler =
  (ext: Ext, head: boolean): APIRoute =>
  async ({ request, params }) => {
    const key = keyOf(params.name, ext);
    if (!key) return new Response(null, { status: 404 });
    const { RADIO, RADIO_KV } = bindings;
    const type = TYPES[ext];
    const res =
      (RADIO && (await fromR2(RADIO, key, type, request, head))) ||
      (RADIO_KV && (await fromKV(RADIO_KV, key, type, request, head)));
    return res || new Response(null, { status: 404 });
  };

/** src/pages/efir/[name].<ext>.ts: `export const GET = efirGet('mp3')` */
export const efirGet = (ext: Ext) => handler(ext, false);
export const efirHead = (ext: Ext) => handler(ext, true);
