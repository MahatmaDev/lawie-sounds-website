// ============================================================================
//  OBJECT STORE — two buckets, one protocol.
//
//  WHY TWO BUCKETS AND NOT ONE
//  ---------------------------
//  Because they have different lifetimes and read patterns:
//
//    masters      private, never public, read ~once (by the worker), on a
//                 retention window. Losing one loses a photograph.
//    derivatives  reproducible browser-sized copies, also private in AWS. The
//                 API issues time-limited URLs only for media its caller may see.
//
//  Putting them together means either the masters are reachable by URL, or the
//  derivatives are not cacheable by the CDN. Two buckets costs nothing — object
//  storage is priced by byte, not by bucket — and makes the retention sweep a
//  bucket-scoped operation, so a bad prefix can never reach the derived copies.
//
//  STORAGE PROVIDERS
//  ------------------------------------------
//  The signer targets AWS S3 by default and continues to accept R2/MinIO
//  endpoints during migration. Supabase Storage remains in place for legacy
//  uploads; the new media pipeline stores object keys in Postgres, not URLs.
// ============================================================================

const crypto = require('crypto');
const { presign } = require('./sigv4');

const MASTER_RETENTION_MONTHS = Number(process.env.MASTER_RETENTION_MONTHS ?? 12);

// The upload ceiling. Camera RAW and 4K reels are big; 512 MB covers both
// without letting a mistake fill the bucket.
const MAX_UPLOAD_BYTES = Number(process.env.MEDIA_MAX_BYTES || 512 * 1024 * 1024);

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png':  'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/heic': 'heic',   // iPhone default. The worker transcodes it; browsers cannot show it.
  'image/tiff': 'tif',
  'video/mp4':  'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};

function kindForMime(mime) {
  if (String(mime).startsWith('image/')) return 'image';
  if (String(mime).startsWith('video/')) return 'video';
  return null;
}

function config() {
  const explicitEndpoint = process.env.MEDIA_S3_ENDPOINT || process.env.AWS_S3_ENDPOINT;
  const legacyR2 = Boolean(process.env.R2_ENDPOINT) && !explicitEndpoint &&
    !process.env.MEDIA_S3_REGION && !process.env.AWS_S3_REGION && !process.env.AWS_REGION;
  const region = process.env.MEDIA_S3_REGION || process.env.AWS_S3_REGION ||
    process.env.AWS_REGION || (legacyR2 ? process.env.R2_REGION : '') || 'us-east-1';
  const pathStyle = process.env.MEDIA_S3_PATH_STYLE || process.env.AWS_S3_PATH_STYLE ||
    (legacyR2 ? process.env.R2_PATH_STYLE : undefined);
  return {
    endpoint:        explicitEndpoint || (legacyR2 ? process.env.R2_ENDPOINT : '') ||
      `https://s3.${region}.amazonaws.com`,
    accessKeyId:     process.env.MEDIA_S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || process.env.R2_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.MEDIA_S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || process.env.R2_SECRET_ACCESS_KEY || '',
    region,
    masters:         process.env.MEDIA_S3_BUCKET_MASTERS || process.env.AWS_S3_BUCKET_MASTERS ||
      (legacyR2 ? process.env.R2_BUCKET_MASTERS : '') || 'lawie-masters',
    derivatives:     process.env.MEDIA_S3_BUCKET_DERIVATIVES || process.env.AWS_S3_BUCKET_DERIVATIVES ||
      (legacyR2 ? process.env.R2_BUCKET_DERIVATIVES : '') || 'lawie-derivatives',
    // AWS buckets stay private. R2's public base remains supported for existing
    // deployments; album access always uses privateUrl() regardless.
    publicBase:      (legacyR2 ? process.env.R2_PUBLIC_BASE || '' : '').replace(/\/+$/, ''),
    pathStyle:       pathStyle === undefined ? legacyR2 : pathStyle !== 'false',
  };
}

// One place that decides whether the new pipeline is live. Every route consults
// it, so an unconfigured deploy degrades to the existing Supabase path instead
// of throwing on the first upload.
function isConfigured() {
  const c = config();
  return Boolean(c.endpoint && c.accessKeyId && c.secretAccessKey);
}

function requireConfig() {
  if (!isConfigured()) {
    throw Object.assign(
      new Error('Object storage is not configured. Set MEDIA_S3_ACCESS_KEY_ID and MEDIA_S3_SECRET_ACCESS_KEY.'),
      { statusCode: 503 }
    );
  }
  return config();
}

