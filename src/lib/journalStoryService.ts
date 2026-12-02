/**
 * journalStoryService.ts v1.0.0
 *
 * Data service layer for the Journal Story system.
 * Handles CRUD operations for journal entries (chat messages) and
 * individual video clips, plus storage uploads and daily merge logic.
 */

import { supabase, supabaseProdAuth } from './supabase';
import { filterValidUuids, isValidUuid } from './ecosystemOrgSync';

function sanitizeOptionalUuid(id: string | null | undefined): string | null {
    return id && isValidUuid(id) ? id.trim() : null;
}

// ── Types ──────────────────────────────────────────────────────────────────

export interface JournalEntry {
    id: string;
    user_id: string;
    project_id: string | null;
    entry_type: 'text' | 'image' | 'video';
    content: string | null;
    video_url: string | null;
    thumbnail_url: string | null;
    transcription: string | null;
    entry_date: string; // ISO date 'YYYY-MM-DD'
    is_public?: boolean;
    published_at?: string | null;
    published_idea_id?: string | null;
    created_at: string;
    updated_at: string;
}

export interface JournalClip {
    id: string;
    user_id: string;
    project_id: string | null;
    workspace_key?: string | null;
    clip_url: string;
    thumbnail_url: string | null;
    transcription: string | null;
    duration_ms: number;
    clip_order: number;
    clip_date: string; // ISO date 'YYYY-MM-DD'
    is_merged: boolean;
    created_at: string;
    original_take_number?: number;
}

// ── Pending Date Bridge ────────────────────────────────────────────────────

let pendingStoryDate: string | null = null;

/** Store a target story date before switching tabs so the player can load it immediately */
export function setPendingStoryDate(date: string | null) {
    pendingStoryDate = date;
}

/** Retrieve and clear the pending target story date */
export function getPendingStoryDate(): string | null {
    const d = pendingStoryDate;
    pendingStoryDate = null;
    return d;
}

// ── Story Provenance Hydration & Description Serialization ──────────────────

/**
 * Hydrates story provenance (clips list, date, take count, is_stopped flag)
 * from idea.description JSON or idea.provenance_log.
 * Since the dedicated Supabase ideas table does not have a provenance_log column,
 * the full sequence metadata is safely encoded and stored inside description.
 */
export function hydrateStoryProvenance(idea: any): any {
    if (!idea) return idea;
    if (idea.provenance_log && typeof idea.provenance_log === 'object' && !Array.isArray(idea.provenance_log)) {
        return idea;
    }
    if (typeof idea.description === 'string' && idea.description.trim().startsWith('{')) {
        try {
            const parsed = JSON.parse(idea.description);
            if (parsed && typeof parsed === 'object') {
                return {
                    ...idea,
                    provenance_log: parsed,
                    transcription: parsed.transcription || idea.transcription || ''
                };
            }
        } catch {}
    }
    return idea;
}

/**
 * Encodes sequence provenance metadata and transcription into a JSON string for description.
 */
export function encodeStoryDescription(transcription: string, provenance: any): string {
    return JSON.stringify({
        ...provenance,
        transcription: transcription || ''
    });
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** Get today's date in ISO format (YYYY-MM-DD) using local timezone */
export function getLocalDateISO(date?: Date): string {
    const d = date || new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function csprngHex(bytes = 12): string {
    const arr = new Uint8Array(bytes);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        crypto.getRandomValues(arr);
    }
    return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Generate a unique, unguessable slug for sharing daily stories */
export function generateUniqueStorySlug(username: any, _userId: any, date: any): string {
    const rawUser = typeof username === 'string' ? username : (typeof username === 'number' ? String(username) : 'user');
    const cleanUser = rawUser
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')
        .slice(0, 16) || 'user';
    const cleanDate = typeof date === 'string' && date ? date : getLocalDateISO();
    return `${cleanUser}-story-${cleanDate}-${csprngHex(10)}`;
}

/** Generate a unique filename for storage uploads */
function generateStoragePath(userId: string, filename: string): string {
    const timestamp = Date.now();
    return `${userId}/${timestamp}_${csprngHex(8)}_${filename}`;
}

export function getTargetUserIds(userId?: string | null): string[] {
    if (!userId || !isValidUuid(userId)) return [];
    return [userId];
}

/** Strictly returns valid UUIDs to protect PostgreSQL queries from 22P02 invalid input syntax errors */
export function getValidDatabaseUserIds(userId?: string | null): string[] {
    return filterValidUuids(getTargetUserIds(userId));
}

// ── Entry CRUD ─────────────────────────────────────────────────────────────

/** Fetch all entries for a specific date, ordered by creation time strictly for the authenticated user */
export async function fetchEntriesByDate(
    userId: string,
    date: string
): Promise<JournalEntry[]> {
    if (!userId || !isValidUuid(userId)) return [];
    const userIds = getValidDatabaseUserIds(userId);
    if (userIds.length === 0) return [];

    const [prodRes, localDbRes] = await Promise.allSettled([
        supabaseProdAuth
            .from('journal_entries')
            .select('*')
            .in('user_id', userIds)
            .eq('entry_date', date)
            .order('created_at', { ascending: true }),
        supabase
            .from('journal_entries')
            .select('*')
            .in('user_id', userIds)
            .eq('entry_date', date)
            .order('created_at', { ascending: true })
    ]);

    const entryMap = new Map<string, JournalEntry>();
    if (prodRes.status === 'fulfilled' && prodRes.value.data) {
        (prodRes.value.data as JournalEntry[]).forEach((e: JournalEntry) => entryMap.set(e.id, e));
    }
    if (localDbRes.status === 'fulfilled' && localDbRes.value.data) {
        (localDbRes.value.data as JournalEntry[]).forEach((e: JournalEntry) => entryMap.set(e.id, e));
    }

    return Array.from(entryMap.values()).sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    );
}

/** Fetch paginated entries (newest first), grouped by date for the feed strictly for the authenticated user */
export async function fetchEntriesPaginated(
    userId: string,
    page: number = 0,
    limit: number = 50
): Promise<JournalEntry[]> {
    if (!userId || !isValidUuid(userId)) return [];
    const userIds = getValidDatabaseUserIds(userId);
    if (userIds.length === 0) return [];

    const [prodRes, localDbRes] = await Promise.allSettled([
        supabaseProdAuth
            .from('journal_entries')
            .select('*')
            .in('user_id', userIds)
            .order('created_at', { ascending: false })
            .range(page * limit, (page + 1) * limit - 1),
        supabase
            .from('journal_entries')
            .select('*')
            .in('user_id', userIds)
            .order('created_at', { ascending: false })
            .range(page * limit, (page + 1) * limit - 1)
    ]);

    const entryMap = new Map<string, JournalEntry>();
    if (prodRes.status === 'fulfilled' && prodRes.value.data) {
        (prodRes.value.data as JournalEntry[]).forEach((e: JournalEntry) => entryMap.set(e.id, e));
    }
    if (localDbRes.status === 'fulfilled' && localDbRes.value.data) {
        (localDbRes.value.data as JournalEntry[]).forEach((e: JournalEntry) => entryMap.set(e.id, e));
    }

    return Array.from(entryMap.values()).sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    );
}

