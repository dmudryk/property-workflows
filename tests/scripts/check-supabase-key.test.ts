import { describe, expect, it, vi } from "vitest";
import { checkSupabaseKey, classifyKeyStatus } from "../../scripts/check-supabase-key.mjs";
import { repoRoot, runScript } from "./run-script";

// #81 (дія з postmortem docs/incidents/2026-11-23-staging-bad-key.md): збірка на Vercel падає на хибному публічному
// ключі Supabase і називає змінну, ніколи не значення. Без мережі: fetch підмінено.

const KEY = "sb_publishable_TESTVALUE_0123456789";
const SUPABASE_URL = "https://abcdefghijklmnopqrst.supabase.co";
const vercel = { VERCEL: "1", NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: KEY };
const answer = (status: number) => vi.fn(async () => new Response("{}", { status }));

describe("check-supabase-key: перевірка ключа перед збіркою", () => {
  it("на Vercel питає Auth Supabase /auth/v1/settings із ключем у заголовку apikey; 200 — ключ прийнято", async () => {
    const fetchImpl = answer(200);
    const result = await checkSupabaseKey(vercel, fetchImpl);
    expect(result).toEqual({ level: "ok", message: expect.stringContaining("abcdefghijklmnopqrst") });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [target, init] = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(target)).toBe(`${SUPABASE_URL}/auth/v1/settings`);
    expect(init.method ?? "GET").toBe("GET");
    expect(init.headers).toEqual({ apikey: KEY });
  });

  it.each([401, 403])("ключ відхилено (HTTP %i) — збірка падає з назвою змінної, без значення ключа й адреси", async (status) => {
    const result = await checkSupabaseKey(vercel, answer(status));
    expect(result.level).toBe("error");
    expect(result.message).toContain("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
    expect(result.message).toContain(`HTTP ${status}`);
    expect(result.message).not.toContain(KEY);
    expect(result.message).not.toContain(SUPABASE_URL);
  });

  it("порожня змінна чи не адреса — збірка падає з назвою змінної", async () => {
    const noKey = await checkSupabaseKey({ ...vercel, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: " " }, answer(200));
    expect(noKey.level).toBe("error");
    expect(noKey.message).toContain("не задано NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
    const badUrl = await checkSupabaseKey({ ...vercel, NEXT_PUBLIC_SUPABASE_URL: "not a url" }, answer(200));
    expect(badUrl).toMatchObject({ level: "error", message: expect.stringContaining("NEXT_PUBLIC_SUPABASE_URL") });
  });

  it("пауза (540), 5xx, мережа чи таймаут — лише попередження: збій провайдера збірку не блокує", async () => {
    expect((await checkSupabaseKey(vercel, answer(540))).level).toBe("warn");
    expect((await checkSupabaseKey(vercel, answer(503))).level).toBe("warn");
    const offline = vi.fn(async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });
    expect(await checkSupabaseKey(vercel, offline)).toMatchObject({ level: "warn", message: expect.stringContaining("TimeoutError") });
  });

  it("поза Vercel і без CHECK_SUPABASE_KEY=1 — пропущено без запиту в мережу", async () => {
    const fetchImpl = answer(401);
    const result = await checkSupabaseKey({ ...vercel, VERCEL: undefined }, fetchImpl);
    expect(result.level).toBe("skip");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await checkSupabaseKey({ ...vercel, VERCEL: undefined, CHECK_SUPABASE_KEY: "1" }, answer(200))).level).toBe("ok");
  });

  it("classifyKeyStatus: межі 2xx, 401/403 і 540", () => {
    expect(classifyKeyStatus(204, "p").level).toBe("ok");
    expect(classifyKeyStatus(300, "p").level).toBe("warn");
    expect(classifyKeyStatus(400, "p").level).toBe("warn");
    expect(classifyKeyStatus(404, "p").level).toBe("warn");
    expect(classifyKeyStatus(540, "p").message).toContain("на паузі");
  });

  it("команда: без Vercel — код 0 і SKIP; з CHECK_SUPABASE_KEY=1 без ключа — код 1 і назва змінної", () => {
    const env = { VERCEL: "", NEXT_PUBLIC_SUPABASE_URL: SUPABASE_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "" };
    const skipped = runScript("check-supabase-key.mjs", repoRoot, { ...env, CHECK_SUPABASE_KEY: "" });
    expect(skipped.code).toBe(0);
    expect(skipped.out).toContain("SKIP");
    const failed = runScript("check-supabase-key.mjs", repoRoot, { ...env, CHECK_SUPABASE_KEY: "1" });
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("ERROR — не задано NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY");
  });
});
