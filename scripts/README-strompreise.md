# Zentraler EBST-Strompreis-Cache – Jahreswechsel

## Tarifbasis und Gültigkeit

- TIWAG: Produkt **comfort privat**, aktuelles offizielles Produkt-/Preisblatt; Brutto-Arbeitspreis.
- TINETZ: **normaler variabler Arbeitspreis + Netzverlustentgelt** laut offiziellem Netzpreisblatt, 20 % Umsatzsteuer. Standardmäßig Netzebene **7.2**, im EBST-Node alternativ 7.1 wählbar. Kein pauschaler Vergleichswert, keine Fixkosten, Stromabgaben oder SNAP/WiNAP-Zeitvergünstigung; Zusatzkosten bleiben wie bisher separat konfigurierbar. Netzrechnung und Vertragsprodukt prüfen.
- TIWAG-Einspeisung: ausschließlich Quartalspreis des Altprodukts bis 100 kWp (Verträge vor 04.11.2026), nicht das viertelstündliche flex PV und nicht das ältere Produkt bis 10 kWp.
- Der TINETZ-Index wird jährlich automatisch auf passende Preisblätter für das aktuelle/nächste Jahr geprüft; die PDF-Zeilen für 7.1/7.2 und Netzverluste werden explizit geprüft. Vorab bestätigte Jahrestarife stehen im Cache und gelten erst ab 1. Jänner, 00:00 Uhr Europe/Vienna. Das 2027-Blatt ist zusätzlich als geprüfte Rückfallebene in der Quellenkonfiguration enthalten.
- Offizielle 2027-Werte: 7.2 = (6,66 + 0,514) × 1,20 = **8,609 ct/kWh brutto**; 7.1 = (3,59 + 0,514) × 1,20 = **4,925 ct/kWh brutto**. Quelle: https://www.tinetz.at/infobereich/allgemeines/entgelte/

## Status und Kompatibilität

Bestehende vier Ausgänge, Topics, numerische Werte und Kontextvariablen bleiben erhalten. Gelb bedeutet Fallback bzw. nicht aktuell bestätigte Werte (fehlendes Tarifjahr/PV-Quartal oder keine erfolgreiche Quellenprüfung innerhalb von 72 h für Energie/PV). Bei fehlendem neuen PV-Quartal bleibt der letzte bekannte Wert verfügbar, eindeutig als veraltet gekennzeichnet. Die Netzentgelte werden unabhängig davon aktiviert. Preisänderungsdatum und Prüfdatum sind getrennt. Ausgang 4 enthält `staleActive`, Einzelstatus, Tarifjahr/-kategorie, Quellen und Prüfdatum; Ausgänge 1–3 enthalten zusätzlich `priceStale`. `allowFallback` steuert wie bisher die konfigurierten numerischen Ersatzwerte, nicht den letzten bekannten zentralen Cache. Der Knoten wird nur grün, wenn sämtliche aktiven Komponenten aktuell bestätigt sind.

## Tests

`node --test scripts/test-strompreise.mjs` (Node.js 24) prüft Kalendergrenzen, künftige Preise, unveränderte/fallweise fehlende Tarifdaten, getrennte PV-/Netz-Aktualisierung, Status und bestehende numerische Ausgänge. 

`node scripts/update-strompreise.mjs` führt eine lokale Aktualisierung des Cache aus. Für PDF-Auswertung müssen `curl` und `pdftotext` verfügbar sein. Der Workflow pinnt Ubuntu 24.04; PR-Prüfungen veröffentlichen keine Tarifdaten. Nur der Hauptbranch darf den produktiven Cache mit automatischen Commits aktualisieren. Falls der GitHub-Workflow wegen Inaktivität deaktiviert ist, muss er einmal in Actions wieder aktiviert werden.