// ---------------------------------------------------------------------------
// KEY NAMING
//
// Keys are derived from a UUID, never from the filename. Two managers
// uploading DSC_0001.jpg in the same minute must not collide, filenames carry
// Kikuyu and Swahili characters that would need escaping at every use site, and
// an unguessable key means a leaked master URL cannot be walked to find the
// rest of the album.
//
// The yyyy/mm prefix exists for humans reading a bucket listing and for
// lifecycle rules scoped by prefix — not for lookup, which always goes through
// Postgres.
// ---------------------------------------------------------------------------
function masterKey(assetId, mime, when = new Date()) {
  const ext = MIME_EXT[mime] || 'bin';
  const y = when.getUTCFullYear();
  const m = String(when.getUTCMonth() + 1).padStart(2, '0');
  return `masters/${y}/${m}/${assetId}.${ext}`;
}

function renditionKey(assetId, variant, format) {
  // Flat under the asset id: deleting an asset's derivatives is a prefix
  // delete, and object paths stay short.
  return `d/${assetId}/${variant}.${format}`;
}

function newAssetId() {
  return crypto.randomUUID();
}

function masterExpiry(from = new Date()) {
  if (!Number.isFinite(MASTER_RETENTION_MONTHS) || MASTER_RETENTION_MONTHS <= 0) return null;
  const d = new Date(from);
  d.setUTCMonth(d.getUTCMonth() + MASTER_RETENTION_MONTHS);
  return d;
}

// ---------------------------------------------------------------------------
// SIGNED URLS
// ---------------------------------------------------------------------------
function signed(method, bucket, key, expiresIn, query) {
  const c = requireConfig();
  return presign({
    method, bucket, key, expiresIn, query,
    endpoint:        c.endpoint,
    accessKeyId:     c.accessKeyId,
    secretAccessKey: c.secretAccessKey,
    region:          c.region,
    pathStyle:       c.pathStyle,
  });
}

function signedBucket(method, bucket, query) {
  const c = requireConfig();
  return presign({
    method, bucket, key: '', bucketOperation: true, expiresIn: 300, query,
    endpoint:        c.endpoint,
    accessKeyId:     c.accessKeyId,
    secretAccessKey: c.secretAccessKey,
    region:          c.region,
    pathStyle:       c.pathStyle,
  });
}

// 15 minutes. Long enough for a 500 MB upload on a Nairobi connection, short
// enough that a URL copied out of devtools is worthless by the time it is used.
const uploadUrl   = (bucket, key) => signed('PUT', bucket, key, 900);
const downloadUrl = (bucket, key, ttl = 900, query) => signed('GET', bucket, key, ttl, query);
const deleteUrl   = (bucket, key, query) => signed('DELETE', bucket, key, 300, query);

// A download the browser saves rather than displays, with a filename the client
// will recognise. response-content-disposition is signed along with everything
// else, so it cannot be tampered with after the URL is issued — which matters,
// because the alternative is proxying the file through the API and paying for
// the bytes twice.
function attachmentUrl(bucket, key, filename, ttl = 900) {
  const safe = String(filename || 'photo').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80);
  return downloadUrl(bucket, key, ttl, {
    'response-content-disposition': `attachment; filename="${safe}"`,
  });
}

// Published gallery rows may use the legacy public R2 base. AWS defaults to
// signed URLs, keeping every object private even when its key is known.
function publicUrl(key) {
  const c = config();
  if (c.publicBase) return `${c.publicBase}/${key}`;
  return downloadUrl(c.derivatives, key, 3600);
}

function privateUrl(key, ttl = 3600) {
  return downloadUrl(config().derivatives, key, ttl);
}

// ---------------------------------------------------------------------------
// OPERATIONS
//
// All three go through fetch against a presigned URL rather than a client
// library. The request is the protocol; there is nothing an SDK would add here
// except its own failure modes.
// ---------------------------------------------------------------------------

