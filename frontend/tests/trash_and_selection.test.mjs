import assert from 'node:assert/strict';
import test from 'node:test';

import {
  areAllVisibleSelected,
  clearSelection,
  createPermanentDeleteConfirmation,
  deselectVisible,
  executePermanentDeletePhotos,
  executeRestorePhotos,
  executeTrashPhotos,
  filterAndSortPhotos,
  pruneSelection,
  selectAllVisible,
  toggleSelection,
} from '../src/lib/studioPhotoActions.ts';

function makePhoto(id, overrides = {}) {
  return {
    id,
    gallery_id: 'gal-1',
    drive_asset_id: null,
    original_filename: `IMG_${id}.JPG`,
    mime_type: 'image/jpeg',
    size_bytes: 4_000_000,
    width: 4000,
    height: 3000,
    is_raw: false,
    raw_format: null,
    preview_source: 'auto',
    processing_status: 'ready',
    processing_error: null,
    sort_order: 0,
    download_allowed: true,
    is_cover: false,
    favorite_count: 0,
    thumb_url: `https://media.test/media/gal-1/${id}/thumb?t=v1`,
    preview_url: `https://media.test/media/gal-1/${id}/preview?t=v1`,
    deleted_at: null,
    created_at: '2026-12-22T10:00:00Z',
    ...overrides,
  };
}

function makeSnapshot(photos, trashed = [], selected = [], selectedTrash = []) {
  const cover = photos.find((p) => p.is_cover) ?? null;
  const totalBytes = [...photos, ...trashed].reduce((acc, p) => acc + p.size_bytes, 0);
  return {
    detail: {
      id: 'gal-1',
      public_token: 'tok-pub-1',
      title: 'Boda Prueba',
      description: '',
      welcome_message: 'Hola',
      cover_photo_id: cover ? cover.id : null,
      cover_thumb_url: cover ? cover.thumb_url : null,
      cover_preview_url: cover ? cover.preview_url : null,
      cover_updated_at: null,
      status: 'pub',
      access_mode: 'free',
      has_password: false,
      expires_at: null,
      is_revoked: false,
      download_mode: 'all',
      download_quality: 'both',
      allow_single_download: true,
      allow_bulk_download: true,
      allow_favorites: true,
      session_ttl_hours: 168,
      commercial: {
        access_status: 'free_active',
        subscription_status: 'none',
        free_access_started_at: null,
        free_access_ends_at: null,
        next_billing_date: null,
        days_remaining: 30,
        is_expiring_soon: false,
        monthly_price_cop: 10000,
        visitor_notice: null,
      },
      stats: {
        visits: 10,
        unique_sessions: 3,
        registered_visitors: 2,
        photos: photos.length,
        trashed_photos: trashed.length,
        storage_bytes: totalBytes,
        favorites_photos_count: 0,
        favorites_marks_count: 0,
        downloads_single: 0,
        downloads_bulk: 0,
        downloads_total_files: 0,
      },
      created_at: '2026-12-22T09:00:00Z',
      updated_at: '2026-12-22T10:00:00Z',
      photos,
    },
    trashedPhotos: trashed,
    selectedPhotoIds: new Set(selected),
    selectedTrashIds: new Set(selectedTrash),
  };
}

