// Example API 2 mod: summarizes the open conversation and drafts replies.
// API keys are stored in the system keychain and attached by Pheeme on HTTPS requests.

// Pheeme rejects a text block of more than 16 KiB of UTF-8, and stops the mod.
const MAX_ANSWER_BYTES = 15000;
const OLLAMA_ORIGIN = "http://127.0.0.1:11434";
const PROVIDERS = ["gemini", "openai", "anthropic", "ollama"];

let preferredProvider = "auto";
let backupProvider = "auto";
let preferPro = false;
let model = "";
let ollamaModel = "";
let styleNotes = "";
let replyAll = false;
let instructions = "";

let configured = { ollama: false, gemini: false, openai: false, anthropic: false };
let ollamaModels = [];
let discoveredGeminiModel = "";
let availableModelsText = "";
let busy = false;
let currentContext = null;
let lastThread = null;
let output = "";
let draftBody = "";
// The conversation `draftBody` replies to, so a draft is never saved against another one.
let draftThread = null;
let status = "Start Ollama or configure a Gemini, OpenAI, or Anthropic API key in Settings.";

function activeProvider() {
  const pref = preferredProvider.trim().toLowerCase();
  if (PROVIDERS.includes(pref) && configured[pref]) return pref;
  for (const id of PROVIDERS) {
    if (configured[id]) return id;
  }
  return null;
}

function providerName(provider) {
  if (provider === "ollama") return "Ollama (local)";
  if (provider === "gemini") return "Gemini";
  if (provider === "anthropic") return "Anthropic";
  return "OpenAI";
}

function pickOllamaModel() {
  const chat = ollamaModels.filter((name) => !/embed|nomic|mxbai|bge|coder/i.test(name));
  const pool = chat.length ? chat : ollamaModels;
  if (!pool.length) return "llama3.1:8b";
  if (preferPro) return pool[0];
  const fast = pool.find((name) => /:(1|3|4|7|8)b\b/i.test(name));
  return fast || pool[0];
}

function defaultModel(provider) {
  if (provider === "ollama") return ollamaModel.trim() || pickOllamaModel();
  if (provider === "gemini") {
    return discoveredGeminiModel || (preferPro ? "gemini-2.5-pro" : "gemini-2.5-flash");
  }
  if (provider === "anthropic") return preferPro ? "claude-sonnet-4-5" : "claude-haiku-4-5";
  return preferPro ? "gpt-4o" : "gpt-4o-mini";
}

function apiError(label, response) {
  let detail = "";
  try {
    const parsed = JSON.parse(response.body);
    detail = parsed?.error?.message || parsed?.message || "";
  } catch {
    // Non-JSON error body
  }
  return new Error(
    detail
      ? `${label} (${response.status}): ${clip(String(detail), 240)}`
      : `${label} returned HTTP ${response.status}.`,
  );
}

function pause(ms) {
  return new Promise((resolve) => {
    const stop = pheeme.every(Math.max(1000, ms), () => {
      stop();
      resolve();
    });
  });
}

function geminiVersionScore(name) {
  const match = name.match(/^gemini-(\d+)(?:\.(\d+))?/);
  if (!match) return 0;
  return Number(match[1]) * 100 + Number(match[2] || 0);
}

