import type { AdminGalleryDetail, AdminPhoto } from '../types/gallery';

export type PhotoFilterMode = 'all' | 'ready' | 'raw' | 'pending' | 'cover';
export type PhotoSortMode = 'order' | 'name' | 'size';

export interface PermanentDeleteConfirmation {
  kind: 'single' | 'bulk' | 'empty';
  photoIds: string[];
  count: number;
  sampleNames: string[];
  title: string;
  description: string;
}

export interface StudioPhotosStateSnapshot {
  detail: AdminGalleryDetail;
  trashedPhotos: AdminPhoto[];
  selectedPhotoIds: Set<string>;
  selectedTrashIds: Set<string>;
}

export interface StudioPhotoTrashApi {
  trashPhoto: (galleryId: string, photoId: string) => Promise<void>;
  bulkTrashPhotos: (
    galleryId: string,
    photoIds: string[]
  ) => Promise<{
    affected_ids: string[];
    skipped_ids: string[];
    trashed_count: number;
    cover_cleared: boolean;
  }>;
  restorePhoto: (galleryId: string, photoId: string) => Promise<AdminPhoto>;
  bulkRestorePhotos: (
    galleryId: string,
    photoIds: string[]
  ) => Promise<{
    affected_ids: string[];
    skipped_ids: string[];
    restored_count: number;
    photos: AdminPhoto[];
  }>;
  permanentlyDeletePhoto: (galleryId: string, photoId: string) => Promise<void>;
  bulkPermanentlyDeletePhotos: (
    galleryId: string,
    photoIds: string[]
  ) => Promise<{
    deleted_ids: string[];
    skipped_ids: string[];
    failed_ids?: string[];
    deleted_count: number;
  }>;
  emptyTrash: (galleryId: string) => Promise<void>;
}

export interface OptimisticActionResult {
  ok: boolean;
  state: StudioPhotosStateSnapshot;
  toast: string;
  rolledBack: boolean;
}

export function filterAndSortPhotos(
  photos: AdminPhoto[],
  filter: PhotoFilterMode,
  sort: PhotoSortMode,
  searchQuery: string
): AdminPhoto[] {
  const q = searchQuery.trim().toLowerCase();
  const filtered = photos.filter((p) => {
    if (filter === 'ready' && p.processing_status !== 'ready') return false;
    if (filter === 'raw' && !p.is_raw) return false;
    if (
      filter === 'pending' &&
      p.processing_status !== 'pending' &&
      p.processing_status !== 'processing' &&
      p.processing_status !== 'uploading' &&
      p.processing_status !== 'needs_preview' &&
      p.processing_status !== 'failed'
    ) {
      return false;
    }
    if (filter === 'cover' && !p.is_cover) return false;
    if (q && !p.original_filename.toLowerCase().includes(q)) return false;
    return true;
  });

  if (sort === 'order') {
    return filtered;
  }
  const copy = [...filtered];
  if (sort === 'name') {
    copy.sort((a, b) => a.original_filename.localeCompare(b.original_filename, 'es', { numeric: true }));
  } else if (sort === 'size') {
    copy.sort((a, b) => b.size_bytes - a.size_bytes);
  }
  return copy;
}

export function toggleSelection(current: Set<string>, photoId: string): Set<string> {
  const next = new Set(current);
  if (next.has(photoId)) {
    next.delete(photoId);
  } else {
    next.add(photoId);
  }
  return next;
}

export function selectAllVisible(current: Set<string>, visibleIds: string[]): Set<string> {
  const next = new Set(current);
  for (const id of visibleIds) {
    next.add(id);
  }
  return next;
}

export function deselectVisible(current: Set<string>, visibleIds: string[]): Set<string> {
  const remove = new Set(visibleIds);
  const next = new Set<string>();
  for (const id of current) {
    if (!remove.has(id)) next.add(id);
  }
  return next;
}

export function clearSelection(): Set<string> {
  return new Set<string>();
}

