/**
 * Node.js 服务器入口
 * 使用方式: npx tsx server.ts
 * 或: npm run server
 */

import { createServer, IncomingMessage, ServerResponse } from "http";
import { createMemoryStorage } from "./src/storage.js";
import { setSignSecret } from "./src/chat.js";
import { getTokenLiveStatus } from "./src/chat.js";
import { createCompletion, createCompletionStream, generateImages, generateVideos } from "./src/chat.js";
import { createClaudeCompletion, createGeminiCompletion } from "./src/adapters.js";
import { defaultTo, isString, unixTimestamp } from "./src/utils.js";
import { WELCOME_HTML } from "./src/welcome.js";
import { getAdminPanelHTML } from "./src/admin-panel.js";

const PORT = process.env.PORT || 8787;
const ADMIN_KEY = process.env.ADMIN_KEY || "admin123";
const SIGN_SECRET = process.env.SIGN_SECRET || "8a1317a7468aa3ad86e997d08f3f31cb";

const storage = createMemoryStorage();

interface Env {
  SIGN_SECRET?: string;
  ADMIN_KEY?: string;
  GLM_TOKENS: any;
}

const env: Env = {
  SIGN_SECRET,
  ADMIN_KEY,
  GLM_TOKENS: storage,
};

const GEMINI_MODELS = [
  { name: "models/gemini-1.5-pro", displayName: "Gemini 1.5 Pro", description: "Most capable model for complex reasoning tasks", inputTokenLimit: 2097152, outputTokenLimit: 8192, supportedGenerationMethods: ["generateContent", "streamGenerateContent"] },
  { name: "models/gemini-1.5-flash", displayName: "Gemini 1.5 Flash", description: "Fast model for high throughput", inputTokenLimit: 1048576, outputTokenLimit: 8192, supportedGenerationMethods: ["generateContent", "streamGenerateContent"] },
  { name: "models/gemini-pro", displayName: "Gemini Pro", description: "Previous generation model", inputTokenLimit: 32768, outputTokenLimit: 2048, supportedGenerationMethods: ["generateContent", "streamGenerateContent"] },
  { name: "models/glm-5", displayName: "GLM-5", description: "GLM-5 chat model via adapter", inputTokenLimit: 32768, outputTokenLimit: 8192, supportedGenerationMethods: ["generateContent", "streamGenerateContent"] },
];

const SUPPORTED_MODELS = [
  { id: "glm5", name: "GLM-5", object: "model", owned_by: "glm-free-api", description: "GLM-5 通用对话模型" },
];

setSignSecret(SIGN_SECRET);

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "*",
  };
}

function extractAPIKeys(request: IncomingMessage): string[] {
  const auth = (request.headers["authorization"] || request.headers["x-api-key"] || "") as string;
  if (!auth) return [];
  const bearerAuth = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7) : auth;
  return bearerAuth.split(",").map((t) => t.trim()).filter(Boolean);
}

async function verifyAPIKey(apiKey: string): Promise<boolean> {
  const val = await storage.get(`ak:${apiKey}`);
  return val !== null;
}

async function getTokenPool(): Promise<{ id: string; token: string }[]> {
  const list = await storage.list("rt:");
  const tokens: { id: string; token: string }[] = [];
  for (const key of list.keys) {
    const token = await storage.get(key.name);
    if (token) tokens.push({ id: key.name.replace("rt:", ""), token });
  }
  return tokens;
}

let tokenRoundRobinIndex = 0;

function selectTokenFromPool(tokens: { id: string; token: string }[]): string | null {
  if (tokens.length === 0) return null;
  const idx = tokenRoundRobinIndex % tokens.length;
  tokenRoundRobinIndex++;
  return tokens[idx].token;
}

