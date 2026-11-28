-- Emergency compatibility rollback for migration 168.
--
-- The web and installed staff-mobile clients still contain direct relational
-- reads from bookings/customers. Column-level SELECT grants make PostgREST
-- reject the complete request whenever an older client includes one protected
-- column, which made live bookings and assigned routes appear empty.
--
-- Restore the pre-168 authenticated read grants so production operations are
-- available immediately. Existing RLS policies continue to control row access.
-- The narrower server/RPC boundary can be reintroduced only after every
-- released client has migrated away from direct sensitive-column reads.

begin;

grant select on table public.bookings to authenticated;
grant select on table public.customers to authenticated;

notify pgrst, 'reload schema';

commit;
