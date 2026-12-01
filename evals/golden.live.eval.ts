import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { finalizeDraft } from "@/lib/ai/document-rules";
import { classifyError, proposeDraft } from "@/lib/ai/draft";
import { JUDGE_MODELS, PRODUCT_MODELS, makeJudgeModel, makeProductModel } from "@/lib/ai/models";
import { DRAFT_PROMPT_VERSION, sanitizeDocument } from "@/lib/ai/prompts/draft";
import { DraftSchema } from "@/lib/ai/schema";
import { ACCEPTANCE, acceptanceVerdict, freeText, judgeSummary, passRate, scoreFields, type GoldenCase } from "@/lib/ai/scorer";
import casesJson from "../tests/fixtures/golden/cases.json";
import heldoutJson from "../tests/fixtures/golden/heldout.json";

// Взято з koldovsky/2026-quitcode-10-ai-features-hw/materials/ai-feature/evals/golden.live.eval.ts (ADR 0006).
// `npm run eval` — ЖИВИЙ прогін golden cases на безкоштовних моделях OpenRouter. Ніколи не в `npm test` і не в CI.
// Потрібен ваш ключ у .env.local (OPENROUTER_API_KEY). Без ключа всі кейси пропускаються — це не помилка.
// Перший 429 (моделі чи судді) зупиняє прогін: цей і решта кейсів — NOT RUN з причиною у звіті, у частку успіху не входять.
// Таймаут, помилка постачальника, відповідь не за схемою — FAIL з причиною (входять у частку успіху).
//   RUNS=2    — кілька прогонів поспіль для частки успіху (pass rate); бюджет див. нижче.
//   RECORD=1  — успішні відповіді дописати в tests/fixtures/golden/recorded.json (для офлайн-реплею в CI).
// PowerShell: $env:RECORD="1"; npm run eval   (а потім Remove-Item Env:RECORD)