async function authenticate(request: IncomingMessage): Promise<string> {
  const apiKeys = extractAPIKeys(request);
  if (apiKeys.length === 0) throw new Error("Missing Authorization header");

  let validKey = false;
  for (const apiKey of apiKeys) {
    if (await verifyAPIKey(apiKey)) {
      validKey = true;
      break;
    }
  }
  if (!validKey) throw new Error("Invalid API key");

  const pool = await getTokenPool();
  if (pool.length === 0) throw new Error("No refresh tokens available in pool");

  const token = selectTokenFromPool(pool);
  if (!token) throw new Error("Failed to select token from pool");
  return token;
}

function jsonResponse(data: any, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ code: -1, message, data: null }, status);
}

function sseResponse(stream: ReadableStream): Response {
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      ...corsHeaders(),
    },
  });
}

async function parseBody(request: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = "";
    request.on("data", (chunk) => body += chunk);
    request.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(e);
      }
    });
    request.on("error", reject);
  });
}

async function handleChatCompletions(request: IncomingMessage): Promise<Response> {
  const refreshToken = await authenticate(request);
  const body = await parseBody(request);

  if (!Array.isArray(body.messages)) throw new Error("messages must be an array");

  const { model, conversation_id: convId, messages, stream, tools, tool_choice } = body;
  if (stream) {
    const glmStream = await createCompletionStream(messages, refreshToken, model, convId, 0, tools);
    return sseResponse(glmStream);
  } else {
    const result = await createCompletion(messages, refreshToken, model, convId, 0, tools);
    return jsonResponse(result);
  }
}

async function handleClaudeMessages(request: IncomingMessage): Promise<Response> {
  const refreshToken = await authenticate(request);
  const body = await parseBody(request);

  if (!Array.isArray(body.messages)) throw new Error("messages must be an array");

  const { model, messages, system, stream, conversation_id: convId, tools } = body;
  const result = await createClaudeCompletion(model, messages, system, refreshToken, stream, convId, tools);
  if (stream && result instanceof ReadableStream) {
    return sseResponse(result);
  }
  return jsonResponse(result);
}

async function handleGeminiModels(): Promise<Response> {
  return jsonResponse({ models: GEMINI_MODELS });
}

async function handleGeminiGenerateContent(request: IncomingMessage, path: string): Promise<Response> {
  const refreshToken = await authenticate(request);
  const body = await parseBody(request);

  const modelMatch = path.match(/^\/v1beta\/models\/(.+):generateContent$/);
  const model = modelMatch ? modelMatch[1] : "gemini-pro";
  const { contents, systemInstruction, conversation_id: convId } = body;
  const result = await createGeminiCompletion(model, contents, systemInstruction, refreshToken, false, convId);
  return jsonResponse(result);
}

async function handleGeminiStreamGenerateContent(request: IncomingMessage, path: string): Promise<Response> {
  const refreshToken = await authenticate(request);
  const body = await parseBody(request);

  const modelMatch = path.match(/^\/v1beta\/models\/(.+):streamGenerateContent$/);
  const model = modelMatch ? modelMatch[1] : "gemini-pro";
  const { contents, systemInstruction, conversation_id: convId } = body;
  const result = await createGeminiCompletion(model, contents, systemInstruction, refreshToken, true, convId);
  if (result instanceof ReadableStream) {
    return sseResponse(result);
  }
  return jsonResponse(result);
}

async function handleImageGenerations(request: IncomingMessage): Promise<Response> {
  const refreshToken = await authenticate(request);
  const body = await parseBody(request);

  if (!isString(body.prompt)) throw new Error("prompt must be a string");
  const prompt = body.prompt;
  const responseFormat = defaultTo(body.response_format, "url");
  const assistantId = /^[a-z0-9]{24,}$/.test(body.model) ? body.model : undefined;
  const imageUrls = await generateImages(assistantId, prompt, refreshToken);

  const data = imageUrls.map((url: string) => ({ url }));
  return jsonResponse({ created: unixTimestamp(), data });
}