export function pruneSelection(current: Set<string>, existingIds: Iterable<string>): Set<string> {
  const valid = new Set(existingIds);
  const next = new Set<string>();
  for (const id of current) {
    if (valid.has(id)) next.add(id);
  }
  return next;
}

export function areAllVisibleSelected(selected: Set<string>, visibleIds: string[]): boolean {
  if (visibleIds.length === 0) return false;
  return visibleIds.every((id) => selected.has(id));
}

export function cloneSnapshot(s: StudioPhotosStateSnapshot): StudioPhotosStateSnapshot {
  return {
    detail: {
      ...s.detail,
      stats: { ...s.detail.stats },
      photos: [...s.detail.photos],
    },
    trashedPhotos: [...s.trashedPhotos],
    selectedPhotoIds: new Set(s.selectedPhotoIds),
    selectedTrashIds: new Set(s.selectedTrashIds),
  };
}

export function applyOptimisticTrash(
  snapshot: StudioPhotosStateSnapshot,
  targetIds: string[],
  nowIso: string = new Date().toISOString()
): { state: StudioPhotosStateSnapshot; movedIds: string[] } {
  const idSet = new Set(targetIds);
  const moved: AdminPhoto[] = [];
  const remaining: AdminPhoto[] = [];

  for (const p of snapshot.detail.photos) {
    if (idSet.has(p.id)) {
      moved.push({
        ...p,
        is_cover: false,
        deleted_at: nowIso,
        thumb_url: null,
        preview_url: null,
      });
    } else {
      remaining.push(p);
    }
  }

  if (moved.length === 0) {
    return { state: cloneSnapshot(snapshot), movedIds: [] };
  }

  const movedIds = moved.map((p) => p.id);
  const movedIdSet = new Set(movedIds);
  const coverWasMoved = Boolean(
    snapshot.detail.cover_photo_id && movedIdSet.has(snapshot.detail.cover_photo_id)
  );

  // Deduplica en papelera por id manteniendo las recién movidas al inicio
  const existingTrash = snapshot.trashedPhotos.filter((t) => !movedIdSet.has(t.id));
  const nextTrash = [...moved, ...existingTrash];

  const nextSelectedPhotos = new Set(
    [...snapshot.selectedPhotoIds].filter((id) => !movedIdSet.has(id))
  );

  const nextDetail: AdminGalleryDetail = {
    ...snapshot.detail,
    cover_photo_id: coverWasMoved ? null : snapshot.detail.cover_photo_id,
    cover_thumb_url: coverWasMoved ? null : snapshot.detail.cover_thumb_url,
    cover_preview_url: coverWasMoved ? null : snapshot.detail.cover_preview_url,
    photos: remaining,
    stats: {
      ...snapshot.detail.stats,
      photos: Math.max(0, snapshot.detail.stats.photos - moved.length),
      trashed_photos: snapshot.detail.stats.trashed_photos + moved.length,
    },
  };

  return {
    state: {
      detail: nextDetail,
      trashedPhotos: nextTrash,
      selectedPhotoIds: nextSelectedPhotos,
      selectedTrashIds: new Set(snapshot.selectedTrashIds),
    },
    movedIds,
  };
}

export function mergeRestoredPhotos(
  snapshot: StudioPhotosStateSnapshot,
  restoredPhotos: AdminPhoto[]
): StudioPhotosStateSnapshot {
  if (restoredPhotos.length === 0) {
    return cloneSnapshot(snapshot);
  }
  const restoredById = new Map<string, AdminPhoto>();
  for (const p of restoredPhotos) {
    restoredById.set(p.id, { ...p, deleted_at: null });
  }

  // Reemplaza si ya existía (evita duplicados) y agrega los que faltaban
  const existingIds = new Set<string>();
  const merged: AdminPhoto[] = snapshot.detail.photos.map((p) => {
    existingIds.add(p.id);
    return restoredById.get(p.id) ?? p;
  });

  let newlyAdded = 0;
  for (const p of restoredPhotos) {
    if (!existingIds.has(p.id)) {
      merged.push({ ...p, deleted_at: null });
      newlyAdded += 1;
    }
  }

  merged.sort((a, b) => {
    if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order;
    return a.created_at.localeCompare(b.created_at);
  });

  const nextTrash = snapshot.trashedPhotos.filter((t) => !restoredById.has(t.id));
  const removedFromTrashCount = snapshot.trashedPhotos.length - nextTrash.length;
  const delta = Math.max(newlyAdded, removedFromTrashCount);

  const nextSelectedTrash = new Set(
    [...snapshot.selectedTrashIds].filter((id) => !restoredById.has(id))
  );

  return {
    detail: {
      ...snapshot.detail,
      photos: merged,
      stats: {
        ...snapshot.detail.stats,
        photos: merged.length,
        trashed_photos: Math.max(0, snapshot.detail.stats.trashed_photos - delta),
      },
    },
    trashedPhotos: nextTrash,
    selectedPhotoIds: new Set(snapshot.selectedPhotoIds),
    selectedTrashIds: nextSelectedTrash,
  };
}