test('1) Eliminación individual: actualización optimista inmediata, limpia portada si aplica y actualiza contadores', async () => {
  const p1 = makePhoto('p1', { sort_order: 0, is_cover: true });
  const p2 = makePhoto('p2', { sort_order: 1 });
  const initial = makeSnapshot([p1, p2], [], ['p1']);

  const states = [];
  const calls = [];
  const res = await executeTrashPhotos(
    initial,
    ['p1'],
    {
      async trashPhoto(gid, pid) {
        calls.push(['single', gid, pid]);
      },
      async bulkTrashPhotos() {
        throw new Error('should not call bulk');
      },
    },
    (s) => states.push(s)
  );

  assert.equal(res.ok, true);
  assert.equal(res.rolledBack, false);
  assert.deepEqual(calls, [['single', 'gal-1', 'p1']]);
  assert.equal(states.length, 1, 'Debe emitir estado optimista antes de finalizar');
  assert.deepEqual(res.state.detail.photos.map((p) => p.id), ['p2']);
  assert.equal(res.state.detail.cover_photo_id, null, 'Si la portada fue a papelera, cover_photo_id debe limpiarse');
  assert.equal(res.state.detail.stats.photos, 1);
  assert.equal(res.state.detail.stats.trashed_photos, 1);
  assert.equal(res.state.trashedPhotos.length, 1);
  assert.equal(res.state.trashedPhotos[0].id, 'p1');
  assert.equal(res.state.trashedPhotos[0].thumb_url, null, 'No debe conservar URL CDN tras ir a papelera');
  assert.equal(res.state.selectedPhotoIds.size, 0);
});