/** Fetch unmerged clips for a specific date strictly for the authenticated user */
export async function fetchUnmergedClips(
    userId: string,
    date: string
): Promise<JournalClip[]> {
    if (!userId || !isValidUuid(userId)) return [];
    const userIds = getValidDatabaseUserIds(userId);
    if (userIds.length === 0) return [];

    const [prodRes, localDbRes] = await Promise.allSettled([
        supabaseProdAuth
            .from('journal_clips')
            .select('*')
            .in('user_id', userIds)
            .eq('clip_date', date)
            .eq('is_merged', false)
            .order('clip_order', { ascending: true }),
        supabase
            .from('journal_clips')
            .select('*')
            .in('user_id', userIds)
            .eq('clip_date', date)
            .eq('is_merged', false)
            .order('clip_order', { ascending: true })
    ]);

    const clipMap = new Map<string, JournalClip>();
    if (prodRes.status === 'fulfilled' && prodRes.value.data) {
        (prodRes.value.data as JournalClip[]).forEach((c: JournalClip) => clipMap.set(c.id, c));
    }
    if (localDbRes.status === 'fulfilled' && localDbRes.value.data) {
        (localDbRes.value.data as JournalClip[]).forEach((c: JournalClip) => clipMap.set(c.id, c));
    }

    return Array.from(clipMap.values()).sort((a, b) => a.clip_order - b.clip_order);
}

/** Fetch all clips for a specific date (including merged ones) strictly for the authenticated user */
export async function fetchClipsByDate(
    userId: string,
    date: string
): Promise<JournalClip[]> {
    if (!userId || !isValidUuid(userId)) return [];
    const userIds = getValidDatabaseUserIds(userId);
    if (userIds.length === 0) return [];

    const [prodRes, localDbRes] = await Promise.allSettled([
        supabaseProdAuth
            .from('journal_clips')
            .select('*')
            .in('user_id', userIds)
            .eq('clip_date', date)
            .order('clip_order', { ascending: true })
            .order('created_at', { ascending: true }),
        supabase
            .from('journal_clips')
            .select('*')
            .in('user_id', userIds)
            .eq('clip_date', date)
            .order('clip_order', { ascending: true })
            .order('created_at', { ascending: true })
    ]);

    const clipMap = new Map<string, JournalClip>();
    if (prodRes.status === 'fulfilled' && prodRes.value.data) {
        (prodRes.value.data as JournalClip[]).forEach((c: JournalClip) => clipMap.set(c.id, c));
    }
    if (localDbRes.status === 'fulfilled' && localDbRes.value.data) {
        (localDbRes.value.data as JournalClip[]).forEach((c: JournalClip) => clipMap.set(c.id, c));
    }

    return Array.from(clipMap.values()).sort((a, b) => {
        if (a.clip_order !== b.clip_order) return a.clip_order - b.clip_order;
        return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    });
}

/** Fetch all clips for a user across all dates, strictly isolated to the authenticated user */
export async function fetchAllUserClips(
    userId: string
): Promise<JournalClip[]> {
    if (!userId || !isValidUuid(userId)) return [];
    const userIds = getValidDatabaseUserIds(userId);
    if (userIds.length === 0) return [];

    const [prodRes, localDbRes] = await Promise.allSettled([
        supabaseProdAuth
            .from('journal_clips')
            .select('*')
            .in('user_id', userIds)
            .order('clip_date', { ascending: false })
            .order('clip_order', { ascending: true })
            .order('created_at', { ascending: true }),
        supabase
            .from('journal_clips')
            .select('*')
            .in('user_id', userIds)
            .order('clip_date', { ascending: false })
            .order('clip_order', { ascending: true })
            .order('created_at', { ascending: true })
    ]);

    const clipMap = new Map<string, JournalClip>();
    if (prodRes.status === 'fulfilled' && prodRes.value.data) {
        (prodRes.value.data as JournalClip[]).forEach((c: JournalClip) => clipMap.set(c.id, c));
    }
    if (localDbRes.status === 'fulfilled' && localDbRes.value.data) {
        (localDbRes.value.data as JournalClip[]).forEach((c: JournalClip) => clipMap.set(c.id, c));
    }

    return Array.from(clipMap.values()).sort((a, b) => {
        if (a.clip_date !== b.clip_date) return b.clip_date.localeCompare(a.clip_date);
        if (a.clip_order !== b.clip_order) return a.clip_order - b.clip_order;
        return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    });
}

// ── Save Operations ────────────────────────────────────────────────────────

/** Capture a frame from video URL and upload as public thumbnail JPEG to storage */
export async function captureAndUploadVideoThumbnail(
    userId: string,
    videoUrl: string,
    prefix: string = 'story'
): Promise<string | null> {
    if (!videoUrl || typeof document === 'undefined') return null;

    try {
        const frameBlob = await new Promise<Blob | null>((resolve) => {
            const video = document.createElement('video');
            video.crossOrigin = 'anonymous';
            video.src = videoUrl;
            video.muted = true;
            video.playsInline = true;

            const timeout = setTimeout(() => {
                resolve(null);
            }, 6000);

            video.onloadeddata = () => {
                video.currentTime = Math.min(0.5, (video.duration || 1) / 2);
            };

            video.onseeked = () => {
                clearTimeout(timeout);
                try {
                    const canvas = document.createElement('canvas');
                    const w = video.videoWidth || 640;
                    const h = video.videoHeight || 640;
                    canvas.width = w;
                    canvas.height = h;
                    const ctx = canvas.getContext('2d');
                    if (ctx) {
                        ctx.drawImage(video, 0, 0, w, h);
                        canvas.toBlob((blob) => {
                            resolve(blob);
                        }, 'image/jpeg', 0.88);
                        return;
                    }
                } catch (e) {
                    console.warn('[Thumbnail] Frame capture failed:', e);
                }
                resolve(null);
            };

            video.onerror = () => {
                clearTimeout(timeout);
                resolve(null);
            };
        });

        if (!frameBlob) return null;

        const path = `${userId}/journal_thumbs/${prefix}_${Date.now()}.jpg`;
        const { error: uploadErr } = await supabase.storage
            .from('idea-images')
            .upload(path, frameBlob, { contentType: 'image/jpeg', upsert: true });

        if (uploadErr) {
            console.warn('[Thumbnail] Storage upload error:', uploadErr);
            return null;
        }

        const { data } = supabase.storage.from('idea-images').getPublicUrl(path);
        return data?.publicUrl || null;
    } catch (err) {
        console.warn('[Thumbnail] captureAndUploadVideoThumbnail error:', err);
        return null;
    }
}

