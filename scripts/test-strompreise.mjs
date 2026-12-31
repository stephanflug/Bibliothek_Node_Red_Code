import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import run from "../remote/functions/energie/strompreis-tiwag-tinetz.js";
import { localPeriod, gridSchedule, buildCache, parseFeedIn, parseEnergy, discoverGridTariffUrls, parseGridTariffPdfText } from "./update-strompreise.mjs";

const sources = JSON.parse(fs.readFileSync(new URL("../remote/data/strompreis-sources.json", import.meta.url)));
const before = new Date("2026-12-31T22:59:59Z");
const after = new Date("2026-12-31T23:00:00Z");
const old = {
    schema: 1, updatedAt: "2026-10-14T09:08:22.823Z",
    energy: { valueCt: 11.76, netCt: 9.8, sourceUrl: "https://www.tiwag.at/comfort" },
    grid: { valueCt: 8.66, sourceUrl: "https://www.tinetz.at/infobereich/allgemeines/netztarifaenderungen-ab-2026/" },
    feedIn: { valueCt: 15.31, year: 2026, quarter: 4, sourceUrl: "https://www.tiwag.at/privat/photovoltaik/tiwag-pv-einspeisung/" }
};
const energy = { parsed: { valueCt: 11.76, netCt: 9.8 }, sourceUrl: "https://www.tiwag.at/comfort" };
const pv = (year, quarter, valueCt) => ({ parsed: { year, quarter, valueCt },
    sourceUrl: "https://www.tiwag.at/privat/photovoltaik/einspeisung/flex-pv/" });
const seeded = { ...old, gridSchedule: gridSchedule(sources) };

async function nodeAt(t, now, data, config = {}, httpStatus = 200) {
    t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
    try {
        const status = [], values = new Map(), globals = new Map();
        const outputs = await run({
            msg: {}, node: { status: s => status.push(s) },
            flow: { set: (k, v) => values.set(k, v) },
            global: { set: (k, v) => globals.set(k, v) },
            config,
            httpRequest: async () => ({ statusCode: httpStatus, body: JSON.stringify(data) })
        });
        return { outputs, details: outputs[3].payload, status: status.at(-1), values, globals };
    } finally { t.mock.timers.reset(); }
}

test("Wiener Kalendergrenze statt UTC", () => {
    assert.deepEqual(localPeriod(before), { year: 2026, quarter: 4 });
    assert.deepEqual(localPeriod(after), { year: 2027, quarter: 1 });
});

test("offizielle Netzkomponenten, brutto ohne Fixkosten und Rabatt", () => {
    const schedule = gridSchedule(sources);
    const standard = schedule.find(x => x.year === 2027 && x.category === "7.2");
    const measured = schedule.find(x => x.year === 2027 && x.category === "7.1");
    assert.equal(standard.netCt, 7.174);
    assert.equal(standard.valueCt, 8.609);
    assert.equal(measured.netCt, 4.104);
    assert.equal(measured.valueCt, 4.925);
});

test("Updater: Netztarif aktiv ab Jänner, unabhängig vom PV- und Energie-Abruf", () => {
    const december = buildCache({ old, sources, now: before, energyResult: energy, feedInResult: pv(2026, 4, 15.31) });
    assert.equal(december.grid.valueCt, 8.66);
    const january = buildCache({ old: december, sources, now: after, energyResult: null, feedInResult: null });
    assert.equal(january.grid.year, 2027);
    assert.equal(january.grid.valueCt, 8.609);
    assert.equal(january.grid.fallback, false);
    assert.equal(january.feedIn.valueCt, 15.31);
    assert.equal(january.feedIn.year, 2026);
    assert.equal(january.feedIn.fallback, true);
    assert.equal(january.feedIn.checkedAt, december.feedIn.checkedAt);
    assert.equal(january.energy.checkedAt, december.energy.checkedAt);
    const noCache = buildCache({ old: null, sources, now: after });
    assert.equal(noCache.grid.valueCt, 8.609);
    assert.equal(noCache.feedIn, null);
});