//   CASES=GC-10 — лише вказані кейси (через кому): дозапустити кейс, що не вклався в таймаут, не витрачаючи ліміт на решту.
const ONLY = (process.env.CASES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const pick = (list: GoldenCase[]) => list.filter((c) => ONLY.length === 0 || ONLY.includes(c.id));
const cases = pick(casesJson as GoldenCase[]);
// Held-out (порада ментора WS10): власні кейси розробника, яких немає ні в промпті, ні в кейсах PM. Окремий рядок у
// звіті; у поріг PM і в recorded.json не входять — показують, чи промпт узагальнює, а не повторює приклади.
const heldout = pick(heldoutJson as GoldenCase[]);
const all = [...cases.map((c) => ({ c, heldout: false })), ...heldout.map((c) => ({ c, heldout: true }))];
const key = process.env.OPENROUTER_API_KEY;
const RECORD = process.env.RECORD === "1";
const RUNS = Math.max(1, Number(process.env.RUNS ?? 1) || 1);
const RECORDED_PATH = "tests/fixtures/golden/recorded.json";
const REPORT_DIR = "evals/reports";

// Бюджет: на прогін — 10 викликів моделі + до 10 викликів судді, з одного денного лічильника акаунта
// (50/день без покупки ≥10 кредитів). Ланцюжок `models` цей ліміт не обходить, спроби fallback теж можуть рахуватися.
const NEEDED = RUNS * all.reduce((n, { c }) => n + 1 + (c.rubric ? 1 : 0), 0);
// ≤ 20 запитів/хв навіть коли модель і суддя відповідають швидко. GAP_MS=15000 — довша пауза, коли 429 дає не
// акаунт (у `npm run ai:quota` ліміт ще є), а постачальник безкоштовної моделі-судді (30.11: ernie на 3-му кейсі).
const GAP_MS = Math.max(3_000, Number(process.env.GAP_MS ?? 3_000) || 3_000);
// Модель (90 с) + суддя (60 с, JUDGE_TIMEOUT_MS у scorer.ts) + пауза — менше за testTimeout 240 с (vitest.eval.config.mts).
const MODEL_TIMEOUT_MS = 90_000;

type Recording = { modelId: string; recordedAt: string; promptVersion: string; text: string };
// notRun — кейс не запускали через ліміт (429): у частку успіху не входить, у звіті — окремим рядком з причиною.
type Row = {
  run: number;
  id: string;
  modelId: string;
  fields: boolean;
  judge?: boolean;
  pass: boolean;
  notRun?: boolean;
  heldout?: boolean;
  why?: string;
};
const rows: Row[] = [];
// Кейси, що почались, але ще не дали рядка: якщо тест обірве тайм-аут Vitest, afterAll допише рядок TIMEOUT —
// інакше кейс зникає зі звіту, і «кейсів у прогоні: 10» не збігається з таблицею (порада ментора WS10).
const pending = new Map<string, Omit<Row, "modelId" | "fields" | "pass">>();
const push = (row: Row) => {
  pending.delete(`${row.run}:${row.id}`);
  rows.push(row);
};
const fresh: Record<string, Recording> = {};
// Перший 429 зупиняє прогін (і наступні RUNS): денний ліміт повтором не виправити, решта кейсів — NOT RUN.
let stoppedAt: string | undefined;

describe.skipIf(!key)("golden cases, живий прогін (безкоштовні моделі OpenRouter)", () => {
  beforeAll(async () => {
    // Скільки безкоштовних запитів лишилось сьогодні (UTC-доба; у листопаді скидається о 02:00 за Києвом).
    const res = await fetch("https://openrouter.ai/api/v1/key", { headers: { Authorization: `Bearer ${key}` } });
    const body = (await res.json()) as { data?: { free_model_daily_requests?: { remaining?: number } } };
    const remaining = body.data?.free_model_daily_requests?.remaining;
    if (typeof remaining === "number" && remaining < NEEDED) {
      throw new Error(`Сьогодні лишилось ${remaining} безкоштовних запитів, потрібно ${NEEDED}. Запустіть завтра або зменште RUNS.`);
    }
  });

  for (let run = 1; run <= RUNS; run++) {
    for (const { c, heldout: isHeldout } of all) {
      it(`прогін ${run}: ${isHeldout ? "held-out" : "golden"} ${c.id}`, async (ctx) => {
        const base = { run, id: c.id, ...(isHeldout ? { heldout: true } : {}) };
        if (stoppedAt) {
          push({ ...base, modelId: "—", fields: false, pass: false, notRun: true, why: `NOT RUN: зупинено після 429 (${stoppedAt})` });
          return ctx.skip();
        }
        pending.set(`${run}:${c.id}`, base);
        await sleep(GAP_MS);
        // Модель і правила коду бачать той самий обрізаний і очищений текст, як у proposeDocument застосунку.
        const text = sanitizeDocument(c.input);
        // maxRetries 0: денний 429 повтором не виправити, повтор лише з'їдає ліміт.
        const result = await proposeDraft({ text }, makeProductModel(key), { maxRetries: 0, timeoutMs: MODEL_TIMEOUT_MS });
        if (!result.ok) {
          // Рядок у звіт — ДО перевірки: інакше кейс зникає зі звіту, і частку успіху рахують з меншого знаменника.
          if (result.reason === "rate_limited") {
            stoppedAt = `${c.id}, прогін ${run}`;
            push({ ...base, modelId: "—", fields: false, pass: false, notRun: true, why: `NOT RUN: 429 — ${result.message}` });
            return ctx.skip();
          }
          // Таймаут, помилка постачальника, відповідь не за схемою — це FAIL з причиною, він входить у частку успіху.
          push({ ...base, modelId: "—", fields: false, pass: false, why: `${result.reason}: ${result.message}` });
        }
        expect(result.ok, result.ok ? "" : `${result.reason}: ${result.message}`).toBe(true);
        if (!result.ok) return;
        // Правила коду (document-rules) — частина функції: оцінюємо те, що бачить людина.
        const proposal = finalizeDraft(result.draft, text);
        const fields = scoreFields(c.expected, proposal);
        let verdict: { pass: boolean; reason: string } | undefined;
        if (c.rubric) {
          try {
            verdict = await judgeSummary(makeJudgeModel(key), c.rubric, freeText(proposal));
          } catch (error) {
            // Суддя теж може отримати 429 чи не відповісти — кейс лишається у звіті з причиною.
            const failure = classifyError(error);
            if (failure.reason === "rate_limited") {
              stoppedAt = `${c.id}, прогін ${run}, суддя`;
              push({ ...base, modelId: result.modelId, fields: fields.pass, pass: false, notRun: true, why: `NOT RUN: суддя — 429 — ${failure.message}` });
              return ctx.skip();
            }
            verdict = { pass: false, reason: `суддя: ${failure.reason}` };
          }
        }
        const pass = fields.pass && (verdict?.pass ?? true);
        const mismatch = fields.mismatches.map((m) => `${m.field}: ${JSON.stringify(m.actual)}`).join("; ");
        push({ ...base, modelId: result.modelId, fields: fields.pass, judge: verdict?.pass, pass, why: [mismatch, verdict?.reason].filter(Boolean).join(" — ") });
        // Записуємо ЛИШЕ успішні відповіді кейсів PM: офлайн-реплей у CI має лишатися зеленим; held-out не записуємо.
        if (RECORD && pass && !isHeldout) {
          fresh[c.id] = {
            modelId: result.modelId,
            recordedAt: new Date().toISOString(),
            promptVersion: DRAFT_PROMPT_VERSION,
            text: JSON.stringify(DraftSchema.parse(result.draft)),
          };
        }
        expect(fields.mismatches).toEqual([]);
        if (verdict) expect(verdict.pass, verdict.reason).toBe(true);
      });
    }
  }

  afterAll(() => {
    // Кейс, який обірвав тайм-аут тесту Vitest, рядка не дав — дописуємо його як FAIL з причиною.
    for (const row of pending.values()) {
      rows.push({ ...row, modelId: "—", fields: false, pass: false, why: "TIMEOUT: тест обірвано тайм-аутом Vitest (testTimeout)" });
    }
    console.table(rows); // яка модель з ланцюжка відповіла на кожен кейс: бал — за модель, а не «за AI»
    writeReport();
    if (RECORD && Object.keys(fresh).length > 0) {
      // Злиття, а не заміна: прогін, обірваний 429, зберігає старі записи решти кейсів.
      const old = JSON.parse(readFileSync(RECORDED_PATH, "utf8")) as Record<string, Recording>;
      writeFileSync(RECORDED_PATH, JSON.stringify({ ...old, ...fresh }, null, 2) + "\n");
    }
  });
});

// Звіт для домашки: частка успіху загалом і за моделлю + кожен кейс. Файл комітять (він без секретів).
function writeReport() {
  if (rows.length === 0) return;
  // Частка успіху й поріг PM — лише кейси PM; held-out — окремий рядок. NOT RUN (ліміт) — окремо, не як FAIL.
  const pmRows = rows.filter((r) => !r.heldout);
  const ran = pmRows.filter((r) => !r.notRun);
  const notRun = rows.filter((r) => r.notRun);
  const total = passRate(ran);
  const heldoutRan = rows.filter((r) => r.heldout && !r.notRun);
  const heldoutTotal = passRate(heldoutRan);
  const byModel = new Map<string, Row[]>();
  for (const r of ran) byModel.set(r.modelId, [...(byModel.get(r.modelId) ?? []), r]);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  // Поріг PM — на кожен прогін окремо й лише на повному наборі з 10 кейсів (#55).
  const verdictWord = { passed: "ПРОЙДЕНО", failed: "НЕ ПРОЙДЕНО", undetermined: "НЕ ВИЗНАЧЕНО" } as const;
  const verdictLines = Array.from({ length: RUNS }, (_, i) => {
    const v = acceptanceVerdict(pmRows.filter((r) => r.run === i + 1), cases.map((c) => c.id));
    const extra = [v.failedMust.length ? `не пройшли обов'язкові: ${v.failedMust.join(", ")}` : "", v.missing.length ? `без відповіді: ${v.missing.join(", ")}` : ""]
      .filter(Boolean)
      .join("; ");
    return `- Прогін ${i + 1}: **${verdictWord[v.status]}** — ${v.passed}/${ACCEPTANCE.of}${extra ? ` (${extra})` : ""}`;
  });
  const lines = [
    `# Живий прогін golden cases — ${new Date().toISOString()}`,
    "",
    `- Промпт: \`${DRAFT_PROMPT_VERSION}\`; ланцюжок моделей: ${PRODUCT_MODELS.map((m) => `\`${m}\``).join(" → ")}; суддя (ланцюжок): ${JUDGE_MODELS.map((m) => `\`${m}\``).join(" → ")}`,
    `- Прогонів: ${RUNS}; кейсів PM у прогоні: ${cases.length}; held-out: ${heldout.length}${ONLY.length ? ` (лише ${ONLY.join(", ")} — CASES)` : ""}`,
    `- **Частка успіху (кейси PM): ${total.passed}/${total.total} (${Math.round(total.rate * 100)}%)** — з кейсів, що отримали відповідь`,
    `- **Held-out (власні кейси розробника, поза промптом і cases.json PM): ${heldoutTotal.passed}/${heldoutTotal.total}** — у поріг PM не входять`,
    `- Не запущено (NOT RUN): ${notRun.length}${stoppedAt ? ` — ліміт 429, зупинено на: ${stoppedAt}` : ""}`,
    `- Поріг PM (solomchaak/property-workflows-spec#55): щонайменше ${ACCEPTANCE.min} з ${ACCEPTANCE.of}, ${ACCEPTANCE.mustPass.join(" і ")} — завжди`,
    ...verdictLines,
    "",
    "| Модель, що відповіла | Пройшло | Усього |",
    "|---|---|---|",
    ...[...byModel].map(([m, rs]) => `| \`${m}\` | ${passRate(rs).passed} | ${rs.length} |`),
    "",
    "| Прогін | Кейс | Модель | Поля | Суддя | Результат | Причина судді / помилка |",
    "|---|---|---|---|---|---|---|",
    ...rows.map(
      (r) =>
        `| ${r.run} | ${r.id}${r.heldout ? " (held-out)" : ""} | \`${r.modelId}\` | ${r.fields ? "так" : "ні"} | ${r.judge === undefined ? "—" : r.judge ? "так" : "ні"} | ${r.notRun ? "NOT RUN" : r.pass ? "✅" : "❌"} | ${(r.why ?? "").replaceAll("|", "/")} |`,
    ),
    "",
  ];
  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(`${REPORT_DIR}/${stamp}.md`, lines.join("\n"));
  console.log(`Звіт: ${REPORT_DIR}/${stamp}.md`);
}
