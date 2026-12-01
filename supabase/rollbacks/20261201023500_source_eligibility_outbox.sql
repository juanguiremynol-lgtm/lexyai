-- Stop producing source refreshes while retaining audit, pending deliveries,
-- lifecycle state, provider flags and all judicial records.
DROP TRIGGER IF EXISTS trg_source_eligibility_work_item ON public.work_items;
DROP TRIGGER IF EXISTS trg_source_eligibility_enrollment ON public.work_item_provider_enrollment;
DROP FUNCTION IF EXISTS public.queue_work_item_eligibility_change();
DROP FUNCTION IF EXISTS public.queue_enrollment_eligibility_change();
DROP FUNCTION IF EXISTS public.enqueue_source_eligibility_refresh(public.work_items);
