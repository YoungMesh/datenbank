# Aufgabenportal

Node.js, Express, PostgreSQL, Vanilla JS.

## Start
1. `npm install` (Node 18 oder neuer)
2. `.env.example` nach `.env` kopieren und ausfüllen
3. `npm start`

Tabellen und Migrationen werden beim Start angelegt. Schlägt eine Migration fehl, startet der Server nicht.
Die Umgebungsvariablen sind in `.env.example` beschrieben.

## Vor dem Update einer bestehenden Installation
- Datenbank sichern.
- Alle Nutzer müssen sich danach neu anmelden.
- Konten mit dem früheren Startpasswort `Becker2026!` können sich nicht mehr anmelden. Die Server-Logs nennen sie.
  Neues Passwort setzen (nach dem ersten Start):
  `DATABASE_URL=... NEUES_PASSWORT=... node scripts/passwort-setzen.js name@firma.de`

## E-Mail
Für Empfänger außer dir selbst braucht Resend eine verifizierte Domain (`MAIL_FROM`).
Erst danach `REQUIRE_EMAIL_VERIFICATION=true` setzen.

## Datenbank-Zertifikat (Render)
`DB_SSL_VERIFY=true` prüft das Zertifikat. Bei der externen Datenbank-URL zuerst testen.
Die interne URL verwendet in der Regel kein öffentlich prüfbares Zertifikat; dort auf `false` lassen.

## CSS
`public/tailwind.css` ist fertig gebaut. Nach neuen Tailwind-Klassen: `npm run build:css` und mitcommitten.

## Ereignisse
Keine Inline-Handler verwenden. `data-onclick="funktion(1, 'x')"` wird von `public/events.js` verarbeitet.

## Verhalten
- Vorgesetzte sehen unter „Meine Aufgaben“ erledigte Aufgaben der letzten 30 Tage; der Filter „Erledigt“,
  der Kalender und die Mitarbeiter-Ansicht laden alle.
- Änderungen an Aufgaben stehen in der Tabelle `aufgaben_verlauf`.
- Projekte (`public/projekte.js`) bieten eine eigene Aufgaben- und Kalenderintegration sowie Projektchats.
- Direktnachrichten (1:1-Mitarbeiterchat) und Projektchats (`public/chat.js`) unterstützen Dateiuploads bis 50 MB (`busboy`).

## Noch zu tun
- Angaben in `public/impressum.html` und `public/datenschutz.html` eintragen.
