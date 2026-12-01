-- save_run_document повторює правила форми «Save values» (порада ментора WS10; ADR 0001: функція запису має явні
-- перевірки всередині). Запит напряму до rpc/save_run_document (Data API, повз сторінки застосунку) не проходить через
-- zod (SaveValuesSchema) і totalWarning у Server Action, тож ті самі правила тепер діють і в базі:
--   - нотатки: до 6, кожна 1–300 символів після обрізання пробілів (AC-DOCAI-04);
--   - позиції: до 50, кожну зібрано заново лише з description / quantity / unit_price (зайві ключі відкинуто);
--     description 1–200 символів, quantity > 0 і ≤ 100000, unit_price від 0 до 10000000 (AC-DOCAI-04);
--   - stated_total від 0 до 100000000 (AC-DOCAI-04);
--   - телефон до 40 і опис до 500 символів після обрізання пробілів (AC-DOCAI-04): та сама помилка 22023, а не
--     check_violation таблиці (рев'ю CodeRabbit #89);
--   - хоча б одне значення («Enter at least one value before saving.», як EMPTY_VALUES_ERROR у коді);
--   - попередження суми рахує база за збереженими позиціями (AC-DOCAI-08): нотатку «items add up to …» від клієнта
--     прибрано, правильну додано останньою, звичайних нотаток тоді до 5. Арифметика — як у totalWarning
--     (src/lib/ai/document-rules.ts): центи кожної позиції в double з округленням до цента; total — точним десятковим
--     округленням, як його зберігає numeric(12,2) (1.005 → 1.01). Тож дія і база дають той самий текст, а total у
--     попередженні збігається зі збереженим.
-- Обрізання — як zod .trim(): private.js_trim (нижче). Довжину рахує char_length — символи Unicode, як і .max() у zod
-- 4.6 (codePointLength), тож 40 емодзі в телефоні приймають і форма, і база.
-- Сигнатура та сама: create or replace зберігає права й обгортку public.save_run_document.

-- Обрізання як String.prototype.trim (zod .trim()): усі пробільні символи ECMAScript — табуляція, переведення рядка,
-- нерозривний пробіл, пробіли Unicode (Zs), U+FEFF, U+2028/2029. btrim(x) без другого аргументу прибирає лише пробіл,
-- тож нотатка з самої табуляції пройшла б як непорожня (рев'ю CodeRabbit #89).
create or replace function private.js_trim(p text)
returns text
language sql
immutable
set search_path = ''
as $$
  select btrim(p, E' \t\n\r\x0b\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
$$;

-- Хелпер кличе лише save_run_document (security definer, від імені власника); ролям застосунку він не потрібен.
revoke all on function private.js_trim(text) from public, anon, authenticated;

create or replace function private.save_run_document(
  p_run_id uuid,
  p_kind text,
  p_phone text,
  p_description text,
  p_category text,
  p_urgency text,
  p_line_items jsonb,
  p_stated_total numeric,
  p_notes text[]
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_item jsonb;
  v_items jsonb := '[]'::jsonb;
  v_sum_cents numeric := 0;
  v_total_cents numeric;
  v_warning text;
  v_note text;
  v_notes text[] := '{}';
  v_id uuid;
begin
  -- Виконавець, вендор, сторонній менеджер чи неіснуючий запуск — однакова відмова, нічого не записано.
  if v_uid is null or not (select private.can_manage_run(p_run_id)) then
    raise exception 'Not enough rights' using errcode = '42501';
  end if;

  -- ── Позиції ──────────────────────────────────────────────────────────────────────────────────────────────
  if p_line_items is null or jsonb_typeof(p_line_items) <> 'array' then
    raise exception 'Line items must be a list' using errcode = '22023';
  end if;
  if jsonb_array_length(p_line_items) > 50 then
    raise exception 'At most 50 line items' using errcode = '22023';
  end if;

  for v_item in select value from jsonb_array_elements(p_line_items) loop
    -- Спершу типи, окремим if: порядок обчислення умов в OR не гарантовано, і приведення ::numeric рядка впало б
    -- з іншою помилкою. coalesce: jsonb_typeof(null) = null, і без нього пропущене поле пройшло б перевірку.
    if coalesce(jsonb_typeof(v_item -> 'description'), '') <> 'string'
      or coalesce(jsonb_typeof(v_item -> 'quantity'), '') <> 'number'
      or coalesce(jsonb_typeof(v_item -> 'unit_price'), '') <> 'number'
    then
      raise exception 'Each line item needs a description, a quantity above 0 and a unit price of 0 or more'
        using errcode = '22023';
    end if;
    if char_length(private.js_trim(v_item ->> 'description')) not between 1 and 200
      or (v_item ->> 'quantity')::numeric <= 0
      or (v_item ->> 'quantity')::numeric > 100000
      or (v_item ->> 'unit_price')::numeric < 0
      or (v_item ->> 'unit_price')::numeric > 10000000
    then
      raise exception 'Each line item needs a description of 1-200 characters, a quantity above 0 and up to 100000 and a unit price from 0 to 10000000'
        using errcode = '22023';
    end if;

    -- Позицію збираємо заново: лише три відомі ключі, опис без крайніх пробілів (як zod .trim()).
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'description', private.js_trim(v_item ->> 'description'),
      'quantity', v_item -> 'quantity',
      'unit_price', v_item -> 'unit_price'
    ));
    -- Центи позиції як Math.round(quantity * unitPrice * 100) у коді: множення в double, округлення до цента.
    v_sum_cents := v_sum_cents
      + floor((v_item ->> 'quantity')::float8 * (v_item ->> 'unit_price')::float8 * 100 + 0.5)::numeric;
  end loop;

  if p_stated_total is not null and (p_stated_total < 0 or p_stated_total > 100000000) then
    raise exception 'The stated total must be from 0 to 100000000' using errcode = '22023';
  end if;

  -- Телефон і опис — як у SaveValuesSchema: межа після обрізання пробілів, порожнє стає null (нижче, в insert).
  if char_length(private.js_trim(p_phone)) > 40 then
    raise exception 'The phone is at most 40 characters' using errcode = '22023';
  end if;
  if char_length(private.js_trim(p_description)) > 500 then
    raise exception 'The description is at most 500 characters' using errcode = '22023';
  end if;

  if nullif(private.js_trim(p_phone), '') is null
    and nullif(private.js_trim(p_description), '') is null
    and p_category is null
    and p_urgency is null
    and jsonb_array_length(v_items) = 0
    and p_stated_total is null
  then
    raise exception 'Enter at least one value before saving.' using errcode = '22023';
  end if;

  -- ── Попередження суми (AC-DOCAI-08) ─────────────────────────────────────────────────────────────────────
  -- Total у центах — точним десятковим округленням, як його збереже stated_total numeric(12,2) (1.005 → 1.01): total
  -- у попередженні збігається зі збереженим (рев'ю CodeRabbit #89). У коді так само рахує totalCents.
  v_total_cents := round(p_stated_total * 100);
  if jsonb_array_length(v_items) > 0 and p_stated_total is not null and v_sum_cents <> v_total_cents then
    v_warning := format(
      'items add up to %s, the stated total is %s',
      round(v_sum_cents / 100, 2),
      round(v_total_cents / 100, 2)
    );
  end if;

  -- ── Нотатки ──────────────────────────────────────────────────────────────────────────────────────────────
  if cardinality(coalesce(p_notes, '{}')) > 6 then
    raise exception 'At most 6 notes' using errcode = '22023';
  end if;
  foreach v_note in array coalesce(p_notes, '{}') loop
    if v_note is null or char_length(private.js_trim(v_note)) not between 1 and 300 then
      raise exception 'Each note is 1-300 characters' using errcode = '22023';
    end if;
    -- Попередження суми від клієнта не зберігаємо: його рахує база. Місце для нього лишаємо завжди.
    if not starts_with(private.js_trim(v_note), 'items add up to')
      and cardinality(v_notes) < (case when v_warning is null then 6 else 5 end)
    then
      v_notes := v_notes || private.js_trim(v_note);
    end if;
  end loop;
  if v_warning is not null then
    v_notes := v_notes || v_warning;
  end if;

  insert into public.run_documents (
    run_id, kind, phone, description, category, urgency, line_items, stated_total, notes, created_by
  )
  values (
    p_run_id,
    p_kind,
    nullif(private.js_trim(p_phone), ''),
    nullif(private.js_trim(p_description), ''),
    p_category,
    p_urgency,
    v_items,
    p_stated_total,
    v_notes,
    v_uid
  )
  returning id into v_id;

  return v_id;
end;
$$;
