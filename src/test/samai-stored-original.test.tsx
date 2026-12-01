/** @vitest-environment jsdom */
import { webcrypto } from 'node:crypto';
import { Blob as NodeBlob } from 'node:buffer';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import { ActDocumentLinks } from '@/components/work-items/ActDocumentLinks';
import { actDocumentPresentation } from '@/lib/act-document-presentation';
import { downloadDocument } from '@/lib/download-document';
import { mergeActDocumentos } from '../../supabase/functions/_shared/actDocumentos';
import { samaiGrantIdentity } from '../../supabase/functions/_shared/samaiGrantIdentity';

const radicado = '05001333301020230019900';
const file = Uint8Array.from([97, 98, 99]);
const sha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const url = `https://storage.googleapis.com/andromeda-samai-documentos-2026/samai/${radicado}/original.pdf`;
function native(format: 'doc' | 'msg' | 'zip') {
  const doc = { radicado, indice_actuacion: '00011', descripcion: `Memorial(.${format}) NroActua 11`,
    tokenDocumento: 'x,' + btoa(JSON.stringify({ r: radicado, h: sha256, d: 'grant-a' })) + ',x',
    descarga_observado_en: '2026-11-20T05:00:00Z', descarga_estado: 'no_verificada' };
  const receipt = { formato: format, fuente: 'cotejo_objeto_samai', radicado, indice: '11', sha256, bytes: file.length,
    verificado_en: '2026-11-30T05:00:00Z', identidad_concesion: JSON.parse(samaiGrantIdentity(doc)!),
    estructura: { doc: 'cfb_word_document_table', msg: 'cfb_mapi_properties', zip: 'zip_crc_completo' }[format],
    ...(format === 'zip' ? { crc_comprobado: true, lectura_completa: true, archivos: 4 } : {}) };
  return { ...doc, alias_cache_samai: { radicado, indice: '11', url_objeto: url, bytes: file.length, sha256,
    descriptor: { origen: 'backfill_2026-09-05_por_radicado_indice', nombre: 'histórico', bytes: file.length, gcs_url: url },
    archivo_verificacion: receipt } };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each(['doc', 'msg', 'zip'] as const)('offers the backed %s on a .pdf storage key without identifying it as a read PDF', format => {
  const doc = native(format);
  const state = actDocumentPresentation(doc);
  expect(state.original?.format).toBe(format);
  expect(state.readFormat).toBeUndefined();
  expect(state.href).toBe(url);
  const { alias_cache_samai: _receipt, ...source } = doc;
  // Exercise the already deployed writer. A previous or later provider
  // failure does not remove the independent receipt on a retained alias.
  for (const date of ['2026-11-01', '2026-12-01']) {
    const [replayed] = mergeActDocumentos([doc], [{ ...source, descarga_observado_en: date }])!;
    expect(actDocumentPresentation(replayed).original).toEqual(state.original);
    expect(replayed.pdf_verificacion).toBeUndefined();
  }
});

it('refuses a receipt for different bytes, grant, format, object, index, court case or an invalidated copy', () => {
  const doc = native('msg'), alias = doc.alias_cache_samai, receipt = alias.archivo_verificacion;
  for (const change of [{ formato: 'doc' }, { estructura: 'header_only' }, { indice: '12' }, { bytes: 4 },
    { radicado: '0'.repeat(23) }, { sha256: 'a'.repeat(64) }, { verificado_en: undefined },
    { identidad_concesion: [...receipt.identidad_concesion, 'otro'] }]) {
    expect(actDocumentPresentation({ ...doc, alias_cache_samai: { ...alias, archivo_verificacion: { ...receipt, ...change } } }).href).toBeNull();
  }
  for (const other of [url.replace(radicado, '0'.repeat(23)), url.replace('/samai/', '/otro/'), url + '?key=otra', 'https://otro.example/x']) {
    expect(actDocumentPresentation({ ...doc, alias_cache_samai: { ...alias, url_objeto: other, descriptor: { ...alias.descriptor, gcs_url: other } } }).href).toBeNull();
  }
  expect(actDocumentPresentation({ ...doc, descripcion: 'Otro documento (.msg) NroActua 11' }).href).toBeNull();
  const invalid = { cacheIssue: 'stored_hash_mismatch', cachedObjectUrl: url, observedAt: '2026-12-01' };
  expect(actDocumentPresentation({ ...doc, recuperacion_cache: { knownInvalidCopies: [invalid] } }).href).toBeNull();
  expect(actDocumentPresentation({ ...doc, recuperacion_cache: { knownInvalidCopies: [{ ...invalid, cachedObjectUrl: url + 'diferente' }] } }).href).toBe(url);
  const zip = native('zip');
  expect(actDocumentPresentation({ ...zip, alias_cache_samai: { ...zip.alias_cache_samai, archivo_verificacion: {
    ...zip.alias_cache_samai.archivo_verificacion, crc_comprobado: false } } }).href).toBeNull();
});

it('downloads the exact verified bytes with the real extension and refuses changed bytes before saving', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const store = vi.fn(() => 'blob:checked');
  vi.stubGlobal('URL', class extends URL { static createObjectURL = store; static revokeObjectURL = vi.fn(); });
  let bytes = file;
  const fetchFile = vi.fn(async () => ({ ok: true, blob: async () => new NodeBlob([bytes], { type: 'application/pdf' }) }));
  vi.stubGlobal('fetch', fetchFile);
  const filenames: string[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function(this: HTMLAnchorElement) { filenames.push(this.download); });
  const doc = native('msg');
  render(<ActDocumentLinks document={doc} />);
  const link = screen.getByRole('link', { name: 'Descargar original .msg' });
  expect(link.getAttribute('href')).toBe(url);
  expect(fetchFile).not.toHaveBeenCalled();
  fireEvent.click(link);
  await waitFor(() => expect(filenames).toHaveLength(1));
  expect(filenames[0]).toBe('Memorial.msg');
  expect((store.mock.calls as unknown as Array<[NodeBlob]>)[0][0].type).toBe('application/vnd.ms-outlook');
  const original = actDocumentPresentation(doc).original!;
  await downloadDocument(url, 'foo.pdf', original);
  expect(filenames[1]).toBe('foo.msg');
  bytes = Uint8Array.from([97, 98, 100]);
  const notify = vi.spyOn(toast, 'error');
  fireEvent.click(link);
  await waitFor(() => expect(notify).toHaveBeenCalledWith('No se pudo verificar y descargar el original almacenado.'));
  await expect(downloadDocument(url, 'original', original)).rejects.toThrow('hash_mismatch');
  bytes = Uint8Array.from([97]);
  await expect(downloadDocument(url, 'original', original)).rejects.toThrow('size_mismatch');
  expect(store).toHaveBeenCalledTimes(2);
});
