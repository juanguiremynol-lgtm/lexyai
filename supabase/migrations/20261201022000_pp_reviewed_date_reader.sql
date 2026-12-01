-- Return only the demonstrably current original. Never expose PDF text or storage paths.
CREATE FUNCTION public.pp_current_reviewed_order_dates(p_ids uuid[])
RETURNS TABLE (publication_id uuid, article text, printed_order_date date, compared_date date,
  compared_source text, sheet_page integer, sheet_sha256 text, order_sha256 text, reviewed_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH visible AS MATERIALIZED (
    SELECT p.* FROM public.work_item_publicaciones p
    JOIN public.work_items w ON w.id=p.work_item_id
    WHERE cardinality(p_ids) BETWEEN 1 AND 200 AND p.id=ANY(p_ids) AND p.is_archived IS NOT TRUE
      -- Same owner/organization-admin authorization as the parent publication SELECT policy.
      AND auth.uid() IS NOT NULL AND (w.owner_id=auth.uid() OR public.is_business_org_admin(w.organization_id))
      AND lower(p.source) IN ('pp','publicaciones') AND lower(p.tipo_publicacion) IN ('auto','providencia')
      AND (EXISTS (SELECT FROM public.pp_reviewed_order_dates r WHERE r.publication_id=p.id)
        OR EXISTS (SELECT FROM public.pp_reviewed_standalone_order_dates r WHERE r.publication_id=p.id))
  )
  SELECT r.publication_id,r.article,r.printed_order_date,r.sheet_row_date,'fila_planilla_pdf'::text,
    r.sheet_page,r.sheet_sha256,r.order_sha256,r.reviewed_at FROM visible p JOIN public.pp_reviewed_order_dates r
    ON r.publication_id=p.id AND r.work_item_id=p.work_item_id
    JOIN public.work_items w ON w.id=r.work_item_id AND w.radicado_digits=r.docket
    WHERE public.pp_order_originals_match(p.raw_data,p.pdf_url,r.docket,r.article,r.sheet_sha256,r.order_sha256,r.sheet_page)
  UNION ALL
  SELECT r.publication_id,r.article,r.printed_order_date,r.provider_date,'dato_proveedor'::text,
    NULL::integer,NULL::text,r.order_sha256,r.reviewed_at FROM visible p JOIN public.pp_reviewed_standalone_order_dates r
    ON r.publication_id=p.id AND r.work_item_id=p.work_item_id
    WHERE public.pp_standalone_order_matches(p::public.work_item_publicaciones,r);
$$;
REVOKE ALL ON FUNCTION public.pp_current_reviewed_order_dates(uuid[]) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.pp_current_reviewed_order_dates(uuid[]) TO authenticated;
NOTIFY pgrst,'reload schema';
