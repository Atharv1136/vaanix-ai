import dotenv from "dotenv";
// Load local environment config variables as the very first step
dotenv.config();

import express from "express";
import http from "http";
import path from "path";
import { existsSync, readdirSync } from "fs";
import WebSocket, { WebSocketServer } from "ws";

if (typeof (globalThis as any).WebSocket === "undefined") {
  (globalThis as any).WebSocket = WebSocket;
}

import { supabaseAdmin, getDefaultAssistantId, setDefaultAssistantId } from "./supabase";
import { getTelephonyCredentials } from "./twilioClient";

import { handleTwilioVoiceWebhook } from "./routes/twilioWebhook";
import { handleMediaStream } from "./mediaStream/handler";
import { handleTTSPreview } from "./routes/ttsPreview";
import {
  handleOutboundBatch,
  handleSingleOutboundCall,
  updatePublicBaseUrl,
} from "./routes/outbound";
import { handleEndCall } from "./routes/calls";
import { handleVoiceToken } from "./routes/voiceToken";
import { startScheduledJobsWorker } from "./actions/postCall";
import {
  authenticateApiKey,
  getAssistants,
  getAssistant,
  createAssistant,
  updateAssistant,
  deleteAssistant,
} from "./routes/assistants";
import {
  addPhoneNumber,
  syncPhoneNumbers,
  uploadKbDocument,
  getKbDocuments,
  deleteKbDocument,
} from "./routes/phoneAndKb";
import {
  handleGetQAs,
  handleGenerateQAs,
  handleSaveQA,
  handleDeleteQA,
  handleBulkSaveQAs,
} from "./routes/assistantQas";
import { voicePreviewRouter } from "./routes/voicePreview";
import {
  listVoxCpmVoices,
  isVoxCpmServiceHealthy,
  getVoxCpmHealth,
  getVoxCpmServiceUrl,
  setRuntimeVoxCpmUrl,
} from "./voxcpm";
import {
  handleBulkCampaignStart,
  handleBulkCampaignPause,
  handleBulkCampaignResume,
  handleBulkCampaignRetryFailed,
  handleBulkCallStatus,
} from "./routes/bulkCampaign";
import {
  handleGenerateCallSummary,
  handleTestAiKey,
  handleGetKeyPoolStats,
} from "./routes/analyticsRoutes";

import { requireUser } from "./middleware/auth";

const app = express();
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Dynamic tunnel URL detection
app.use((req, res, next) => {
  const host = req.headers.host;
  if (host && !host.includes("localhost") && !host.includes("127.0.0.1")) {
    updatePublicBaseUrl(`https://${host}`);
  }
  next();
});

// Express HTTP endpoints
app.post("/api/config/tunnel", (req, res) => {
  const { url } = req.body;
  if (url) {
    updatePublicBaseUrl(url);
    res.json({ success: true, url });
  } else {
    res.status(400).json({ error: "Missing url." });
  }
});

// Twilio Webhooks (public - called directly by Twilio carrier)
app.post("/webhooks/twilio/voice", handleTwilioVoiceWebhook);
app.post("/api/outbound/bulk/call-status", handleBulkCallStatus);

// Protected Client APIs
app.post("/api/voice-token", requireUser, handleVoiceToken);
app.post("/api/tts/preview", handleTTSPreview);
app.post("/api/outbound/start", requireUser, handleOutboundBatch);
app.post("/api/outbound/call", requireUser, handleSingleOutboundCall);
app.post("/api/outbound/bulk/start", requireUser, handleBulkCampaignStart);
app.post("/api/outbound/bulk/pause", requireUser, handleBulkCampaignPause);
app.post("/api/outbound/bulk/resume", requireUser, handleBulkCampaignResume);
app.post("/api/outbound/bulk/retry-failed", requireUser, handleBulkCampaignRetryFailed);
app.post("/api/calls/:id/end", requireUser, handleEndCall);

