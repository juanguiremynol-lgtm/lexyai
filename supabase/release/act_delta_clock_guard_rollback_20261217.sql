-- Disable only clock maintenance. Current signatures still use deltaGate v1.
DROP TRIGGER IF EXISTS guard_act_delta_clock_20261217 ON public.work_item_acts;
DROP FUNCTION IF EXISTS public.guard_act_delta_clock_20261217();
