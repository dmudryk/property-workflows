#!/usr/bin/env node
// Перевірка публічного ключа Supabase перед `next build` (#81, дія з postmortem
// docs/incidents/2026-11-23-staging-bad-key.md). Хибний ключ → збірка падає → деплой Error, а домен гілки (staging)
// чи прод лишається на попередньому робочому деплої: Vercel перемикає домен лише на успішну збірку.
//
// Запит один: GET <NEXT_PUBLIC_SUPABASE_URL>/auth/v1/settings із заголовком apikey. Ключ перевіряє шлюз Supabase, а
// налаштування Auth віддає зі своєї конфігурації, без запиту до таблиць, тож збірка не навантажує базу; проєкт на
// паузі запит не будить (Supabase відповідає 540).
// Падає лише тоді, коли Supabase відхилив ключ (401/403) або змінної немає чи адреса не адреса. Пауза, 5xx, мережа й
// таймаут — попередження: збірку не блокуємо через збій провайдера, стан бази після деплою перевіряє smoke.
//
// Працює на Vercel (VERCEL=1) або з CHECK_SUPABASE_KEY=1 для ручної перевірки:
//   CHECK_SUPABASE_KEY=1 node --env-file=.env.local scripts/check-supabase-key.mjs
// У CI і локальному `npm run build` пропускає (без мережі). Значення ключа й адресу не друкує: лише назви змінних,
// ref проєкту (він і так є в /api/health) і HTTP-код.
import { pathToFileURL } from "node:url";

const KEY_VAR = "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY";
const URL_VAR = "NEXT_PUBLIC_SUPABASE_URL";
const SUPABASE_PAUSED = 540;
const TIMEOUT_MS = 10_000;
const HINT = "Звірте значення у Vercel → Settings → Environment Variables для цього середовища і перевизначення для гілки (docs/runbook.md, розділ 4).";

/** Ref проєкту — перший сегмент хоста `https://<ref>.supabase.co`; для інших адрес — хост без порту. */
function projectLabel(url) {
  return /^([a-z0-9]+)\.supabase\.(co|in)$/.exec(url.hostname)?.[1] ?? url.hostname;
}

/** Висновок за HTTP-кодом відповіді Supabase на запит із ключем. */
export function classifyKeyStatus(status, project) {
  if (status >= 200 && status < 300) return { level: "ok", message: `ключ Supabase прийнято (проєкт ${project}, HTTP ${status})` };
  if (status === 401 || status === 403) {
    return {
      level: "error",
      message: `Supabase (проєкт ${project}) не прийняв ${KEY_VAR} (HTTP ${status}). ${HINT} Домен лишається на попередньому деплої.`,
    };
  }
  if (status === SUPABASE_PAUSED) {
    return { level: "warn", message: `проєкт Supabase ${project} на паузі (HTTP 540) — ключ не перевірено; Resume project (docs/runbook.md, розділ 3)` };
  }
  return { level: "warn", message: `Supabase (проєкт ${project}) відповів HTTP ${status} — ключ не перевірено, збірку не зупиняю` };
}

/** Перевірка для середовища env; fetchImpl — для тестів без мережі. */
export async function checkSupabaseKey(env, fetchImpl = fetch) {
  if (env.VERCEL !== "1" && env.CHECK_SUPABASE_KEY !== "1") {
    return { level: "skip", message: "не Vercel (VERCEL≠1) і без CHECK_SUPABASE_KEY=1 — перевірку ключа пропущено" };
  }
  const missing = [URL_VAR, KEY_VAR].filter((name) => !env[name]?.trim());
  if (missing.length > 0) return { level: "error", message: `не задано ${missing.join(", ")}. ${HINT}` };
  let url;
  try {
    url = new URL(env[URL_VAR].trim());
  } catch {
    return { level: "error", message: `${URL_VAR} — не адреса. ${HINT}` };
  }
  const project = projectLabel(url);
  try {
    const response = await fetchImpl(new URL("/auth/v1/settings", url), {
      headers: { apikey: env[KEY_VAR].trim() },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return classifyKeyStatus(response.status, project);
  } catch (error) {
    const kind = error instanceof Error ? error.name : "помилка";
    return { level: "warn", message: `Supabase (проєкт ${project}) не відповів (${kind}) — ключ не перевірено, збірку не зупиняю` };
  }
}

async function main() {
  const { level, message } = await checkSupabaseKey(process.env);
  const prefix = { ok: "OK", skip: "SKIP", warn: "WARN", error: "ERROR" }[level];
  (level === "error" ? console.error : console.log)(`check-supabase-key: ${prefix} — ${message}`);
  if (level === "error") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