// Assistants API (protected by API Key)
app.get("/api/assistants", authenticateApiKey, getAssistants);
app.get("/api/assistants/:id", authenticateApiKey, getAssistant);
app.post("/api/assistants", authenticateApiKey, createAssistant);
app.patch("/api/assistants/:id", authenticateApiKey, updateAssistant);
app.delete("/api/assistants/:id", authenticateApiKey, deleteAssistant);

// Phone Numbers API
app.post("/api/phone-numbers", requireUser, addPhoneNumber);
app.post("/api/phone-numbers/sync", requireUser, syncPhoneNumbers);

// Knowledge Base API
app.post("/api/assistants/:assistantId/kb-upload", requireUser, uploadKbDocument);
app.get("/api/assistants/:assistantId/kb-documents", requireUser, getKbDocuments);
app.delete("/api/kb-documents/:id", requireUser, deleteKbDocument);

// Cached Q&As API
app.get("/api/assistants/:assistantId/qas", requireUser, handleGetQAs);
app.post("/api/assistants/:assistantId/qas/generate", requireUser, handleGenerateQAs);
app.post("/api/assistants/:assistantId/qas", requireUser, handleSaveQA);
app.post("/api/assistants/:assistantId/qas/bulk", requireUser, handleBulkSaveQAs);
app.delete("/api/qas/:id", requireUser, handleDeleteQA);

