#!/usr/bin/env node
// Upgrades WeChat photo rows that were initially ingested from low-res (<480px) preview thumbnails
// once the full-resolution image files are present in E:/WechatHis/texts/*/media/images/*.
// Strictly OSS-only (MEDIA_STORAGE_PROVIDER=oss; never writes to R2 and never calls delete before put).
//
// Usage (cwd = v2):
//   node .data/t20-run-env.mjs --env MEDIA_STORAGE_PROVIDER=oss -- \
//     scripts/editor/upgrade-wechat-hires.mjs --from 2026-11-25 --until 2026-11-30 [--source-root E:/WechatHis] [--apply]

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import sharp from "sharp";
import { createDerivatives, sourceImageMetadata } from "../../lib/media/processing.ts";
import { getStorageForProvider } from "../../lib/storage/hot-storage.ts";

const argv = process.argv.slice(2);
const argOf = (name, fallback = null) => {
  const exact = argv.find((a) => a.startsWith(`--${name}=`));
  if (exact) return exact.slice(name.length + 3);
  const idx = argv.indexOf(`--${name}`);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith("--")) return argv[idx + 1];
  return fallback;
};

const FROM = argOf("from");
const UNTIL = argOf("until");
const SOURCE_ROOT = path.resolve(argOf("source-root", "E:/WechatHis"));
const APPLY = argv.includes("--apply");
const MIN_HD_SIDE = 480;

const isValidDay = (d) =>
  typeof d === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(d) &&
  !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) &&
  new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

if (!isValidDay(FROM) || !isValidDay(UNTIL) || FROM >= UNTIL) {
  console.error("Usage: --from YYYY-MM-DD --until YYYY-MM-DD [--source-root E:/WechatHis] [--apply] (from < until)");
  process.exit(2);
}

const dbUrl = process.env.DATABASE_URL;
if (!dbUrl) {
  console.error("Missing DATABASE_URL (run via node .data/t20-run-env.mjs).");
  process.exit(1);
}
if (APPLY && process.env.MEDIA_STORAGE_PROVIDER !== "oss") {
  console.error(`Refusing --apply: MEDIA_STORAGE_PROVIDER must be "oss" (got ${process.env.MEDIA_STORAGE_PROVIDER ?? "unset"}).`);
  process.exit(1);
}

const sha256Utf8 = (value) => createHash("sha256").update(value, "utf8").digest("hex");
const sha256Bytes = (bytes) => createHash("sha256").update(bytes).digest("hex");

function walkImages(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkImages(full, out);
    } else if (entry.isFile() && /\.(?:jpe?g|png)$/i.test(entry.name)) {
      const rel = path.relative(SOURCE_ROOT, full).replaceAll("\\", "/");
      if (/\/media\/images\//i.test(rel)) {
        out.push({ absPath: full, relPath: rel, pathHash: sha256Utf8(rel), filename: entry.name });
      }
    }
  }
  return out;
}

async function putVerifiedOss(ossStorage, key, body, mimeType, checksumHex) {
  const checksum = `sha256:${checksumHex}`;
  const existing = await ossStorage.verify(key, checksum);
  if (existing.exists && existing.checksumVerified) return false;
  // Direct PutObject overwrite without pre-delete to respect OSS ACL (no DeleteObject permission).
  await ossStorage.put({ key, body, mimeType, checksum, fileSize: body.byteLength });
  const verified = await ossStorage.verify(key, checksum);
  if (!verified.exists || !verified.checksumVerified) {
    throw new Error(`OSS_UPLOAD_VERIFY_FAILED ${key}`);
  }
  return true;
}

