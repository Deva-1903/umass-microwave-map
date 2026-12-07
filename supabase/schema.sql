-- Microwave Map: shared database.
--
-- Anyone can READ public.microwaves. Nobody can write to it directly: adding a
-- microwave and reporting on one both go through the two functions at the
-- bottom, which validate the input, rate-limit it, and work out each
-- microwave's verification status.
--
-- Who reported what is kept in the `private` schema, which the API does not expose.

create table public.microwaves (
  id uuid primary key default gen_random_uuid(),
  building text not null check (char_length(building) between 2 and 80),
  floor text not null default '' check (char_length(floor) <= 30),
  spot text not null check (char_length(spot) between 3 and 160),
  qty text not null default 'one' check (qty in ('one', 'few')),
  notes text not null default '' check (char_length(notes) <= 280),
  lat double precision not null check (lat between 42.375 and 42.405),
  lng double precision not null check (lng between -72.545 and -72.505),

  -- Verification, maintained by private.refresh_microwave():
  --   status           what the most recent report says ('unverified' until the first one)
  --   status_at        when that report came in
  --   status_count     how many people in a row have said the same thing
  --   last_verified_at the last time anyone reported Confirmed
  --   restricted_count how many people say access is restricted
  status text not null default 'unverified'
    check (status in ('unverified', 'confirmed', 'broken', 'not_found', 'removed')),
  status_at timestamptz,
  status_count integer not null default 0,
  last_verified_at timestamptz,
  restricted_count integer not null default 0,

  created_at timestamptz not null default now()
);

alter table public.microwaves enable row level security;

create policy "Anyone can read microwaves"
  on public.microwaves for select
  to anon, authenticated
  using (true);

revoke all on public.microwaves from anon, authenticated;
grant select on public.microwaves to anon, authenticated;