const CLIP_WORKSPACE_MAP_KEY = 'memcut_clip_workspace_map_v1';

export function getClipWorkspaceMap(): Record<string, string> {
    if (typeof window === 'undefined') return {};
    try {
        const raw = localStorage.getItem(CLIP_WORKSPACE_MAP_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
        return {};
    }
}

export function setClipWorkspaceKey(clipId: string, workspaceKey: string | null | undefined): void {
    if (typeof window === 'undefined' || !clipId || !workspaceKey) return;
    try {
        const map = getClipWorkspaceMap();
        map[clipId] = workspaceKey;
        localStorage.setItem(CLIP_WORKSPACE_MAP_KEY, JSON.stringify(map));
    } catch {}
}

/** Upload a video clip blob to storage and insert a DB row */
export async function saveClip(
    userId: string,
    projectId: string | null,
    clipBlob: Blob,
    transcription: string | null,
    order: number,
    durationMs: number = 0,
    thumbBlob?: Blob | null,
    workspaceKey?: string | null
): Promise<JournalClip | null> {
    const today = getLocalDateISO();
    const extension = clipBlob.type.includes('mp4') ? 'mp4' : 'webm';
    const storagePath = generateStoragePath(userId, `clip_${order}.${extension}`);

    // 1. Upload video to storage (using established idea-videos bucket with idea-images fallback)
    let uploadErr = null;
    let targetBucket = 'idea-videos';

    const { error: vErr } = await supabase.storage
        .from('idea-videos')
        .upload(storagePath, clipBlob, {
            contentType: clipBlob.type || 'video/webm',
            upsert: false,
        });

    if (vErr) {
        console.warn('[JournalStory] idea-videos upload error, trying idea-images fallback:', vErr);
        const { error: imgErr } = await supabase.storage
            .from('idea-images')
            .upload(storagePath, clipBlob, {
                contentType: clipBlob.type || 'video/webm',
                upsert: false,
            });
        if (imgErr) {
            uploadErr = imgErr;
        } else {
            targetBucket = 'idea-images';
        }
    }

    if (uploadErr) {
        console.error('[JournalStory] clip upload error:', uploadErr);
        return null;
    }

    // 2. Get public URL
    const { data: urlData } = supabase.storage
        .from(targetBucket)
        .getPublicUrl(storagePath);

    const clipUrl = urlData?.publicUrl || '';

    // 3. Upload thumbnail if provided
    let thumbnailUrl: string | null = null;
    if (thumbBlob) {
        try {
            const thumbPath = generateStoragePath(userId, `clip_${order}_thumb.jpg`);
            const { error: tErr } = await supabase.storage
                .from('idea-images')
                .upload(thumbPath, thumbBlob, {
                    contentType: 'image/jpeg',
                    upsert: true
                });
            if (!tErr) {
                const { data: tUrlData } = supabase.storage
                    .from('idea-images')
                    .getPublicUrl(thumbPath);
                thumbnailUrl = tUrlData?.publicUrl || null;
            }
        } catch (tErr) {
            console.warn('[JournalStory] Thumbnail upload failed:', tErr);
        }
    }

    // 4. Insert DB row (include workspace_key when set, with graceful fallback if column migration not yet applied)
    if (!isValidUuid(userId)) return null;
    const safeProjectId = sanitizeOptionalUuid(projectId);
    const basePayload: Record<string, unknown> = {
        user_id: userId,
        project_id: safeProjectId,
        clip_url: clipUrl,
        thumbnail_url: thumbnailUrl,
        transcription,
        duration_ms: durationMs,
        clip_order: order,
        clip_date: today,
        is_merged: false,
    };
    const parsedScope = typeof workspaceKey === 'string' && workspaceKey.includes('::')
        ? workspaceKey.split('::')
        : null;
    const canonicalOrgId = parsedScope?.[0]?.trim() || null;
    const canonicalTeamId = parsedScope?.[1]?.trim() || null;

    const workspaceOnlyPayload = workspaceKey ? { ...basePayload, workspace_key: workspaceKey } : basePayload;
    const insertPayload = workspaceKey
        ? {
              ...workspaceOnlyPayload,
              ...(canonicalOrgId ? { canonical_org_id: canonicalOrgId } : {}),
              ...(canonicalTeamId ? { canonical_team_id: canonicalTeamId } : {}),
          }
        : basePayload;

    let { data, error: insertErr } = await supabase
        .from('journal_clips')
        .insert(insertPayload)
        .select()
        .single();

    if (
        insertErr &&
        workspaceKey &&
        (insertErr.code === '42703' ||
            insertErr.code === 'PGRST204' ||
            String(insertErr.message || '').includes('canonical_org_id') ||
            String(insertErr.message || '').includes('canonical_team_id'))
    ) {
        const retryWs = await supabase
            .from('journal_clips')
            .insert(workspaceOnlyPayload)
            .select()
            .single();
        data = retryWs.data;
        insertErr = retryWs.error;
    }

    if (
        insertErr &&
        workspaceKey &&
        (insertErr.code === '42703' ||
            insertErr.code === 'PGRST204' ||
            String(insertErr.message || '').includes('workspace_key'))
    ) {
        const retry = await supabase
            .from('journal_clips')
            .insert(basePayload)
            .select()
            .single();
        data = retry.data;
        insertErr = retry.error;
    }

    if (insertErr) {
        console.error('[JournalStory] clip insert error:', insertErr);
        return null;
    }

    if (data?.id && workspaceKey) {
        setClipWorkspaceKey(data.id, workspaceKey);
    }

    return data ? { ...data, workspace_key: data.workspace_key ?? workspaceKey ?? null } : null;
}

/** Save a text entry to the journal chat */
export async function saveTextEntry(
    userId: string,
    projectId: string | null,
    text: string
): Promise<JournalEntry | null> {
    if (!isValidUuid(userId)) return null;
    const today = getLocalDateISO();
    const safeProjectId = sanitizeOptionalUuid(projectId);

    const { data, error } = await supabase
        .from('journal_entries')
        .insert({
            user_id: userId,
            project_id: safeProjectId,
            entry_type: 'text',
            content: text,
            entry_date: today,
        })
        .select()
        .single();

    if (error) {
        console.error('[JournalStory] saveTextEntry error:', error);
        return null;
    }
    return data;
}

/** Save an image entry to the journal chat */
export async function saveImageEntry(
    userId: string,
    projectId: string | null,
    imageFile: File
): Promise<JournalEntry | null> {
    if (!isValidUuid(userId)) return null;
    const today = getLocalDateISO();
    const storagePath = generateStoragePath(userId, imageFile.name);

    // Upload image
    const { error: uploadErr } = await supabase.storage
        .from('idea-images')
        .upload(storagePath, imageFile, {
            contentType: imageFile.type,
            upsert: false,
        });

    if (uploadErr) {
        console.error('[JournalStory] image upload error:', uploadErr);
        return null;
    }

    const { data: urlData } = supabase.storage
        .from('idea-images')
        .getPublicUrl(storagePath);

    const imageUrl = urlData?.publicUrl || '';

    const { data, error } = await supabase
        .from('journal_entries')
        .insert({
            user_id: userId,
            project_id: sanitizeOptionalUuid(projectId),
            entry_type: 'image',
            content: imageUrl,
            entry_date: today,
        })
        .select()
        .single();

    if (error) {
        console.error('[JournalStory] saveImageEntry error:', error);
        return null;
    }
    return data;
}

/** Save a transcription as a text entry (from journal video recording) */
export async function saveTranscriptionEntry(
    userId: string,
    projectId: string | null,
    transcription: string
): Promise<JournalEntry | null> {
    if (!transcription.trim()) return null;
    return saveTextEntry(userId, projectId, transcription);
}

/**
 * Sync daily video entry for a specific date so chat feed has a video sequence card.
 */
export async function syncDailyVideoEntry(
    userId: string,
    projectId: string | null,
    date: string
): Promise<JournalEntry | null> {
    if (!isValidUuid(userId)) return null;
    const safeProjectId = sanitizeOptionalUuid(projectId);
    // 1. Fetch all clips for this date
    const clips = await fetchClipsByDate(userId, date);
    if (clips.length === 0) {
        // If no clips left, remove any video entry for this date
        await supabase
            .from('journal_entries')
            .delete()
            .eq('user_id', userId)
            .eq('entry_date', date)
            .eq('entry_type', 'video');
        return null;
    }

    const clipUrls = clips.map(c => c.clip_url);
    const transcriptions = clips
        .map(c => c.transcription)
        .filter(Boolean)
        .join(' ');

    // 2. Check if a video entry already exists for this date
    const { data: existing } = await supabase
        .from('journal_entries')
        .select('*')
        .eq('user_id', userId)
        .eq('entry_date', date)
        .eq('entry_type', 'video')
        .maybeSingle();

    if (existing) {
        const { data: updated, error } = await supabase
            .from('journal_entries')
            .update({
                video_url: JSON.stringify(clipUrls),
                transcription: transcriptions || null,
                updated_at: new Date().toISOString()
            })
            .eq('id', existing.id)
            .select()
            .single();

        if (error) console.error('[JournalStory] syncDailyVideoEntry update error:', error);
        return updated || existing;
    } else {
        const { data: created, error } = await supabase
            .from('journal_entries')
            .insert({
                user_id: userId,
                project_id: safeProjectId,
                entry_type: 'video',
                video_url: JSON.stringify(clipUrls),
                transcription: transcriptions || null,
                entry_date: date,
            })
            .select()
            .single();

        if (error) console.error('[JournalStory] syncDailyVideoEntry insert error:', error);
        return created || null;
    }
}



// ── Search ─────────────────────────────────────────────────────────────────

/** Search entries by text content or transcription */
export async function searchEntries(
    userId: string,
    query: string
): Promise<JournalEntry[]> {
    if (!isValidUuid(userId)) return [];
    const safeQuery = query.replace(/[,()]/g, ' ').trim();
    if (!safeQuery) return [];
    const searchTerm = `%${safeQuery}%`;

    const { data, error } = await supabase
        .from('journal_entries')
        .select('*')
        .eq('user_id', userId)
        .or(`content.ilike.${searchTerm},transcription.ilike.${searchTerm}`)
        .order('created_at', { ascending: false })
        .limit(100);

    if (error) {
        console.error('[JournalStory] searchEntries error:', error);
        return [];
    }
    return data || [];
}

// ── Delete ─────────────────────────────────────────────────────────────────

/** Update content of a journal entry (inline text edit) */
export async function updateEntryContent(entryId: string, content: string): Promise<boolean> {
    if (!isValidUuid(entryId)) return false;
    const { error } = await supabase
        .from('journal_entries')
        .update({ content, transcription: content, updated_at: new Date().toISOString() })
        .eq('id', entryId);

    if (error) {
        console.error('[JournalStory] updateEntryContent error:', error);
        return false;
    }
    return true;
}

/** Delete a journal entry */
export async function deleteEntry(entryId: string): Promise<boolean> {
    if (!isValidUuid(entryId)) return false;
    const { error } = await supabase
        .from('journal_entries')
        .delete()
        .eq('id', entryId);

    if (error) {
        console.error('[JournalStory] deleteEntry error:', error);
        return false;
    }
    return true;
}

/** Delete a journal clip */
export async function deleteClip(clipId: string): Promise<boolean> {
    if (!isValidUuid(clipId)) return false;
    const { error } = await supabase
        .from('journal_clips')
        .delete()
        .eq('id', clipId);

    if (error) {
        console.error('[JournalStory] deleteClip error:', error);
        return false;
    }
    return true;
}

// ── Publication & TikTok Feed Helpers ─────────────────────────────────────

/** Fetch all distinct dates that have video entries or clips for this user */
export async function fetchAvailableVideoDates(userId: string): Promise<string[]> {
    if (!userId || !isValidUuid(userId)) return [];
    const userIds = getValidDatabaseUserIds(userId);
    if (userIds.length === 0) return [];

    const [prodClips, prodEntries, localClips, localEntries] = await Promise.allSettled([
        supabaseProdAuth
            .from('journal_clips')
            .select('clip_date')
            .in('user_id', userIds)
            .order('clip_date', { ascending: false }),
        supabaseProdAuth
            .from('journal_entries')
            .select('entry_date')
            .in('user_id', userIds)
            .eq('entry_type', 'video')
            .order('entry_date', { ascending: false }),
        supabase
            .from('journal_clips')
            .select('clip_date')
            .in('user_id', userIds)
            .order('clip_date', { ascending: false }),
        supabase
            .from('journal_entries')
            .select('entry_date')
            .in('user_id', userIds)
            .eq('entry_type', 'video')
            .order('entry_date', { ascending: false })
    ]);

    const dates = new Set<string>();
    [prodClips, localClips].forEach(res => {
        if (res.status === 'fulfilled' && res.value.data) {
            res.value.data.forEach((r: any) => { if (r.clip_date) dates.add(r.clip_date); });
        }
    });
    [prodEntries, localEntries].forEach(res => {
        if (res.status === 'fulfilled' && res.value.data) {
            res.value.data.forEach((r: any) => { if (r.entry_date) dates.add(r.entry_date); });
        }
    });

    // Sort chronologically ascending: oldest first (top of calendar) to newest at end (bottom of calendar)
    return Array.from(dates).sort((a, b) => a.localeCompare(b));
}

/** Check if a specific date's compilation is published */
export async function checkIsDailyStoryPublished(userId: string, date: string): Promise<boolean> {
    if (!isValidUuid(userId)) return false;
    const { data, error } = await supabase
        .from('journal_entries')
        .select('is_public, published_idea_id')
        .eq('user_id', userId)
        .eq('entry_date', date)
        .eq('entry_type', 'video')
        .maybeSingle();

    if (error || !data) return false;
    return !!data.is_public;
}

/** Get the published idea slug for a specific date if published */
export async function getDailyStoryPublishedSlug(userId: string, date: string): Promise<string | null> {
    if (!isValidUuid(userId)) return null;
    const { data: entry } = await supabase
        .from('journal_entries')
        .select('published_idea_id')
        .eq('user_id', userId)
        .eq('entry_date', date)
        .eq('entry_type', 'video')
        .maybeSingle();

    if (!entry?.published_idea_id || !isValidUuid(entry.published_idea_id)) return null;

    const { data: story } = await supabase
        .from('shared_stories')
        .select('slug')
        .eq('id', entry.published_idea_id)
        .maybeSingle();

    return story?.slug || null;
}

/**
 * Ensure an unlisted daily story exists in shared_stories so a unique share link is immediately available
 * for anyone with the link, without publicly publishing it to the Home Page yet.
 */
export async function ensureDailyStoryIdea(
    userId: string,
    projectId: string | null = null,
    date: string,
    clips: JournalClip[],
    username?: string
): Promise<{ success: boolean; ideaId: string; slug: string }> {
    if (!isValidUuid(userId) || !clips || clips.length === 0) return { success: false, ideaId: '', slug: '' };

    const safeDate = typeof date === 'string' && date ? date : getLocalDateISO();
    const d = new Date(safeDate + 'T00:00:00');
    const dateFormatted = !isNaN(d.getTime()) ? d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' }) : safeDate;
    const cleanUsername = typeof username === 'string' ? username : '';
    const title = cleanUsername ? `${cleanUsername}'s Daily Story • ${dateFormatted} (${clips.length} Takes)` : `Daily Story • ${dateFormatted} (${clips.length} Takes)`;
    const transcription = clips.map(c => c.transcription).filter(Boolean).join(' ') || `Daily video journal story compilation with ${clips.length} takes.`;

    let { data: existingEntry } = await supabase
        .from('journal_entries')
        .select('*')
        .eq('user_id', userId)
        .eq('entry_date', date)
        .eq('entry_type', 'video')
        .maybeSingle();

    if (!existingEntry) {
        existingEntry = await syncDailyVideoEntry(userId, projectId, date);
    }

    const targetSlug = generateUniqueStorySlug(username, userId, date);

    // Ensure thumbnail is available from first clip or dynamically generated frame
    let coverThumb: string | null = clips[0]?.thumbnail_url || null;
    if (!coverThumb && clips[0]?.clip_url) {
        coverThumb = await captureAndUploadVideoThumbnail(userId, clips[0].clip_url, 'daily_cover');
        if (coverThumb && clips[0]) {
            clips[0].thumbnail_url = coverThumb;
        }
    }

    if (existingEntry?.published_idea_id && isValidUuid(existingEntry.published_idea_id)) {
        const { data: existingStory } = await supabase
            .from('shared_stories')
            .select('id, slug, is_public, visibility')
            .eq('id', existingEntry.published_idea_id)
            .maybeSingle();

        if (existingStory) {
            const currentSlug = existingStory.slug || targetSlug;
            const finalSlug = (currentSlug.startsWith('journal-') && !currentSlug.includes('-story-'))
                ? targetSlug
                : currentSlug;

            const isPublic = existingStory.visibility === 'public' && existingStory.is_public === true;
            const visibilityVal = isPublic ? 'public' : (existingStory.visibility === 'network' ? 'network' : 'private');

            const descJson = encodeStoryDescription(transcription, {
                clips,
                date,
                takes_count: clips.length,
                published_via: 'journal_share',
                is_stopped: false
            });

            await supabase
                .from('shared_stories')
                .update({
                    slug: finalSlug,
                    title,
                    description: descJson,
                    transcription,
                    media_url: clips[0]?.clip_url || '',
                    thumbnail_url: coverThumb,
                    clips,
                    is_public: isPublic,
                    visibility: visibilityVal,
                    updated_at: new Date().toISOString()
                })
                .eq('id', existingStory.id);

            return { success: true, ideaId: existingStory.id, slug: finalSlug };
        }
    }

    const descJson = encodeStoryDescription(transcription, {
        clips,
        date,
        takes_count: clips.length,
        published_via: 'journal_share',
        is_stopped: false
    });

    const storyPayload: any = {
        title,
        description: descJson,
        transcription,
        media_url: clips[0]?.clip_url || '',
        thumbnail_url: coverThumb,
        is_public: false,
        visibility: 'private',
        user_id: userId,
        date: safeDate,
        clips,
        slug: targetSlug,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
    };

    const { data: newStory, error: insErr } = await supabase
        .from('shared_stories')
        .insert(storyPayload)
        .select('id, slug')
        .single();

    if (insErr) {
        console.error('[JournalStory] ensureDailyStoryIdea insert shared_stories error:', insErr);
        return { success: false, ideaId: '', slug: '' };
    }

    if (existingEntry) {
        await supabase
            .from('journal_entries')
            .update({
                published_idea_id: newStory.id,
                thumbnail_url: coverThumb
            })
            .eq('id', existingEntry.id);
    }

    return { success: true, ideaId: newStory.id, slug: newStory.slug || targetSlug };
}

/** Reorder clips for a day and persist new clip_order to database */
export async function reorderDailyClips(
    userId: string,
    date: string,
    reorderedClips: JournalClip[]
): Promise<boolean> {
    if (!isValidUuid(userId)) return false;
    if (!reorderedClips || reorderedClips.length === 0) return true;

    try {
        const updatePromises = reorderedClips
            .filter(clip => isValidUuid(clip.id))
            .map((clip, idx) => 
            supabase
                .from('journal_clips')
                .update({ clip_order: idx + 1 })
                .eq('id', clip.id)
                .eq('user_id', userId)
        );
        await Promise.all(updatePromises);

        // Also update entry video_urls
        const clipUrls = reorderedClips.map(c => c.clip_url);
        await supabase
            .from('journal_entries')
            .update({
                video_url: JSON.stringify(clipUrls),
                updated_at: new Date().toISOString()
            })
            .eq('user_id', userId)
            .eq('entry_date', date)
            .eq('entry_type', 'video');

        // If story idea exists, update provenance inside description
        const { data: entry } = await supabase
            .from('journal_entries')
            .select('published_idea_id')
            .eq('user_id', userId)
            .eq('entry_date', date)
            .eq('entry_type', 'video')
            .maybeSingle();

        if (entry?.published_idea_id && isValidUuid(entry.published_idea_id)) {
            const { data: currentIdea } = await supabase
                .from('shared_stories')
                .select('description')
                .eq('id', entry.published_idea_id)
                .maybeSingle();

            const hydrated = hydrateStoryProvenance(currentIdea);
            const prov = hydrated?.provenance_log || {};
            const newProv = {
                ...prov,
                clips: reorderedClips,
                date,
                takes_count: reorderedClips.length,
                updated_at: new Date().toISOString()
            };

            await supabase
                .from('shared_stories')
                .update({
                    media_url: clipUrls[0] || '',
                    description: encodeStoryDescription(newProv.transcription || '', newProv),
                    updated_at: new Date().toISOString()
                })
                .eq('id', entry.published_idea_id);
        }

        return true;
    } catch (err) {
        console.error('[JournalStory] reorderDailyClips error:', err);
        return false;
    }
}

/** Reorder clips in a shared story and persist to Supabase and cache */
export async function reorderSharedStoryClips(
    userId: string,
    storyId: string,
    reorderedClips: any[],
    date?: string
): Promise<boolean> {
    if (!isValidUuid(storyId)) return false;
    if (!reorderedClips || reorderedClips.length === 0) return true;

    try {
        const { data: currentIdea } = await supabase
            .from('shared_stories')
            .select('*')
            .eq('id', storyId)
            .maybeSingle();

        if (currentIdea) {
            const hydrated = hydrateStoryProvenance(currentIdea);
            const prov = hydrated?.provenance_log || {};
            const newProv = {
                ...prov,
                clips: reorderedClips,
                date: date || prov.date,
                takes_count: reorderedClips.length,
                updated_at: new Date().toISOString()
            };
            const firstMedia = reorderedClips[0]?.clip_url || currentIdea.media_url || '';
            await supabase
                .from('shared_stories')
                .update({
                    media_url: firstMedia,
                    description: encodeStoryDescription(newProv.transcription || (currentIdea as any).transcription || '', newProv),
                    updated_at: new Date().toISOString()
                })
                .eq('id', storyId);
        }

        if (date && userId) {
            await reorderDailyClips(userId, date, reorderedClips as JournalClip[]);
        }

        return true;
    } catch (err) {
        console.error('[JournalStory] reorderSharedStoryClips error:', err);
        return false;
    }
}


/** Helper key for persistent custom sequence reordering per user and date */
export function getDayCustomOrderKey(userId: string, date: string): string {
    return `memcut_day_order_${userId}_${date}`;
}

export function getDayCustomOrder(userId: string, date: string): string[] | null {
    if (!userId || !date) return null;
    try {
        const raw = localStorage.getItem(getDayCustomOrderKey(userId, date)) || localStorage.getItem(`yolofuck_day_order_${userId}_${date}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

export function setDayCustomOrder(userId: string, date: string, clipIds: string[]): void {
    if (!userId || !date) return;
    try {
        localStorage.setItem(getDayCustomOrderKey(userId, date), JSON.stringify(clipIds));
    } catch {}
}

export function resetDayCustomOrder(userId: string, date: string): void {
    if (!userId || !date) return;
    try {
        localStorage.removeItem(getDayCustomOrderKey(userId, date));
    } catch {}
}

/**
 * Deprecated claim function - strictly disabled for multi-tenant isolation.
 */
export async function claimAllExistingClipsForUser(_targetUserId: string): Promise<void> {
    // Intentionally no-op to guarantee strict data segregation
    return;
}

/** Publish a day's compilation as a full-fledged published short on Home Page */
export async function publishDailyStory(
    userId: string,
    projectId: string | null,
    date: string,
    clips: JournalClip[],
    username?: string
): Promise<{ success: boolean; ideaId?: string; slug?: string }> {
    if (!isValidUuid(userId) || !clips || clips.length === 0) return { success: false };

    const safeDate = typeof date === 'string' && date ? date : getLocalDateISO();
    const d = new Date(safeDate + 'T00:00:00');
    const dateFormatted = !isNaN(d.getTime()) ? d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' }) : safeDate;
    const cleanUsername = typeof username === 'string' ? username : '';
    const title = cleanUsername ? `${cleanUsername}'s Daily Story • ${dateFormatted} (${clips.length} Takes)` : `Daily Story • ${dateFormatted} (${clips.length} Takes)`;
    const transcription = clips.map(c => c.transcription).filter(Boolean).join(' ') || `Daily video journal story compilation with ${clips.length} takes.`;

    // 1. Check if journal entry already exists
    let { data: existingEntry } = await supabase
        .from('journal_entries')
        .select('*')
        .eq('user_id', userId)
        .eq('entry_date', date)
        .eq('entry_type', 'video')
        .maybeSingle();

    if (!existingEntry) {
        existingEntry = await syncDailyVideoEntry(userId, projectId, date);
    }

    let publishedIdeaId = sanitizeOptionalUuid(existingEntry?.published_idea_id);
    let publishedSlug = '';

    // Check if idea already exists to preserve existing visibility if set
    let currentVisibility: 'private' | 'network' | 'public' | 'stopped' = 'private';
    let currentIsPublic = false;
    if (publishedIdeaId) {
        const { data: existingIdea } = await supabase
            .from('shared_stories')
            .select('visibility, is_public')
            .eq('id', publishedIdeaId)
            .maybeSingle();
        if (existingIdea) {
            currentVisibility = (existingIdea.visibility as any) || 'private';
            currentIsPublic = Boolean(existingIdea.is_public);
        }
    }

    // Ensure thumbnail is available from first clip or dynamically generated frame
    let coverThumb: string | null = clips[0]?.thumbnail_url || null;
    if (!coverThumb && clips[0]?.clip_url) {
        coverThumb = await captureAndUploadVideoThumbnail(userId, clips[0].clip_url, 'daily_cover');
        if (coverThumb && clips[0]) {
            clips[0].thumbnail_url = coverThumb;
        }
    }

    const descJson = encodeStoryDescription(transcription, {
        clips,
        date,
        takes_count: clips.length,
        published_via: 'journal_share_modal',
        is_stopped: false
    });

    // Build payload matching exact columns in public.ideas table
    const ideaPayload: any = {
        title,
        description: descJson,
        media_type: 'video',
        media_url: clips[0]?.clip_url || '',
        thumbnail_url: coverThumb,
        image_url: coverThumb,
        is_public: currentIsPublic,
        visibility: currentVisibility === 'stopped' ? 'private' : currentVisibility,
        user_id: userId,
        project_id: sanitizeOptionalUuid(projectId),
        level: 1,
        updated_at: new Date().toISOString()
    };

    if (publishedIdeaId) {
        // Update existing idea
        const { data: updatedIdea, error: updErr } = await supabase
            .from('shared_stories')
            .update(ideaPayload)
            .eq('id', publishedIdeaId)
            .select('id, slug')
            .single();

        if (updErr) {
            console.error('[JournalStory] publishDailyStory update idea error:', updErr);
            return { success: false };
        }
        publishedSlug = updatedIdea?.slug || '';
    } else {
        // Create new idea with author-bound unique slug
        const slug = generateUniqueStorySlug(username, userId, date);
        ideaPayload.slug = slug;
        ideaPayload.created_at = new Date().toISOString();

        const { data: newIdea, error: insErr } = await supabase
            .from('shared_stories')
            .insert(ideaPayload)
            .select('id, slug')
            .single();

        if (insErr) {
            console.error('[JournalStory] publishDailyStory insert idea error:', insErr);
            return { success: false };
        }
        publishedIdeaId = newIdea.id;
        publishedSlug = newIdea.slug || slug;
    }

    // 2. Mark journal_entries with idea id without forcing public on homepage
    if (existingEntry) {
        await supabase
            .from('journal_entries')
            .update({
                is_public: currentIsPublic,
                published_at: currentIsPublic ? (existingEntry.published_at || new Date().toISOString()) : null,
                published_idea_id: publishedIdeaId
            })
            .eq('id', existingEntry.id);
    }

    return { success: true, ideaId: publishedIdeaId ?? undefined, slug: publishedSlug };
}

/** Unpublish a daily compilation from public homepage */
export async function unpublishDailyStory(userId: string, date: string): Promise<boolean> {
    if (!isValidUuid(userId)) return false;
    const { data: existingEntry } = await supabase
        .from('journal_entries')
        .select('*')
        .eq('user_id', userId)
        .eq('entry_date', date)
        .eq('entry_type', 'video')
        .maybeSingle();

    if (!existingEntry) return false;

    if (existingEntry.published_idea_id && isValidUuid(existingEntry.published_idea_id)) {
        await supabase
            .from('shared_stories')
            .update({ is_public: false, visibility: 'private' })
            .eq('id', existingEntry.published_idea_id);
    }

    await supabase
        .from('journal_entries')
        .update({
            is_public: false,
            published_at: null
        })
        .eq('id', existingEntry.id);

    return true;
}

/** Update visibility for a daily story (private, network, public) */
export async function updateDailyStoryVisibility(
    userId: string, 
    date: string, 
    visibility: 'private' | 'network' | 'public'
): Promise<{ success: boolean; ideaId?: string }> {
    if (!isValidUuid(userId)) return { success: false };
    const { data: existingEntry } = await supabase
        .from('journal_entries')
        .select('*')
        .eq('user_id', userId)
        .eq('entry_date', date)
        .eq('entry_type', 'video')
        .maybeSingle();

    if (!existingEntry || !existingEntry.published_idea_id || !isValidUuid(existingEntry.published_idea_id)) {
        return { success: false };
    }

    const isPublic = visibility === 'public';
    const { error: ideaErr } = await supabase
        .from('shared_stories')
        .update({
            visibility,
            is_public: isPublic,
            updated_at: new Date().toISOString()
        })
        .eq('id', existingEntry.published_idea_id);

    if (ideaErr) {
        console.error('[JournalStory] updateDailyStoryVisibility idea error:', ideaErr);
        return { success: false };
    }

    await supabase
        .from('journal_entries')
        .update({
            is_public: isPublic || visibility === 'network',
            published_at: new Date().toISOString()
        })
        .eq('id', existingEntry.id);

    return { success: true, ideaId: existingEntry.published_idea_id };
}

/** Stop sharing daily story - immediately disables link and stops video playback */
export async function stopDailyStorySharing(userId: string, date: string, ideaId?: string): Promise<boolean> {
    let targetIdeaId = sanitizeOptionalUuid(ideaId) || undefined;

    if (!targetIdeaId) {
        if (!isValidUuid(userId)) return false;
        const { data: existingEntry } = await supabase
            .from('journal_entries')
            .select('published_idea_id')
            .eq('user_id', userId)
            .eq('entry_date', date)
            .eq('entry_type', 'video')
            .maybeSingle();

        targetIdeaId = sanitizeOptionalUuid(existingEntry?.published_idea_id) || undefined;
    }

    if (!targetIdeaId || !isValidUuid(targetIdeaId)) return false;

    // Fetch current provenance to preserve it with is_stopped flag
    const { data: idea } = await supabase
        .from('shared_stories')
        .select('description')
        .eq('id', targetIdeaId)
        .maybeSingle();

    const hydrated = hydrateStoryProvenance(idea);
    const prov = hydrated?.provenance_log || {};
    const newProv = {
        ...prov,
        is_stopped: true,
        stopped_at: new Date().toISOString()
    };

    const { error } = await supabase
        .from('shared_stories')
        .update({
            visibility: 'stopped',
            is_public: false,
            description: encodeStoryDescription(newProv.transcription || '', newProv),
            updated_at: new Date().toISOString()
        })
        .eq('id', targetIdeaId);

    if (error) {
        console.error('[JournalStory] stopDailyStorySharing error:', error);
        return false;
    }

    // Detach from journal_entries both by idea id and by user/date to prevent any home page leakage
    await supabase
        .from('journal_entries')
        .update({ is_public: false, published_at: null })
        .eq('published_idea_id', targetIdeaId);

    if (isValidUuid(userId) && date) {
        await supabase
            .from('journal_entries')
            .update({ is_public: false, published_at: null })
            .eq('user_id', userId)
            .eq('entry_date', date);
    }

    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('journal_story_unshared', { detail: { ideaId: targetIdeaId, date } }));
    }

    return true;
}

/** Resume sharing a stopped daily story */
export async function resumeDailyStorySharing(
    userId: string, 
    date: string, 
    ideaId: string, 
    restoreVisibility: 'private' | 'network' | 'public' = 'private'
): Promise<boolean> {
    if (!isValidUuid(userId) || !isValidUuid(ideaId)) return false;
    const { data: idea } = await supabase
        .from('shared_stories')
        .select('description')
        .eq('id', ideaId)
        .maybeSingle();

    const hydrated = hydrateStoryProvenance(idea);
    const prov = hydrated?.provenance_log || {};
    const newProv = {
        ...prov,
        is_stopped: false,
        resumed_at: new Date().toISOString()
    };

    const isPublic = restoreVisibility === 'public';
    const { error } = await supabase
        .from('shared_stories')
        .update({
            visibility: restoreVisibility,
            is_public: isPublic,
            description: encodeStoryDescription(newProv.transcription || '', newProv),
            updated_at: new Date().toISOString()
        })
        .eq('id', ideaId);

    if (error) {
        console.error('[JournalStory] resumeDailyStorySharing error:', error);
        return false;
    }

    await supabase
        .from('journal_entries')
        .update({ is_public: isPublic || restoreVisibility === 'network' })
        .eq('user_id', userId)
        .eq('entry_date', date);

    return true;
}

/** Refresh share link for a daily story with a new unique slug (invalidates old link) */
export async function refreshDailyStorySlug(
    userId: string,
    ideaId: string,
    username?: string,
    date?: string
): Promise<{ success: boolean; newSlug?: string }> {
    if (!isValidUuid(ideaId)) return { success: false };
    try {
        const baseSlug = generateUniqueStorySlug(username, userId, date);
        const salt = Math.random().toString(36).slice(2, 8);
        const newSlug = `${baseSlug}-${salt}`;

        const { error } = await supabase
            .from('shared_stories')
            .update({
                slug: newSlug,
                updated_at: new Date().toISOString()
            })
            .eq('id', ideaId);

        if (error) {
            console.error('[JournalStory] refreshDailyStorySlug error:', error);
            return { success: false };
        }

        return { success: true, newSlug };
    } catch (err) {
        console.error('[JournalStory] refreshDailyStorySlug error:', err);
        return { success: false };
    }
}

/** Permanently delete daily story share (removes from Shared page only, keeps journal clips/entry intact) */
export async function deleteDailyStoryShare(userId: string, date: string, ideaId?: string): Promise<boolean> {
    let targetIdeaId = sanitizeOptionalUuid(ideaId) || undefined;

    if (!targetIdeaId) {
        if (!isValidUuid(userId)) return false;
        const { data: existingEntry } = await supabase
            .from('journal_entries')
            .select('published_idea_id')
            .eq('user_id', userId)
            .eq('entry_date', date)
            .eq('entry_type', 'video')
            .maybeSingle();

        targetIdeaId = sanitizeOptionalUuid(existingEntry?.published_idea_id) || undefined;
    }

    if (!targetIdeaId || !isValidUuid(targetIdeaId)) return false;

    // 1. Detach from journal_entries without deleting video_url or clips
    if (isValidUuid(userId)) {
        await supabase
        .from('journal_entries')
        .update({
            published_idea_id: null,
            is_public: false,
            published_at: null
        })
            .eq('user_id', userId)
            .eq('entry_date', date);
    }

    await supabase
        .from('journal_entries')
        .update({
            published_idea_id: null,
            is_public: false,
            published_at: null
        })
        .eq('published_idea_id', targetIdeaId);

    // 2. Delete idea from ideas table
    const { error } = await supabase
        .from('shared_stories')
        .delete()
        .eq('id', targetIdeaId);

    if (error) {
        console.error('[JournalStory] deleteDailyStoryShare error:', error);
        return false;
    }

    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('journal_story_unshared', { detail: { ideaId: targetIdeaId, date } }));
    }

    return true;
}

