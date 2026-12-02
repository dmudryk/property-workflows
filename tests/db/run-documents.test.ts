// Тест бази для document-parsing (openspec/specs/document-parsing, AC-DOCAI-09, AC-DOCAI-11): справжній Postgres
// (PGlite) з нашими міграціями, запити від імені ролей (asUser) — без моків rpc. Хто може зберегти значення й що
// саме записується, вирішує база (private.save_run_document, політика run_documents_select_manager_admin).
import { beforeEach, describe, expect, it } from "vitest";
import { SaveValuesSchema, totalWarning } from "@/lib/ai/document-rules";
import type { TemplateContent } from "@/lib/templates/content";
import { createTestDb, type TestDb } from "./supabase-pglite";

const TENANT_MOVE_IN = "a1000000-0000-4000-8000-000000000001"; // версія 1: 2 секції, 5 задач

let t: TestDb;
let ADMIN: string;
let MANAGER_A: string;
let MANAGER_B: string;
let VENDOR: string;
let RUN: string; // запуск менеджера A; B — виконавець задачі 1, V — задачі 3

const SAVE = "select public.save_run_document($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9::text[]) as id";

// Значення листа про кран, що капає (GC-01), після того як людина змінила urgency на urgent.
const tapValues = (urgency = "urgent") => [
  "request",
  "555-0101",
  "Kitchen tap in apartment 12 has been dripping for three days",
  "plumbing",
  urgency,
  "[]",
  null,
  "{}",
];

beforeEach(async () => {
  t = await createTestDb();
  ADMIN = t.users["admin@example.test"];
  MANAGER_A = t.users["manager.a@example.test"];
  MANAGER_B = t.users["manager.b@example.test"];
  VENDOR = t.users["vendor@example.test"];
  const [tpl] = await t.asService<{ current_content: TemplateContent }>(
    "select current_content from public.templates where id = $1",
    [TENANT_MOVE_IN],
  );
  const taskIds = tpl.current_content.sections.flatMap((s) => s.tasks.map((task) => task.id));
  const [{ run_id }] = await t.asUser<{ run_id: string }>(MANAGER_A, "select public.launch_run($1, $2, $3::jsonb) as run_id", [
    TENANT_MOVE_IN,
    "Apartment 12, repair",
    { [taskIds[0]]: MANAGER_B, [taskIds[2]]: VENDOR },
  ]);
  RUN = run_id;
}, 60_000);

const documentsOf = (userId: string) =>
  t.asUser<{ phone: string; urgency: string; category: string; created_by: string }>(
    userId,
    "select phone, urgency, category, created_by from public.run_documents where run_id = $1",
    [RUN],
  );

const allDocuments = () => t.asService("select id from public.run_documents where run_id = $1", [RUN]);