// Confirm the bytes actually landed before we enqueue work for them. Without
// this an abandoned upload leaves an asset row pointing at nothing, and the
// worker discovers it several minutes later as a failure.
async function head(bucket, key) {
  const res = await fetch(downloadUrl(bucket, key, 300), { method: 'HEAD' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HEAD ${bucket}/${key} failed: ${res.status}`);
  const len = res.headers.get('content-length');
  return {
    bytes: len === null ? null : Number(len),
    mime:  res.headers.get('content-type') || null,
    etag:  res.headers.get('etag') || null,
  };
}

async function getObject(bucket, key) {
  const res = await fetch(downloadUrl(bucket, key, 900));
  if (!res.ok) throw new Error(`GET ${bucket}/${key} failed: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function putObject(bucket, key, body, { contentType, cacheControl } = {}) {
  const headers = {};
  if (contentType)  headers['Content-Type']  = contentType;
  if (cacheControl) headers['Cache-Control'] = cacheControl;
  const res = await fetch(uploadUrl(bucket, key), { method: 'PUT', body, headers });
  if (!res.ok) {
    throw new Error(`PUT ${bucket}/${key} failed: ${res.status} ${await res.text().catch(() => '')}`);
  }
  return { bucket, key, bytes: body.length };
}

async function deleteObject(bucket, key) {
  const res = await fetch(deleteUrl(bucket, key), { method: 'DELETE' });
  // S3 semantics: deleting an absent key is a success. That matters for the
  // purge job, which must be safe to retry after a partial failure.
  if (!res.ok && res.status !== 404) {
    throw new Error(`DELETE ${bucket}/${key} failed: ${res.status}`);
  }
  return true;
}

function xmlValue(xml, tag) {
  const match = xml.match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'));
  if (!match) return null;
  return match[1]
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function decodeS3Key(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error('S3 returned an invalid URL-encoded object key.');
  }
}

function parseObjectVersions(xml) {
  const versions = [];
  const entryPattern = /<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g;
  let match;
  while ((match = entryPattern.exec(xml))) {
    const key = xmlValue(match[2], 'Key');
    const versionId = xmlValue(match[2], 'VersionId');
    if (key !== null && versionId !== null) {
      versions.push({ key: decodeS3Key(key), versionId });
    }
  }
  return {
    versions,
    truncated: xmlValue(xml, 'IsTruncated') === 'true',
    nextKeyMarker: xmlValue(xml, 'NextKeyMarker'),
    nextVersionIdMarker: xmlValue(xml, 'NextVersionIdMarker'),
  };
}

async function listObjectVersions(bucket, key, keyMarker, versionIdMarker) {
  const query = { versions: '', prefix: key, 'encoding-type': 'url' };
  if (keyMarker) query['key-marker'] = keyMarker;
  if (versionIdMarker) query['version-id-marker'] = versionIdMarker;

  const res = await fetch(signedBucket('GET', bucket, query));
  if (!res.ok) {
    throw new Error(`ListObjectVersions ${bucket}/${key} failed: ${res.status}`);
  }
  return parseObjectVersions(await res.text());
}

async function deleteObjectPermanently(bucket, key) {
  let keyMarker = null;
  let versionIdMarker = null;
  const versions = [];

  do {
    const page = await listObjectVersions(bucket, key, keyMarker, versionIdMarker);
    versions.push(...page.versions.filter(item => item.key === key));

    if (!page.truncated) break;
    if (!page.nextKeyMarker && !page.nextVersionIdMarker) {
      throw new Error(`ListObjectVersions ${bucket}/${key} was truncated without a continuation marker.`);
    }
    const nextKeyMarker = page.nextKeyMarker ? decodeS3Key(page.nextKeyMarker) : null;
    const nextVersionIdMarker = page.nextVersionIdMarker;
    if (nextKeyMarker === keyMarker && nextVersionIdMarker === versionIdMarker) {
      throw new Error(`ListObjectVersions ${bucket}/${key} did not advance its continuation marker.`);
    }
    keyMarker = nextKeyMarker;
    versionIdMarker = nextVersionIdMarker;
  } while (true);

  for (const item of versions) {
    const res = await fetch(deleteUrl(bucket, key, { versionId: item.versionId }), {
      method: 'DELETE',
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`DELETE ${bucket}/${key} version failed: ${res.status}`);
    }
  }

  return true;
}

module.exports = {
  config, isConfigured, requireConfig,
  masterKey, renditionKey, newAssetId, masterExpiry,
  uploadUrl, downloadUrl, deleteUrl, publicUrl, privateUrl, attachmentUrl,
  head, getObject, putObject, deleteObject, deleteObjectPermanently, parseObjectVersions,
  kindForMime, MIME_EXT, MAX_UPLOAD_BYTES, MASTER_RETENTION_MONTHS,
};
