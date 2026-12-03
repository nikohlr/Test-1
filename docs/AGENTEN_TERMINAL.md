# Agenten-Terminal (Samantha + Team)

Vollbild-Ansicht unter **`/terminal`**. Sie ist nach **Aufträgen** aufgebaut: Jeder Auftrag hat ein eigenes Panel. So siehst du am PC sofort, wo du gebraucht wirst, was gerade läuft und was erledigt ist.

- **Team-Leiste oben**: alle Mitarbeiter mit Status (arbeitet / frei / braucht dich). Ein Klick öffnet einen neuen Auftrag an diesen Mitarbeiter, `N` öffnet einen Auftrag an Samantha.
- **Filter**: Alle · **Braucht dich** · Läuft · Erledigt. Sortiert ist immer zuerst nach „braucht dich“, dann „läuft“, dann „erledigt“.
- **Auftrags-Panel**: Auftragstext, live mitlaufender Arbeitsstand, Schrittleiste („Schritt 49 · liest kontakt_b.jpg · 20:20 min“), Eingabe für Ergänzungen, Buttons **Los** und **Stopp**. Mit ⤢ wird das Panel groß, mit × verschwindet ein erledigter Auftrag aus der Übersicht.
- **Rückfrage**: Das Panel bekommt eine pulsierende **rote Leuchtumrandung**. Antwort-Buttons beantworten mit einem Klick, getippter Text geht auch. `F` springt zur nächsten offenen Frage. Die Zahl steht zusätzlich im Browser-Tab, optional kommt eine Benachrichtigung (🔔).
- **Darstellung**: Hell / Nacht, Schriftgröße A− / A+ (wird pro Gerät gemerkt)
- **Mehrere Geräte**: Updates gehen live per Server-Sent Events an alle offenen Terminals. Als App installierbar (PWA).

## Echte Agenten anbinden

1. In `server/.env` `AGENTS_INBOUND_TOKEN` setzen. Damit endet der Demo-Modus.
2. Agenten melden sich mit **einem** HTTP-Request-Typ (z. B. ein HTTP-Node in n8n):

```
POST /api/agents/inbound
Authorization: Bearer <AGENTS_INBOUND_TOKEN>
Content-Type: application/json
```

| `type`     | Felder                                                                      | Wirkung |
|------------|-----------------------------------------------------------------------------|---------|
| `register` | `agentId`, `name`, `role?`, `isLead?`, `webhookUrl?`, `avatarUrl?`           | Mitarbeiter anlegen/aktualisieren |
| `task`     | `agentId`, `taskId?`, `title?`, `instruction?`, `status?` (running/waiting/done/stopped/failed), `createdAt?`, `finishedAt?` (ISO-Zeit) | Auftrag anlegen oder Status setzen |
| `step`     | `agentId`, `taskId?`, `text`                                                | Schrittzähler +1, aktueller Schritt („liest kontakt_b.jpg“) |
| `progress` | `agentId`, `taskId?`, `text`                                                | Text an den laufenden Arbeitsstand anhängen |
| `message`  | `agentId`, `taskId?`, `text`                                                | Neuer Absatz/Ergebnis im Panel |
| `question` | `agentId`, `taskId?`, `text`, `options?` (max. 6)                           | Rote Markierung, bis du antwortest |
| `status`   | `agentId`, `status` (idle/working/waiting/error/offline)                    | Status des Mitarbeiters (z. B. offline) |
| `resolve`  | `agentId`, `taskId`, `note?`                                                | Offene Fragen schließen (z. B. anderswo beantwortet), Auftrag läuft weiter |

Bei `register` zusätzlich möglich: `stopWhen` (`any` / `waiting` / `never`: wann „Stopp“ angeboten wird) und `followUps` (`false`: nur Antworten auf Fragen, keine Ergänzungen).

Ohne `taskId` landet die Meldung beim zuletzt aktiven Auftrag des Agenten.

3. Was du im Terminal tust, wird an die `webhookUrl` des Agenten gePOSTet:
   `{ agentId, taskId, kind: "task" | "message" | "answer" | "stop", text, instruction, questionId, replyUrl }`.
   Der Agent antwortet direkt mit `{ "reply": "..." }` oder später über `/api/agents/inbound`.
   Optional wird `AGENTS_OUTBOUND_TOKEN` als Bearer-Token mitgeschickt.

Mitarbeiter können auch beim Start fest über `AGENTS_REGISTRY` (JSON) eingetragen werden, siehe `.env.example`.

## Dauerbetrieb ohne Vite

`npm run build`, dann den Server mit `node server/dist/index.js` starten und setzen:
`WEB_DIST_DIR=<pfad>/web/dist` (Server liefert die Oberfläche selbst aus), `AGENTS_STANDALONE=true` (`/` öffnet das Terminal),
`LISTEN_HOSTS=127.0.0.1,<Tailscale-IP>` (nur diese Adressen), `AGENTS_STATE_FILE=<pfad>` (Zustand außerhalb des Repos).
Ohne `DATABASE_URL` bleibt die Job-Warteschlange aus.

## Zugriff von Laptop/PC/Handy

- **Ohne `AGENTS_TERMINAL_TOKEN`** (Standard): Das Terminal funktioniert nur auf dem Rechner, auf dem der Server läuft (`http://localhost:5173/terminal`). Andere Geräte sehen nur einen Hinweis.
- **Mit `AGENTS_TERMINAL_TOKEN`** in `server/.env` (langer Zufallswert): Jedes Gerät gibt den Zugangscode einmal ein und bleibt 30 Tage angemeldet (HttpOnly-Cookie). Erst dann ist das Terminal im Netzwerk (`http://<IP>:5173/terminal`) oder über Tailscale nutzbar.
- Zehn falsche Codes pro Adresse sperren die Anmeldung für 15 Minuten.
- Der Vite-Proxy gibt die echte Absenderadresse weiter (`xfwd` in `web/vite.config.ts`). Ohne diese Einstellung sähe jedes Gerät für den Server wie „localhost“ aus.
- Im Demo-Modus (ohne `AGENTS_INBOUND_TOKEN`) nimmt `/api/agents/inbound` ebenfalls nur Meldungen von diesem Rechner an.
- Die übrigen Seiten der Kommunikationszentrale haben weiterhin kein echtes Login. Den Server deshalb nicht ungeschützt ins Internet stellen.

## Bedienung

- **Stopp** braucht einen zweiten Klick („Wirklich stoppen?“) innerhalb von 4 Sekunden.
- Solange die Maus über den Panels ist, bleibt ihre Reihenfolge stehen; neue Aufträge erscheinen dann hinten. Sobald die Maus die Panels verlässt, wird wieder sortiert.
- Ohne `webhookUrl` und außerhalb des Demo-Modus bekommt ein Agent nichts zugestellt; das Terminal zeigt das als Systemmeldung an, der Auftrag wird „Fehler“.
- Eine `taskId` gehört immer zu genau einem Agenten. Meldet ein anderer Agent dieselbe `taskId`, antwortet der Server mit 409.
