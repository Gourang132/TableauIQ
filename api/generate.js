const Groq = require("groq-sdk");

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    let body = req.body;
    if (typeof body === "string") body = JSON.parse(body);
    if (!body) return res.status(400).json({ error: "No body provided" });

    const { prompt, advanced } = body;
    if (!prompt) return res.status(400).json({ error: "No prompt provided" });

    const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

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
          { role: "user", content: prompt }
        ],
        max_tokens: 500
      });
      return res.status(200).json({ result: response.choices[0].message.content });
    }

    // 5 AGENT PIPELINE
    const agent1 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `You are a Tableau LOD Analyst. Analyze the requirement and determine:
1. Which LOD type is needed (FIXED, INCLUDE, or EXCLUDE) and WHY
2. What granularity level is needed
3. How it interacts with view filters
Be brief - 3 bullet points max.`
        },
        { role: "user", content: prompt }
      ],
      max_tokens: 300
    });

    const agent2 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `You are a Tableau Data Structure Expert. Based on the requirement, suggest:
1. Required dimension field names
2. Required measure field names  
3. Any relationships or data source considerations
Be brief and specific.`
        },
        { role: "user", content: prompt }
      ],
      max_tokens: 300
    });

    const agent3 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `You are a Tableau LOD Developer. Write a production-ready LOD expression.
Use correct syntax: { FIXED/INCLUDE/EXCLUDE [Dimension] : AGG([Measure]) }
Output only the LOD expression with brief comments.`
        },
        { role: "user", content: prompt }
      ],
      max_tokens: 400
    });

    const agent4 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `You are a senior Tableau LOD Reviewer. Review this LOD expression:
1. Verify FIXED/INCLUDE/EXCLUDE choice is correct
2. Check filter context behavior - will it respect or ignore dimension filters?
3. Optimize if needed
4. Warn about any common pitfalls
Output only the final optimized LOD expression.`
        },
        { role: "user", content: agent3.choices[0].message.content }
      ],
      max_tokens: 400
    });

    const agent5 = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "system",
          content: `Explain this Tableau LOD expression in 3-4 simple plain English sentences.
Cover: what it calculates, how it behaves with filters, and when to use it.
No technical jargon.`
        },
        { role: "user", content: agent4.choices[0].message.content }
      ],
      max_tokens: 200
    });

    return res.status(200).json({
      result: agent4.choices[0].message.content,
      advanced: true,
      analysis: agent1.choices[0].message.content,
      modelSuggestion: agent2.choices[0].message.content,
      explanation: agent5.choices[0].message.content
    });

  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
};
