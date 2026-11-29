/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "./_generated/api";
import schema from "./schema";
import { signWebhook, verifyWebhook } from "./lib/webhookSignature";

const modules = import.meta.glob("./**/*.ts");
const SECRET = "whsec_" + btoa("chiave-di-prova-lunga-abbastanza-1234");

async function post(t: ReturnType<typeof convexTest>, body: Record<string, unknown>, opts: { id?: string; secret?: string } = {}) {
  const raw = JSON.stringify(body);
  const headers = await signWebhook({ secret: opts.secret ?? SECRET, id: opts.id ?? `evt_${Math.random().toString(36).slice(2)}`, body: raw, nowMs: Date.now() });
  return t.fetch("/integrations/site/leads", { method: "POST", headers, body: raw });
}

describe("firma", () => {
  it("firma e verifica sono compatibili (stesso standard del portale)", async () => {
    const headers = await signWebhook({ secret: SECRET, id: "evt_1", body: "{}", nowMs: Date.now() });
    const ok = await verifyWebhook({ secret: SECRET, headers: new Headers(headers), body: "{}", nowMs: Date.now() });
    expect(ok).toEqual({ ok: true, id: "evt_1" });
    const ko = await verifyWebhook({ secret: SECRET, headers: new Headers(headers), body: "{\"x\":1}", nowMs: Date.now() });
    expect(ko.ok).toBe(false);
  });
});

describe("siti → CRM", () => {
  beforeEach(() => vi.stubEnv("SITE_LEADS_SECRET", SECRET));
  afterEach(() => vi.unstubAllEnvs());

  it("crea un lead New con fonte Web · servizio, una sola volta per webhook-id", async () => {
    const t = convexTest(schema, modules);
    const body = { name: "Mario Rossi", email: "Mario@Rossi.it", company: "Rossi Srl", service: "E-commerce", message: "Vorrei un negozio online", locale: "it", origin: "core829.net" };
    const r1 = await post(t, body, { id: "evt_same" });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ status: "created" });
    const r2 = await post(t, body, { id: "evt_same" });
    expect(await r2.json()).toMatchObject({ status: "duplicate" });
    const leads = await t.run((ctx) => ctx.db.query("leads").collect());
    expect(leads).toHaveLength(1);
    expect(leads[0]).toMatchObject({ email: "mario@rossi.it", source: "Web · E-commerce", leadStatus: "New", company: "Rossi Srl" });
    expect(leads[0].notes).toContain("Vorrei un negozio online");
  });

  it("una nuova richiesta dello stesso contatto si aggiunge al lead aperto", async () => {
    const t = convexTest(schema, modules);
    await post(t, { name: "Anna", email: "anna@x.it", service: "SEO", message: "prima" });
    const r = await post(t, { name: "Anna", email: "anna@x.it", service: "Cybersecurity", message: "seconda" });
    expect(await r.json()).toMatchObject({ status: "appended" });
    const leads = await t.run((ctx) => ctx.db.query("leads").collect());
    expect(leads).toHaveLength(1);
    expect(leads[0].notes).toContain("prima");
    expect(leads[0].notes).toContain("Servizio: Cybersecurity");
  });

  it("rifiuta firme sbagliate, corpi non validi e funziona solo con il segreto", async () => {
    const t = convexTest(schema, modules);
    expect((await post(t, { name: "A", email: "a@b.it", message: "x" }, { secret: "whsec_" + btoa("altro-segreto-diverso") })).status).toBe(401);
    expect((await post(t, { name: "A", email: "non-email", message: "x" })).status).toBe(400);
    const plain = await t.fetch("/integrations/site/leads", { method: "POST", body: "{}" });
    expect(plain.status).toBe(401);
    vi.stubEnv("SITE_LEADS_SECRET", "");
    expect((await post(t, { name: "A", email: "a@b.it", message: "x" })).status).toBe(503);
  });
});

describe("CRM → portale", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("invia la trattativa vinta firmata al portale", async () => {
    vi.stubEnv("PORTAL_B2B_DEALS_URL", "https://portale.test/integrations/b2b/deals");
    vi.stubEnv("B2B_WEBHOOK_SECRET", SECRET);
    const calls: { url: string; headers: Headers; body: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, headers: new Headers(init.headers), body: String(init.body) });
      return new Response("{}", { status: 200 });
    });
    const t = convexTest(schema, modules);
    const leadId = await t.run((ctx) =>
      ctx.db.insert("leads", {
        leadName: "Mario Rossi", company: "Rossi Srl", email: "mario@rossi.it", phone: "+39 333", source: "Web · E-commerce", setterName: "", closerName: "Giulia",
        leadStatus: "Won", dateCreated: "2026-01-01", offerMade: true, depositAmount: 0, totalDealValue: 3000, cashCollected: 0, refundClawbackAmount: 0, commissionPercent: 0, earnings: 0,
      }),
    );
    await t.action(internal.integrations.sendWonDeal, { leadId });
    expect(calls).toHaveLength(1);
    const sent = JSON.parse(calls[0].body);
    expect(sent).toMatchObject({ client: { displayName: "Rossi Srl", contactName: "Mario Rossi", email: "mario@rossi.it", packageType: "standard" }, salesAgent: "Giulia" });
    const check = await verifyWebhook({ secret: SECRET, headers: calls[0].headers, body: calls[0].body, nowMs: Date.now() });
    expect(check.ok).toBe(true);
  });

  it("senza configurazione non invia nulla", async () => {
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    const t = convexTest(schema, modules);
    const leadId = await t.run((ctx) =>
      ctx.db.insert("leads", {
        leadName: "X", company: "", email: "x@y.it", phone: "", source: "", setterName: "", closerName: "", leadStatus: "Won", dateCreated: "2026-01-01",
        offerMade: false, depositAmount: 0, totalDealValue: 0, cashCollected: 0, refundClawbackAmount: 0, commissionPercent: 0, earnings: 0,
      }),
    );
    await t.action(internal.integrations.sendWonDeal, { leadId });
    expect(spy).not.toHaveBeenCalled();
  });
});
