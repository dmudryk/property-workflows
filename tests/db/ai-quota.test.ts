// Тест бази для денного ліміту AI-помічника (ADR 0007, міграція 20261130123308_ai_quota.sql): справжній Postgres
// (PGlite) з нашими міграціями, запити від імені ролей (asUser) — без моків rpc. Скільки запитів зараховано й коли
// ліміт вичерпано, вирішує база (private.consume_ai_quota); дія лише передає ліміт і показує «недоступний».
import { beforeEach, describe, expect, it } from "vitest";
import { createTestDb, type TestDb } from "./supabase-pglite";

let t: TestDb;
let MANAGER_A: string;
let MANAGER_B: string;

const CONSUME = "select public.consume_ai_quota($1) as ok";
const consume = async (userId: string, limit = 20) => (await t.asUser<{ ok: boolean }>(userId, CONSUME, [limit]))[0].ok;
const usageOf = (userId: string) =>
  t.asService<{ count: number }>("select count from public.ai_usage where user_id = $1 order by day", [userId]);

beforeEach(async () => {
  t = await createTestDb();
  MANAGER_A = t.users["manager.a@example.test"];
  MANAGER_B = t.users["manager.b@example.test"];
}, 60_000);

describe("AC-DOCAI-13: денний ліміт AI-помічника в базі (ADR 0007)", () => {
  it("AC-DOCAI-13: 20 запитів за добу зараховано, 21-й — ні; лічильник лишається 20", async () => {
    const answers: boolean[] = [];
    for (let i = 0; i < 21; i++) answers.push(await consume(MANAGER_A));

    expect(answers.slice(0, 20)).toEqual(Array(20).fill(true));
    expect(answers[20]).toBe(false);
    expect(await usageOf(MANAGER_A)).toEqual([{ count: 20 }]);
  }, 60_000);

  it("AC-DOCAI-13: ліміт окремий для кожного користувача: A вичерпав — B і далі може", async () => {
    for (let i = 0; i < 2; i++) await consume(MANAGER_A, 2);

    expect(await consume(MANAGER_A, 2)).toBe(false);
    expect(await consume(MANAGER_B, 2)).toBe(true);
  }, 60_000);

  it("AC-DOCAI-13: нова доба (UTC) — новий лічильник", async () => {
    for (let i = 0; i < 2; i++) await consume(MANAGER_A, 2);
    expect(await consume(MANAGER_A, 2)).toBe(false);

    // Учорашній рядок лишається історією, сьогодні рахунок починається з 1.
    await t.asService("update public.ai_usage set day = day - 1 where user_id = $1", [MANAGER_A]);
    expect(await consume(MANAGER_A, 2)).toBe(true);
    expect(await usageOf(MANAGER_A)).toEqual([{ count: 2 }, { count: 1 }]);
  }, 60_000);

  it("AC-DOCAI-13: ліміт менший за 1 відхилено (22023), нічого не зараховано", async () => {
    await expect(consume(MANAGER_A, 0)).rejects.toThrow(/The limit must be 1 or more/);
    expect(await usageOf(MANAGER_A)).toEqual([]);
  }, 60_000);

  it("AC-DOCAI-13: лічильник не змінити напряму, і кожен бачить лише свої рядки", async () => {
    await consume(MANAGER_A);
    await expect(t.asUser(MANAGER_A, "update public.ai_usage set count = 0 where user_id = $1", [MANAGER_A])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      t.asUser(MANAGER_A, "insert into public.ai_usage (user_id, day, count) values ($1, current_date + 1, 1)", [MANAGER_A]),
    ).rejects.toThrow(/permission denied/);
    await expect(t.asUser(MANAGER_A, "delete from public.ai_usage where user_id = $1", [MANAGER_A])).rejects.toThrow(
      /permission denied/,
    );

    expect(await t.asUser(MANAGER_A, "select count from public.ai_usage")).toEqual([{ count: 1 }]);
    expect(await t.asUser(MANAGER_B, "select count from public.ai_usage")).toEqual([]);
  }, 60_000);

  it("AC-DOCAI-16: вендор лічильника не має — «Not enough rights»; відвідувач без входу функцію не викликає", async () => {
    const vendor = t.users["vendor@example.test"];
    await expect(consume(vendor)).rejects.toThrow(/Not enough rights/);
    expect(await usageOf(vendor)).toEqual([]);
    await expect(t.asAnon(CONSUME, [20])).rejects.toThrow(/permission denied/);
  }, 60_000);

  it("AC-DOCAI-13: адміністратор теж має власний денний ліміт", async () => {
    const admin = t.users["admin@example.test"];
    expect(await consume(admin, 1)).toBe(true);
    expect(await consume(admin, 1)).toBe(false);
  }, 60_000);
});
