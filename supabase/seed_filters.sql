-- The team's saved filters carried over from the old tracker. Safe to re-run: a filter name that exists is skipped.
with f(owner_key, name, query) as (values
  ('himanshu', 'MARKETING-ONGOING', '{"res":"open","dept":"MARKETING","type":"Task","status":"Ongoing"}'::jsonb),
  ('hemang', 'MARKETING-LABEL', '{"res":"open","dept":"MARKETING","type":"Task","nstatus":"Ongoing"}'),
  ('hemang', 'NO-ASSIGNEE', '{"res":"open","type":"Task","assignee":"none"}'),
  ('hemang', 'FINANCE-LABEL', '{"res":"open","type":"Task","dept":"FINANCE"}'),
  ('hemang', 'My Work Items', '{"res":"open","assignee":"me"}'),
  ('hemang', 'NO-LABEL', '{"res":"open","type":"Task","dept":"none"}'),
  ('hemang', 'LEGAL-LABEL', '{"res":"open","type":"Task","dept":"LEGAL"}'),
  ('hemang', 'OPERATIONS-LABEL', '{"res":"open","type":"Task","dept":"OPERATIONS"}'),
  ('hemang', 'SALES-LABEL', '{"res":"open","type":"Task","dept":"SALES"}'),
  ('hemang', 'Candidates View', '{"space":"CAN","type":"Candidate","nstatus":"REJECTED|WITHDRAWN|CLOSED LOST"}')
)
insert into public.filters (owner_id, name, query)
select p.id, f.name, f.query from f join public.people p on p.name_key = f.owner_key
where not exists (select 1 from public.filters x where x.name = f.name);
insert into public.filter_stars (filter_id, person_id)
select x.id, p.id from public.filters x cross join public.people p
where x.name = 'MARKETING-ONGOING' and p.name_key in ('hemang', 'mack', 'himanshu', 'shruti', 'bilal')
on conflict do nothing;
-- One filter per department in use (open tasks with that department).
insert into public.filters (owner_id, name, query)
select (select id from public.people where name_key = 'hemang'), d || '-LABEL', jsonb_build_object('res', 'open', 'type', 'Task', 'dept', d)
from (select distinct unnest(departments) as d from public.items where deleted_at is null) x
where length(d) <= 70 and not exists (select 1 from public.filters f where f.name = d || '-LABEL');
select name, query from public.filters order by name;
