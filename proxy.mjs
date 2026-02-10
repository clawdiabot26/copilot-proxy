#!/usr/bin/env node
/**
 * Copilot → Anthropic Messages API Proxy
 * 
 * Receives requests in Anthropic Messages API format (/v1/messages)
 * and forwards them to GitHub Copilot's API.
 * 
 * Claude Code → this proxy → GitHub Copilot API
 * 
 * Usage:
 *   GITHUB_TOKEN=ghu_xxx node proxy.mjs
 *   # Then point Claude Code:
 *   ANTHROPIC_BASE_URL=http://localhost:4100 claude
 */

import http from "node:http";
import https from "node:https";

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const PORT = parseInt(process.env.PROXY_PORT || "4100");
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const COPILOT_TOKEN_URL = "https://api.github.com/copilot_internal/v2/token";
const DEFAULT_COPILOT_BASE = "https://api.individual.githubcopilot.com";

if (!GITHUB_TOKEN) {
  console.error("❌ GITHUB_TOKEN is required (your GitHub OAuth token, e.g. ghu_xxx)");
  process.exit(1);
}

// --- Copilot Token Management ---

let cachedToken = null; // { token, expiresAt, baseUrl }

function deriveBaseUrl(token) {
  const match = token.match(/(?:^|;)\s*proxy-ep=([^;\s]+)/i);
  if (match?.[1]) {
    const host = match[1].replace(/^https?:\/\//, "").replace(/^proxy\./i, "api.");
    return `https://${host}`;
  }
  return DEFAULT_COPILOT_BASE;
}

async function getCopilotToken() {
  if (cachedToken && cachedToken.expiresAt - Date.now() > 5 * 60 * 1000) {
    return cachedToken;
  }

  console.log("🔄 Refreshing Copilot API token...");
  const res = await fetch(COPILOT_TOKEN_URL, {
    method: "GET",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
    },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token exchange failed: HTTP ${res.status} — ${text}`);
  }

  const data = await res.json();
  const expiresAt = typeof data.expires_at === "number"
    ? (data.expires_at > 1e10 ? data.expires_at : data.expires_at * 1000)
    : parseInt(data.expires_at) * 1000;

  cachedToken = {
    token: data.token,
    expiresAt,
    baseUrl: deriveBaseUrl(data.token),
  };

  console.log(`✅ Token refreshed (expires ${new Date(expiresAt).toISOString()})`);
  console.log(`📡 Copilot base: ${cachedToken.baseUrl}`);
  return cachedToken;
}

// --- Anthropic → OpenAI format conversion ---

function anthropicToOpenAI(body) {
  const messages = [];

  // System message
  if (body.system) {
    if (typeof body.system === "string") {
      messages.push({ role: "system", content: body.system });
    } else if (Array.isArray(body.system)) {
      const text = body.system.map(b => b.text || "").join("\n");
      messages.push({ role: "system", content: text });
    }
  }

  // Convert messages
  for (const msg of body.messages || []) {
    if (typeof msg.content === "string") {
      messages.push({ role: msg.role, content: msg.content });
    } else if (Array.isArray(msg.content)) {
      // Handle content blocks (text, image, tool_use, tool_result)
      const parts = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          parts.push({ type: "text", text: block.text });
        } else if (block.type === "image") {
          parts.push({
            type: "image_url",
            image_url: {
              url: `data:${block.source.media_type};base64,${block.source.data}`,
            },
          });
        } else if (block.type === "tool_use") {
          // Tool calls go as assistant message
          messages.push({
            role: "assistant",
            content: null,
            tool_calls: [{
              id: block.id,
              type: "function",
              function: {
                name: block.name,
                arguments: JSON.stringify(block.input),
              },
            }],
          });
          continue;
        } else if (block.type === "tool_result") {
          messages.push({
            role: "tool",
            tool_call_id: block.tool_use_id,
            content: typeof block.content === "string"
              ? block.content
              : JSON.stringify(block.content),
          });
          continue;
        }
      }
      if (parts.length > 0) {
        messages.push({
          role: msg.role,
          content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts,
        });
      }
    }
  }

  // Map model name
  let model = body.model || "claude-sonnet-4-5";
  // Claude Code sends anthropic model names, map to copilot
  // Map Anthropic model names → Copilot model names
  // Copilot uses dots (4.6), Anthropic uses dashes (4-6)
  const modelMap = {
    "claude-sonnet-4-5": "claude-sonnet-4.5",
    "claude-sonnet-4-5-20250514": "claude-sonnet-4.5",
    "claude-opus-4-5": "claude-opus-4.5",
    "claude-opus-4-6": "claude-opus-4.6",
    "claude-haiku-3-5": "claude-haiku-3.5",
    "claude-haiku-4-5": "claude-haiku-4.5",
    "claude-haiku-4-5-20251001": "claude-haiku-4.5",
  };
  model = modelMap[model] || model;

  const openaiReq = {
    model,
    messages,
    max_tokens: body.max_tokens || 8192,
    stream: body.stream ?? false,
  };

  if (body.temperature != null) openaiReq.temperature = body.temperature;
  if (body.top_p != null) openaiReq.top_p = body.top_p;

  // Tools
  if (body.tools?.length) {
    openaiReq.tools = body.tools.map(t => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description || "",
        parameters: t.input_schema || {},
      },
    }));
  }

  return openaiReq;
}

// --- OpenAI → Anthropic format conversion ---

function openaiToAnthropic(openaiRes, model) {
  const content = [];
  const choice = openaiRes.choices?.[0];

  if (choice?.message?.content) {
    content.push({ type: "text", text: choice.message.content });
  }

  if (choice?.message?.tool_calls) {
    for (const tc of choice.message.tool_calls) {
      content.push({
        type: "tool_use",
        id: tc.id,
        name: tc.function.name,
        input: JSON.parse(tc.function.arguments || "{}"),
      });
    }
  }

  return {
    id: `msg_${openaiRes.id || Date.now()}`,
    type: "message",
    role: "assistant",
    content,
    model: model,
    stop_reason: choice?.finish_reason === "tool_calls" ? "tool_use" : "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: openaiRes.usage?.prompt_tokens || 0,
      output_tokens: openaiRes.usage?.completion_tokens || 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

// --- Streaming conversion ---

function createStreamConverter(model) {
  let started = false;
  let contentBlockStarted = false;
  let contentBlockIndex = 0;

  return function convert(chunk) {
    const events = [];
    const delta = chunk.choices?.[0]?.delta;
    const finishReason = chunk.choices?.[0]?.finish_reason;

    // First chunk: emit message_start
    if (!started) {
      started = true;
      events.push({
        type: "message_start",
        message: {
          id: `msg_${chunk.id || Date.now()}`,
          type: "message",
          role: "assistant",
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: chunk.usage?.prompt_tokens || 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      });
    }

    // Text content
    if (delta?.content) {
      if (!contentBlockStarted) {
        contentBlockStarted = true;
        events.push({
          type: "content_block_start",
          index: contentBlockIndex,
          content_block: { type: "text", text: "" },
        });
      }
      events.push({
        type: "content_block_delta",
        index: contentBlockIndex,
        delta: { type: "text_delta", text: delta.content },
      });
    }

    // Tool calls
    if (delta?.tool_calls) {
      for (const tc of delta.tool_calls) {
        if (tc.function?.name) {
          // New tool call — close previous content block if open
          if (contentBlockStarted) {
            events.push({ type: "content_block_stop", index: contentBlockIndex });
            contentBlockIndex++;
            contentBlockStarted = false;
          }
          events.push({
            type: "content_block_start",
            index: contentBlockIndex,
            content_block: {
              type: "tool_use",
              id: tc.id,
              name: tc.function.name,
              input: {},
            },
          });
          contentBlockStarted = true;
        }
        if (tc.function?.arguments) {
          events.push({
            type: "content_block_delta",
            index: contentBlockIndex,
            delta: { type: "input_json_delta", partial_json: tc.function.arguments },
          });
        }
      }
    }

    // Finish
    if (finishReason) {
      if (contentBlockStarted) {
        events.push({ type: "content_block_stop", index: contentBlockIndex });
      }
      events.push({
        type: "message_delta",
        delta: {
          stop_reason: finishReason === "tool_calls" ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: chunk.usage?.completion_tokens || 0 },
      });
      events.push({ type: "message_stop" });
    }

    return events;
  };
}

// --- HTTP Server ---

const server = http.createServer(async (req, res) => {
  // CORS
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Log ALL requests
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url} — headers: ${JSON.stringify(req.headers)}`);

  // Health check
  if (req.url === "/" || req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", proxy: "copilot-anthropic" }));
    return;
  }

  // Count tokens endpoint — Claude Code calls this
  if (req.url === "/v1/messages/count_tokens" && req.method === "POST") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    console.log(`→ count_tokens: model=${body.model}`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ input_tokens: 100 }));
    return;
  }

  // Model listing — Claude Code checks this before sending messages
  if (req.url === "/v1/models" && req.method === "GET") {
    const models = [
      "claude-opus-4-6", "claude-opus-4-5",
      "claude-sonnet-4-5", "claude-sonnet-4-5-20250514",
      "claude-haiku-4-5", "claude-haiku-3-5",
    ];
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      data: models.map(id => ({
        id,
        object: "model",
        created: Date.now(),
        owned_by: "anthropic",
      })),
      object: "list",
    }));
    return;
  }

  // Only handle /v1/messages (with optional query params like ?beta=true)
  const urlPath = req.url.split("?")[0];
  if (urlPath !== "/v1/messages" || req.method !== "POST") {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found. Use POST /v1/messages" }));
    return;
  }

  try {
    // Read body
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());

    const originalModel = body.model || "claude-sonnet-4-5";
    const isStream = body.stream === true;

    // Get Copilot token
    const { token, baseUrl } = await getCopilotToken();

    // Convert to OpenAI format
    const openaiReq = anthropicToOpenAI(body);

    console.log(`→ ${originalModel} → ${openaiReq.model} (${isStream ? "stream" : "sync"}, ${openaiReq.messages.length} msgs)`);

    // Forward to Copilot
    const copilotRes = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Copilot-Integration-Id": "vscode-chat",
        "Editor-Version": "vscode/1.99.0",
        "Editor-Plugin-Version": "copilot/1.200.0",
        "Openai-Intent": "conversation-panel",
      },
      body: JSON.stringify(openaiReq),
    });

    if (!copilotRes.ok) {
      const errText = await copilotRes.text();
      console.error(`❌ Copilot ${copilotRes.status}: ${errText.slice(0, 200)}`);
      res.writeHead(copilotRes.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        type: "error",
        error: { type: "api_error", message: errText },
      }));
      return;
    }

    if (isStream) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });

      let streamConverter = createStreamConverter(originalModel);
      const reader = copilotRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6).trim();
          if (data === "[DONE]") {
            // If stream converter hasn't sent message_stop yet, send it
            continue;
          }
          try {
            const chunk = JSON.parse(data);
            const events = streamConverter(chunk);
            for (const evt of events) {
              res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
            }
          } catch (e) {
            // Skip malformed chunks
          }
        }
      }

      res.end();
    } else {
      const openaiData = await copilotRes.json();
      const anthropicRes = openaiToAnthropic(openaiData, originalModel);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(anthropicRes));
    }

    console.log(`✅ ${originalModel} done`);
  } catch (err) {
    console.error("❌ Error:", err.message);
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      type: "error",
      error: { type: "api_error", message: err.message },
    }));
  }
});

server.listen(PORT, () => {
  console.log(`\n🦞 Copilot → Anthropic Proxy`);
  console.log(`   Listening on http://localhost:${PORT}`);
  console.log(`\n   Configure Claude Code:`);
  console.log(`   export ANTHROPIC_BASE_URL=http://localhost:${PORT}`);
  console.log(`   export ANTHROPIC_API_KEY=dummy`);
  console.log(`   claude\n`);
});