create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- Who added which microwave (for rate limits, and so people can't confirm their own).
create table private.submissions (
  microwave_id uuid primary key references public.microwaves (id) on delete cascade,
  device_id text not null,
  created_at timestamptz not null default now()
);
create index submissions_device_idx on private.submissions (device_id, created_at);
create index submissions_created_idx on private.submissions (created_at);

-- Each person's current report on each microwave. Slot 0 holds their state
-- report (confirmed / broken / not_found / removed); slot 1 holds a
-- "restricted" flag, which can sit alongside it. Reporting again replaces the
-- earlier report in the same slot.
create table private.reports (
  microwave_id uuid not null references public.microwaves (id) on delete cascade,
  device_id text not null,
  slot smallint not null check (slot in (0, 1)),
  kind text not null check (kind in ('confirmed', 'broken', 'not_found', 'removed', 'restricted')),
  created_at timestamptz not null default now(),
  primary key (microwave_id, device_id, slot),
  check ((slot = 1) = (kind = 'restricted'))
);
create index reports_device_idx on private.reports (device_id, created_at);

alter table private.submissions enable row level security;
alter table private.reports enable row level security;


create function private.clean(p text) returns text
language sql immutable
set search_path = ''
as $$
  select btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g'));
$$;

-- Recomputes a microwave's verification columns from its reports.
-- The latest state report wins; status_count is how many people have agreed
-- with it since anyone last said something different.
create function private.refresh_microwave(p_id uuid) returns public.microwaves
language plpgsql security definer
set search_path = ''
as $$
declare
  v_kind text;
  v_at timestamptz;
  v_since timestamptz := '-infinity';
  m public.microwaves;
begin
  select r.kind, r.created_at into v_kind, v_at
  from private.reports r
  where r.microwave_id = p_id and r.slot = 0
  order by r.created_at desc
  limit 1;

  if v_kind is not null then
    select coalesce(max(r.created_at), '-infinity') into v_since
    from private.reports r
    where r.microwave_id = p_id and r.slot = 0 and r.kind <> v_kind;
  end if;

  update public.microwaves set
    status = coalesce(v_kind, 'unverified'),
    status_at = v_at,
    status_count = case when v_kind is null then 0 else (
      select count(*) from private.reports r
      where r.microwave_id = p_id and r.slot = 0 and r.created_at > v_since) end,
    restricted_count = (
      select count(*) from private.reports r
      where r.microwave_id = p_id and r.slot = 1)
  where id = p_id
  returning * into m;

  return m;
end;
$$;


-- Add a microwave. It is visible to everyone immediately, as 'unverified'.
create function public.add_microwave(
  p_device text,
  p_building text,
  p_floor text,
  p_spot text,
  p_qty text,
  p_restricted boolean,
  p_notes text,
  p_lat double precision,
  p_lng double precision
) returns public.microwaves
language plpgsql security definer
set search_path = ''
as $$
declare
  v_building text := private.clean(p_building);
  v_floor text := private.clean(p_floor);
  v_spot text := private.clean(p_spot);
  v_notes text := private.clean(p_notes);
  m public.microwaves;
begin
  if p_device is null or p_device !~ '^[A-Za-z0-9-]{16,64}$' then
    raise exception 'Something is off with this browser. Reload the page and try again.';
  end if;
  if char_length(v_building) not between 2 and 80 then
    raise exception 'Add the building name (up to 80 characters).';
  end if;
  if char_length(v_spot) not between 3 and 160 then
    raise exception 'Say where in the building it is (up to 160 characters).';
  end if;
  if char_length(v_floor) > 30 or char_length(v_notes) > 280 then
    raise exception 'The floor or notes are too long.';
  end if;
  if p_qty is null or p_qty not in ('one', 'few') then
    raise exception 'Choose how many microwaves there are.';
  end if;
  if p_lat is null or p_lng is null
     or p_lat not between 42.375 and 42.405 or p_lng not between -72.545 and -72.505 then
    raise exception 'That spot is off campus. Move the pin onto campus.';
  end if;

  if (select count(*) from private.submissions s
      where s.device_id = p_device and s.created_at > now() - interval '24 hours') >= 8 then
    raise exception 'You have added a lot of microwaves today. Try again tomorrow.';
  end if;
  if (select count(*) from private.submissions s
      where s.created_at > now() - interval '1 hour') >= 40 then
    raise exception 'A lot of new microwaves are coming in right now. Try again in a little while.';
  end if;

  insert into public.microwaves (building, floor, spot, qty, notes, lat, lng)
  values (v_building, v_floor, v_spot, p_qty, v_notes, p_lat, p_lng)
  returning * into m;

  insert into private.submissions (microwave_id, device_id) values (m.id, p_device);

  if coalesce(p_restricted, false) then
    insert into private.reports (microwave_id, device_id, slot, kind)
    values (m.id, p_device, 1, 'restricted');
    m := private.refresh_microwave(m.id);
  end if;

  return m;
end;
$$;


-- Report what you found at a microwave.
--   confirmed | broken | not_found | removed   replace this person's earlier state report
--   restricted                                 flags it as restricted access
--   not_restricted                             withdraws this person's restricted flag
create function public.report_microwave(p_id uuid, p_device text, p_kind text)
returns public.microwaves
language plpgsql security definer
set search_path = ''
as $$
begin
  if p_device is null or p_device !~ '^[A-Za-z0-9-]{16,64}$' then
    raise exception 'Something is off with this browser. Reload the page and try again.';
  end if;
  if p_kind is null
     or p_kind not in ('confirmed', 'broken', 'not_found', 'removed', 'restricted', 'not_restricted') then
    raise exception 'Unknown kind of report.';
  end if;
  if not exists (select 1 from public.microwaves m where m.id = p_id) then
    raise exception 'That microwave is no longer on the map.';
  end if;
  if p_kind = 'confirmed' and exists (
      select 1 from private.submissions s where s.microwave_id = p_id and s.device_id = p_device) then
    raise exception 'You added this one, so someone else has to confirm it.';
  end if;
  if (select count(*) from private.reports r
      where r.device_id = p_device and r.created_at > now() - interval '1 hour') >= 40 then
    raise exception 'That is a lot of reports in one hour. Try again later.';
  end if;

  if p_kind = 'not_restricted' then
    delete from private.reports r
    where r.microwave_id = p_id and r.device_id = p_device and r.slot = 1;
  else
    insert into private.reports (microwave_id, device_id, slot, kind)
    values (p_id, p_device, case when p_kind = 'restricted' then 1 else 0 end, p_kind)
    on conflict (microwave_id, device_id, slot)
    do update set kind = excluded.kind, created_at = now();
  end if;

  if p_kind = 'confirmed' then
    update public.microwaves set last_verified_at = now() where id = p_id;
  end if;

  return private.refresh_microwave(p_id);
end;
$$;

revoke all on function private.clean(text) from public, anon, authenticated;
revoke all on function private.refresh_microwave(uuid) from public, anon, authenticated;
revoke all on function public.add_microwave(text, text, text, text, text, boolean, text, double precision, double precision) from public;
revoke all on function public.report_microwave(uuid, text, text) from public;
grant execute on function public.add_microwave(text, text, text, text, text, boolean, text, double precision, double precision) to anon, authenticated;
grant execute on function public.report_microwave(uuid, text, text) to anon, authenticated;


-- Starting pins. They begin unverified like any other submission.
insert into public.microwaves (building, floor, spot, qty, notes, lat, lng) values
  ('Campus Center', '', 'Outside Harvest Market, in Blue Wall', 'one', '', 42.39174, -72.52701),
  ('South College', '', 'Somewhere inside (exact spot not recorded yet)', 'few', 'A few microwaves in this building.', 42.38956, -72.52939),
  ('Computer Science Laboratories', '', 'Somewhere inside (exact spot not recorded yet)', 'few', 'A few microwaves in the CSL building.', 42.3954, -72.53042),
  ('Bartlett Hall', '1st floor', 'Room 105, Off Campus Student Center', 'one', 'Fridge here too. Listed on the Dean of Students Off Campus Student Life page.', 42.38798, -72.52854);
