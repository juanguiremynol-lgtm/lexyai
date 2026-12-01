-- Already verified files and their historical source receipts retain their
-- current paths when the automatic mirror selection is removed.
DROP TRIGGER IF EXISTS trg_pp_reviewed_attachment_mirror_retry ON public.estado_attachment_queue;
DROP FUNCTION IF EXISTS public.pp_retry_reviewed_attachment_via_mirror();
DROP TRIGGER IF EXISTS trg_z_pp_reviewed_attachment_mirror ON public.work_item_publicaciones;
DROP FUNCTION IF EXISTS public.pp_project_reviewed_attachment_mirror();
DROP FUNCTION IF EXISTS public.pp_reviewed_attachment_mirror(public.work_item_publicaciones);
