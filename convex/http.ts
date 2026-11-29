import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { verifyWebhook } from "./lib/webhookSignature";

const http = httpRouter();
const MAX_BYTES = 16 * 1024;

/**
 * Richieste dai siti CORE829, inoltrate e FIRMATE dal portale (Standard Webhooks, segreto SITE_LEADS_SECRET).
 * Senza segreto l'endpoint rifiuta tutto (503). Ogni webhook-id si elabora una sola volta.
 */
http.route({
  path: "/integrations/site/leads",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const reply = (status: number, body: Record<string, unknown> = {}) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    const secret = process.env.SITE_LEADS_SECRET;
    if (!secret) return reply(503, { error: "not_configured" });

    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_BYTES) return reply(413, { error: "too_large" });
    const raw = await request.text();
    if (raw.length > MAX_BYTES) return reply(413, { error: "too_large" });

    const verification = await verifyWebhook({ secret, headers: request.headers, body: raw, nowMs: Date.now() });
    if (!verification.ok) return reply(401, { error: "unauthorized" });

    let data: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return reply(400, { error: "bad_request" });
      data = parsed as Record<string, unknown>;
    } catch {
      return reply(400, { error: "bad_request" });
    }
    const str = (x: unknown, max: number): string | undefined => (typeof x === "string" && x.trim() !== "" ? x.trim().slice(0, max) : undefined);
    const name = str(data.name, 200);
    const email = str(data.email, 320);
    const message = str(data.message, 5000);
    if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !message) return reply(400, { error: "bad_request" });

    const result = await ctx.runMutation(internal.integrations.receiveSiteLead, {
      eventId: verification.id,
      name,
      email,
      message,
      company: str(data.company, 200),
      service: str(data.service, 100),
      locale: str(data.locale, 10),
      origin: str(data.origin, 80),
    });
    return reply(200, { ok: true, status: result.status });
  }),
});

export default http;
