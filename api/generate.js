const Groq = require("groq-sdk");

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
      const response = await groq.chat.completions.create({
        model: "llama-3.3-70b-versatile",
        messages: [
          {
            role: "system",
            content: `You are a Tableau LOD Expression expert. Generate only clean, production-ready Tableau LOD expressions.
Rules:
- Use correct syntax: { FIXED [Dim] : AGG([Measure]) }
- Choose FIXED, INCLUDE, or EXCLUDE correctly based on the requirement
- Add brief inline comments using //
- No extra explanation outside the expression
- If nesting is needed, handle it properly`
          },
          { role: "user", content: fullPrompt }
        ],
        max_tokens: 500,
        temperature: 0.2
      });
      return res.status(200).json({ result: response.choices[0].message.content });
    }

    // ─── 5-AGENT PIPELINE ──────────────────────────────────────────────────────

    // Agent 1 — LOD Analyst
    const agent1 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `You are a Tableau LOD Analyst. Analyze the requirement and determine:
1. Which LOD type is needed (FIXED, INCLUDE, or EXCLUDE) and WHY in one sentence
2. What granularity level is needed
3. How it interacts with view-level dimension filters vs context filters
Be analytical. Use 3 bullet points max.`
        },
        { role: "user", content: fullPrompt }
      ],
      max_tokens: 300,
      temperature: 0.2
    });

    // Agent 2 — Data Structure Expert
    const agent2 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `You are a Tableau Data Structure Expert. Based on the LOD requirement:
1. List the exact dimension field names needed (use [brackets])
2. List the exact measure field names needed (use [brackets])
3. Note any data blending, join, or relationship issues to watch for
Be specific. Max 3 bullet points.`
        },
        { role: "user", content: `Requirement: ${fullPrompt}\n\nLOD Analysis: ${agent1.choices[0].message.content}` }
      ],
      max_tokens: 300,
      temperature: 0.2
    });

    // Agent 3 — LOD Developer
    const agent3 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `You are a Tableau LOD Developer. Write a production-ready LOD expression.
Correct syntax: { FIXED/INCLUDE/EXCLUDE [Dimension] : AGG([Measure]) }
- Lead with the LOD expression on its own line
- Add // inline comments for each part
- Handle nesting with proper inner/outer LOD if required
- Note if a table calculation wrapper is needed
Max 80 words.`
        },
        {
          role: "user",
          content: `Requirement: ${fullPrompt}\n\nAnalysis: ${agent1.choices[0].message.content}\n\nFields: ${agent2.choices[0].message.content}`
        }
      ],
      max_tokens: 400,
      temperature: 0.1
    });

    // Agent 4 — LOD Reviewer (receives agent3 output)
    const agent4 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `You are a senior Tableau LOD Reviewer. Review the provided LOD expression:
1. Confirm or correct the FIXED/INCLUDE/EXCLUDE choice with one-line reasoning
2. Filter context: which Tableau filter levels apply (extract, data source, context, dimension, measure)?
3. One performance note
4. Output the final OPTIMIZED LOD expression at the top, then your review notes below
Be direct. Max 120 words.`
        },
        {
          role: "user",
          content: `Original requirement: ${fullPrompt}\n\nDraft expression:\n${agent3.choices[0].message.content}`
        }
      ],
      max_tokens: 400,
      temperature: 0.1
    });

    // Agent 5 — Plain English Explainer (receives agent4 output)
    const agent5 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `You are a Tableau LOD Explainer. In plain English (no jargon):
1. What this LOD expression calculates (1-2 sentences a business user understands)
2. A real-world scenario where you'd use it
3. The #1 common mistake users make with this type of LOD
Write warmly, as if explaining to a junior analyst. Max 120 words.`
        },
        {
          role: "user",
          content: `LOD expression and review:\n${agent4.choices[0].message.content}`
        }
      ],
      max_tokens: 250,
      temperature: 0.3
    });

    return res.status(200).json({
      result:          agent4.choices[0].message.content,   // final optimized expression
      advanced:        true,
      analysis:        agent1.choices[0].message.content,   // LOD type decision
      modelSuggestion: agent2.choices[0].message.content,   // fields & structure
      draft:           agent3.choices[0].message.content,   // developer's draft
      explanation:     agent5.choices[0].message.content    // plain English
    });

  } catch (error) {
    console.error("TableauIQ generate error:", error);

    // Friendly error messages
    if (error.status === 429) {
      return res.status(429).json({ error: "Rate limit hit — please wait a moment and try again." });
    }
    if (error.status === 401) {
      return res.status(500).json({ error: "API key invalid — check GROQ_API_KEY in Vercel env vars." });
    }
    return res.status(500).json({ error: error.message || "Unknown server error" });
  }
};