/** Fetch all shared daily stories for the user */
export async function fetchUserSharedDailyStories(userId: string): Promise<any[]> {
    if (!userId || !isValidUuid(userId)) return [];
    try {
        // Query ideas for this user, ordered by most recently updated/shared first
        const { data, error } = await supabase
            .from('shared_stories')
            .select('*')
            .eq('user_id', userId)
            .order('updated_at', { ascending: false });

        if (!error && data && data.length > 0) {
            const hydrated = data.map(hydrateStoryProvenance);
            // Filter to journal stories (identified by provenance_log, slug or media_type)
            const journalStories = hydrated.filter((item: any) => {
                if (item.provenance_log?.clips || item.provenance_log?.published_via) return true;
                if (item.slug && item.slug.includes('-story-')) return true;
                if (item.media_type === 'video') return true;
                return false;
            });
            if (journalStories.length > 0) {
                // Strictly sort so that newly forwarded or modified stories appear at the very top
                journalStories.sort((a: any, b: any) => {
                    const timeA = new Date(a.updated_at || a.created_at || 0).getTime();
                    const timeB = new Date(b.updated_at || b.created_at || 0).getTime();
                    return timeB - timeA;
                });
                return journalStories;
            }
        }

        // Fallback: check journal_entries table for published stories without invalid join
        const { data: entries } = await supabase
            .from('journal_entries')
            .select('*')
            .eq('user_id', userId)
            .not('published_idea_id', 'is', null)
            .order('created_at', { ascending: false });

        if (entries && entries.length > 0) {
            const ideaIds = filterValidUuids(entries.map((e: any) => e.published_idea_id));
            if (ideaIds.length > 0) {
                const { data: linkedIdeas } = await supabase
                    .from('shared_stories')
                    .select('*')
                    .in('id', ideaIds);

                if (linkedIdeas && linkedIdeas.length > 0) {
                    const mapped = linkedIdeas.map(hydrateStoryProvenance);
                    mapped.sort((a: any, b: any) => {
                        const timeA = new Date(a.updated_at || a.created_at || 0).getTime();
                        const timeB = new Date(b.updated_at || b.created_at || 0).getTime();
                        return timeB - timeA;
                    });
                    return mapped;
                }
            }
        }

        return [];
    } catch (err) {
        console.error('[JournalStory] fetchUserSharedDailyStories exception:', err);
        return [];
    }
}

