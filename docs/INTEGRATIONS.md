# Integrazioni del CRM con l'ecosistema CORE829

## 1. Richieste dai siti → lead nel CRM

Ogni richiesta che arriva al portale (modulo di core829.net, landing e-commerce e cyber, prenotazioni di
bookings.core829.net) viene inoltrata dal portale, **firmata**, a:

`POST https://<deployment-crm>.convex.site/integrations/site/leads`

- Diventa un lead `New` con fonte **`Web · <servizio>`** (es. `Web · E-commerce`): si filtra per servizio dall'elenco lead.
- Se esiste già un lead aperto (non Won/Lost) con la stessa email, la richiesta si aggiunge alle sue note.
- Ogni messaggio (`webhook-id`) si elabora una sola volta. Arriva anche la notifica in-app.

## 2. Trattativa vinta → cliente nel portale

Quando un lead passa a **Won** (a mano o accettando un servizio), il CRM invia la trattativa al portale
(`/integrations/b2b/deals`, formato in `docs/B2B.md` del portale). Il portale crea il cliente «In avvio» e avvisa
l'amministrazione con il link per il contratto. Se il portale non risponde ritenta dopo 1, 5 e 30 minuti.

## Configurazione (una volta)

Segreti nel formato `whsec_` + base64 di 32 byte casuali: `echo "whsec_$(openssl rand -base64 32)"`.

| Dove | Variabile | Valore |
|---|---|---|
| CRM (Convex) | `SITE_LEADS_SECRET` | segreto A |
| Portale (Convex) | `CRM_LEADS_SECRET` | segreto A (lo stesso) |
| Portale (Convex) | `CRM_LEADS_URL` | `https://<deployment-crm>.convex.site/integrations/site/leads` |
| CRM (Convex) | `B2B_WEBHOOK_SECRET` | segreto B |
| Portale (Convex) | `B2B_WEBHOOK_SECRET` | segreto B (lo stesso) |
| CRM (Convex) | `PORTAL_B2B_DEALS_URL` | `https://<deployment-portale>.convex.site/integrations/b2b/deals` |

Poi `npx convex deploy` in entrambi i progetti. Senza variabili nulla si rompe: l'ingresso risponde 503 e l'invio
delle trattative viene solo registrato nei log.