export function applyOptimisticPermanentDelete(
  snapshot: StudioPhotosStateSnapshot,
  targetIds: string[]
): { state: StudioPhotosStateSnapshot; deletedIds: string[] } {
  const idSet = new Set(targetIds);
  const removed: AdminPhoto[] = [];
  const remainingTrash: AdminPhoto[] = [];

  for (const t of snapshot.trashedPhotos) {
    if (idSet.has(t.id)) {
      removed.push(t);
    } else {
      remainingTrash.push(t);
    }
  }

  if (removed.length === 0) {
    return { state: cloneSnapshot(snapshot), deletedIds: [] };
  }

  const deletedIds = removed.map((r) => r.id);
  const deletedSet = new Set(deletedIds);
  const freedBytes = removed.reduce((acc, r) => acc + (r.size_bytes || 0), 0);

  return {
    state: {
      detail: {
        ...snapshot.detail,
        stats: {
          ...snapshot.detail.stats,
          trashed_photos: Math.max(0, snapshot.detail.stats.trashed_photos - removed.length),
          storage_bytes: Math.max(0, snapshot.detail.stats.storage_bytes - freedBytes),
        },
      },
      trashedPhotos: remainingTrash,
      selectedPhotoIds: new Set(snapshot.selectedPhotoIds),
      selectedTrashIds: new Set(
        [...snapshot.selectedTrashIds].filter((id) => !deletedSet.has(id))
      ),
    },
    deletedIds,
  };
}

export function createPermanentDeleteConfirmation(
  trashedPhotos: AdminPhoto[],
  targetIds: string[],
  kind: 'single' | 'bulk' | 'empty'
): PermanentDeleteConfirmation | null {
  const idSet = new Set(targetIds);
  const matches =
    kind === 'empty'
      ? trashedPhotos
      : trashedPhotos.filter((p) => idSet.has(p.id));
  if (matches.length === 0) return null;

  const sampleNames = matches.slice(0, 4).map((p) => p.original_filename);
  if (kind === 'single') {
    return {
      kind,
      photoIds: [matches[0].id],
      count: 1,
      sampleNames,
      title: 'Eliminar fotografía definitivamente',
      description: `Se eliminará "${matches[0].original_filename}" y su archivo original en Backblaze B2. Esta acción es irreversible.`,
    };
  }
  if (kind === 'empty') {
    return {
      kind,
      photoIds: matches.map((m) => m.id),
      count: matches.length,
      sampleNames,
      title: `Vaciar papelera (${matches.length} ${matches.length === 1 ? 'foto' : 'fotos'})`,
      description: `Se eliminarán definitivamente ${matches.length} archivo(s) y sus originales en Backblaze B2. Esta acción no se puede deshacer.`,
    };
  }
  return {
    kind: 'bulk',
    photoIds: matches.map((m) => m.id),
    count: matches.length,
    sampleNames,
    title: `Eliminar ${matches.length} ${matches.length === 1 ? 'fotografía' : 'fotografías'} definitivamente`,
    description: `Se eliminarán definitivamente ${matches.length} archivo(s) seleccionados y sus originales en Backblaze B2. Esta acción no se puede deshacer.`,
  };
}

