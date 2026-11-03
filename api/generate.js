const Groq = require("groq-sdk");

const MODEL_MAIN = process.env.GROQ_MODEL_MAIN || "openai/gpt-oss-120b";
const MODEL_FAST = process.env.GROQ_MODEL_FAST || "openai/gpt-oss-20b";

async function ask(groq, { model, system, user, maxTokens, temperature = 0.2 }) {
  const run = (m) =>
    groq.chat.completions.create({
      model: m,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      max_completion_tokens: maxTokens,
      temperature,
      reasoning_effort: "low", // keeps thinking short so tokens go to the answer
    });

  try {
    const r = await run(model);
    return r.choices[0]?.message?.content?.trim() || "";
  } catch (err) {
    // fall back to the fast model if the main one fails (not for auth/rate-limit errors)
    if (model !== MODEL_FAST && err.status !== 401 && err.status !== 429) {
      const r = await run(MODEL_FAST);
      return r.choices[0]?.message?.content?.trim() || "";
    }
    throw err;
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

    const { prompt, advanced, lodType } = body;
    if (!prompt || typeof prompt !== "string") return res.status(400).json({ error: "No prompt provided" });
    if (prompt.length > 2000) return res.status(400).json({ error: "Prompt too long (max 2000 chars)" });

    if (!process.env.GROQ_API_KEY) return res.status(500).json({ error: "GROQ_API_KEY not configured" });

    const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

    const lodHint = lodType && lodType !== "AUTO"
      ? ` The user specifically wants a ${lodType} LOD expression.`
      : "";
    const fullPrompt = `${prompt}${lodHint}`;

    // ─── SIMPLE MODE ───────────────────────────────────────────────────────────
    if (!advanced) {
      const result = await ask(groq, {
        model: MODEL_MAIN,
        system: `You are a Tableau LOD Expression expert. Generate only clean, production-ready Tableau LOD expressions.
Rules:
- Use correct syntax: { FIXED [Dim] : AGG([Measure]) }
- Choose FIXED, INCLUDE, or EXCLUDE correctly based on the requirement
- Add brief inline comments using //
- No extra explanation outside the expression
- No markdown fences
- If nesting is needed, handle it properly`,
        user: fullPrompt,
        maxTokens: 2000,
        temperature: 0.2,
      });
      return res.status(200).json({ result });
    }

    // ─── 5-AGENT PIPELINE ──────────────────────────────────────────────────────

    // Agent 1 — LOD Analyst
    const analysis = await ask(groq, {
      model: MODEL_FAST,
      system: `You are a Tableau LOD Analyst. Analyze the requirement and determine:
1. Which LOD type is needed (FIXED, INCLUDE, or EXCLUDE) and WHY in one sentence
2. What granularity level is needed
3. How it interacts with view-level dimension filters vs context filters
Be analytical. Use 3 bullet points max.`,
      user: fullPrompt,
      maxTokens: 1200,
      temperature: 0.2,
    });

    // Agent 2 — Data Structure Expert
    const modelSuggestion = await ask(groq, {
      model: MODEL_FAST,
      system: `You are a Tableau Data Structure Expert. Based on the LOD requirement:
1. List the exact dimension field names needed (use [brackets])
2. List the exact measure field names needed (use [brackets])
3. Note any data blending, join, or relationship issues to watch for
Be specific. Max 3 bullet points.`,
      user: `Requirement: ${fullPrompt}\n\nLOD Analysis: ${analysis}`,
      maxTokens: 1200,
      temperature: 0.2,
    });

    // Agent 3 — LOD Developer
    const draft = await ask(groq, {
      model: MODEL_MAIN,
      system: `You are a Tableau LOD Developer. Write a production-ready LOD expression.
Correct syntax: { FIXED/INCLUDE/EXCLUDE [Dimension] : AGG([Measure]) }
- Lead with the LOD expression on its own line
- Add // inline comments for each part
- Handle nesting with proper inner/outer LOD if required
- Note if a table calculation wrapper is needed
- No markdown fences
Max 80 words.`,
      user: `Requirement: ${fullPrompt}\n\nAnalysis: ${analysis}\n\nFields: ${modelSuggestion}`,
      maxTokens: 1500,
      temperature: 0.1,
    });

    // Agent 4 — LOD Reviewer (receives agent 3 output)
    const reviewed = await ask(groq, {
      model: MODEL_MAIN,
      system: `You are a senior Tableau LOD Reviewer. Review the provided LOD expression:
1. Confirm or correct the FIXED/INCLUDE/EXCLUDE choice with one-line reasoning
2. Filter context: which Tableau filter levels apply (extract, data source, context, dimension, measure)?
3. One performance note
4. Output the final OPTIMIZED LOD expression at the top, then your review notes below
Be direct. Max 120 words.`,
      user: `Original requirement: ${fullPrompt}\n\nDraft expression:\n${draft}`,
      maxTokens: 1500,
      temperature: 0.1,
    });

    // Agent 5 — Plain English Explainer (receives agent 4 output)
    const explanation = await ask(groq, {
      model: MODEL_FAST,
      system: `You are a Tableau LOD Explainer. In plain English (no jargon):
1. What this LOD expression calculates (1-2 sentences a business user understands)
2. A real-world scenario where you'd use it
3. The #1 common mistake users make with this type of LOD
Write warmly, as if explaining to a junior analyst. Max 120 words.`,
      user: `LOD expression and review:\n${reviewed}`,
      maxTokens: 1000,
      temperature: 0.3,
    });

    return res.status(200).json({
      result:          reviewed || draft, // final optimized expression
      advanced:        true,
      analysis,                           // LOD type decision
      modelSuggestion,                    // fields & structure
      draft,                              // developer's draft
      explanation,                        // plain English
    });

  } catch (error) {
    console.error("TableauIQ generate error:", error);

    if (error.status === 429) {
      return res.status(429).json({ error: "Rate limit hit — please wait a moment and try again." });
    }
    if (error.status === 401) {
      return res.status(500).json({ error: "API key invalid — check GROQ_API_KEY in Vercel env vars." });
    }
    if (error.status === 404) {
      return res.status(500).json({ error: "Model not available — check GROQ_MODEL_MAIN / GROQ_MODEL_FAST in Vercel env vars." });
    }
    return res.status(500).json({ error: error.message || "Unknown server error" });
  }
};