describe("document-parsing у базі", () => {
  it("AC-DOCAI-04: виправлене значення збережено лише після «Save values» — до того в запуску нічого", async () => {
    expect(await allDocuments()).toEqual([]);

    const [{ id }] = await t.asUser<{ id: string }>(MANAGER_A, SAVE, [RUN, ...tapValues("urgent")]);

    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await documentsOf(MANAGER_A)).toEqual([
      { phone: "555-0101", urgency: "urgent", category: "plumbing", created_by: MANAGER_A },
    ]);
  }, 60_000);

  it("AC-DOCAI-04: напряму в таблицю не записати — лише функцією після дії людини", async () => {
    await expect(
      t.asUser(MANAGER_A, "insert into public.run_documents (run_id, kind, created_by) values ($1, 'request', $2)", [RUN, MANAGER_A]),
    ).rejects.toThrow(/permission denied/);
    expect(await allDocuments()).toEqual([]);
  }, 60_000);

  it("AC-DOCAI-16: виконавець B і вендор V зберегти не можуть — «Not enough rights», значень немає", async () => {
    await expect(t.asUser(MANAGER_B, SAVE, [RUN, ...tapValues()])).rejects.toThrow(/Not enough rights/);
    await expect(t.asUser(VENDOR, SAVE, [RUN, ...tapValues()])).rejects.toThrow(/Not enough rights/);
    expect(await allDocuments()).toEqual([]);
  }, 60_000);

  it("AC-DOCAI-16: збережені менеджером A значення не бачать ні B, ні V; адміністратор бачить і зберігає", async () => {
    await t.asUser(MANAGER_A, SAVE, [RUN, ...tapValues()]);
    expect(await documentsOf(MANAGER_B)).toEqual([]);
    expect(await documentsOf(VENDOR)).toEqual([]);

    await t.asUser(ADMIN, SAVE, [RUN, ...tapValues("not urgent")]);
    expect((await documentsOf(ADMIN)).map((d) => d.urgency).sort()).toEqual(["not urgent", "urgent"]);
  }, 60_000);

  it("AC-DOCAI-16: відвідувач без входу не викликає функцію збереження", async () => {
    await expect(t.asAnon(SAVE, [RUN, ...tapValues()])).rejects.toThrow(/permission denied/);
    expect(await allDocuments()).toEqual([]);
  }, 60_000);

  it("AC-DOCAI-04: база ще раз перевіряє значення — категорія поза переліком, кількість 0 і позиція без ціни відхилено", async () => {
    const [kind, phone, description, , urgency] = tapValues();
    await expect(t.asUser(MANAGER_A, SAVE, [RUN, kind, phone, description, "dragons", urgency, "[]", null, "{}"])).rejects.toThrow(
      /run_documents_category_check/,
    );
    const estimate = (items: unknown) => [RUN, "estimate", null, "Boiler service", null, null, JSON.stringify(items), 200, "{}"];
    await expect(t.asUser(MANAGER_A, SAVE, estimate([{ description: "Labour", quantity: 0, unit_price: 60 }]))).rejects.toThrow(
      /quantity above 0/,
    );
    await expect(t.asUser(MANAGER_A, SAVE, estimate([{ description: "Labour", quantity: 1 }]))).rejects.toThrow(/quantity above 0/);
    expect(await allDocuments()).toEqual([]);

    // Межа включно: кількість трохи більша за 0 і ціна 0 — дозволено; total як у документі, навіть якщо не збігається.
    await t.asUser(MANAGER_A, SAVE, estimate([{ description: "Inspection", quantity: 0.5, unit_price: 0 }]));
    const [row] = await t.asService<{ stated_total: string; line_items: unknown }>(
      "select stated_total, line_items from public.run_documents where run_id = $1",
      [RUN],
    );
    expect(row).toEqual({ stated_total: "200.00", line_items: [{ description: "Inspection", quantity: 0.5, unit_price: 0 }] });
  }, 60_000);
});