/**
 * Ejecuta "Mover a papelera" (individual o múltiple) de forma optimista con rollback
 * automático si el backend falla. Jamás devuelve un mensaje de éxito cuando hubo error.
 */
export async function executeTrashPhotos(
  snapshot: StudioPhotosStateSnapshot,
  targetIds: string[],
  apiClient: Pick<StudioPhotoTrashApi, 'trashPhoto' | 'bulkTrashPhotos'>,
  onOptimisticState?: (next: StudioPhotosStateSnapshot) => void
): Promise<OptimisticActionResult> {
  const prev = cloneSnapshot(snapshot);
  const { state: optimistic, movedIds } = applyOptimisticTrash(prev, targetIds);
  if (movedIds.length === 0) {
    return { ok: false, state: prev, toast: 'No hay fotografías seleccionadas.', rolledBack: false };
  }

  onOptimisticState?.(optimistic);

  try {
    if (movedIds.length === 1) {
      await apiClient.trashPhoto(prev.detail.id, movedIds[0]);
      return {
        ok: true,
        state: optimistic,
        toast: 'Fotografía movida a la papelera (recuperable)',
        rolledBack: false,
      };
    }
    const res = await apiClient.bulkTrashPhotos(prev.detail.id, movedIds);
    if (res.trashed_count === 0) {
      onOptimisticState?.(prev);
      return {
        ok: false,
        state: prev,
        toast: 'No se pudo mover ninguna fotografía a la papelera.',
        rolledBack: true,
      };
    }
    if (res.skipped_ids.length > 0) {
      const reconciled = applyOptimisticTrash(prev, res.affected_ids).state;
      onOptimisticState?.(reconciled);
      return {
        ok: true,
        state: reconciled,
        toast: `${res.trashed_count} movida(s) a la papelera (${res.skipped_ids.length} omitida(s))`,
        rolledBack: false,
      };
    }
    return {
      ok: true,
      state: optimistic,
      toast: `${res.trashed_count} fotografías movidas a la papelera (recuperables)`,
      rolledBack: false,
    };
  } catch (err) {
    onOptimisticState?.(prev);
    return {
      ok: false,
      state: prev,
      toast: err instanceof Error ? err.message : 'No se pudo mover a la papelera',
      rolledBack: true,
    };
  }
}

/**
 * Ejecuta "Restaurar" (individual o múltiple) desde la papelera con rollback en error.
 * Reintegra las fotos con sus URLs/versiones frescas emitidas por el backend sin duplicarlas.
 */
export async function executeRestorePhotos(
  snapshot: StudioPhotosStateSnapshot,
  targetIds: string[],
  apiClient: Pick<StudioPhotoTrashApi, 'restorePhoto' | 'bulkRestorePhotos'>,
  onOptimisticState?: (next: StudioPhotosStateSnapshot) => void
): Promise<OptimisticActionResult> {
  const prev = cloneSnapshot(snapshot);
  const idSet = new Set(targetIds);
  const candidates = prev.trashedPhotos.filter((p) => idSet.has(p.id));
  if (candidates.length === 0) {
    return { ok: false, state: prev, toast: 'No hay fotografías seleccionadas para restaurar.', rolledBack: false };
  }

  // Actualización optimista inmediata (retira de papelera y suma a activas mientras responde el backend)
  const optimistic = mergeRestoredPhotos(prev, candidates);
  onOptimisticState?.(optimistic);

  try {
    let restoredFromApi: AdminPhoto[];
    if (candidates.length === 1) {
      const one = await apiClient.restorePhoto(prev.detail.id, candidates[0].id);
      restoredFromApi = [one];
    } else {
      const res = await apiClient.bulkRestorePhotos(
        prev.detail.id,
        candidates.map((c) => c.id)
      );
      if (res.restored_count === 0) {
        onOptimisticState?.(prev);
        return {
          ok: false,
          state: prev,
          toast: 'No se pudo restaurar ninguna fotografía.',
          rolledBack: true,
        };
      }
      restoredFromApi = res.photos;
    }

    const reconciled = mergeRestoredPhotos(prev, restoredFromApi);
    onOptimisticState?.(reconciled);
    return {
      ok: true,
      state: reconciled,
      toast:
        restoredFromApi.length === 1
          ? 'Fotografía restaurada a la galería'
          : `${restoredFromApi.length} fotografías restauradas a la galería`,
      rolledBack: false,
    };
  } catch (err) {
    onOptimisticState?.(prev);
    return {
      ok: false,
      state: prev,
      toast: err instanceof Error ? err.message : 'Error al restaurar fotografía(s)',
      rolledBack: true,
    };
  }
}

