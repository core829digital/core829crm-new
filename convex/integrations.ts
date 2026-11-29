import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { notify } from "./notify";
import { signWebhook } from "./lib/webhookSignature";

/**
 * Integrazioni con il resto dell'ecosistema CORE829.
 *
 * 1. Siti → CRM: il portale (portal.core829.net) inoltra, firmata, ogni richiesta arrivata da core829.net,
 *    dalle landing (e-commerce, cyber) e dalle prenotazioni. Diventa un lead «New» con fonte «Web · <servizio>»
 *    (filtrabile nell'elenco). Se esiste già un lead aperto con la stessa email, la richiesta si aggiunge
 *    alle sue note invece di creare un doppione.
 * 2. CRM → portale: quando un lead passa a «Won», la trattativa parte da sola verso il portale
 *    (/integrations/b2b/deals, vedi docs/B2B.md del portale), che crea il cliente e avvisa l'amministrazione.
 *
 * Variabili (npx convex env set):
 *  - SITE_LEADS_SECRET: segreto whsec_… condiviso con il portale (CRM_LEADS_SECRET là). Senza, l'ingresso rifiuta tutto.
 *  - PORTAL_B2B_DEALS_URL: https://<deployment-portale>.convex.site/integrations/b2b/deals
 *  - B2B_WEBHOOK_SECRET: lo stesso segreto impostato nel portale. Senza URL o segreto l'invio non parte (solo log).
 */

const OPEN_STATUSES_EXCLUDED = new Set(["Won", "Lost"]);
const clip = (s: string | undefined, max: number) => (s ?? "").replace(/\s+$/g, "").slice(0, max);

export const receiveSiteLead = internalMutation({
  args: {
    eventId: v.string(),
    name: v.string(),
    email: v.string(),
    company: v.optional(v.string()),
    service: v.optional(v.string()),
    message: v.string(),
    locale: v.optional(v.string()),
    origin: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ status: "created" | "appended" | "duplicate" }> => {
    const seen = await ctx.db
      .query("integrationEvents")
      .withIndex("by_eventId", (q) => q.eq("eventId", args.eventId))
      .unique();
    if (seen) return { status: "duplicate" };
    await ctx.db.insert("integrationEvents", { eventId: args.eventId, type: "site.lead", receivedAt: Date.now() });

    const email = args.email.trim().toLowerCase();
    const service = clip(args.service, 100) || "Non indicato";
    const today = new Date().toISOString().split("T")[0];
    const block = [
      `— Richiesta dal web (${today}${args.origin ? ` · ${args.origin}` : ""}${args.locale ? ` · lingua ${args.locale}` : ""})`,
      `Servizio: ${service}`,
      clip(args.message, 4000),
    ].join("\n");

    const candidates = await ctx.db
      .query("leads")
      .withIndex("by_email", (q) => q.eq("email", email))
      .take(20);
    const open = candidates.find((l) => !OPEN_STATUSES_EXCLUDED.has(l.leadStatus));
    if (open) {
      const notes = `${open.notes ? `${open.notes}\n\n` : ""}${block}`.slice(-20000);
      await ctx.db.patch(open._id, { notes, lastTouchDate: today });
      await notify(ctx, {
        type: "lead_web_request",
        title: "Nuova richiesta da un lead esistente",
        message: `${open.leadName} (${open.company || "—"}) — ${service}`,
        link: "/",
      });
      return { status: "appended" };
    }

    await ctx.db.insert("leads", {
      leadName: clip(args.name, 200) || email,
      company: clip(args.company, 200),
      email,
      phone: "",
      source: `Web · ${service}`,
      setterName: "",
      closerName: "",
      leadStatus: "New",
      dateCreated: today,
      offerMade: false,
      depositAmount: 0,
      totalDealValue: 0,
      cashCollected: 0,
      refundClawbackAmount: 0,
      commissionPercent: 0,
      earnings: 0,
      lastTouchDate: today,
      notes: block,
    });
    await notify(ctx, {
      type: "lead_created",
      title: "Nuovo lead dal web",
      message: `${clip(args.name, 120)}${args.company ? ` (${clip(args.company, 120)})` : ""} — ${service}`,
      link: "/",
    });
    return { status: "created" };
  },
});

export const wonDealPayload = internalQuery({
  args: { leadId: v.id("leads") },
  handler: async (ctx, args) => {
    const lead = await ctx.db.get(args.leadId);
    if (!lead || lead.leadStatus !== "Won" || !lead.email) return null;
    const notes = [
      lead.source ? `Fonte: ${lead.source}` : "",
      lead.totalDealValue ? `Valore trattativa: ${lead.totalDealValue}` : "",
      lead.notes ? lead.notes.slice(-3000) : "",
    ]
      .filter(Boolean)
      .join("\n");
    return {
      dealId: `lead_${lead._id}`,
      client: {
        displayName: lead.company || lead.leadName,
        contactName: lead.leadName,
        email: lead.email,
        ...(lead.phone ? { phone: lead.phone } : {}),
        ...(lead.website ? { website: lead.website } : {}),
        packageType: "standard",
      },
      ...(notes ? { notes } : {}),
      ...(lead.closerName || lead.setterName ? { salesAgent: lead.closerName || lead.setterName } : {}),
    };
  },
});

/** Invia al portale la trattativa vinta. Ritenta 3 volte (1, 5, 30 minuti); il portale ignora i doppioni. */
export const sendWonDeal = internalAction({
  args: { leadId: v.id("leads"), attempt: v.optional(v.number()) },
  handler: async (ctx, args): Promise<null> => {
    const url = (process.env.PORTAL_B2B_DEALS_URL ?? "").trim();
    const secret = (process.env.B2B_WEBHOOK_SECRET ?? "").trim();
    if (!url.startsWith("https://") || !secret.startsWith("whsec_")) {
      console.warn("sendWonDeal: PORTAL_B2B_DEALS_URL o B2B_WEBHOOK_SECRET non impostati, trattativa non inviata al portale");
      return null;
    }
    const payload = await ctx.runQuery(internal.integrations.wonDealPayload, { leadId: args.leadId });
    if (!payload) return null;
    const body = JSON.stringify(payload);
    // id stabile per trattativa: se il portale l'ha già ricevuta risponde "duplicate" senza rifare nulla
    const id = `deal_${String(args.leadId).replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 100)}`;
    const attempt = args.attempt ?? 0;
    let ok = false;
    try {
      const headers = await signWebhook({ secret, id, body, nowMs: Date.now() });
      const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(10000) });
      ok = res.ok;
      if (!ok) console.error("sendWonDeal: risposta del portale", res.status);
    } catch (e) {
      console.error("sendWonDeal: invio non riuscito", e instanceof Error ? e.name : "errore");
    }
    if (!ok && attempt < 3) {
      const delays = [60_000, 5 * 60_000, 30 * 60_000];
      await ctx.scheduler.runAfter(delays[attempt], internal.integrations.sendWonDeal, { leadId: args.leadId, attempt: attempt + 1 });
    }
    return null;
  },
});