test("Quartalsparser: alte Tabelle, keine zukünftigen Preise, keine flex-Preise", () => {
    const table = "TIWAG-Abnahmepreis bis 100 kWp Q1 2027 | 12,34 ct/kWh Q4 2026 | 15,31 ct/kWh";
    assert.equal(parseFeedIn(table, before).valueCt, 15.31);
    assert.equal(parseFeedIn(table, after).valueCt, 12.34);
    assert.throws(() => parseFeedIn("TIWAG-Abnahmepreis bis 100 kWp Q2 2027 | 9,00 ct/kWh", after));
    assert.throws(() => parseFeedIn("flex PV 5,00 ct/kWh Q1 2027 9,00 ct/kWh", after));
});

test("Updater: älteres Quartal ersetzt kein bereits bestätigtes neueres", () => {
    const jan = buildCache({ old, sources, now: after, energyResult: energy, feedInResult: pv(2027, 1, 12.34) });
    const result = buildCache({ old: jan, sources, now: new Date("2027-01-02T00:00:00Z"), energyResult: energy, feedInResult: pv(2026, 4, 15.31) });
    assert.equal(result.feedIn.valueCt, 12.34);
    assert.equal(result.feedIn.fallback, true);
    assert.equal(result.feedIn.checkedAt, jan.feedIn.checkedAt);
});

test("Node: vor Mitternacht kein 2027-Tarif, danach unabhängig von GitHub-Workflow", async t => {
    let result = await nodeAt(t, before, seeded);
    assert.equal(result.details.gridCt, 8.66);
    assert.equal(result.status.fill, "yellow");
    result = await nodeAt(t, after, seeded);
    assert.equal(result.details.gridCt, 8.609);
    assert.equal(result.details.grid.stale, false);
    assert.equal(result.details.feedInCt, 15.31);
    assert.equal(result.details.feedIn.stale, true);
    assert.equal(result.status.fill, "yellow");
    assert.equal(result.outputs[2].priceStale, true);
    assert.equal(result.details.totalCt, 20.369);
    result = await nodeAt(t, after, seeded, { gridCategory: "7.1" });
    assert.equal(result.details.gridCt, 4.925);
    assert.equal(result.details.grid.category, "7.1");
});

test("Node: alle bestätigten Werte grün, alte PV separat gelb", async t => {
    const current = buildCache({ old, sources, now: after, energyResult: energy, feedInResult: pv(2027, 1, 12.34) });
    let r = await nodeAt(t, after, current);
    assert.equal(r.status.fill, "green");
    assert.equal(r.details.staleActive, false);
    assert.equal(r.outputs[0].payload, 0.20369);
    assert.equal(r.outputs[1].payload, 20.369);
    assert.equal(r.outputs[2].payload, 12.34);
    const stalePV = buildCache({ old: current, sources, now: after, energyResult: energy, feedInResult: null });
    r = await nodeAt(t, after, stalePV);
    assert.equal(r.details.feedIn.stale, true);
    assert.equal(r.outputs[0].priceStale, false);
    assert.equal(r.outputs[2].priceStale, true);
    assert.equal(r.status.fill, "yellow");
    r = await nodeAt(t, after, stalePV, { feedInEnabled: false });
    assert.equal(r.status.fill, "green");
    assert.equal(r.outputs[2], null);
});

test("Node: unverifizierter Alt-Cache oder Ausfall bleibt gelb; alte Netzjahre nie grün", async t => {
    let r = await nodeAt(t, after, old);
    assert.equal(r.status.fill, "yellow");
    assert.equal(r.details.grid.stale, true);
    assert.equal(r.globals.get("strompreis_stale"), true);
    assert.equal(r.details.feedIn.stale, true);
    r = await nodeAt(t, after, null, {}, 503);
    assert.equal(r.details.fallbackActive, true);
    assert.equal(r.status.fill, "yellow");
    r = await nodeAt(t, new Date("2028-01-01T00:00:00Z"), seeded);
    assert.equal(r.details.grid.stale, true);
    assert.equal(r.status.fill, "yellow");
});

