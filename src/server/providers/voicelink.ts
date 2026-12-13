import { getTelephonyCredentials } from "../twilioClient";

export interface VoiceLinkCallRequest {
  to: string;
  from: string;
  webhookUrl: string;
  streamUrl: string;
  assistantId: string;
  callRecordId: string;
  callerName?: string;
}

export interface VoiceLinkCallResponse {
  callId: string;
  status: string;
}

/**
 * VoiceLink India provider helper.
 * Kept separate from Twilio so existing Twilio outbound & /media-stream flows are untouched.
 *
 * Once you share the VoiceLink API docs (`LLMs.txt` from app.voicelink.co.in/documentation),
 * wire the exact REST endpoint, auth header, and WebSocket frame format here.
 */
export async function getVoiceLinkConfig(userId?: string) {
  const creds = await getTelephonyCredentials(userId);
  return {
    isVoiceLink: creds.provider === "voicelink",
    accountId: creds.accountSid || process.env.VOICELINK_ACCOUNT_ID || "",
    apiKey: creds.authToken || process.env.VOICELINK_API_KEY || "",
    phoneNumber: creds.phoneNumber || process.env.VOICELINK_PHONE_NUMBER || "",
    baseUrl: process.env.VOICELINK_BASE_URL || "https://app.voicelink.co.in/api",
  };
}

export async function createVoiceLinkOutboundCall(
  _req: VoiceLinkCallRequest,
  userId?: string,
): Promise<VoiceLinkCallResponse> {
  const cfg = await getVoiceLinkConfig(userId);
  if (!cfg.apiKey) {
    throw new Error("VoiceLink API key is not configured.");
  }

  throw new Error(
    "VoiceLink outbound endpoint schema not yet linked. Share VoiceLink's LLMs.txt / API docs from app.voicelink.co.in/documentation to complete the call trigger.",
  );
}
