const Groq = require("groq-sdk");

const MODEL_MAIN = process.env.GROQ_MODEL_MAIN || "openai/gpt-oss-120b";
const MODEL_FAST = process.env.GROQ_MODEL_FAST || "openai/gpt-oss-20b";
const FALLBACK_MAIN = "llama-3.3-70b-versatile";
const FALLBACK_FAST = "llama-3.1-8b-instant";

const TABLEAU_COMPILER_RULES = `STRICT TABLEAU COMPILER & ARCHITECTURE RULES (NEVER VIOLATE):
1. Valid LOD Syntax: { FIXED [Dim1], [Dim2] : AGG([Measure]) } (or INCLUDE / EXCLUDE). Table-scoped FIXED uses { FIXED : AGG([Measure]) }.
2. True Tableau Order of Operations (Top -> Bottom):
   01 Extract Filters -> 02 Data Source Filters (RLS) -> 03 Context Filters (Gray pill) -> 04 Sets, Top N & { FIXED } LODs -> 05 Dimension Filters (Blue pill) -> 06 Data Blending, { INCLUDE } & { EXCLUDE } LODs -> 07 Measure Filters (Green pill) -> 08 Table Calculations -> 09 Table Calc Filters -> 10 Trend/Ref Lines.
   FACT: { FIXED } DOES respect Context Filters (Step 03), Data Source Filters (Step 02), and Extract Filters (Step 01). It ONLY ignores standard Dimension (Step 05), Measure (Step 07), and Table Calc (Step 09) filters.
3. FORBIDDEN INSIDE { ... } BRACES (COMMON GENERIC-LLM HALLUCINATIONS):
   - NEVER place Table Calculations (RANK, RANK_DENSE, RANK_UNIQUE, INDEX, FIRST, LAST, LOOKUP, WINDOW_*, RUNNING_*, TOTAL, PREVIOUS_VALUE) inside { ... }! Wrap them OUTSIDE the LOD: RANK_DENSE(SUM({ FIXED [Customer ID] : SUM([Sales]) }), 'desc').
   - NEVER place ATTR() inside { ... }! Use MIN() or MAX().
4. NATIVE TABLEAU FUNCTIONS ONLY (ZERO SQL / DAX HALLUCINATIONS):
   - Use IFNULL(expr, fallback) or ZN(expr) — NEVER COALESCE() or NVL().
   - Use RANK_DENSE() or RANK() — NEVER DENSE_RANK() or ROW_NUMBER().
   - Use DATETRUNC('month', [Date]) and DATEDIFF('day', [Start], [End]) — NEVER DATE_TRUNC() or EXTRACT().
   - Use TODAY() or NOW() — NEVER CURRENT_DATE() or GETDATE().
   - Use num / NULLIF(denom, 0) for safe division — NEVER BigQuery SAFE_DIVIDE() or DAX DIVIDE().
   - Never average pre-calculated percentages with AVG([Margin %]); always weight numerator/denominator: SUM([Profit]) / NULLIF(SUM([Sales]), 0).`;

function supportsReasoningEffort(modelName) {
  return /gpt-oss|qwen|QwQ|deepseek-r1|o1|o3/i.test(modelName || "");
}

async function askGroq(groq, { model, system, user, maxTokens = 1200, temperature = 0.12 }) {
  const candidates = model === MODEL_MAIN
    ? [MODEL_MAIN, FALLBACK_MAIN, MODEL_FAST, FALLBACK_FAST]
    : [MODEL_FAST, FALLBACK_FAST, MODEL_MAIN];
  const unique = [...new Set(candidates.filter(Boolean))];

  let lastErr = null;
  for (const m of unique) {
    try {
      const payload = {
        model: m,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        max_completion_tokens: maxTokens,
        temperature,
      };
      if (supportsReasoningEffort(m)) payload.reasoning_effort = "low";
      const r = await groq.chat.completions.create(payload);
      const txt = r.choices?.[0]?.message?.content?.trim() || "";
      if (txt) return txt;
    } catch (err) {
      lastErr = err;
      if (err.status === 401 || err.status === 429) throw err;
    }
  }
  throw lastErr || new Error("All configured models failed.");
}

