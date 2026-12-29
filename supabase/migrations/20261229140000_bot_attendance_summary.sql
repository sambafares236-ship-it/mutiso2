-- WhatsApp assistant: attendance is summarised in the database (2026-12-29).
--
-- bot_query_site_data('attendance') returned one row per worker per day. For
-- "who has come to site most?" the model had to count hundreds of rows itself;
-- it miscounts that kind of list, and its thinking used up the reply length so
-- the answer was cut off mid-sentence. It now gets days present per worker,
-- people present per day and totals for the period. Signature unchanged, so
-- CREATE OR REPLACE keeps the grants (service_role only).

CREATE OR REPLACE FUNCTION public.bot_query_site_data(p_query_type text, p_site_id uuid, p_date_range_days integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_result jsonb;
begin
  -- Returned as data rather than raised: the caller is an LLM tool call, and
  -- a structured reason it can relay ("your plan doesn't include this") is
  -- more useful than an exception it would surface as a generic failure.
  -- Same shape as the existing unknown-query_type branch below.
  if not public.site_whatsapp_bot_active(p_site_id) then
    return jsonb_build_object('data', jsonb_build_object(
      'error', 'whatsapp_bot_not_enabled',
      'message', 'This site''s subscription does not include the WhatsApp assistant, or the subscription has lapsed. No site data can be shared here.'
    ));
  end if;

  case p_query_type
    when 'attendance' then
      -- Counted here, not by the model: a raw row per worker per day is
      -- hundreds of rows, which the model miscounts and which used up its
      -- answer length (a reply was cut off mid-sentence on 2026-12-29).
      with a as (
        select al.date, al.worker_id, w.full_name
        from public.attendance_log al join public.workers_master w on w.id = al.worker_id
        where al.site_id = p_site_id and al.date >= current_date - p_date_range_days
      )
      select jsonb_build_object(
        'from', current_date - p_date_range_days,
        'to', current_date,
        'days_with_attendance', (select count(distinct date) from a),
        'worker_days_total', (select count(*) from a),
        'distinct_workers', (select count(distinct worker_id) from a),
        'by_worker', (select jsonb_agg(jsonb_build_object('worker', x.full_name, 'days_present', x.n, 'last_present', x.last) order by x.n desc, x.full_name)
                      from (select worker_id, min(full_name) as full_name, count(*) as n, max(date) as last from a group by worker_id) x),
        'by_date', (select jsonb_agg(jsonb_build_object('date', y.date, 'present', y.n) order by y.date desc)
                    from (select date, count(*) as n from a group by date order by date desc limit 31) y),
        'note', 'Counts cover from..to. by_date lists at most the latest 31 days with attendance.'
      ) into v_result;
    when 'deliveries' then
      select jsonb_agg(jsonb_build_object('date', d.date, 'material', d.material_name, 'quantity', d.quantity, 'unit', d.unit, 'supplier', d.supplier)) into v_result
      from public.materials_delivered d
      where d.site_id = p_site_id and d.date >= current_date - p_date_range_days;
    when 'usage' then
      select jsonb_agg(jsonb_build_object('date', u.date, 'material', u.material_name, 'quantity', u.quantity, 'unit', u.unit)) into v_result
      from public.material_usage_log u
      where u.site_id = p_site_id and u.date >= current_date - p_date_range_days;
    when 'inventory' then
      select jsonb_agg(jsonb_build_object('material', mi.material_name, 'current_quantity', mi.current_quantity, 'unit', mi.unit)) into v_result
      from public.material_inventory mi
      where mi.site_id = p_site_id;
    when 'incidents' then
      select jsonb_agg(jsonb_build_object('date', i.date, 'category', i.category, 'severity', i.severity, 'description', i.description, 'closed', i.closed_at is not null)) into v_result
      from public.incident_log i
      where i.site_id = p_site_id and i.date >= current_date - p_date_range_days;
    when 'defects' then
      select jsonb_agg(jsonb_build_object('location', df.location, 'description', df.description, 'severity', df.severity, 'status', df.status)) into v_result
      from public.defect_log df
      where df.site_id = p_site_id and df.status <> 'resolved';
    when 'diary' then
      select jsonb_agg(jsonb_build_object('date', sd.date, 'category', sd.category, 'title', sd.title, 'description', sd.description) order by sd.date desc, sd.created_at desc) into v_result
      from public.site_diary_log sd
      where sd.site_id = p_site_id and sd.date >= current_date - p_date_range_days;
    when 'progress' then
      select jsonb_build_object(
        'percent_complete', (select coalesce(round(avg(act.percent_complete)),0) from public.activity act where act.site_id = p_site_id),
        'milestones', (select jsonb_agg(jsonb_build_object('name', sm.name, 'status', sm.status, 'sequence', sm.sequence) order by sm.sequence) from public.site_milestone sm where sm.site_id = p_site_id),
        'overdue_activities', (select jsonb_agg(jsonb_build_object('name', act.name, 'planned_end', act.planned_end)) from public.activity act where act.site_id = p_site_id and act.planned_end < current_date and act.status <> 'completed')
      ) into v_result;
    when 'payroll' then
      with runs as (
        select pr.week_start, pr.week_end,
               (select coalesce(sum(pl.gross_amount), 0) from public.payroll_line pl where pl.payroll_run_id = pr.id) as gross,
               (select coalesce(sum(pl.net_amount), 0) from public.payroll_line pl where pl.payroll_run_id = pr.id) as net
        from public.payroll_run pr
        where pr.site_id = p_site_id
      )
      select jsonb_build_object(
        'all_time', jsonb_build_object(
          'payroll_weeks', count(*),
          'total_gross', coalesce(sum(gross), 0),
          'total_net', coalesce(sum(net), 0),
          'first_week_start', min(week_start),
          'last_week_end', max(week_end)),
        'recent_weeks', (select jsonb_agg(jsonb_build_object('week_start', r.week_start, 'week_end', r.week_end, 'total_gross', r.gross, 'total_net', r.net) order by r.week_start desc)
                         from (select * from runs order by week_start desc limit 10) r),
        'note', 'all_time covers every payroll week for this site and is the labour total the app shows. recent_weeks lists only the latest 10 weeks; never add them up as a total.'
      ) into v_result
      from runs;
    when 'visitors' then
      select jsonb_agg(jsonb_build_object('visitor_name', v.visitor_name, 'company', v.company, 'purpose', v.purpose, 'time_in', v.time_in, 'time_out', v.time_out)) into v_result
      from public.visitor_log v
      where v.site_id = p_site_id and v.time_in >= current_date - p_date_range_days;
    when 'certifications' then
      select jsonb_agg(jsonb_build_object('subject_type', c.subject_type, 'cert_name', c.cert_name, 'expiry_date', c.expiry_date)) into v_result
      from public.certification c
      where c.site_id = p_site_id and c.expiry_date <= current_date + 60;
    when 'permits' then
      select jsonb_agg(jsonb_build_object('permit_type', wp.permit_type, 'status', wp.status, 'requested_at', wp.created_at)) into v_result
      from (select * from public.work_permit where site_id = p_site_id order by created_at desc limit 10) wp;
    when 'budget' then
      -- Same arithmetic as the app's Finance Summary (useFinanceSummary):
      -- actual to date = payroll gross (every week) + recorded costs + petty cash.
      select jsonb_build_object(
        'contract_value', (select sc.contract_value from public.site_contract sc where sc.site_id = p_site_id),
        'retention_percentage', (select sc.retention_percentage from public.site_contract sc where sc.site_id = p_site_id),
        'total_budget', (select sum(bl.budgeted_amount) from public.budget_line bl where bl.site_id = p_site_id),
        'spent_to_date', x.labour + x.other + x.petty,
        'spent_breakdown', jsonb_build_object('labour_payroll_gross', x.labour, 'other_recorded_costs', x.other, 'petty_cash', x.petty),
        'note', 'spent_to_date is the full amount spent so far, the same as the app''s "Actual to date (labor + other)". Labour is payroll gross for every week.'
      ) into v_result
      from (select
              (select coalesce(sum(pl.gross_amount), 0) from public.payroll_line pl join public.payroll_run pr on pr.id = pl.payroll_run_id where pr.site_id = p_site_id) as labour,
              (select coalesce(sum(ac.amount), 0) from public.actual_cost ac where ac.site_id = p_site_id) as other,
              (select coalesce(sum(pc.amount), 0) from public.petty_cash_log pc where pc.site_id = p_site_id) as petty) x;
    else
      v_result := jsonb_build_object('error', 'unknown query_type: ' || coalesce(p_query_type, ''), 'valid_types', array['attendance','deliveries','usage','inventory','incidents','defects','diary','progress','payroll','visitors','certifications','permits','budget']);
  end case;

  return jsonb_build_object('data', coalesce(v_result, '[]'::jsonb));
end;
$function$;