// Запит напряму до rpc/save_run_document (повз форму, zod і totalWarning дії) — ті самі правила, що в SaveValuesSchema
// (міграція 20261130124254_save_run_document_checks.sql; порада ментора WS10).
describe("save_run_document повторює правила форми для запиту напряму", () => {
  const BAD_VALUE = { code: "22023" };
  const withNotes = (notes: string[]) => [RUN, ...tapValues().slice(0, 7), notes];
  const estimate = (items: unknown, total: number | null = 200, notes: string[] = []) => [
    RUN,
    "estimate",
    null,
    "Boiler service",
    null,
    null,
    JSON.stringify(items),
    total,
    notes,
  ];
  const savedRow = async () =>
    (
      await t.asService<{ notes: string[]; line_items: unknown; stated_total: string | null }>(
        "select notes, line_items, stated_total from public.run_documents where run_id = $1 order by created_at desc limit 1",
        [RUN],
      )
    )[0];

  it("AC-DOCAI-04: нотатка на 301 символ, порожня чи сьома — 22023, рядків 0; 300 символів — збережено без крайніх пробілів", async () => {
    for (const notes of [["x".repeat(301)], ["   "], ["n1", "n2", "n3", "n4", "n5", "n6", "n7"]]) {
      await expect(t.asUser(MANAGER_A, SAVE, withNotes(notes))).rejects.toMatchObject(BAD_VALUE);
    }
    expect(await allDocuments()).toEqual([]);

    await t.asUser(MANAGER_A, SAVE, withNotes([`  ${"y".repeat(300)}  `]));
    expect((await savedRow()).notes).toEqual(["y".repeat(300)]);
  }, 60_000);

  it("AC-DOCAI-04: межі позицій і total — включно дозволено, на крок далі відхилено; зайві ключі позиції відкинуто", async () => {
    const item = (quantity: number, unit_price: number) => ({ description: "Labour", quantity, unit_price });
    const tooBig = [
      estimate([item(100000.01, 1)]),
      estimate([item(1, 10000000.01)]),
      estimate([item(1, 1)], 100000000.01),
      estimate([{ description: "x".repeat(201), quantity: 1, unit_price: 1 }]),
      estimate(Array.from({ length: 51 }, () => item(1, 1))),
      estimate([{ description: "Labour", quantity: "1", unit_price: 1 }]),
    ];
    for (const args of tooBig) await expect(t.asUser(MANAGER_A, SAVE, args)).rejects.toMatchObject(BAD_VALUE);
    expect(await allDocuments()).toEqual([]);

    await t.asUser(MANAGER_A, SAVE, estimate([item(100000, 0), { ...item(1, 10000000), is_paid: true, note: "<b>x</b>" }], 100000000));
    const row = await savedRow();
    expect(row.line_items).toEqual([item(100000, 0), item(1, 10000000)]);
    expect(row.stated_total).toBe("100000000.00");
  }, 60_000);

  it("AC-DOCAI-08: попередження суми рахує база — підсунуте клієнтом прибрано, правильне додано останнім", async () => {
    const items = [
      { description: "Inspection", quantity: 1, unit_price: 90 },
      { description: "Replace valve", quantity: 1, unit_price: 70 },
      { description: "Labour", quantity: 1, unit_price: 60 },
    ];
    await t.asUser(MANAGER_A, SAVE, estimate(items, 200, ["items add up to 1.00, the stated total is 2.00", "n1"]));
    expect((await savedRow()).notes).toEqual(["n1", "items add up to 220.00, the stated total is 200.00"]);

    // Шість нотаток людини не витісняють попередження — як у дії (AC-DOCAI-08, tests/document-actions.test.ts).
    await t.asUser(MANAGER_A, SAVE, estimate(items.slice(0, 1), 200, ["n1", "n2", "n3", "n4", "n5", "n6"]));
    expect((await savedRow()).notes).toEqual(["n1", "n2", "n3", "n4", "n5", "items add up to 90.00, the stated total is 200.00"]);

    // Сума збігається — попередження немає, навіть якщо клієнт його надіслав; округлення до цента — як у коді.
    await t.asUser(MANAGER_A, SAVE, estimate([{ description: "Pipe", quantity: 3, unit_price: 0.1 }], 0.3, ["items add up to 9.99, the stated total is 0.30"]));
    expect((await savedRow()).notes).toEqual([]);
  }, 60_000);

  it("AC-DOCAI-08: база й код (totalWarning) дають той самий текст попередження на межах округлення до цента", async () => {
    const cases: [{ quantity: number; unitPrice: number }[], number][] = [
      [[{ quantity: 1, unitPrice: 1.005 }], 1],
      [[{ quantity: 3, unitPrice: 19.99 }], 59.97],
      [[{ quantity: 0.5, unitPrice: 333.335 }, { quantity: 7, unitPrice: 0.07 }], 167],
      [[{ quantity: 1.5, unitPrice: 2.675 }], 4.01],
      [[{ quantity: 100000, unitPrice: 10000000 }], 100000000],
    ];
    for (const [items, total] of cases) {
      const lineItems = items.map((i) => ({ description: "Item", ...i }));
      await t.asUser(MANAGER_A, SAVE, estimate(lineItems.map((i) => ({ description: i.description, quantity: i.quantity, unit_price: i.unitPrice })), total));
      const expected = totalWarning(lineItems, total);
      expect((await savedRow()).notes, JSON.stringify(items)).toEqual(expected ? [expected] : []);
    }
  }, 60_000);

  it("AC-DOCAI-08: total з половиною цента — попередження бази, код (totalWarning) і збережений stated_total однакові", async () => {
    // [ціна єдиної позиції, total документа, збережений stated_total, попередження]
    const cases: [number, number, string, string | null][] = [
      [1.01, 1.005, "1.01", null],
      [1, 1.005, "1.01", "items add up to 1.00, the stated total is 1.01"],
      [1, 0.285, "0.29", "items add up to 1.00, the stated total is 0.29"],
      [200, 200.005, "200.01", "items add up to 200.00, the stated total is 200.01"],
      [1, 1.0049, "1.00", null],
    ];
    for (const [unitPrice, total, stored, warning] of cases) {
      await t.asUser(MANAGER_A, SAVE, estimate([{ description: "Item", quantity: 1, unit_price: unitPrice }], total));
      const row = await savedRow();
      expect(row.stated_total, String(total)).toBe(stored);
      expect(row.notes, String(total)).toEqual(warning ? [warning] : []);
      expect(totalWarning([{ description: "Item", quantity: 1, unitPrice }], total), String(total)).toBe(warning);
    }
  }, 60_000);

  it("AC-DOCAI-04: телефон понад 40 і опис понад 500 символів після обрізання — 22023, рядків 0; рівно 40 і 500 — збережено", async () => {
    const withText = (phone: string, description: string) => [RUN, "request", phone, description, ...tapValues().slice(3)];
    for (const args of [withText("5".repeat(41), "Tap"), withText("555-0101", "d".repeat(501))]) {
      await expect(t.asUser(MANAGER_A, SAVE, args)).rejects.toMatchObject(BAD_VALUE);
    }
    expect(await allDocuments()).toEqual([]);

    await t.asUser(MANAGER_A, SAVE, withText(`  ${"5".repeat(40)}  `, `  ${"d".repeat(500)}  `));
    const [row] = await t.asService<{ phone: string; description: string }>(
      "select phone, description from public.run_documents where run_id = $1",
      [RUN],
    );
    expect(row).toEqual({ phone: "5".repeat(40), description: "d".repeat(500) });
  }, 60_000);

  it("AC-DOCAI-04: обрізання й довжина як у формі (SaveValuesSchema) — табуляція й пробіли Unicode по краях, емодзі — один символ, як у zod 4.6", async () => {
    // Рев'ю CodeRabbit #89: btrim прибирав лише пробіл. Довжину і форма (zod 4.6, codePointLength), і база (char_length) рахують у символах Unicode.
    const [tab, nbsp, emoji] = ["\t", "\u00a0", "😀"];
    // [телефон, опис, нотатки, чи форма й база приймають]
    const cases: [string, string, string[], boolean][] = [
      [`${tab}${"5".repeat(40)}${nbsp}`, "Tap", [], true],
      [emoji.repeat(40), "Tap", [], true],
      [emoji.repeat(41), "Tap", [], false],
      ["555-0101", `${nbsp}${"d".repeat(500)}\n`, [], true],
      ["555-0101", "Tap", [tab], false],
      ["555-0101", "Tap", ["\u3000note\u2028"], true],
      ["555-0101", "Tap", [emoji.repeat(301)], false],
    ];
    // Що збереже база: рядок (телефон, опис, нотатки) або код помилки.
    const saveDirect = async (args: unknown[]) => {
      try {
        const [{ id }] = await t.asUser<{ id: string }>(MANAGER_A, SAVE, args);
        return (
          await t.asService<{ phone: string; description: string; notes: string[] }>(
            "select phone, description, notes from public.run_documents where id = $1",
            [id],
          )
        )[0];
      } catch (error) {
        return { code: (error as { code?: string }).code };
      }
    };
    for (const [phone, description, notes, accepted] of cases) {
      const label = JSON.stringify([phone, description, notes]);
      const form = SaveValuesSchema.safeParse({ kind: "request", phone, description, category: "plumbing", urgency: "urgent", lineItems: [], statedTotal: null, notes });
      const fromForm = form.success ? { phone: form.data.phone, description: form.data.description, notes: form.data.notes } : BAD_VALUE;
      expect(form.success, label).toBe(accepted);
      expect(await saveDirect([RUN, "request", phone, description, "plumbing", "urgent", "[]", null, notes]), label).toEqual(fromForm);
    }

    await t.asUser(MANAGER_A, SAVE, estimate([{ description: `${tab}Labour${nbsp}`, quantity: 1, unit_price: 1 }], 1));
    expect((await savedRow()).line_items).toEqual([{ description: "Labour", quantity: 1, unit_price: 1 }]);
    await expect(t.asUser(MANAGER_A, SAVE, estimate([{ description: tab, quantity: 1, unit_price: 1 }], 1))).rejects.toMatchObject(BAD_VALUE);
  }, 60_000);

  it("AC-DOCAI-04: жодного значення напряму — «Enter at least one value before saving.», рядків 0", async () => {
    await expect(t.asUser(MANAGER_A, SAVE, [RUN, "request", " ", "", null, null, "[]", null, "{}"])).rejects.toMatchObject({
      code: "22023",
      message: "Enter at least one value before saving.",
    });
    expect(await allDocuments()).toEqual([]);
  }, 60_000);
});