/**
 * Ejecuta la eliminación definitiva (individual, múltiple o vaciado total) ÚNICAMENTE
 * a partir de una confirmación explícita validada, con rollback si el backend falla.
 */
export async function executePermanentDeletePhotos(
  snapshot: StudioPhotosStateSnapshot,
  confirmation: PermanentDeleteConfirmation | null,
  apiClient: Pick<
    StudioPhotoTrashApi,
    'permanentlyDeletePhoto' | 'bulkPermanentlyDeletePhotos' | 'emptyTrash'
  >,
  onOptimisticState?: (next: StudioPhotosStateSnapshot) => void
): Promise<OptimisticActionResult> {
  const prev = cloneSnapshot(snapshot);
  if (!confirmation || confirmation.photoIds.length === 0) {
    return {
      ok: false,
      state: prev,
      toast: 'Se requiere confirmación explícita para eliminar definitivamente.',
      rolledBack: false,
    };
  }

  const { state: optimistic, deletedIds } = applyOptimisticPermanentDelete(
    prev,
    confirmation.photoIds
  );
  if (deletedIds.length === 0) {
    return { ok: false, state: prev, toast: 'No hay fotografías en papelera para eliminar.', rolledBack: false };
  }

  onOptimisticState?.(optimistic);

  try {
    if (confirmation.kind === 'empty') {
      await apiClient.emptyTrash(prev.detail.id);
      return {
        ok: true,
        state: optimistic,
        toast: 'Papelera vaciada definitivamente',
        rolledBack: false,
      };
    }
    if (confirmation.kind === 'single' && deletedIds.length === 1) {
      await apiClient.permanentlyDeletePhoto(prev.detail.id, deletedIds[0]);
      return {
        ok: true,
        state: optimistic,
        toast: 'Fotografía eliminada definitivamente',
        rolledBack: false,
      };
    }
    const res = await apiClient.bulkPermanentlyDeletePhotos(prev.detail.id, deletedIds);
    const failedCount = res.failed_ids?.length ?? 0;
    if (res.deleted_count === 0) {
      onOptimisticState?.(prev);
      return {
        ok: false,
        state: prev,
        toast:
          failedCount > 0
            ? `Error en Backblaze B2: ${failedCount} foto(s) permanecen en la papelera para reintentar.`
            : 'No se pudo eliminar definitivamente ninguna fotografía.',
        rolledBack: true,
      };
    }
    if (failedCount > 0 || res.skipped_ids.length > 0) {
      const reconciled = applyOptimisticPermanentDelete(prev, res.deleted_ids).state;
      onOptimisticState?.(reconciled);
      return {
        ok: failedCount === 0,
        state: reconciled,
        toast:
          failedCount > 0
            ? `${res.deleted_count} eliminada(s); ${failedCount} falló en Backblaze B2 y sigue(n) en papelera para reintentar.`
            : `${res.deleted_count} eliminada(s) definitivamente`,
        rolledBack: failedCount > 0,
      };
    }
    return {
      ok: true,
      state: optimistic,
      toast: `${res.deleted_count} fotografías eliminadas definitivamente`,
      rolledBack: false,
    };
  } catch (err) {
    onOptimisticState?.(prev);
    return {
      ok: false,
      state: prev,
      toast: err instanceof Error ? err.message : 'Error al eliminar definitivamente',
      rolledBack: true,
    };
  }
}