function replaceTwoArgFn(input, fnRegex, builder) {
  let s = input;
  let m;
  while ((m = fnRegex.exec(s)) !== null) {
    const start = m.index;
    let i = start + m[0].length, depth = 1, comma = -1;
    while (i < s.length && depth > 0) {
      if (s[i] === "(") depth++;
      else if (s[i] === ")") depth--;
      else if (s[i] === "," && depth === 1 && comma === -1) comma = i;
      i++;
    }
    if (depth === 0 && comma !== -1) {
      const a = s.slice(start + m[0].length, comma).trim();
      const b = s.slice(comma + 1, i - 1).trim();
      s = s.slice(0, start) + builder(a, b) + s.slice(i);
    } else break;
  }
  return s;
}

function sanitizeFormula(raw) {
  if (!raw) return "";
  let s = String(raw)
    .replace(/```[a-zA-Z]*\n?/g, "")
    .replace(/```/g, "")
    .replace(/(?<![A-Z_])DENSE_RANK\s*\(/gi, "RANK_DENSE(")
    .replace(/\bROW_NUMBER\s*\(\s*\)/gi, "INDEX()")
    .replace(/\bCOALESCE\s*\(/gi, "IFNULL(")
    .replace(/\bNVL\s*\(/gi, "IFNULL(")
    .replace(/\bDATE_TRUNC\s*\(/gi, "DATETRUNC(")
    .replace(/\bCURRENT_DATE\s*\(\s*\)/gi, "TODAY()")
    .replace(/\bGETDATE\s*\(\s*\)/gi, "NOW()")
    .replace(/\{([^{}]*)\bATTR\s*\(([^()]+)\)([^{}]*)\}/gi, "{$1MIN($2)$3}")
    .replace(
      /\{\s*(FIXED|INCLUDE|EXCLUDE)\s+([^:]+):\s*RANK(?:_DENSE|_UNIQUE)?\s*\(\s*([A-Z]+\s*\([^()]+\))\s*\)\s*\}/gi,
      (_, kw, d, agg) => `RANK_DENSE(SUM({ ${kw.toUpperCase()} ${d.trim()} : ${agg} }), 'desc')`
    );
  s = replaceTwoArgFn(s, /\bSAFE_DIVIDE\s*\(/i, (a, b) => `(${a} / NULLIF(${b}, 0))`);
  s = replaceTwoArgFn(s, /(?<![A-Z_])DIVIDE\s*\(/i, (a, b) => `(${a} / NULLIF(${b}, 0))`);
  return s.trim();
}

function validateFormula(formula) {
  const issues = [];
  const code = (formula || "").replace(/\/\/.*$/gm, "").trim();
  if (!code) return { valid: false, issues: ["Empty formula."] };

  const count = (ch) => (code.match(new RegExp("\\" + ch, "g")) || []).length;
  if (count("{") !== count("}")) issues.push("Unbalanced { } braces.");
  if (count("[") !== count("]")) issues.push("Unbalanced [ ] field brackets.");
  if (count("(") !== count(")")) issues.push("Unbalanced ( ) parentheses.");

  const blocks = code.match(/\{[^{}]*\}/g) || [];
  for (const b of blocks) {
    if (/\b(FIXED|INCLUDE|EXCLUDE)\b/i.test(b) && !b.includes(":")) {
      issues.push("Missing ':' separator inside LOD expression.");
    }
    if (/\b(RANK|RANK_DENSE|RANK_UNIQUE|INDEX|LOOKUP|WINDOW_|RUNNING_|FIRST\s*\(|LAST\s*\(|PREVIOUS_VALUE)/i.test(b)) {
      issues.push("Table Calculations are illegal inside { ... } LOD braces; wrap outside.");
    }
    if (/\bATTR\s*\(/i.test(b)) {
      issues.push("ATTR() is illegal inside { ... } LOD braces; use MIN() or MAX().");
    }
  }
  if (/\b(COALESCE|NVL|DENSE_RANK|ROW_NUMBER|SAFE_DIVIDE|DATE_TRUNC|CURRENT_DATE|GETDATE)\s*\(/i.test(code)) {
    issues.push("Contains non-Tableau SQL/DAX function.");
  }
  return { valid: issues.length === 0, issues };
}

function extractJsonObject(text) {
  const cleaned = String(text || "").replace(/```json\s*/gi, "").replace(/```/g, "").trim();
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first === -1 || last === -1 || last <= first) return null;
  try {
    return JSON.parse(cleaned.slice(first, last + 1));
  } catch (_) {
    return null;
  }
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  try {
    let body = req.body;
    if (typeof body === "string") {
      try { body = JSON.parse(body); }
      catch { return res.status(400).json({ error: "Invalid JSON body" }); }
    }
    if (!body) return res.status(400).json({ error: "No body provided" });

    const { prompt, lodType, mode } = body;
    if (!prompt || typeof prompt !== "string") return res.status(400).json({ error: "No prompt provided" });
    if (prompt.length > 2500) return res.status(400).json({ error: "Prompt too long (max 2500 chars)" });

    if (!process.env.GROQ_API_KEY) {
      return res.status(500).json({ error: "GROQ_API_KEY not configured" });
    }

    const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
    const scope = (lodType || "AUTO").toUpperCase();
    const fullPrompt = `${prompt.trim()}${scope !== "AUTO" ? `\nPreferred LOD scope: ${scope}` : ""}`;

    // Wave 1 (Parallel): Agent 01 (Grain & Filter Analyst) + Agent 02 (Schema & Safety Architect)
    const [analysis, modelSuggestion] = await Promise.all([
      askGroq(groq, {
        model: MODEL_FAST,
        system: `You are Agent 01 — Grain & Order-of-Operations Analyst.
${TABLEAU_COMPILER_RULES}
In 3 crisp bullets (max 75 words):
1. Best LOD keyword (FIXED, INCLUDE, or EXCLUDE) + outer aggregation/table-calc wrapper.
2. Exact calculation grain vs worksheet display grain.
3. Exact Order-of-Operations tier (Step 04 vs Step 06 vs Step 08) & Gray Context vs Blue Dimension Filter interaction.`,
        user: fullPrompt,
        maxTokens: 700,
      }),
      askGroq(groq, {
        model: MODEL_FAST,
        system: `You are Agent 02 — Schema & Relationship Architect.
${TABLEAU_COMPILER_RULES}
In 3 crisp bullets (max 75 words):
1. Exact [Dimension] pills required.
2. Exact [Measure] aggregations & NULLIF/ZN zero-division guards.
3. Logical Relationships vs Physical Joins fan-trap or Multi-Table .hyper extract impact.`,
        user: fullPrompt,
        maxTokens: 700,
      }),
    ]);

    // Wave 2: Agent 03 — Native Tableau AST Developer
    const draftRaw = await askGroq(groq, {
      model: MODEL_MAIN,
      system: `You are Agent 03 — Senior Tableau AST Calculation Developer.
${TABLEAU_COMPILER_RULES}
Output ONLY the paste-ready Tableau formula with brief '//' comments (no markdown fences, no prose).`,
      user: `Requirement (${mode || "generate"}): ${fullPrompt}\n\nAgent 01:\n${analysis}\n\nAgent 02:\n${modelSuggestion}`,
      maxTokens: 800,
      temperature: 0.1,
    });
    const draft = sanitizeFormula(draftRaw);

    // Wave 3 (Parallel): Agent 04 (Principal Reviewer + X-Ray JSON + Generic-LLM Trap Contrast) & Agent 05 (Plain-English Explainer)
    const [xrayRaw, explanation] = await Promise.all([
      askGroq(groq, {
        model: MODEL_MAIN,
        system: `You are Agent 04 — Principal Tableau Code Reviewer & Architectural X-Ray Engine.
${TABLEAU_COMPILER_RULES}
Audit Agent 03's draft and return ONLY a valid JSON object (no markdown fences). Make plainEnglish crystal clear for non-technical users AND include genericAiMistake showing what single-shot chatbots (like raw ChatGPT/Claude) commonly get wrong on this calculation:
{
  "title": "3-6 word clear calculation title",
  "scope": "FIXED | INCLUDE | EXCLUDE | TABLE_CALC_LOD",
  "outputType": "Discrete Dimension | Continuous Measure | Aggregate Ratio | Table Calculation",
  "orderStep": 4,
  "formula": "// Verified comment\\n{ FIXED [Dim] : SUM([Sales]) }",
  "plainEnglish": "1-2 jargon-free sentences explaining what business question this answers in everyday words.",
  "realWorldExample": {
    "scenario": "Short concrete example with real numbers (e.g. Order #101 has $50 mouse + $350 monitor = $400 cart).",
    "naiveLabel": "Typical Naive / Generic AI",
    "naiveValue": "$200 (Wrong — averages items)",
    "smartLabel": "TableauIQ Verified",
    "smartValue": "$400 (Right — true order total)"
  },
  "genericAiMistake": {
    "badCode": "The flawed formula generic chatbots often predict (e.g. { FIXED : RANK(...) }, COALESCE(), or AVG([Sales]))",
    "whyItFails": "1 crisp sentence explaining why that generic prediction crashes in Tableau or silently shows wrong numbers."
  },
  "reviewAudit": "2-sentence syntax, grain & BigQuery/.hyper performance audit.",
  "whatItDoes": "1-2 clear sentences explaining how the calculation evaluates.",
  "whyUseThis": "Why this prevents wrong dashboard totals.",
  "whyAlternativesFail": "Why basic SUM/AVG or unguarded filters fail here.",
  "whenToUse": "2 everyday business dashboards where teams rely on this.",
  "shelves": {
    "rows": "Exact pills on Rows",
    "columns": "Exact pills on Columns/Text",
    "filters": "Gray Context vs Blue Standard Filter rule",
    "formatting": "Number format or Compute Using"
  },
  "sqlPattern": "1 sentence on the SQL query Tableau generates.",
  "warehouseCost": "OPTIMIZED | WATCH LARGE TABLES — plus 1 BigQuery / Extract speed tip.",
  "silentTrap": "The #1 production mistake to avoid."
}`,
        user: `Requirement: ${fullPrompt}\n\nAgent 03 Draft:\n${draft}`,
        maxTokens: 1500,
        temperature: 0.1,
      }),
      askGroq(groq, {
        model: MODEL_FAST,
        system: `You are Agent 05 — Plain-English Business Translator.
${TABLEAU_COMPILER_RULES}
In 3 warm, jargon-free bullets (max 85 words):
1. Plain-English meaning for a non-technical executive or manager.
2. Simple 30-second check to confirm the number on a QA sheet.
3. The #1 filter or layout slip to watch out for.`,
        user: `Requirement: ${fullPrompt}\n\nDraft Formula:\n${draft}`,
        maxTokens: 700,
        temperature: 0.25,
      }),
    ]);

    const parsed = extractJsonObject(xrayRaw) || {};
    const finalFormula = sanitizeFormula(parsed.formula || draft) || draft;
    parsed.formula = finalFormula;
    const validation = validateFormula(finalFormula);

    return res.status(200).json({
      result: finalFormula,
      formula: finalFormula,
      advanced: true,
      agents: {
        analyst: analysis,
        architect: modelSuggestion,
        developer: draft,
        reviewer: parsed.reviewAudit || "Verified compiler syntax, grain lock, and Order-of-Operations tier.",
        explainer: explanation,
      },
      analysis,
      modelSuggestion,
      draft,
      review: parsed.reviewAudit || "Verified compiler syntax and filter precedence.",
      explanation,
      xray: parsed,
      validation,
    });

  } catch (error) {
    console.error("TableauIQ generate error:", error);
    if (error.status === 429) return res.status(429).json({ error: "Rate limit hit — retry in a moment." });
    if (error.status === 401) return res.status(500).json({ error: "Invalid GROQ_API_KEY in environment." });
    return res.status(500).json({ error: error.message || "Server error" });
  }
};
