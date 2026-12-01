import http, { unwrap } from '@/services/http';
import { getOfflineMedia, putOfflineMedia } from '@/services/offline.store';

const cache = new Map();
const objectUrls = new Map();

async function fetchWithDeadline(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`Template asset request timed out after ${timeoutMs}ms`);
    throw error;
  } finally {
    window.clearTimeout(timer);
  }
}

function objectUrlForAsset(assetId, blob) {
  const old = objectUrls.get(assetId);
  if (old) URL.revokeObjectURL(old);
  const url = URL.createObjectURL(blob);
  objectUrls.set(assetId, url);
  cache.set(assetId, url);
  return url;
}

function offlineAssetKey(assetId) {
  return `template-asset:${assetId}`;
}

async function cachedObjectUrl(assetId) {
  if (objectUrls.has(assetId)) return objectUrls.get(assetId);
  const blob = await getOfflineMedia(offlineAssetKey(assetId));
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  objectUrls.set(assetId, url);
  return url;
}

export async function cacheLocalTemplateAsset(assetId, blob) {
  if (!assetId || !blob) return null;
  await putOfflineMedia(offlineAssetKey(assetId), blob);
  return objectUrlForAsset(assetId, blob);
}

export function getCachedTemplateAssetBlob(assetId) {
  return getOfflineMedia(offlineAssetKey(assetId));
}

// Resolves an Asset _id to a loadable image URL, memoized for the life of
// the page — a document can reference the same asset from several layers
// (e.g. a repeated background texture) and canvasEngine.loadDocument calls
// this once per image layer, not once per unique asset.
export async function resolveAssetUrl(assetId) {
  if (!assetId) return null;
  if (cache.has(assetId)) return cache.get(assetId);
  if (String(assetId).startsWith('local:') || navigator.onLine === false) {
    const localUrl = await cachedObjectUrl(assetId);
    if (localUrl) {
      cache.set(assetId, localUrl);
      return localUrl;
    }
    if (String(assetId).startsWith('local:')) return null;
  }
  try {
    const asset = await http.get(`/admin/template-assets/${assetId}`).then(unwrap);
    // Fetch each asset exactly once, then let both Fabric and the offline
    // cache consume that same Blob. Returning the signed URL while also
    // pre-caching it doubled every PSD request; a large document could fill
    // the browser connection pool and make all Fabric image decodes hit their
    // 15-second timeout. loadDocument already resolves top-level layers in
    // parallel, so waiting for this single fetch does not serialize the PSD.
    // A stale signed URL or a broken media proxy must never leave the whole
    // Studio boot sequence waiting forever. The canvas loader handles this
    // as one failed layer and still opens every healthy editable layer.
    const response = await fetchWithDeadline(asset.url);
    if (!response.ok) throw new Error(`Template asset ${assetId} returned ${response.status}`);
    const blob = await response.blob();
    const url = objectUrlForAsset(assetId, blob);
    putOfflineMedia(offlineAssetKey(assetId), blob).catch(() => {});
    return url;
  } catch (err) {
    const localUrl = await cachedObjectUrl(assetId);
    if (localUrl) {
      cache.set(assetId, localUrl);
      return localUrl;
    }
    throw err;
  }
}

// Batch 20 — shared/reusable assets.
export const listSharedAssets = () => http.get('/admin/template-assets', { params: { shared: true } }).then(unwrap);

export async function uploadAsset(file, { name, shared } = {}) {
  const form = new FormData();
  form.append('file', file);
  if (name) form.append('name', name);
  if (shared) form.append('shared', 'true');
  const res = await http.post('/admin/template-assets', form, { headers: { 'Content-Type': 'multipart/form-data' } });
  return unwrap(res);
}

export const setAssetShared = (id, shared, name) => http.patch(`/admin/template-assets/${id}`, { shared, ...(name !== undefined && { name }) }).then(unwrap);

export async function replaceAsset(id, file) {
  const form = new FormData();
  form.append('file', file);
  const res = await http.post(`/admin/template-assets/${id}/replace`, form, { headers: { 'Content-Type': 'multipart/form-data' } });
  cache.delete(id); // next resolveAssetUrl() call must re-fetch the new URL
  return unwrap(res);
}
