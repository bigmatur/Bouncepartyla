\set ON_ERROR_STOP on
do $$
declare
  v_result jsonb;
begin
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000001' and stop_type = 'delivery' and status in ('scheduled','on_the_way','arrived') and balance_due = 123) <> 3 then
    raise exception 'Migration unexpectedly performed a historical backfill';
  end if;
  if exists (
    select 1 from pg_proc p, public.test_original_function old
    where p.oid = 'public.sync_booking_route_stops_after_external_payment(uuid)'::regprocedure
      and (p.proowner is distinct from old.proowner or p.proacl is distinct from old.proacl
           or not p.prosecdef or p.proconfig is distinct from array['search_path=public, extensions'])
  ) then raise exception 'Function owner, ACL or security attributes changed'; end if;

  if has_function_privilege('anon', 'public.sync_booking_route_stops_after_external_payment(uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.sync_booking_route_stops_after_external_payment(uuid)', 'execute')
     or not has_function_privilege('service_role', 'public.sync_booking_route_stops_after_external_payment(uuid)', 'execute') then
    raise exception 'Function execute permissions changed';
  end if;

  v_result := public.sync_booking_route_stops_after_external_payment('ffffffff-ffff-4fff-8fff-ffffffffffff');
  if v_result <> '{"success":false,"status":"booking_not_found"}'::jsonb then raise exception 'Missing booking contract: %', v_result; end if;
  v_result := public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000004');
  if v_result <> '{"success":false,"status":"booking_not_finalized"}'::jsonb then raise exception 'Draft booking contract: %', v_result; end if;
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000004' and balance_due = 7) <> 1 then raise exception 'Draft delivery was modified'; end if;

  v_result := public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000001');
  if v_result <> '{"success":true,"status":"synced","booking_id":"00000000-0000-4000-8000-000000000001"}'::jsonb then raise exception 'Sync contract: %', v_result; end if;
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000001' and stop_type = 'delivery' and status in ('scheduled','on_the_way','arrived') and balance_due = 6.70) <> 4 then
    raise exception 'Active delivery balances not updated';
  end if;
  if (select count(*) from public.test_route_stop_updates) <> 4 then
    raise exception 'Expected four changed delivery rows including the null balance';
  end if;
  perform public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000001');
  if (select count(*) from public.test_route_stop_updates) <> 4 then
    raise exception 'Repeated synchronization updated unchanged delivery rows';
  end if;
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000001' and stop_type = 'delivery' and status in ('installed','cancelled','failed','completed') and balance_due = 123 and updated_at = '2020-01-01'::timestamptz) <> 4 then
    raise exception 'Historical delivery records changed';
  end if;
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000001' and stop_type = 'pickup' and balance_due = 88 and updated_at = '2020-01-01'::timestamptz) <> 1 then
    raise exception 'Existing pickup changed';
  end if;

  v_result := public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000002');
  perform public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000002');
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000002') <> 2
     or (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000002' and stop_type = 'delivery' and status = 'scheduled' and balance_due = 40 and items_summary = 'Tent x 2') <> 1
     or (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000002' and stop_type = 'pickup' and status = 'scheduled' and balance_due = 0) <> 1 then
    raise exception 'Creation or repeat execution failed: %', v_result;
  end if;

  perform public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000005');
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000005' and stop_type = 'delivery' and status in ('cancelled','failed') and balance_due = 123 and updated_at = '2020-01-01'::timestamptz) <> 2
     or (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000005' and stop_type = 'delivery' and status = 'scheduled' and balance_due = 25) <> 1 then
    raise exception 'Cancelled/failed history or replacement creation changed';
  end if;

  v_result := public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000006');
  if v_result <> '{"success":true,"status":"synced","booking_id":"00000000-0000-4000-8000-000000000006"}'::jsonb then raise exception 'Reserved booking contract: %', v_result; end if;
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000006' and stop_type = 'delivery' and status in ('scheduled','on_the_way','arrived') and balance_due = 3.70) <> 4 then
    raise exception 'Reserved booking eligible delivery balances not synchronized';
  end if;
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000006' and stop_type = 'delivery' and status in ('installed','cancelled','failed','completed') and balance_due = 4.70 and updated_at = '2020-01-01'::timestamptz) <> 4 then
    raise exception 'Reserved booking historical delivery records changed';
  end if;
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000006' and stop_type = 'pickup' and balance_due = 88 and updated_at = '2020-01-01'::timestamptz) <> 1 then
    raise exception 'Reserved booking pickup changed';
  end if;
  if (select count(*) from public.test_route_stop_updates u join public.route_stops r on r.id = u.stop_id where r.booking_id = '00000000-0000-4000-8000-000000000006') <> 4 then
    raise exception 'Reserved booking changed incorrect number of stops';
  end if;
  perform public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000006');
  if (select count(*) from public.test_route_stop_updates u join public.route_stops r on r.id = u.stop_id where r.booking_id = '00000000-0000-4000-8000-000000000006') <> 4 then
    raise exception 'Reserved booking repeated sync rewrote unchanged stops';
  end if;

  perform public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000007');
  if exists (select 1 from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000007') then
    raise exception 'Reserved booking created stops when none existed';
  end if;
  perform public.sync_booking_route_stops_after_external_payment('00000000-0000-4000-8000-000000000008');
  if (select count(*) from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000008' and stop_type = 'delivery' and balance_due = 3.70) <> 1
     or exists (select 1 from public.route_stops where booking_id = '00000000-0000-4000-8000-000000000008' and stop_type = 'pickup') then
    raise exception 'Reserved booking created a pickup or failed to update delivery';
  end if;
end;
$$;
select 'functional assertions passed' as result;