async function handleVideoGenerations(request: IncomingMessage): Promise<Response> {
  const refreshToken = await authenticate(request);
  const body = await parseBody(request);

  if (!isString(body.prompt)) throw new Error("prompt must be a string");
  const { model, conversation_id: convId, prompt, image_url: imageUrl, video_style: videoStyle = "", emotional_atmosphere: emotionalAtmosphere = "", mirror_mode: mirrorMode = "", audio_id: audioId } = body;

  const validStyles = ["卡通3D", "黑白老照片", "油画", "电影感"];
  const validEmotions = ["温馨和谐", "生动活泼", "紧张刺激", "凄凉寂寞"];
  const validMirrors = ["水平", "垂直", "推近", "拉远"];
  if (videoStyle && !validStyles.includes(videoStyle)) throw new Error(`video_style must be one of ${validStyles.join("/")}`);
  if (emotionalAtmosphere && !validEmotions.includes(emotionalAtmosphere)) throw new Error(`emotional_atmosphere must be one of ${validEmotions.join("/")}`);
  if (mirrorMode && !validMirrors.includes(mirrorMode)) throw new Error(`mirror_mode must be one of ${validMirrors.join("/")}`);

  const data = await generateVideos(model, prompt, refreshToken, { imageUrl: imageUrl || "", videoStyle, emotionalAtmosphere, mirrorMode, audioId: audioId || "" }, convId);
  return jsonResponse({ created: unixTimestamp(), data });
}

async function handleModels(): Promise<Response> {
  return jsonResponse({ data: SUPPORTED_MODELS });
}

async function handleTokenCheck(request: IncomingMessage): Promise<Response> {
  const refreshToken = await authenticate(request);
  const live = await getTokenLiveStatus(refreshToken);
  return jsonResponse({ live });
}

async function handleAdminAPIKey(request: IncomingMessage): Promise<Response> {
  const adminKey = request.headers["x-admin-key"] as string || "";
  if (env.ADMIN_KEY && adminKey !== env.ADMIN_KEY) {
    return errorResponse("Unauthorized: invalid admin key", 401);
  }

  if (request.method === "POST") {
    const body = await parseBody(request);
    const apiKey = body.api_key;
    if (!apiKey) return errorResponse("Missing api_key", 400);
    await storage.put(`ak:${apiKey}`, "1");
    return jsonResponse({ success: true, message: "API key added successfully" });
  }

  if (request.method === "GET") {
    const list = await storage.list("ak:");
    const keys = list.keys.map((k) => ({ api_key: k.name.replace("ak:", "") }));
    return jsonResponse({ keys });
  }

  if (request.method === "DELETE") {
    const body = await parseBody(request);
    const apiKey = body.api_key;
    if (!apiKey) return errorResponse("Missing api_key", 400);
    await storage.delete(`ak:${apiKey}`);
    return jsonResponse({ success: true, message: "API key deleted successfully" });
  }

  return errorResponse("Method not allowed", 405);
}