test("Node: nach drei Tagen ohne Bestätigung werden auch unveränderte Energie- und PV-Werte gelb", async t => {
    const current = buildCache({ old, sources, now: after, energyResult: energy, feedInResult: pv(2027, 1, 12.34) });
    const r = await nodeAt(t, new Date("2027-01-04T00:00:01Z"), current);
    assert.equal(r.details.energy.stale, true);
    assert.equal(r.details.feedIn.stale, true);
    assert.equal(r.details.grid.stale, false);
    assert.equal(r.status.fill, "yellow");
});

test("offizieller Index: nur passendes TINETZ-Netzpreisblatt, aktuelles und nächstes Jahr", () => {
    const html = '<a href="/uploads/tinetz_preisblatt_netz_2028.pdf?mod=42">Netz</a>' +
        '<a href="https://example.com/tinetz_preisblatt_netz_2027.pdf">Fremd</a>' +
        '<a href="/uploads/tinetz_preisblatt_netz_2026.pdf">Alt</a>' +
        '<a href="/uploads/tinetz_preisblatt_netzanschluss_2027.pdf">Falsch</a>';
    assert.deepEqual(discoverGridTariffUrls(html, sources.gridTariffIndex, 2027), [
        { year: 2028, url: "https://www.tinetz.at/uploads/tinetz_preisblatt_netz_2028.pdf?mod=42" }
    ]);
});

test("PDF-Layout: exakte NE 7-Zeilen trotz paralleler Spalten; falsches Jahr ablehnen", () => {
    const text = [
        "netto ohne gesetzliche Umsatzsteuer",
        "gültig ab 01.01.2027",
        " 7.1 gemessene Leistung                              Leistungspreis: 5,10 EUR/kW",
        "  Leistungspreis: pro Monat 5,79 EUR/kW               Arbeitspreis: 1,59 Cent/kWh",
        "   Arbeitspreis:                         3,59 Cent/kWh",
        "  Sommer-Nieder-Arbeitspreis (SNAP): 2,87 Cent/kWh",
        " 7.2 nicht gemessene Leistung",
        "   Grundpreis: pro Jahr 82,80 EUR",
        "   Arbeitspreis:                         6,66 Cent/kWh",
        "   Sommer-Nieder-Arbeitspreis (SNAP): 5,33 Cent/kWh",
        " Netzverlustentgelt für die Netzebene 7  0,514 Cent/kWh    Netzverlustentgelt für die Netzebene 3 0,086 Cent/kWh"
    ].join("\n");
    const row = parseGridTariffPdfText(text, 2027, sources.gridTariffs[0].sourceUrl, before);
    assert.deepEqual(row.categories, { "7.1": 3.59, "7.2": 6.66 });
    assert.equal(row.lossCt, 0.514);
    assert.throws(() => parseGridTariffPdfText(text, 2028, row.sourceUrl, after));
    assert.throws(() => parseGridTariffPdfText(text.replace("6,66 Cent/kWh", "unbekannt"), 2027, row.sourceUrl, before));
});

test("TIWAG-Preisblatt: exaktes Brutto-/Netto-Paar, kein zukünftiger Tarif", () => {
    const text = "Gültig ab 01. Dezember 2026 TIWAG comfort privat Energiepreis netto brutto Arbeitspreis Cent/kWh 12,80 15,36";
    assert.deepEqual(parseEnergy(text, before), { valueCt: 15.36, netCt: 12.8, parser: "price-sheet-table" });
    assert.throws(() => parseEnergy(text.replace("Dezember 2026", "Jänner 2027"), before));
    assert.throws(() => parseEnergy(text.replace("15,36", "18,36"), before));
});

test("2028 über neue Quelle vorab erkannt, dann auch bei Quellenausfall erhalten", () => {
    const source = { ...sources, gridTariffs: [...sources.gridTariffs, {
        ...sources.gridTariffs[0], year: 2028, validFrom: "2028-01-01",
        verifiedAt: "2027-12-20", lossCt: 0.5, categories: { "7.1": 4.0, "7.2": 7.0 }
    }] };
    const dec = buildCache({ old, sources: source, now: new Date("2027-12-31T22:59:59Z") });
    assert.equal(dec.grid.year, 2027);
    const jan = buildCache({ old: dec, sources, now: new Date("2027-12-31T23:00:00Z") });
    assert.equal(jan.grid.year, 2028);
    assert.equal(jan.grid.valueCt, 9.0);
});
