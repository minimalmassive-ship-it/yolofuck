import { supabase as defaultSupabase } from './supabase';

export interface MemcutStoragePurgeResult {
  removedFromVideos: string[];
  removedFromImages: string[];
}

const KNOWN_STORAGE_BUCKETS = ['idea-videos', 'idea-images'] as const;
const REMOVE_BATCH_SIZE = 100;

export function parseSupabaseStorageRef(
  rawUrl: string | null | undefined
): { bucket: (typeof KNOWN_STORAGE_BUCKETS)[number]; path: string } | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const cleanUrl = rawUrl.split('?')[0].split('#')[0].trim();

  for (const bucket of KNOWN_STORAGE_BUCKETS) {
    const publicMarker = `/storage/v1/object/public/${bucket}/`;
    const signMarker = `/storage/v1/object/sign/${bucket}/`;
    const pubIdx = cleanUrl.indexOf(publicMarker);
    if (pubIdx !== -1) {
      const rel = decodeURIComponent(cleanUrl.slice(pubIdx + publicMarker.length));
      return rel ? { bucket, path: rel } : null;
    }
    const signIdx = cleanUrl.indexOf(signMarker);
    if (signIdx !== -1) {
      const rel = decodeURIComponent(cleanUrl.slice(signIdx + signMarker.length));
      return rel ? { bucket, path: rel } : null;
    }
  }
  return null;
}

/**
 * Enumerates and removes a user's cloud video takes, thumbnails, and entry images
 * from Supabase Storage buckets (`idea-videos`, `idea-images`) prior to DB deletion.
 */
export async function purgeUserCloudStorageMedia(
  userId: string,
  client = defaultSupabase
): Promise<MemcutStoragePurgeResult> {
  const videoPaths = new Set<string>();
  const imagePaths = new Set<string>();

  const trackRef = (url: string | null | undefined) => {
    const ref = parseSupabaseStorageRef(url);
    if (!ref) return;
    if (ref.bucket === 'idea-videos') videoPaths.add(ref.path);
    else imagePaths.add(ref.path);
  };

  // 1. Collect explicit URLs from journal_clips and journal_entries
  try {
    const [{ data: clips }, { data: entries }] = await Promise.all([
      client.from('journal_clips').select('clip_url, thumbnail_url').eq('user_id', userId),
      client.from('journal_entries').select('video_url, thumbnail_url').eq('user_id', userId),
    ]);

    for (const c of clips || []) {
      trackRef((c as { clip_url?: string | null }).clip_url);
      trackRef((c as { thumbnail_url?: string | null }).thumbnail_url);
    }
    for (const e of entries || []) {
      trackRef((e as { video_url?: string | null }).video_url);
      trackRef((e as { thumbnail_url?: string | null }).thumbnail_url);
    }
  } catch {
    // Continue to folder prefix scan if query fails
  }

  // 2. Scan `${userId}` and `${userId}/journal_thumbs` prefixes across both buckets
  for (const bucket of KNOWN_STORAGE_BUCKETS) {
    const targetSet = bucket === 'idea-videos' ? videoPaths : imagePaths;
    for (const prefix of [userId, `${userId}/journal_thumbs`]) {
      try {
        const { data: listed } = await client.storage.from(bucket).list(prefix);
        if (Array.isArray(listed)) {
          for (const item of listed) {
            if (item?.name && item.id !== null) {
              targetSet.add(`${prefix}/${item.name}`);
            }
          }
        }
      } catch {
        // Non-fatal if bucket or prefix does not exist
      }
    }
  }

  const removeInChunks = async (bucket: string, paths: string[]) => {
    for (let i = 0; i < paths.length; i += REMOVE_BATCH_SIZE) {
      const batch = paths.slice(i, i + REMOVE_BATCH_SIZE);
      try {
        await client.storage.from(bucket).remove(batch);
      } catch {
        // Best-effort per batch so partial permission issues don't block remaining purges
      }
    }
  };

  const removedFromVideos = Array.from(videoPaths);
  const removedFromImages = Array.from(imagePaths);

  if (removedFromVideos.length > 0) {
    await removeInChunks('idea-videos', removedFromVideos);
  }
  if (removedFromImages.length > 0) {
    await removeInChunks('idea-images', removedFromImages);
  }

  return { removedFromVideos, removedFromImages };
}