// Default Agent Settings API
app.get("/api/settings/default-agent", requireUser, async (req: any, res) => {
  try {
    const defaultId = await getDefaultAssistantId(req.userId);
    res.json({ default_assistant_id: defaultId });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/settings/default-agent", requireUser, async (req: any, res) => {
  try {
    const { assistant_id } = req.body;
    await setDefaultAssistantId(assistant_id || null, req.userId);
    res.json({ success: true, default_assistant_id: assistant_id });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Telephony BYOC Settings API (uses supabaseAdmin to avoid RLS/PK collisions)
app.get("/api/settings/telephony", requireUser, async (req: any, res) => {
  try {
    const creds = await getTelephonyCredentials(req.userId);
    res.json({
      telephony_provider: creds.provider,
      telephony_account_sid: creds.accountSid,
      telephony_auth_token: creds.authToken,
      telephony_phone_number: creds.phoneNumber,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/settings/telephony", requireUser, async (req: any, res) => {
  try {
    const userId = req.userId;
    const {
      telephony_provider = "twilio",
      telephony_account_sid = null,
      telephony_auth_token = null,
      telephony_phone_number = null,
    } = req.body || {};

    const payload = {
      telephony_provider,
      telephony_account_sid: telephony_account_sid?.trim() || null,
      telephony_auth_token: telephony_auth_token?.trim() || null,
      telephony_phone_number: telephony_phone_number?.trim() || null,
    };

    const db = supabaseAdmin as any;
    const { data: userRow } = await db
      .from("business_profiles")
      .select("id")
      .eq("user_id", userId)
      .maybeSingle();

    if (userRow) {
      const { error } = await db.from("business_profiles").update(payload).eq("id", userRow.id);
      if (error) throw error;
    } else {
      const { data: singletonRow } = await db
        .from("business_profiles")
        .select("id")
        .eq("id", 1)
        .maybeSingle();

      if (singletonRow) {
        const { error } = await db
          .from("business_profiles")
          .update({ user_id: userId, ...payload })
          .eq("id", 1);
        if (error) throw error;
      } else {
        const { error } = await db.from("business_profiles").insert({ user_id: userId, ...payload });
        if (error) throw error;
      }
    }

    // Keep app_settings (id=1) in sync if present so it never overrides with stale credentials
    try {
      await db.from("app_settings").update(payload).eq("id", 1);
    } catch {
      // ignore if app_settings doesn't have these columns
    }

    // Ensure phone_numbers table has the new number registered
    const cleanNumber = payload.telephony_phone_number;
    if (cleanNumber) {
      const { data: existingPhone } = await db
        .from("phone_numbers")
        .select("id")
        .eq("phone_number", cleanNumber)
        .eq("user_id", userId)
        .maybeSingle();

      if (!existingPhone) {
        const { data: firstAssistant } = await db
          .from("assistants")
          .select("id")
          .eq("user_id", userId)
          .limit(1)
          .maybeSingle();

        await db.from("phone_numbers").insert({
          label: `${telephony_provider.toUpperCase()} Outbound Line`,
          phone_number: cleanNumber,
          provider: telephony_provider,
          assistant_id: firstAssistant?.id || null,
          user_id: userId,
        });
      }
    }

    res.json({ success: true });
  } catch (err: any) {
    console.error("[Settings:Telephony] Save failed:", err);
    res.status(500).json({ error: err.message || "Failed to save telephony credentials" });
  }
});

// Health check route
app.get("/health", (_req, res) => {
  res.status(200).send("OK");
});

// Analytics + AI Key Pool routes
app.post("/api/analytics/call-summary/:callId", requireUser, handleGenerateCallSummary);
app.post("/api/analytics/test-key", requireUser, handleTestAiKey);
app.get("/api/analytics/key-pool-stats", requireUser, handleGetKeyPoolStats);

// Voice preview (no auth needed — just sample audio)
app.use(voicePreviewRouter);

// Custom cloned VoxCPM2 voices (scans Voices/*.pt)
app.get("/api/voices/custom", async (_req, res) => {
  const voices = listVoxCpmVoices();
  const serviceOnline = await isVoxCpmServiceHealthy();
  res.json({ voices, serviceOnline, serviceUrl: getVoxCpmServiceUrl() });
});

// Dynamic VoxCPM2 Colab/GPU URL (no .env restart needed)
app.get("/api/settings/voxcpm", requireUser, async (_req, res) => {
  const health = await getVoxCpmHealth();
  res.json({ url: getVoxCpmServiceUrl(), ...health });
});

app.post("/api/settings/voxcpm", requireUser, async (req, res) => {
  const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
  if (rawUrl && !/^https?:\/\//i.test(rawUrl)) {
    res.status(400).json({ error: "URL must start with http:// or https://" });
    return;
  }
  const activeUrl = setRuntimeVoxCpmUrl(rawUrl);
  const health = await getVoxCpmHealth();
  console.log(`[VoxCPM] Runtime URL updated to ${activeUrl} (online=${health.online})`);
  res.json({ url: activeUrl, ...health });
});

// ── Frontend Static Assets & SSR Page Proxy ──────────────────────────────
const staticDir = path.join(process.cwd(), ".output", "public");
if (existsSync(staticDir)) {
  app.use(express.static(staticDir));
}

function serveSpaFallback(res: express.Response) {
  const indexFile = path.join(staticDir, "index.html");
  if (existsSync(indexFile)) {
    return res.sendFile(indexFile);
  }

  const assetsDir = path.join(staticDir, "assets");
  let cssFile = "";
  let jsFile = "";

  try {
    if (existsSync(assetsDir)) {
      const files = readdirSync(assetsDir);
      cssFile = files.find((f) => f.startsWith("styles-") && f.endsWith(".css")) || "";
      jsFile = files.find((f) => f.startsWith("index-") && f.endsWith(".js")) || "";
    }
  } catch {}

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Vaanix AI Console</title>
  ${cssFile ? `<link rel="stylesheet" href="/assets/${cssFile}" />` : ""}
</head>
<body class="bg-background text-foreground antialiased">
  <div id="root"></div>
  ${jsFile ? `<script type="module" src="/assets/${jsFile}"></script>` : ""}
</body>
</html>`;

  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(200).send(html);
}

// Proxy all non-API GET requests to internal Nitro SSR server running on port 3001
app.use((req, res, next) => {
  if (req.method === "GET" && !req.path.startsWith("/api") && !req.path.startsWith("/webhooks")) {
    const headers = { ...req.headers };
    headers.host = "127.0.0.1:3001";

    const proxyReq = http.request(
      {
        host: "127.0.0.1",
        port: 3001,
        path: req.url,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        if (proxyRes.statusCode === 404) {
          return serveSpaFallback(res);
        }
        res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
        proxyRes.pipe(res, { end: true });
      }
    );
    proxyReq.on("error", (_err) => {
      serveSpaFallback(res);
    });
    req.pipe(proxyReq, { end: true });
    return;
  }
  next();
});

// Server bootstrap: Express listens directly on primary PORT (e.g. 10000 on Render / 3000 local)
// so WebSocket upgrade requests to /media-stream are handled natively without proxy drops.
const port = process.env.PORT || 3000;

const server = http.createServer(app);

// WebSocket server setup sharing the same HTTP port
const wss = new WebSocketServer({ noServer: true });

wss.on("connection", (ws) => {
  handleMediaStream(ws);
});

// Upgrade HTTP upgrade request for WebSocket media stream routing
server.on("upgrade", (request, socket, head) => {
  const pathname = new URL(request.url || "", `http://${request.headers.host}`).pathname;

  if (pathname === "/media-stream") {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit("connection", ws, request);
    });
  } else {
    socket.destroy();
  }
});

// Startup auto-cleanup: sanitize orphaned in_progress calls and stale campaigns
(async () => {
  try {
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    await (supabaseAdmin as any)
      .from("calls")
      .update({ outcome: "resolved", ended_at: new Date().toISOString() })
      .eq("outcome", "in_progress")
      .lt("started_at", fiveMinutesAgo);

    const { data: camps } = await (supabaseAdmin as any)
      .from("bulk_call_campaigns")
      .select("id, total_contacts, called_count")
      .eq("status", "running");

    if (camps) {
      for (const c of camps) {
        if (c.total_contacts > 0 && c.called_count >= c.total_contacts) {
          await (supabaseAdmin as any)
            .from("bulk_call_campaigns")
            .update({ status: "completed", completed_at: new Date().toISOString() })
            .eq("id", c.id);
        }
      }
    }
    console.log("[Server] Telephony state sanitized on boot.");
  } catch (err: any) {
    console.warn("[Server] Startup sanitation notice:", err.message);
  }
})();

// ── AI Key Health Check ────────────────────────────────────────────────────────
// Warn loudly at startup if no working AI provider keys are configured.
// This prevents the "brief connection difficulty" error from silently manifesting
// during live calls — instead it surfaces immediately in server logs.
(async () => {
  try {
    const { getCandidateKeys } = await import("./services/aiKeyPool");
    const keys = await getCandidateKeys();
    if (keys.length === 0) {
      console.error(
        "\n╔══════════════════════════════════════════════════════════════╗\n" +
        "║  ⚠️  WARNING: No AI Provider Keys configured!                ║\n" +
        "║  Calls will say \"brief connection difficulty\" and hang.      ║\n" +
        "║                                                              ║\n" +
        "║  Fix: Add one of these to your .env or Render dashboard:    ║\n" +
        "║    GROQ_API_KEY=gsk_...     (free, fastest — recommended)   ║\n" +
        "║    GEMINI_API_KEY=AIza...   (free 15 RPM)                   ║\n" +
        "║    TOGETHER_API_KEY=...     ($1 free credit)                ║\n" +
        "║    NVIDIA_API_KEY=nvapi-... (if you have a valid new key)   ║\n" +
        "║                                                              ║\n" +
        "║  Or add keys via dashboard: Settings → AI Provider Keys     ║\n" +
        "╚══════════════════════════════════════════════════════════════╝\n"
      );
    } else {
      console.log(`[Server] AI key pool ready: ${keys.length} key(s) available (first: ${keys[0].provider}/${keys[0].label})`);
    }
  } catch (err: any) {
    console.warn("[Server] AI key health check skipped:", err.message);
  }
})();

server.listen(port, () => {
  console.log(`[Server] CampusConnect persistent leg listening on port ${port}`);
  startScheduledJobsWorker();
});