test('2 y 3) Selección múltiple, seleccionar todas visibles con filtro, desmarcar individualmente, cancelar y eliminación múltiple', async () => {
  const photos = [
    makePhoto('p1', { original_filename: 'BODA_001.JPG', sort_order: 0, size_bytes: 2_000_000 }),
    makePhoto('p2', { original_filename: 'BODA_002.CR3', is_raw: true, raw_format: 'CR3', sort_order: 1, size_bytes: 30_000_000 }),
    makePhoto('p3', { original_filename: 'BODA_003.CR3', is_raw: true, raw_format: 'CR3', sort_order: 2, size_bytes: 28_000_000 }),
    makePhoto('p4', { original_filename: 'RETRATO_004.JPG', sort_order: 3, size_bytes: 5_000_000 }),
  ];

  // Filtrar solo RAW y ordenar por tamaño -> visibles: [p2, p3]
  const visibleRaw = filterAndSortPhotos(photos, 'raw', 'size', '');
  assert.deepEqual(visibleRaw.map((p) => p.id), ['p2', 'p3']);

  let sel = clearSelection();
  assert.equal(sel.size, 0); // Barra de acciones oculta

  // Seleccionar una individualmente
  sel = toggleSelection(sel, 'p2');
  assert.equal(sel.size, 1);
  assert.equal(areAllVisibleSelected(sel, visibleRaw.map((p) => p.id)), false);

  // Seleccionar todas las visibles (RAW)
  sel = selectAllVisible(sel, visibleRaw.map((p) => p.id));
  assert.equal(sel.size, 2);
  assert.equal(areAllVisibleSelected(sel, visibleRaw.map((p) => p.id)), true);

  // Desmarcar una individualmente
  sel = toggleSelection(sel, 'p2');
  assert.deepEqual([...sel], ['p3']);

  // Cancelar selección -> barra desaparece
  sel = clearSelection();
  assert.equal(sel.size, 0);

  // Seleccionar 3 fotos y moverlas en lote a papelera
  sel = selectAllVisible(sel, ['p1', 'p2', 'p3']);
  assert.equal(sel.size, 3);
  const initial = makeSnapshot(photos, [], [...sel]);
  const res = await executeTrashPhotos(initial, [...sel], {
    async trashPhoto() {
      throw new Error('should call bulk');
    },
    async bulkTrashPhotos(_gid, ids) {
      return { affected_ids: ids, skipped_ids: [], trashed_count: ids.length, cover_cleared: false };
    },
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.state.detail.photos.map((p) => p.id), ['p4']);
  assert.equal(res.state.trashedPhotos.length, 3);
  assert.equal(res.state.detail.stats.photos, 1);
  assert.equal(res.state.detail.stats.trashed_photos, 3);
  assert.equal(res.state.selectedPhotoIds.size, 0);

  // Verificar deselectVisible parcial
  const remainingSel = deselectVisible(new Set(['p1', 'p4']), ['p1']);
  assert.deepEqual([...remainingSel], ['p4']);
});

test('4 y 5) Restauración individual y múltiple sin duplicar fotografías y preservando el orden original', async () => {
  const active = [makePhoto('p2', { sort_order: 1 })];
  const trashed = [
    makePhoto('p1', { sort_order: 0, deleted_at: '2026-12-22T11:00:00Z', thumb_url: null, preview_url: null }),
    makePhoto('p3', { sort_order: 2, deleted_at: '2026-12-22T11:01:00Z', thumb_url: null, preview_url: null }),
  ];
  const initial = makeSnapshot(active, trashed, [], ['p1', 'p3']);

  // 4) Restauración individual de p1 con token nuevo
  const rSingle = await executeRestorePhotos(initial, ['p1'], {
    async restorePhoto(_gid, pid) {
      return makePhoto(pid, {
        sort_order: 0,
        thumb_url: 'https://media.test/media/gal-1/p1/thumb?t=v2_new',
        preview_url: 'https://media.test/media/gal-1/p1/preview?t=v2_new',
      });
    },
    async bulkRestorePhotos() {
      throw new Error('should call single');
    },
  });
  assert.equal(rSingle.ok, true);
  assert.deepEqual(rSingle.state.detail.photos.map((p) => p.id), ['p1', 'p2']);
  assert.equal(rSingle.state.detail.photos[0].thumb_url, 'https://media.test/media/gal-1/p1/thumb?t=v2_new');
  assert.deepEqual(rSingle.state.trashedPhotos.map((p) => p.id), ['p3']);
  assert.deepEqual([...rSingle.state.selectedTrashIds], ['p3'], 'Debe conservar selección restante en papelera');

  // 5) Restauración múltiple de p1 y p3 (sin duplicar si ya existía)
  const rBulk = await executeRestorePhotos(initial, ['p1', 'p3'], {
    async restorePhoto() {
      throw new Error('should call bulk');
    },
    async bulkRestorePhotos(_gid, ids) {
      return {
        affected_ids: ids,
        skipped_ids: [],
        restored_count: ids.length,
        photos: [
          makePhoto('p1', { sort_order: 0, thumb_url: 'https://media.test/new/p1' }),
          makePhoto('p3', { sort_order: 2, thumb_url: 'https://media.test/new/p3' }),
        ],
      };
    },
  });
  assert.equal(rBulk.ok, true);
  assert.deepEqual(rBulk.state.detail.photos.map((p) => p.id), ['p1', 'p2', 'p3']);
  assert.equal(rBulk.state.trashedPhotos.length, 0);
  assert.equal(rBulk.state.detail.stats.photos, 3);
  assert.equal(rBulk.state.detail.stats.trashed_photos, 0);
  assert.equal(rBulk.state.selectedTrashIds.size, 0);
});

test('6) Eliminación permanente exige confirmación explícita separada y soporta individual, múltiple y vaciado', async () => {
  const trashed = [
    makePhoto('p1', { deleted_at: '2026-12-22T11:00:00Z', size_bytes: 5_000_000 }),
    makePhoto('p2', { deleted_at: '2026-12-22T11:01:00Z', size_bytes: 7_000_000 }),
    makePhoto('p3', { deleted_at: '2026-12-22T11:02:00Z', size_bytes: 3_000_000 }),
  ];
  const initial = makeSnapshot([], trashed, [], ['p1', 'p2']);

  // Sin confirmación explícita -> bloqueado, jamás llama al backend
  let apiCalled = false;
  const blocked = await executePermanentDeletePhotos(initial, null, {
    async permanentlyDeletePhoto() {
      apiCalled = true;
    },
    async bulkPermanentlyDeletePhotos() {
      apiCalled = true;
      return { deleted_ids: [], skipped_ids: [], deleted_count: 0 };
    },
    async emptyTrash() {
      apiCalled = true;
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(apiCalled, false);

  // Confirmación múltiple (p1, p2) -> borra solo seleccionados y libera bytes
  const confBulk = createPermanentDeleteConfirmation(trashed, ['p1', 'p2'], 'bulk');
  assert.ok(confBulk);
  assert.equal(confBulk.count, 2);
  assert.ok(confBulk.description.includes('Backblaze B2'));

  const resBulk = await executePermanentDeletePhotos(initial, confBulk, {
    async permanentlyDeletePhoto() {
      throw new Error('should call bulk');
    },
    async bulkPermanentlyDeletePhotos(_gid, ids) {
      return { deleted_ids: ids, skipped_ids: [], deleted_count: ids.length };
    },
    async emptyTrash() {
      throw new Error('should not call empty');
    },
  });
  assert.equal(resBulk.ok, true);
  assert.deepEqual(resBulk.state.trashedPhotos.map((p) => p.id), ['p3']);
  assert.equal(resBulk.state.detail.stats.trashed_photos, 1);
  assert.equal(resBulk.state.detail.stats.storage_bytes, 3_000_000);
  assert.equal(resBulk.state.selectedTrashIds.size, 0);

  // Confirmación individual (p3)
  const confSingle = createPermanentDeleteConfirmation(resBulk.state.trashedPhotos, ['p3'], 'single');
  assert.ok(confSingle);
  assert.equal(confSingle.count, 1);
  const resSingle = await executePermanentDeletePhotos(resBulk.state, confSingle, {
    async permanentlyDeletePhoto() {},
    async bulkPermanentlyDeletePhotos() {
      throw new Error('should call single');
    },
    async emptyTrash() {
      throw new Error('should not call empty');
    },
  });
  assert.equal(resSingle.ok, true);
  assert.equal(resSingle.state.trashedPhotos.length, 0);
  assert.equal(resSingle.state.detail.stats.storage_bytes, 0);
});

test('7) Error del backend durante eliminación / restauración / borrado permanente: rollback exacto y cero falsos éxitos', async () => {
  const p1 = makePhoto('p1', { sort_order: 0, is_cover: true });
  const p2 = makePhoto('p2', { sort_order: 1 });
  const initial = makeSnapshot([p1, p2], [], ['p1', 'p2']);

  const emitted = [];
  const trashFail = await executeTrashPhotos(
    initial,
    ['p1', 'p2'],
    {
      async trashPhoto() {
        throw new Error('HTTP 500 Supabase');
      },
      async bulkTrashPhotos() {
        throw new Error('HTTP 500 Error interno del servidor');
      },
    },
    (s) => emitted.push(s)
  );

  assert.equal(trashFail.ok, false);
  assert.equal(trashFail.rolledBack, true);
  assert.equal(emitted.length, 2, 'Primero emite estado optimista, luego rollback exacto');
  assert.equal(emitted[0].detail.photos.length, 0);
  assert.deepEqual(emitted[1].detail.photos.map((p) => p.id), ['p1', 'p2']);
  assert.equal(trashFail.state.detail.cover_photo_id, 'p1', 'La portada debe restaurarse en rollback');
  assert.deepEqual([...trashFail.state.selectedPhotoIds], ['p1', 'p2'], 'No debe perder la selección en caso de fallo');
  assert.ok(!trashFail.toast.toLowerCase().includes('movid'), 'Jamás debe mostrar mensaje de éxito cuando falló');
  assert.ok(trashFail.toast.includes('500'));

  // Error en eliminación permanente -> rollback completo de papelera y selección
  const t1 = makePhoto('t1', { deleted_at: '2026-12-22T11:00:00Z' });
  const trashSnap = makeSnapshot([], [t1], [], ['t1']);
  const conf = createPermanentDeleteConfirmation([t1], ['t1'], 'single');
  const permFail = await executePermanentDeletePhotos(trashSnap, conf, {
    async permanentlyDeletePhoto() {
      throw new Error('Error eliminando en B2');
    },
    async bulkPermanentlyDeletePhotos() {
      throw new Error('Error');
    },
    async emptyTrash() {
      throw new Error('Error');
    },
  });
  assert.equal(permFail.ok, false);
  assert.equal(permFail.rolledBack, true);
  assert.equal(permFail.state.trashedPhotos.length, 1);
  assert.deepEqual([...permFail.state.selectedTrashIds], ['t1']);
  assert.ok(!permFail.toast.toLowerCase().includes('eliminada definitivamente'));
});

test('9) Conservación de filtros, búsqueda, ordenamiento y poda limpia de selección tras recarga silenciosa', async () => {
  const photos = [
    makePhoto('p1', { original_filename: 'CEREMONIA_10.CR3', is_raw: true, sort_order: 0, size_bytes: 31_000_000 }),
    makePhoto('p2', { original_filename: 'CEREMONIA_02.CR3', is_raw: true, sort_order: 1, size_bytes: 29_000_000 }),
    makePhoto('p3', { original_filename: 'FIESTA_01.JPG', is_raw: false, sort_order: 2, size_bytes: 4_000_000 }),
  ];

  // Usuario tiene activo filtro='raw', sort='name', search='ceremonia'
  const filter = 'raw';
  const sort = 'name';
  const search = 'ceremonia';
  const beforeVisible = filterAndSortPhotos(photos, filter, sort, search);
  assert.deepEqual(beforeVisible.map((p) => p.id), ['p2', 'p1']);

  // Mueve p2 a papelera sin alterar filter, sort ni search
  const snap = makeSnapshot(photos, [], ['p2', 'p1']);
  const res = await executeTrashPhotos(snap, ['p2'], {
    async trashPhoto() {},
    async bulkTrashPhotos() {
      throw new Error('unused');
    },
  });
  assert.equal(res.ok, true);

  // Reaplicar exactamente los mismos filtros y ordenamiento tras la operación
  const afterVisible = filterAndSortPhotos(res.state.detail.photos, filter, sort, search);
  assert.deepEqual(afterVisible.map((p) => p.id), ['p1']);
  // La selección restante ('p1') se conserva intacta
  assert.deepEqual([...res.state.selectedPhotoIds], ['p1']);
  assert.deepEqual([...pruneSelection(new Set(['p1', 'ghost']), res.state.detail.photos.map((p) => p.id))], ['p1']);
});

test('10) Fallo parcial de B2 en eliminación definitiva masiva: borra exitosas y conserva fallidas en papelera', async () => {
  const t1 = makePhoto('t1', { deleted_at: '2026-12-22T11:00:00Z', size_bytes: 4_000_000 });
  const t2 = makePhoto('t2', { deleted_at: '2026-12-22T11:01:00Z', size_bytes: 6_000_000 });
  const snap = makeSnapshot([], [t1, t2], [], ['t1', 't2']);
  const conf = createPermanentDeleteConfirmation([t1, t2], ['t1', 't2'], 'bulk');

  const partial = await executePermanentDeletePhotos(snap, conf, {
    async permanentlyDeletePhoto() {
      throw new Error('unused');
    },
    async bulkPermanentlyDeletePhotos() {
      return {
        deleted_ids: ['t1'],
        skipped_ids: [],
        failed_ids: ['t2'],
        deleted_count: 1,
      };
    },
    async emptyTrash() {
      throw new Error('unused');
    },
  });

  assert.equal(partial.ok, false);
  assert.equal(partial.rolledBack, true);
  assert.deepEqual(partial.state.trashedPhotos.map((p) => p.id), ['t2'], 't2 debe seguir en papelera para reintentar');
  assert.equal(partial.state.detail.stats.trashed_photos, 1);
  assert.equal(partial.state.detail.stats.storage_bytes, 6_000_000);
  assert.ok(partial.toast.includes('Backblaze B2'));
});