async function fetchGeminiModels() {
  const response = await pheeme.http.request({
    url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=100",
    method: "GET",
    secret: "gemini",
    timeoutMs: 20000,
  });
  if (response.status < 200 || response.status >= 300) {
    throw apiError("Gemini models list", response);
  }
  const parsed = JSON.parse(response.body);
  return (parsed.models || [])
    .filter(
      (entry) =>
        typeof entry.name === "string" &&
        Array.isArray(entry.supportedGenerationMethods) &&
        entry.supportedGenerationMethods.includes("generateContent"),
    )
    .map((entry) => entry.name.replace(/^models\//, ""))
    .filter(
      (name) =>
        name.startsWith("gemini-") &&
        !/embedding|tts|image|audio|robotics|computer-use|deep-research|omni|live|native|customtools/i.test(
          name,
        ),
    );
}

async function discoverGeminiModel(exclude = []) {
  const candidates = (await fetchGeminiModels()).filter((name) => !exclude.includes(name));
  const byVersion = (a, b) => geminiVersionScore(b) - geminiVersionScore(a);
  const stable = candidates.filter((name) => !/preview|exp/i.test(name));
  const stablePros = stable.filter((name) => name.includes("pro")).sort(byVersion);
  const stableFlashes = stable
    .filter((name) => name.includes("flash") && !name.includes("lite"))
    .sort(byVersion);
  const stableLites = stable
    .filter((name) => name.includes("flash") && name.includes("lite"))
    .sort(byVersion);
  const previewFlashes = candidates.filter((name) => name.includes("flash")).sort(byVersion);
  const previewPros = candidates.filter((name) => name.includes("pro")).sort(byVersion);
  const ordered = preferPro
    ? [stablePros[0], stableFlashes[0], stableLites[0], previewFlashes[0], previewPros[0]]
    : [stableFlashes[0], stableLites[0], previewFlashes[0], stablePros[0], previewPros[0]];
  const picked = ordered.find(Boolean) || candidates.sort(byVersion)[0];
  if (!picked) {
    throw new Error("No Gemini generateContent models are available for this API key.");
  }
  discoveredGeminiModel = picked;
  return picked;
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// A request body goes to Pheeme JSON-encoded inside a message of at most 64 KiB, and the prompt
// sits JSON-encoded in that body: budget its bytes twice encoded, not its characters.
const MAX_ENCODED_PROMPT_BYTES = 48 * 1024;
// What a conversation may take, leaving room for the system prompt and style notes.
const THREAD_BUDGET = MAX_ENCODED_PROMPT_BYTES - 8 * 1024;

function utf8Bytes(text) {
  let bytes = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function encodedBytes(text) {
  return utf8Bytes(JSON.stringify(JSON.stringify(text)));
}

/** `text`, cut with an ellipsis to the budget as `size` counts it. */
function fitBytes(text, budget, size) {
  if (size(text) <= budget) return text;
  let [lo, hi] = [0, text.length];
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (size(`${text.slice(0, mid)}…`) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, /[\uD800-\uDBFF]/.test(text[lo - 1] ?? "") ? lo - 1 : lo)}…`;
}

/** The conversation as prompt text, cut to leave `room` bytes for what goes with it. */
function formatThread(detail, room = 0) {
  const subject = detail.thread?.subject || "(no subject)";
  const lines = [`Subject: ${subject}`];
  for (const message of detail.messages || []) {
    const header = [
      `From: ${message.from || "Unknown"}`,
      message.date ? `Date: ${message.date}` : null,
      message.to?.length ? `To: ${message.to.join(", ")}` : null,
    ]
      .filter(Boolean)
      .join(" | ");
    lines.push("", `--- ${header} ---`, message.body || "(no body text)");
  }
  return fitBytes(lines.join("\n"), Math.max(0, THREAD_BUDGET - room), encodedBytes);
}

async function fetchOllamaModels() {
  const response = await pheeme.http.request({
    url: `${OLLAMA_ORIGIN}/api/tags`,
    method: "GET",
    timeoutMs: 3000,
  });
  if (response.status < 200 || response.status >= 300) return [];
  const parsed = JSON.parse(response.body);
  return (parsed.models || [])
    .map((entry) => entry.name)
    .filter((name) => typeof name === "string" && name.length > 0);
}

async function refreshKeys() {
  const [gemini, openai, anthropic, localModels] = await Promise.all([
    pheeme.secrets.status("gemini"),
    pheeme.secrets.status("openai"),
    pheeme.secrets.status("anthropic"),
    fetchOllamaModels().catch(() => []),
  ]);
  ollamaModels = localModels;
  configured = {
    ollama: localModels.length > 0,
    gemini: gemini.configured === true,
    openai: openai.configured === true,
    anthropic: anthropic.configured === true,
  };
}

function withStyle(systemPrompt) {
  return styleNotes.trim()
    ? `${systemPrompt}\n\nUser style preferences:\n${styleNotes.trim()}`
    : systemPrompt;
}

async function completeWithProvider(provider, systemPrompt, userPrompt, pinnedModel = "") {
  const chosenModel =
    provider === "ollama"
      ? ollamaModel.trim() || pickOllamaModel()
      : pinnedModel || defaultModel(provider);
  const fullSystem = withStyle(systemPrompt);

  if (provider === "ollama") {
    const response = await pheeme.http.request({
      url: `${OLLAMA_ORIGIN}/api/chat`,
      method: "POST",
      contentType: "application/json",
      timeoutMs: 120000,
      body: JSON.stringify({
        model: chosenModel,
        stream: false,
        messages: [
          { role: "system", content: fullSystem },
          { role: "user", content: userPrompt },
        ],
      }),
    });
    if (response.status < 200 || response.status >= 300) {
      throw apiError(`Ollama [${chosenModel}]`, response);
    }
    const parsed = JSON.parse(response.body);
    const text = parsed.message?.content?.trim();
    if (!text) throw new Error("Ollama returned an empty response.");
    return { text: fitBytes(text, MAX_ANSWER_BYTES, utf8Bytes), provider, model: chosenModel };
  }

  if (provider === "gemini") {
    const requestGemini = (targetModel) =>
      pheeme.http.request({
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(targetModel)}:generateContent`,
        method: "POST",
        contentType: "application/json",
        secret: "gemini",
        timeoutMs: 60000,
        body: JSON.stringify({
          system_instruction: { parts: [{ text: fullSystem }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        }),
      });

    let targetModel = chosenModel;
    const tried = [targetModel];
    let response = await requestGemini(targetModel);
    if (response.status === 404 && !pinnedModel) {
      targetModel = await discoverGeminiModel(tried);
      tried.push(targetModel);
      response = await requestGemini(targetModel);
    }
    if (response.status === 503) {
      await pause(1500);
      response = await requestGemini(targetModel);
    }
    for (
      let attempt = 0;
      attempt < 2 && (response.status === 503 || response.status === 429) && !pinnedModel;
      attempt += 1
    ) {
      try {
        const fallback = await discoverGeminiModel(tried);
        tried.push(fallback);
        targetModel = fallback;
        response = await requestGemini(fallback);
      } catch {
        break;
      }
    }
    if (response.status < 200 || response.status >= 300) {
      throw apiError(`Gemini [${targetModel}]`, response);
    }
    const parsed = JSON.parse(response.body);
    const parts = parsed.candidates?.[0]?.content?.parts || [];
    const text = parts
      .filter((part) => typeof part.text === "string")
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (!text) throw new Error("Gemini returned an empty response.");
    return { text: fitBytes(text, MAX_ANSWER_BYTES, utf8Bytes), provider, model: targetModel };
  }

  if (provider === "anthropic") {
    const response = await pheeme.http.request({
      url: "https://api.anthropic.com/v1/messages",
      method: "POST",
      contentType: "application/json",
      secret: "anthropic",
      timeoutMs: 60000,
      body: JSON.stringify({
        model: chosenModel,
        max_tokens: 1200,
        system: fullSystem,
        messages: [{ role: "user", content: userPrompt }],
      }),
    });
    if (response.status < 200 || response.status >= 300) {
      throw apiError("Anthropic", response);
    }
    const parsed = JSON.parse(response.body);
    const text = (parsed.content || [])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (!text) throw new Error("Anthropic returned an empty response.");
    return { text: fitBytes(text, MAX_ANSWER_BYTES, utf8Bytes), provider, model: chosenModel };
  }

  const response = await pheeme.http.request({
    url: "https://api.openai.com/v1/chat/completions",
    method: "POST",
    contentType: "application/json",
    secret: "openai",
    timeoutMs: 60000,
    body: JSON.stringify({
      model: chosenModel,
      messages: [
        { role: "system", content: fullSystem },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  if (response.status < 200 || response.status >= 300) {
    throw apiError("OpenAI", response);
  }
  const parsed = JSON.parse(response.body);
  const text = parsed.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error("OpenAI returned an empty response.");
  return { text: fitBytes(text, MAX_ANSWER_BYTES, utf8Bytes), provider, model: chosenModel };
}

function providerChain() {
  const primary = activeProvider();
  if (!primary) return [];
  const chain = [primary];
  const backup = backupProvider.trim().toLowerCase();
  if (backup === "none") return chain;
  if (PROVIDERS.includes(backup) && backup !== primary && configured[backup]) {
    chain.push(backup);
    return chain;
  }
  if (backup === "auto") {
    for (const id of PROVIDERS) {
      if (id !== primary && configured[id]) chain.push(id);
    }
  }
  return chain;
}

async function complete(systemPrompt, userPrompt) {
  // Never cut what the user wrote: callers already cut the conversation to make room for it.
  if (encodedBytes(userPrompt) > MAX_ENCODED_PROMPT_BYTES - encodedBytes(withStyle(systemPrompt))) {
    throw new Error("Too long for one request: shorten your draft or your style notes.");
  }
  const chain = providerChain();
  if (!chain.length) {
    throw new Error(
      "Start Ollama locally or configure a Gemini, OpenAI, or Anthropic API key in Settings first.",
    );
  }
  const primary = chain[0];
  let lastError = null;
  const failures = [];
  for (let i = 0; i < chain.length; i += 1) {
    const current = chain[i];
    try {
      const result = await completeWithProvider(
        current,
        systemPrompt,
        userPrompt,
        i === 0 ? model.trim() : "",
      );
      if (failures.length > 0) {
        return {
          ...result,
          fallbackNote: `${failures.join("; ")} → answered by ${providerName(result.provider)} (${result.model})`,
        };
      }
      return result;
    } catch (error) {
      lastError = error;
      const reason = error instanceof Error ? error.message : String(error);
      failures.push(`${providerName(current)} failed (${clip(reason, 70)})`);
      const next = chain[i + 1];
      if (next) {
        status = `${providerName(current)} failed — trying backup ${providerName(next)}…`;
        await render();
      }
    }
  }
  if (failures.length > 1) {
    throw new Error(`All AIs failed: ${failures.join(" | ")}`);
  }
  throw lastError || new Error(`${providerName(primary)} failed.`);
}

function completionStatus(actionLabel, result) {
  if (result.fallbackNote) return result.fallbackNote;
  return `${actionLabel} via ${providerName(result.provider)} (${result.model}).`;
}

async function render() {
  const chain = providerChain();
  const provider = chain[0] || null;
  const providerLabel = chain.length
    ? chain
        .map(
          (id, idx) =>
            `${providerName(id)} (${(idx === 0 && id !== "ollama" ? model.trim() : "") || defaultModel(id)})`,
        )
        .join(" → ")
    : "No AI configured";

  const settings = [
    {
      type: "text",
      text: "Set a primary AI and an automatic backup AI (default: auto cascades through all configured AIs ending with local Ollama).",
    },
    {
      type: "input",
      id: "provider",
      label: "Primary AI (auto, gemini, openai, anthropic, ollama)",
      value: preferredProvider,
    },
    {
      type: "input",
      id: "backup_provider",
      label: "Backup AI on failure (auto, ollama, gemini, openai, anthropic, none)",
      value: backupProvider,
    },
    {
      type: "toggle",
      id: "prefer_pro",
      label: "Prefer larger / Pro models (off uses faster models)",
      value: preferPro,
    },
    {
      type: "input",
      id: "model",
      label: "Primary exact model ID (optional; leave blank for default)",
      value: model,
    },
    {
      type: "input",
      id: "ollama_model",
      label: "Local Ollama model override (optional; e.g. qwen2.5:14b or llama3.1:8b)",
      value: ollamaModel,
    },
    {
      type: "button",
      id: "list_ollama_models",
      label: "List local Ollama models",
      disabled: busy,
    },
    {
      type: "button",
      id: "list_gemini_models",
      label: "List available Gemini models",
      disabled: busy || !configured.gemini,
    },
    {
      type: "textarea",
      id: "style_notes",
      label: "Writing style & instructions",
      value: styleNotes,
      placeholder: "e.g. Keep replies concise, direct, and friendly.",
      rows: 3,
      submitLabel: "Save style",
    },
  ];
  if (availableModelsText) {
    settings.splice(8, 0, { type: "text", text: availableModelsText });
  }
  await pheeme.render("settings", settings);

  const panel = [
    { type: "text", text: `${providerLabel} · ${status}` },
    {
      type: "button",
      id: "summarize",
      label: busy ? "Working…" : "Summarize thread",
      disabled: busy || !provider,
    },
    {
      type: "button",
      id: "draft_reply",
      label: "Draft reply",
      disabled: busy || !provider,
    },
    {
      type: "toggle",
      id: "reply_all",
      label: "Reply all when saving draft",
      value: replyAll,
    },
    {
      type: "textarea",
      id: "instructions",
      label: "Reply instructions (optional)",
      value: instructions,
      placeholder: "e.g. Confirm Tuesday at 2pm and ask for the agenda",
      rows: 3,
      submitLabel: "Generate draft",
    },
  ];
  if (output) {
    panel.push({ type: "text", text: output });
  }
  if (draftBody) {
    panel.push({
      type: "textarea",
      id: "draft_body",
      label: "Generated reply (edit before saving)",
      value: draftBody,
      rows: 8,
      submitLabel: "Save to Drafts",
    });
  }
  await pheeme.render("panel", panel);

  await pheeme.render("compact", [
    { type: "text", text: clip(status, 120) },
    {
      type: "button",
      id: "summarize",
      label: busy ? "Working…" : "Summarize",
      disabled: busy || !provider,
    },
  ]);

  await pheeme.render("compose", [
    {
      type: "button",
      id: "compose_draft",
      label: busy ? "Drafting…" : "Draft with AI",
      disabled: busy || !provider,
    },
    {
      type: "button",
      id: "compose_polish",
      label: "Polish",
      disabled: busy || !provider,
    },
  ]);
}

async function readOpenThread() {
  const context = currentContext;
  const detail = await pheeme.mail.getCurrentThread({ maxCharsPerMessage: 4000 });
  if (currentContext !== context) {
    status = idleStatus(); // another conversation was opened meanwhile
    return null;
  }
  if (!detail) {
    lastThread = null;
    status = "Open a conversation in Pheeme first.";
    return null;
  }
  lastThread = detail;
  return detail;
}

function idleStatus() {
  if (!currentContext) return "Open a conversation to summarize or draft a reply.";
  return activeProvider()
    ? "Conversation open. Ready to summarize or draft."
    : "Configure a Gemini, OpenAI, or Anthropic API key in Settings.";
}

async function summarize() {
  if (busy) return;
  busy = true;
  status = "Summarizing open conversation…";
  await render();
  try {
    await refreshKeys();
    const detail = await readOpenThread();
    if (!detail) return;
    const result = await complete(
      "You summarize email threads clearly and concisely. Return a short 1-sentence TL;DR followed by key bullet points and any open action items or questions.",
      formatThread(detail),
    );
    if (lastThread !== detail) {
      status = idleStatus(); // another conversation was opened meanwhile
      return;
    }
    output = result.text;
    status = completionStatus(
      `Summary ready for "${detail.thread?.subject || "(no subject)"}"`,
      result,
    );
  } catch (error) {
    status = error instanceof Error ? error.message : "Could not summarize this conversation.";
  } finally {
    busy = false;
    await render();
  }
}

async function generateDraft(customInstructions) {
  if (busy) return;
  if (typeof customInstructions === "string") {
    instructions = customInstructions;
  }
  busy = true;
  status = "Drafting reply…";
  await render();
  try {
    await refreshKeys();
    const detail = await readOpenThread();
    if (!detail) return;
    const ask = instructions.trim()
      ? `Instructions for the reply:\n${instructions.trim()}`
      : "Write a clear, helpful reply to the latest message.";
    const prompt = [formatThread(detail, encodedBytes(ask)), "", ask].join("\n");
    const result = await complete(
      "You draft email replies. Output only the plain-text reply body without a subject line or extra commentary.",
      prompt,
    );
    if (lastThread !== detail) {
      status = idleStatus(); // another conversation was opened meanwhile
      return;
    }
    draftBody = result.text;
    draftThread = detail;
    status = completionStatus(
      `Draft ready for "${detail.thread?.subject || "(no subject)"}"`,
      result,
    );
  } catch (error) {
    status = error instanceof Error ? error.message : "Could not generate a reply.";
  } finally {
    busy = false;
    await render();
  }
}

async function saveDraft(editedBody) {
  if (busy) return;
  const text = String(editedBody ?? draftBody).trim();
  if (!text) return;
  const detail = draftThread; // taken before awaiting: a thread change clears it
  const account = detail?.thread?.account || currentContext?.accountId || undefined;
  busy = true;
  draftBody = text;
  status = "Saving to Drafts…";
  await render();
  try {
    const latestMessage = detail?.messages?.[detail.messages.length - 1];
    const created = await pheeme.mail.createDraft({
      account,
      subject: detail?.thread?.subject ? `Re: ${detail.thread.subject}` : undefined,
      body: text,
      replyToMessageId: latestMessage?.messageId || undefined,
      replyAll,
    });
    status = `Saved draft in ${created.account}. Open Drafts in Pheeme to review and send.`;
  } catch (error) {
    status = error instanceof Error ? error.message : "Could not save draft.";
  } finally {
    busy = false;
    await render();
  }
}

async function composeDraft(ctx) {
  // Before the busy check: a click on a draft that's too long always says so.
  if (ctx?.truncated) {
    status = "Your draft is too long to rewrite. Shorten it, then try again.";
    await render();
    return;
  }
  if (busy) return;
  busy = true;
  status = "Drafting directly into reply…";
  await render();
  try {
    await refreshKeys();
    // Only the conversation this reply belongs to, never whichever one happens to be open.
    const replyingTo = (c) => Boolean(ctx?.threadId) && c?.threadId === ctx.threadId;
    let detail = replyingTo(currentContext)
      ? await pheeme.mail.getCurrentThread({ maxCharsPerMessage: 4000 })
      : null;
    // Check what the read returned: the open conversation may have changed while it ran.
    if (detail?.thread?.threadId !== ctx.threadId) detail = null;
    const notes = typeof ctx?.currentText === "string" ? ctx.currentText.trim() : "";
    const subject = typeof ctx?.subject === "string" ? ctx.subject.trim() : "";
    if (!detail && !notes && !subject) {
      status = "Open a conversation or type a few notes in the composer first.";
      return;
    }
    const ask = notes
      ? `User notes / rough draft to expand into a clean email:\n${notes}`
      : "Write a clear, helpful reply to the latest message.";
    const sections = [];
    if (detail) {
      lastThread = detail;
      sections.push(formatThread(detail, encodedBytes(ask)));
    } else if (subject) {
      sections.push(`Subject: ${subject}`);
    }
    sections.push(ask);
    const result = await complete(
      "You draft email replies. Output only the plain-text email body without a subject line or extra commentary.",
      sections.join("\n\n"),
    );
    await pheeme.compose.insert({
      text: result.text,
      replace: notes.length > 0,
      insertToken: ctx.insertToken,
    });
    // Pheeme leaves the draft alone if it changed meanwhile, so don't claim it landed.
    status = completionStatus("AI draft sent to the composer", result);
  } catch (error) {
    status = error instanceof Error ? error.message : "Could not draft a reply.";
  } finally {
    busy = false;
    await render();
  }
}

async function composePolish(ctx) {
  const text = typeof ctx?.currentText === "string" ? ctx.currentText.trim() : "";
  if (!text || ctx?.truncated) {
    status = text
      ? "Your draft is too long to polish. Shorten it, then try again."
      : "Type a draft in the composer first, then click Polish.";
    await render();
    return;
  }
  if (busy) return;
  busy = true;
  status = "Polishing your draft…";
  await render();
  try {
    await refreshKeys();
    const result = await complete(
      "You improve email drafts for clarity, grammar, and tone while preserving the author's meaning and intent. Output only the revised plain-text email body.",
      text,
    );
    await pheeme.compose.insert({ text: result.text, replace: true, insertToken: ctx.insertToken });
    status = completionStatus("Polished version sent to the composer", result);
  } catch (error) {
    status = error instanceof Error ? error.message : "Could not polish your draft.";
  } finally {
    busy = false;
    await render();
  }
}

pheeme.on("summarize", summarize);
pheeme.on("draft_reply", () => generateDraft());
pheeme.on("instructions", (value) => generateDraft(String(value ?? "")));
pheeme.on("draft_body", (value) => saveDraft(value));
pheeme.on("compose_draft", composeDraft);
pheeme.on("compose_polish", composePolish);
pheeme.on("reply_all", async (value) => {
  replyAll = value === true;
  await pheeme.storage.set("reply_all", replyAll);
  await render();
});
pheeme.on("provider", async (value) => {
  const next = String(value ?? "")
    .trim()
    .toLowerCase();
  preferredProvider = next === "auto" || PROVIDERS.includes(next) ? next : "auto";
  await pheeme.storage.set("provider", preferredProvider);
  await render();
});
pheeme.on("backup_provider", async (value) => {
  const next = String(value ?? "")
    .trim()
    .toLowerCase();
  backupProvider = next === "auto" || next === "none" || PROVIDERS.includes(next) ? next : "auto";
  await pheeme.storage.set("backup_provider", backupProvider);
  await render();
});
pheeme.on("ollama_model", async (value) => {
  ollamaModel = String(value ?? "")
    .trim()
    .slice(0, 100);
  await pheeme.storage.set("ollama_model", ollamaModel);
  await render();
});
pheeme.on("prefer_pro", async (value) => {
  preferPro = value === true;
  discoveredGeminiModel = "";
  await pheeme.storage.set("prefer_pro", preferPro);
  await render();
});
pheeme.on("list_ollama_models", async () => {
  availableModelsText = "Checking local Ollama at http://127.0.0.1:11434…";
  await render();
  try {
    const models = await fetchOllamaModels();
    ollamaModels = models;
    configured.ollama = models.length > 0;
    availableModelsText = models.length
      ? `Local Ollama models (copy any name into Exact model ID above):\n${models.join("\n")}`
      : "Ollama is reachable, but no models are installed yet (run `ollama pull llama3.1:8b`).";
  } catch (error) {
    availableModelsText =
      error instanceof Error
        ? `Couldn’t reach Ollama at ${OLLAMA_ORIGIN}: ${error.message}`
        : `Couldn’t reach Ollama at ${OLLAMA_ORIGIN}. Is Ollama running?`;
  }
  await render();
});
pheeme.on("list_gemini_models", async () => {
  availableModelsText = "Loading Gemini models…";
  await render();
  try {
    const models = (await fetchGeminiModels()).sort(
      (a, b) => geminiVersionScore(b) - geminiVersionScore(a),
    );
    availableModelsText = models.length
      ? `Available Gemini models (copy any ID into Exact model ID above):\n${models.join("\n")}`
      : "No generateContent Gemini models returned for this key.";
  } catch (error) {
    availableModelsText = error instanceof Error ? error.message : "Could not list Gemini models.";
  }
  await render();
});
pheeme.on("model", async (value) => {
  model = String(value ?? "")
    .trim()
    .slice(0, 100);
  await pheeme.storage.set("model", model);
  await render();
});
pheeme.on("style_notes", async (value) => {
  styleNotes = String(value ?? "").slice(0, 2000);
  await pheeme.storage.set("style_notes", styleNotes);
  await render();
});
pheeme.on("mail.thread_changed", async (ctx) => {
  currentContext = ctx;
  lastThread = null;
  output = "";
  draftBody = "";
  draftThread = null;
  if (!busy) {
    status = idleStatus();
    await render();
  }
});

(async () => {
  const storedProvider = String((await pheeme.storage.get("provider")) || "auto")
    .trim()
    .toLowerCase();
  preferredProvider =
    storedProvider === "auto" || PROVIDERS.includes(storedProvider) ? storedProvider : "auto";
  const storedBackup = String((await pheeme.storage.get("backup_provider")) || "auto")
    .trim()
    .toLowerCase();
  backupProvider =
    storedBackup === "auto" || storedBackup === "none" || PROVIDERS.includes(storedBackup)
      ? storedBackup
      : "auto";
  const storedPro = await pheeme.storage.get("prefer_pro");
  preferPro = storedPro === true;
  model = String((await pheeme.storage.get("model")) || "");
  ollamaModel = String((await pheeme.storage.get("ollama_model")) || "");
  styleNotes = String((await pheeme.storage.get("style_notes")) || "");
  replyAll = (await pheeme.storage.get("reply_all")) === true;
  await refreshKeys();
  status = activeProvider()
    ? "Open a conversation to summarize or draft a reply."
    : "Configure a Gemini, OpenAI, or Anthropic API key in Settings.";
  await render();
})();