async function handleAdminToken(request: IncomingMessage): Promise<Response> {
  const adminKey = request.headers["x-admin-key"] as string || "";
  if (env.ADMIN_KEY && adminKey !== env.ADMIN_KEY) {
    return errorResponse("Unauthorized: invalid admin key", 401);
  }

  if (request.method === "POST") {
    const body = await parseBody(request);
    const refreshToken = body.refresh_token;
    if (!refreshToken) return errorResponse("Missing refresh_token", 400);
    const id = body.id || `tk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await storage.put(`rt:${id}`, refreshToken);
    return jsonResponse({ success: true, message: "Token added to pool", id });
  }

  if (request.method === "GET") {
    const pool = await getTokenPool();
    return jsonResponse({ tokens: pool.map((t) => ({ id: t.id, token_preview: t.token.slice(0, 8) + "****" + t.token.slice(-4) })) });
  }

  if (request.method === "DELETE") {
    const body = await parseBody(request);
    const id = body.id;
    if (!id) return errorResponse("Missing id", 400);
    await storage.delete(`rt:${id}`);
    return jsonResponse({ success: true, message: "Token removed from pool" });
  }

  return errorResponse("Method not allowed", 405);
}

async function handleAdminTokenCheck(request: IncomingMessage): Promise<Response> {
  const adminKey = request.headers["x-admin-key"] as string || "";
  if (env.ADMIN_KEY && adminKey !== env.ADMIN_KEY) {
    return errorResponse("Unauthorized: invalid admin key", 401);
  }

  const body = await parseBody(request);
  const id = body.id;
  if (!id) return errorResponse("Missing id", 400);

  const refreshToken = await storage.get(`rt:${id}`);
  if (!refreshToken) return errorResponse("Token not found", 404);

  const live = await getTokenLiveStatus(refreshToken);
  return jsonResponse({ id, live });
}

function responseToNodeResponse(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  for (const [key, value] of response.headers) {
    if (key.toLowerCase() !== "transfer-encoding") {
      res.setHeader(key, value);
    }
  }
  
  const body = response.body;
  if (body) {
    const reader = body.getReader();
    const pump = () => {
      reader.read().then(({ done, value }) => {
        if (!done) {
          res.write(Buffer.from(value));
          pump();
        } else {
          res.end();
        }
      });
    };
    pump();
  } else {
    res.end();
  }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  try {
    let response: Response;

    if (path === "/" && req.method === "GET") {
      response = new Response(WELCOME_HTML, { headers: { "Content-Type": "text/html", ...corsHeaders() } });
    } else if (path === "/admin" && req.method === "GET") {
      response = new Response(getAdminPanelHTML(), { headers: { "Content-Type": "text/html", ...corsHeaders() } });
    } else if (path === "/v1/chat/completions" && req.method === "POST") {
      response = await handleChatCompletions(req);
    } else if (path === "/v1/messages" && req.method === "POST") {
      response = await handleClaudeMessages(req);
    } else if (path === "/v1beta/models" && req.method === "GET") {
      response = await handleGeminiModels();
    } else if (path.match(/^\/v1beta\/models\/[^:]+:generateContent$/) && req.method === "POST") {
      response = await handleGeminiGenerateContent(req, path);
    } else if (path.match(/^\/v1beta\/models\/[^:]+:streamGenerateContent$/) && req.method === "POST") {
      response = await handleGeminiStreamGenerateContent(req, path);
    } else if (path === "/v1/images/generations" && req.method === "POST") {
      response = await handleImageGenerations(req);
    } else if (path === "/v1/videos/generations" && req.method === "POST") {
      response = await handleVideoGenerations(req);
    } else if (path === "/v1/models" && req.method === "GET") {
      response = await handleModels();
    } else if (path === "/ping" && req.method === "GET") {
      response = new Response("pong", { headers: corsHeaders() });
    } else if (path === "/token/check" && req.method === "POST") {
      response = await handleTokenCheck(req);
    } else if (path === "/admin/apikey") {
      response = await handleAdminAPIKey(req);
    } else if (path === "/admin/token") {
      response = await handleAdminToken(req);
    } else if (path === "/admin/token/check" && req.method === "POST") {
      response = await handleAdminTokenCheck(req);
    } else {
      const message = `[请求有误]: 正确请求为 POST -> /v1/chat/completions，当前请求为 ${req.method} -> ${path} 请纠正`;
      response = errorResponse(message, 404);
    }

    responseToNodeResponse(res, response);
  } catch (err: any) {
    console.error(err);
    const errorResp = errorResponse(err.message || "Internal error", 500);
    responseToNodeResponse(res, errorResp);
  }
}

const server = createServer(handleRequest);

server.listen(PORT, () => {
  console.log(`🚀 GLM-Free-API Server running at http://localhost:${PORT}`);
  console.log(`📖 Admin panel: http://localhost:${PORT}/admin`);
  console.log(`🔑 Default admin key: ${ADMIN_KEY}`);
  console.log(`💡 To change settings, set env vars: ADMIN_KEY, SIGN_SECRET, PORT`);
});