const pool = new pg.Pool({ connectionString: dbUrl, ssl: false, max: 2 });
try {
  const rows = (
    await pool.query(
      `select m.id as media_id,
              m.profile_id,
              m.raw_source_id,
              m.media_asset_id as old_asset_id,
              coalesce(m.width, 0)::int as old_width,
              coalesce(m.height, 0)::int as old_height,
              m.taken_at as media_taken_at,
              ma.taken_at as asset_taken_at,
              ml.provider_ref as wechat_ref
         from media m
         join media_assets ma on ma.id = m.media_asset_id
         join media_locations ml on ml.media_asset_id = m.media_asset_id and ml.provider = 'wechat'
        where m.taken_at >= $1::date
          and m.taken_at < $2::date
          and m.type = 'photo'
          and (coalesce(m.width, 0) < $3 or coalesce(m.height, 0) < $3)
        order by m.taken_at asc, m.id asc`,
      [FROM, UNTIL, MIN_HD_SIDE],
    )
  ).rows;

  const byPathHash = new Map();
  for (const row of rows) {
    const match = /:path:([a-f0-9]{64}):/i.exec(String(row.wechat_ref ?? ""));
    if (!match) continue;
    const pathHash = match[1].toLowerCase();
    if (!byPathHash.has(pathHash)) byPathHash.set(pathHash, []);
    byPathHash.get(pathHash).push(row);
  }

  const diskFiles = walkImages(path.join(SOURCE_ROOT, "texts"));
  const diskByHash = new Map(diskFiles.map((f) => [f.pathHash, f]));

  const candidates = [];
  let unmatchedRows = 0;
  let stillLowResRows = 0;

  for (const [pathHash, groupRows] of byPathHash.entries()) {
    const file = diskByHash.get(pathHash);
    if (!file) {
      unmatchedRows += groupRows.length;
      continue;
    }
    const bytes = new Uint8Array(fs.readFileSync(file.absPath));
    const fmt = (await sharp(bytes).metadata()).format;
    const mimeType = fmt === "jpeg" ? "image/jpeg" : fmt === "png" ? "image/png" : null;
    if (!mimeType) {
      stillLowResRows += groupRows.length;
      continue;
    }
    const dims = await sourceImageMetadata(bytes);
    const newW = Number(dims.width ?? 0);
    const newH = Number(dims.height ?? 0);
    const hex = sha256Bytes(bytes);

    const eligible = groupRows.filter(
      (r) => newW >= MIN_HD_SIDE && newH >= MIN_HD_SIDE && newW * newH > r.old_width * r.old_height,
    );
    stillLowResRows += groupRows.length - eligible.length;
    if (eligible.length > 0) {
      candidates.push({ file, bytes, mimeType, width: newW, height: newH, hex, rows: eligible });
    }
  }

  if (!APPLY) {
    console.log(
      JSON.stringify(
        {
          mode: "dry-run",
          window: { from: FROM, until: UNTIL },
          sourceRoot: SOURCE_ROOT,
          lowResMediaRows: rows.length,
          distinctWechatPaths: byPathHash.size,
          scannedDiskImages: diskFiles.length,
          unmatchedRows,
          stillLowResOnDiskRows: stillLowResRows,
          upgradeCandidates: candidates.reduce((sum, c) => sum + c.rows.length, 0),
          items: candidates.map((c) => ({
            relPath: c.file.relPath,
            newWidth: c.width,
            newHeight: c.height,
            fileSize: c.bytes.byteLength,
            mediaIds: c.rows.map((r) => r.media_id),
          })),
        },
        null,
        2,
      ),
    );
  } else {
    const ossStorage = getStorageForProvider("oss");
    let upgradedMedia = 0;
    let assetsInserted = 0;
    let locationsInserted = 0;
    let objectsUploaded = 0;
    const upgradedItems = [];

    for (const c of candidates) {
      const assetId = `media-asset:${c.hex}`;
      const ext = c.mimeType === "image/png" ? "png" : "jpg";
      const originalKey = `media/original/${c.hex}.${ext}`;
      const derivatives = await createDerivatives(
        { id: assetId, profileId: c.rows[0].profile_id, mediaType: "photo", mimeType: c.mimeType, checksum: `sha256:${c.hex}`, createdAt: "" },
        c.bytes,
      );
      const objects = [
        { key: originalKey, variant: "original", mimeType: c.mimeType, size: c.bytes.byteLength, width: c.width, height: c.height, body: c.bytes, hex: c.hex },
        ...derivatives.map((d) => ({
          key: `media/derivatives/${c.hex}/${d.variant}.webp`,
          variant: d.variant,
          mimeType: d.mimeType,
          size: d.body.byteLength,
          width: d.width,
          height: d.height,
          body: d.body,
          hex: sha256Bytes(d.body),
        })),
      ];

      for (const obj of objects) {
        if (await putVerifiedOss(ossStorage, obj.key, obj.body, obj.mimeType, obj.hex)) {
          objectsUploaded += 1;
        }
      }

      const client = await pool.connect();
      try {
        await client.query("begin");
        const first = c.rows[0];
        const takenAt = first.asset_taken_at ?? first.media_taken_at;
        const aRes = await client.query(
          `insert into media_assets (
             id, profile_id, raw_source_id, media_type, mime_type, width, height, taken_at, checksum, original_filename, archive_status, archive_verified_at
           ) values ($1,$2,$3,'photo',$4,$5,$6,$7,$8,$9,'archived',now())
           on conflict do nothing`,
          [assetId, first.profile_id, first.raw_source_id, c.mimeType, c.width, c.height, takenAt, `sha256:${c.hex}`, c.file.filename],
        );
        assetsInserted += aRes.rowCount;

        for (const obj of objects) {
          const locId = `hot-location:${sha256Utf8(`oss ${obj.variant} ${obj.key}`)}`;
          const lRes = await client.query(
            `insert into media_locations (
               id, media_asset_id, provider, variant, provider_ref, mime_type, file_size, width, height, status
             ) values ($1,$2,'oss',$3,$4,$5,$6,$7,$8,'ready')
             on conflict do nothing`,
            [locId, assetId, obj.variant, obj.key, obj.mimeType, obj.size, obj.width ?? null, obj.height ?? null],
          );
          locationsInserted += lRes.rowCount;
        }

        for (const row of c.rows) {
          const mRes = await client.query(
            `update media
                set media_asset_id = $2,
                    width = $3,
                    height = $4,
                    file_size = $5,
                    mime_type = $6
              where id = $1
                and media_asset_id = $7`,
            [row.media_id, assetId, c.width, c.height, c.bytes.byteLength, c.mimeType, row.old_asset_id],
          );
          upgradedMedia += mRes.rowCount;
        }
        await client.query("commit");
        upgradedItems.push({ relPath: c.file.relPath, width: c.width, height: c.height, mediaIds: c.rows.map((r) => r.media_id) });
      } catch (err) {
        await client.query("rollback").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    }

    console.log(
      JSON.stringify(
        {
          mode: "apply",
          storageProvider: "oss",
          window: { from: FROM, until: UNTIL },
          lowResMediaRows: rows.length,
          upgradedMedia,
          assetsInserted,
          locationsInserted,
          objectsUploaded,
          upgradedItems,
        },
        null,
        2,
      ),
    );
  }
} finally {
  await pool.end();
}
