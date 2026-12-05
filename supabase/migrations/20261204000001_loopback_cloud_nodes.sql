-- A node that dials out is reachable through the relay whatever address it listens on, so a loopback
-- node is a valid cloud node. The column is reported for diagnosis and never used for routing.
begin;
alter table public.nodes drop constraint if exists nodes_transport_mode_check;
alter table public.nodes add constraint nodes_transport_mode_check
    check (transport_mode in ('loopback', 'trusted_lan', 'authenticated_remote'));
commit;
