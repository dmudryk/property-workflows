-- Денний ліміт запитів до AI-помічника на одного користувача (ADR 0007; порада ментора WS10). Безкоштовна квота
-- моделі одна на весь застосунок (50 запитів на добу UTC на акаунт OpenRouter, ADR 0006): без ліміту один менеджер
-- свого запуску чи скрипт із чинною сесією вимикає «Propose values» для всіх. Понад ліміт дія показує той самий текст
-- «помічник недоступний» (AC-DOCAI-13). Лічильник збільшує лише функція бази, атомарно (ADR 0001).

-- ── Лічильник: рядок на користувача й добу (UTC — як скидання квоти OpenRouter) ───────────────────────────────
create table public.ai_usage (
  user_id uuid not null references public.profiles (id) on delete cascade,
  day date not null,
  count integer not null,
  primary key (user_id, day),
  constraint ai_usage_count_check check (count >= 1)
);

-- ── Права: користувач бачить лише свої рядки; запису напряму немає (ADR 0001) ────────────────────────────────
alter table public.ai_usage enable row level security;
revoke all on table public.ai_usage from anon, authenticated;
grant select on table public.ai_usage to authenticated;
grant select, insert, update, delete on table public.ai_usage to service_role;

create policy ai_usage_select_own
  on public.ai_usage
  for select
  to authenticated
  using (user_id = (select auth.uid()));

-- ── Витратити один запит: true — ще в межах ліміту (запит зараховано), false — ліміт на сьогодні вичерпано ─────
-- Один insert … on conflict: два одночасні запити не проскочать повз ліміт (рядок блокується на час оновлення).
-- Понад ліміт рядок не змінюється, і returning нічого не повертає.
create or replace function private.consume_ai_quota(p_limit integer)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_count integer;
begin
  -- Помічника кличуть лише адміністратор і менеджер (AC-DOCAI-16; дія ще перевіряє, що менеджер веде запуск):
  -- вендор чи відвідувач без входу лічильника не має взагалі.
  if v_uid is null or (select private.current_app_role()) not in ('admin', 'manager') then
    raise exception 'Not enough rights' using errcode = '42501';
  end if;
  if p_limit is null or p_limit < 1 then
    raise exception 'The limit must be 1 or more' using errcode = '22023';
  end if;

  insert into public.ai_usage as u (user_id, day, count)
  values (v_uid, (now() at time zone 'utc')::date, 1)
  on conflict (user_id, day) do update
    set count = u.count + 1
    where u.count < p_limit
  returning u.count into v_count;

  return v_count is not null;
end;
$$;

revoke execute on function private.consume_ai_quota(integer) from public, anon;
grant execute on function private.consume_ai_quota(integer) to authenticated;

-- Обгортка для Data API (схема private не відкрита), як public.save_run_document.
create or replace function public.consume_ai_quota(p_limit integer)
returns boolean
language sql
volatile
security invoker
set search_path = ''
as $$
  select private.consume_ai_quota(p_limit);
$$;

revoke execute on function public.consume_ai_quota(integer) from public, anon;
grant execute on function public.consume_ai_quota(integer) to authenticated;
