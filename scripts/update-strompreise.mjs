import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);

const ROOT = process.cwd();
const SOURCES_FILE = path.join(ROOT, "remote/data/strompreis-sources.json");
const CACHE_FILE = path.join(ROOT, "remote/data/strompreise.json");


const toNum = value => Number(String(value).replace(",", "."));
const validCt = value => Number.isFinite(value) && value > 0 && value <= 100;
const round3 = value => Math.round(value * 1000) / 1000;
const normalize = value => String(value || "")
    .normalize("NFKC")
    .replace(/[\u00A0\u202F\u2007]/g, " ")
    .replace(/[\u200B\u00AD]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const sourceList = value => Array.isArray(value) ? value.filter(Boolean) : (value ? [value] : []);

function findNumber(text, regex, group = 1) {
    const match = text.match(regex);
    if (!match) return null;
    const value = toNum(match[group]);
    return validCt(value) ? value : null;
}

export function parseEnergy(text, now = new Date()) {
    const t = normalize(text);
    if (!/comfort\s+privat/i.test(t)) throw new Error("TIWAG comfort privat nicht eindeutig erkannt");
    const effectiveDate = t.match(/gültig ab\s+(\d{1,2})\.\s*(Jänner|Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)\s+(20\d{2})/i);
    if (effectiveDate) {
        const months = { jänner: 1, januar: 1, februar: 2, märz: 3, april: 4, mai: 5, juni: 6,
            juli: 7, august: 8, september: 9, oktober: 10, november: 11, dezember: 12 };
        const key = Number(effectiveDate[3]) * 10000 + months[effectiveDate[2].toLowerCase()] * 100 + Number(effectiveDate[1]);
        const dateParts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Vienna", year: "numeric", month: "2-digit", day: "2-digit" })
            .formatToParts(now);
        const local = type => Number(dateParts.find(p => p.type === type).value);
        if (key > local("year") * 10000 + local("month") * 100 + local("day")) {
            throw new Error("TIWAG Preisblatt gilt erst in der Zukunft");
        }
    }

    // The dedicated official PDF gives two adjacent net/gross columns.
    // Prefer this precise product table instead of grabbing the first number.
    const officialPair = t.match(/Arbeitspreis\s*(?:Cent|ct)\s*\/\s*kWh\s+(\d{1,2}[,.]\d{1,3})\s+(\d{1,2}[,.]\d{1,3})/i);
    if (officialPair) {
        const netCt = toNum(officialPair[1]), valueCt = toNum(officialPair[2]);
        if (validCt(netCt) && validCt(valueCt) && Math.abs(valueCt - netCt * 1.2) <= 0.02) {
            return { valueCt, netCt, parser: "price-sheet-table" };
        }
        throw new Error("TIWAG Netto-/Brutto-Paar unplausibel");
    }

    // 1) Bevorzugt das reguläre Haushaltsprodukt "comfort privat".
    const comfortMatch = t.match(/comfort\s+privat([\s\S]{0,1600})/i);
    const comfort = comfortMatch ? comfortMatch[1] : "";

    if (comfort) {
        const comfortPatterns = [
            /Arbeitspreis[^0-9]{0,120}(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh[\s\S]{0,120}?(?:brutto|inkl\.?\s*(?:20\s*%\s*)?USt)/i,
            /Arbeitspreis[\s\S]{0,220}?(?:brutto|inkl\.?\s*(?:20\s*%\s*)?USt)[^0-9]{0,120}(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh/i,
            /Arbeitspreis[^0-9]{0,120}(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh/i
        ];

        for (const re of comfortPatterns) {
            const gross = findNumber(comfort, re);
            if (gross !== null) {
                const net = findNumber(
                    comfort,
                    /(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh[\s\S]{0,80}?exkl\.?\s*(?:20\s*%\s*)?USt/i
                );
                return { valueCt: gross, netCt: net, parser: "comfort-privat" };
            }
        }
    }

    // 2) Produkt-/Preisblatt-Tabelle: "Arbeitspreis Cent/kWh 9,80 11,76".
    //    Diese Darstellung ist auf dem offiziellen TIWAG-PDF besonders stabil.
    const tablePair = t.match(
        /Arbeitspreis[\s\S]{0,100}?(?:Cent|ct)\s*\/?\s*kWh[\s|:;,-]{0,60}(\d{1,2}[,.]\d{1,3})[\s|:;,-]+(\d{1,2}[,.]\d{1,3})/i
    );
    if (tablePair) {
        const net = toNum(tablePair[1]);
        const gross = toNum(tablePair[2]);
        if (validCt(net) && validCt(gross) && gross >= net) {
            return { valueCt: gross, netCt: net, parser: "price-sheet-table" };
        }
    }

    // 3) Explizites Netto-/Brutto-Paar.
    const pairPatterns = [
        /(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh\s*exkl\.?\s*(?:20\s*%\s*)?USt[\s\S]{0,100}?(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh\s*inkl\.?\s*(?:20\s*%\s*)?USt/i,
        /netto[\s\S]{0,100}?(\d{1,2}[,.]\d{1,3})[\s\S]{0,120}?brutto[\s\S]{0,100}?(\d{1,2}[,.]\d{1,3})/i
    ];

    for (const re of pairPatterns) {
        const m = t.match(re);
        if (!m) continue;
        const net = toNum(m[1]);
        const gross = toNum(m[2]);
        if (validCt(net) && validCt(gross) && gross >= net) {
            return { valueCt: gross, netCt: net, parser: "net-gross-pair" };
        }
    }

    // 4) Allgemeine Brutto-Schreibweisen.
    const grossPatterns = [
        /Arbeitspreis[\s\S]{0,180}?(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh[\s\S]{0,100}?(?:brutto|inkl\.?\s*(?:20\s*%\s*)?USt)/i,
        /(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh[\s\S]{0,80}?(?:brutto|inkl\.?\s*(?:20\s*%\s*)?USt)/i
    ];

    for (const re of grossPatterns) {
        const gross = findNumber(t, re);
        if (gross !== null) return { valueCt: gross, netCt: null, parser: "gross" };
    }

    // 5) Netto-Erkennung als letzter regulärer Weg; 20 % USt werden ergänzt.
    const netPatterns = [
        /Arbeitspreis[\s\S]{0,180}?(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh[\s\S]{0,100}?(?:netto|exkl\.?\s*(?:20\s*%\s*)?USt)/i,
        /(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh[\s\S]{0,80}?(?:netto|exkl\.?\s*(?:20\s*%\s*)?USt)/i
    ];

    for (const re of netPatterns) {
        const net = findNumber(t, re);
        if (net !== null) return { valueCt: round3(net * 1.2), netCt: net, parser: "net-plus-vat" };
    }

    throw new Error("TIWAG Energiepreis nicht gefunden");
}

// Calendar boundaries must follow Austrian local time, not UTC.
export function localPeriod(now = new Date()) {
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/Vienna", year: "numeric", month: "2-digit"
    }).formatToParts(now);
    const year = Number(parts.find(p => p.type === "year").value);
    const month = Number(parts.find(p => p.type === "month").value);
    return { year, quarter: Math.floor((month - 1) / 3) + 1 };
}

// Explicit, verified annual tariff components. Never parse comparison figures
// from overview pages as if they were a marginal household rate.
export function gridSchedule(sources) {
    return (sources.gridTariffs || []).flatMap(record => {
        if (!Number.isInteger(record.year) || record.year < 2027 ||
            record.validFrom !== String(record.year) + "-01-01" ||
            !validCt(record.lossCt) || record.vatPercent !== 20 ||
            typeof record.sourceUrl !== "string" ||
            !record.sourceUrl.startsWith("https://www.tinetz.at/")) {
            throw new Error("Ungültiges TINETZ-Jahrestarifblatt");
        }
        return Object.entries(record.categories).map(([category, usageCt]) => {
            if (!["7.1", "7.2"].includes(category) || !validCt(usageCt)) {
                throw new Error("Ungültiger TINETZ-Netztarif: " + category);
            }
            const netCt = round3(usageCt + record.lossCt);
            return {
                year: record.year, validFrom: record.validFrom, category,
                usageCt, lossCt: record.lossCt, vatPercent: record.vatPercent,
                netCt, valueCt: round3(netCt * (1 + record.vatPercent / 100)),
                sourceUrl: record.sourceUrl, verifiedAt: record.verifiedAt,
                basis: "normaler Arbeitspreis + Netzverlustentgelt, brutto; ohne Fixkosten und zeitabhängige Rabatte"
            };
        });
    });
}

// The authoritative index lists the annual PDF. Restrict discovery to the
// actual TINETZ network price sheet and only the applicable/upcoming year.
export function discoverGridTariffUrls(html, indexUrl, year) {
    const urls = [];
    for (const match of String(html).matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
        let url;
        try { url = new URL(decodeHtmlEntities(match[1]), indexUrl); } catch { continue; }
        if (url.protocol !== "https:" || url.hostname !== "www.tinetz.at") continue;
        const file = url.pathname.match(/\/tinetz_preisblatt_netz_(20\d{2})\.pdf$/i);
        if (!file || ![year, year + 1].includes(Number(file[1]))) continue;
        urls.push({ year: Number(file[1]), url: url.href });
    }
    return [...new Map(urls.map(item => [item.year, item])).values()];
}

// pdftotext -layout retains the left-hand category table. Anchored row labels
// prevent the numbers in the adjacent NE 3–5 table or the SNAP/WiNAP row
// from being treated as standard variable rates.
export function parseGridTariffPdfText(text, expectedYear, sourceUrl, now = new Date()) {
    if (!/netto\s+ohne\s+gesetzliche\s+Umsatzsteuer/i.test(String(text)) ||
        !new RegExp("gültig ab\\s+0?1\\.0?1\\." + expectedYear + "\\b", "i").test(text)) {
        throw new Error("Gültigkeitsjahr oder Netto-Basis im TINETZ-Preisblatt nicht bestätigt");
    }
    let category, lossCt;
    const categories = {};
    for (const line of String(text).split(/\r?\n/)) {
        const heading = line.match(/^\s*(7\.[12])\s+(?:nicht\s+)?gemessene Leistung\b/i);
        if (heading) { category = heading[1]; continue; }
        const price = line.match(/^\s*Arbeitspreis:\s*(\d{1,2}[,.]\d{1,3})\s*Cent\s*\/\s*kWh/i);
        if (category && price && categories[category] === undefined) {
            categories[category] = toNum(price[1]); continue;
        }
        const loss = line.match(/^\s*Netzverlustentgelt für die Netzebene 7\s+(\d{1,2}[,.]\d{1,3})\s*Cent\s*\/\s*kWh/i);
        if (loss) { lossCt = toNum(loss[1]); category = undefined; }
    }
    if (!validCt(categories["7.1"]) || !validCt(categories["7.2"]) || !validCt(lossCt)) {
        throw new Error("Netzebene 7.1/7.2 oder Netzverlustentgelt nicht eindeutig gefunden");
    }
    return { year: expectedYear, validFrom: expectedYear + "-01-01", sourceUrl,
        verifiedAt: now.toISOString().slice(0, 10), vatPercent: 20, lossCt, categories };
}

async function fetchPublicFile(url, maxBytes, type) {
    const host = new URL(url).hostname;
    if (!["www.tinetz.at", "www.tiwag.at"].includes(host)) throw new Error("Unbekannte Tarifquelle");
    const directory = await fs.mkdtemp(path.join(tmpdir(), "ebst-source-"));
    const file = path.join(directory, "source");
    try {
        const { stdout } = await execFileAsync("curl", [
            "--fail", "--silent", "--show-error", "--location",
            "--proto", "=https", "--proto-redir", "=https",
            "--max-time", "25", "--max-filesize", String(maxBytes),
            "--header", "Accept: " + type, "--output", file,
            "--write-out", "%{url_effective}", url
        ], { timeout: 30000, maxBuffer: 1024 * 1024 });
        if (new URL(stdout.trim()).hostname !== host) throw new Error("Tarifquelle unerwartet weitergeleitet");
        const data = await fs.readFile(file);
        if (data.length > maxBytes) throw new Error("Tarifdatei zu groß");
        return data;
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

async function pdfToText(pdf) {
    if (pdf.subarray(0, 5).toString() !== "%PDF-") throw new Error("Kein PDF");
    const directory = await fs.mkdtemp(path.join(tmpdir(), "ebst-pdf-"));
    try {
        const file = path.join(directory, "tarif.pdf");
        await fs.writeFile(file, pdf);
        const { stdout } = await execFileAsync("pdftotext", ["-layout", file, "-"], {
            timeout: 15000, maxBuffer: 1024 * 1024
        });
        return stdout;
    } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

export async function loadGridTariffs(sources, now = new Date()) {
    const { year } = localPeriod(now);
    let links;
    try {
        const indexUrl = sources.gridTariffIndex;
        if (new URL(indexUrl).hostname !== "www.tinetz.at") throw new Error("Ungültige TINETZ-Quelle");
        const html = await fetchPublicFile(indexUrl, 2 * 1024 * 1024, "text/html");
        links = discoverGridTariffUrls(html.toString("utf8"), indexUrl, year);
        if (!links.length) throw new Error("Kein passendes TINETZ-Netzpreisblatt im Index");
    } catch (error) {
        console.warn("TINETZ Index nicht lesbar; bestätigte Jahrestarife bleiben erhalten:", error.message);
        return [];
    }
    const records = [];
    for (const link of links) {
        try {
            const pdf = await fetchPublicFile(link.url, 5 * 1024 * 1024, "application/pdf");
            records.push(parseGridTariffPdfText(await pdfToText(pdf), link.year, link.url, now));
            console.log("✓ TINETZ Jahres-Netztarif " + link.year + ": " + link.url);
        } catch (error) {
            console.warn("TINETZ Jahres-Netztarif " + link.year + " nicht bestätigt:", error.message);
        }
    }
    return records;
}

function mergeGridSchedules(previous, current) {
    const result = new Map();
    for (const row of [...(Array.isArray(previous) ? previous : []), ...current]) {
        if (!Number.isInteger(row?.year) || row.validFrom !== row.year + "-01-01" ||
            !["7.1", "7.2"].includes(row.category) || !validCt(row.usageCt) || !validCt(row.lossCt) ||
            row.vatPercent !== 20 || row.netCt !== round3(row.usageCt + row.lossCt) ||
            row.valueCt !== round3(row.netCt * 1.2) || !row.verifiedAt ||
            !String(row.sourceUrl || "").startsWith("https://www.tinetz.at/")) continue;
        const key = row.year + ":" + row.category;
        if (!result.has(key) || result.get(key).verifiedAt <= row.verifiedAt) result.set(key, row);
    }
    return [...result.values()].sort((a, b) => a.year - b.year || a.category.localeCompare(b.category));
}

export function parseFeedIn(text, now = new Date()) {
    let t = normalize(text);
    // Only the specific legacy quarterly product, not flex PV or the other legacy product.
    const heading = t.match(/TIWAG-Abnahmepreis bis 100\s*kWp/i);
    if (!heading) throw new Error("TIWAG PV-Altprodukt-Tabelle bis 100 kWp nicht gefunden");
    t = t.slice(heading.index + heading[0].length).split(/PV-Altprodukt bis 10\s*kWp/i)[0];
    const rows = [];

    const patterns = [
        { re: /Q\s*([1-4])\s*(\d{4})[^\d]{0,120}?(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh/gi, reversed: false },
        { re: /(\d{4})\s*Q\s*([1-4])[^\d]{0,120}?(\d{1,2}[,.]\d{1,3})\s*(?:Cent|ct)\s*\/?\s*kWh/gi, reversed: true }
    ];

    for (const item of patterns) {
        let m;
        while ((m = item.re.exec(t)) !== null) {
            const quarter = item.reversed ? Number(m[2]) : Number(m[1]);
            const year = item.reversed ? Number(m[1]) : Number(m[2]);
            const valueCt = toNum(m[3]);

            if (
                quarter >= 1 && quarter <= 4 &&
                year >= 2000 && year <= 2100 &&
                validCt(valueCt)
            ) {
                rows.push({ quarter, year, valueCt });
            }
        }
    }

    const unique = [...new Map(
        rows.map(row => [row.year + "-" + row.quarter + "-" + row.valueCt, row])
    ).values()];

    if (!unique.length) throw new Error("TIWAG PV-Einspeisepreis nicht gefunden");

    const { year: currentYear, quarter: currentQuarter } = localPeriod(now);
    const currentKey = currentYear * 4 + currentQuarter;
    const key = row => row.year * 4 + row.quarter;

    const selected =
        unique.find(row => row.year === currentYear && row.quarter === currentQuarter) ||
        unique.filter(row => key(row) <= currentKey).sort((a, b) => key(b) - key(a))[0];
    if (!selected) throw new Error("TIWAG PV: nur zukünftige Quartale veröffentlicht");

    return {
        valueCt: selected.valueCt,
        quarter: selected.quarter,
        year: selected.year,
        parser: "quarter-table"
    };
}

function decodeHtmlEntities(value) {
    return String(value || "")
        .replace(/&nbsp;|&#160;|&#xA0;/gi, " ")
        .replace(/&amp;/gi, "&")
        .replace(/&quot;/gi, "\"")
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&lt;/gi, "<")
        .replace(/&gt;/gi, ">")
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function htmlToText(html) {
    return normalize(
        decodeHtmlEntities(
            String(html || "")
                .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
                .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
                .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
                .replace(/<!--[\s\S]*?-->/g, " ")
                .replace(/<br\s*\/?>/gi, " ")
                .replace(/<\/(?:p|div|li|tr|td|th|h[1-6]|section|article)>/gi, " ")
                .replace(/<[^>]+>/g, " ")
        )
    );
}

export async function loadTextDirect(url) {
    const data = await fetchPublicFile(url, 5 * 1024 * 1024, "text/html,application/pdf,*/*");
    const text = data.subarray(0, 5).toString() === "%PDF-"
        ? normalize(await pdfToText(data))
        : htmlToText(data.toString("utf8"));
    if (text.length < 100 || /^Cookie-Information\b/i.test(text)) {
        throw new Error("Direktabruf: kein auswertbarer Tarifinhalt");
    }
    return text;
}

async function loadTextReader(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    const readerUrl = "https://r.jina.ai/" + url;

    try {
        const response = await fetch(readerUrl, {
            method: "GET",
            redirect: "follow",
            signal: controller.signal,
            headers: {
                "User-Agent": "EBST-Strompreis-Updater/2.0",
                "Accept": "text/plain,text/markdown;q=0.9,*/*;q=0.5",
                "Cache-Control": "no-cache"
            }
        });

        if (!response.ok) throw new Error("Reader HTTP " + response.status);

        const text = normalize(await response.text());
        if (text.length < 100) {
            throw new Error("Reader-Inhalt zu kurz (" + text.length + " Zeichen)");
        }

        return text;
    } finally {
        clearTimeout(timeout);
    }
}

async function loadTextBrowser(browser, url, attempt = 1) {
    const page = await browser.newPage({
        locale: "de-AT",
        userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"
    });

    try {
        const response = await page.goto(url, {
            waitUntil: "domcontentloaded",
            timeout: 60000
        });

        const status = response ? response.status() : 0;
        if (status >= 400) throw new Error("HTTP " + status);

        await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => {});
        await page.waitForTimeout(attempt === 1 ? 1800 : 3500);

        let body = "";
        try {
            body = normalize(await page.locator("body").innerText({ timeout: 15000 }));
        } catch {}

        if (body.length < 100) {
            const html = await page.content().catch(() => "");
            body = htmlToText(html);
        }

        if (body.length < 100) {
            throw new Error("Browserinhalt zu kurz (" + body.length + " Zeichen)");
        }

        return body;
    } finally {
        await page.close();
    }
}

async function readAndParse(browser, urls, parser, label) {
    const attempts = [];

    for (const url of sourceList(urls)) {
        // Strategie A: direkter HTTP-Abruf. Funktioniert auch dann, wenn JavaScript/Browser
        // durch Bot-Schutz oder leere DOM-Seiten behindert wird.
        try {
            const text = await loadTextDirect(url);
            const parsed = parser(text);
            console.log("✓ " + label + ": " + url + " (Direktabruf / " + (parsed.parser || "Parser") + ")");
            return { parsed, sourceUrl: url, fallback: false, transport: "direct" };
        } catch (err) {
            attempts.push(url + " [Direktabruf]: " + err.message);
            console.warn("⚠ " + label + ": " + url + ", Direktabruf: " + err.message);
        }

        // Strategie B: Text-Reader-Proxy. Er liest die offizielle Zielseite,
        // wenn deren Bot-Schutz GitHub Actions direkt blockiert.
        try {
            const text = await loadTextReader(url);
            const parsed = parser(text);
            console.log("✓ " + label + ": " + url + " (Reader / " + (parsed.parser || "Parser") + ")");
            return { parsed, sourceUrl: url, fallback: false, transport: "reader" };
        } catch (err) {
            attempts.push(url + " [Reader]: " + err.message);
            console.warn("⚠ " + label + ": " + url + ", Reader: " + err.message);
        }

        // Strategie C: Browser-Fallback mit zwei Versuchen.
        for (let attempt = 1; browser && attempt <= 2; attempt++) {
            try {
                const text = await loadTextBrowser(browser, url, attempt);
                const parsed = parser(text);
                console.log("✓ " + label + ": " + url + " (Browser / " + (parsed.parser || "Parser") + ")");
                return { parsed, sourceUrl: url, fallback: false, transport: "browser" };
            } catch (err) {
                attempts.push(url + " [Browser Versuch " + attempt + "]: " + err.message);
                console.warn("⚠ " + label + ": " + url + ", Browser Versuch " + attempt + ": " + err.message);
            }
        }
    }

    const error = new Error(label + ": keine Quelle erfolgreich. " + attempts.join(" | "));
    error.attempts = attempts;
    throw error;
}

// Preserve earlier valid numeric data when a source fails, but never refresh
// its verification time and never call a previous quarter current.
function retained(oldValue, oldUpdatedAt) {
    if (!oldValue || !validCt(oldValue.valueCt)) return null;
    return {
        ...oldValue,
        checkedAt: oldValue.checkedAt || oldUpdatedAt || null,
        fallback: true
    };
}

function checked(result, oldValue, oldUpdatedAt, now) {
    if (!result) return retained(oldValue, oldUpdatedAt);
    const { parser, ...parsed } = result.parsed;
    return {
        ...parsed,
        sourceUrl: result.sourceUrl,
        checkedAt: now.toISOString(),
        fallback: false
    };
}

export function buildCache({ old, sources, now = new Date(), energyResult, feedInResult }) {
    const { year, quarter } = localPeriod(now);
    const schedule = mergeGridSchedules(old?.gridSchedule, gridSchedule(sources));
    const category = sources.defaultGridCategory || "7.2";
    const active = schedule.find(row => row.year === year && row.category === category);
    const energy = checked(energyResult, old?.energy, old?.updatedAt, now);
    let feedIn = checked(feedInResult, old?.feedIn, old?.updatedAt, now);
    if (feedIn && (!Number.isInteger(Number(feedIn.year)) ||
        ![1, 2, 3, 4].includes(Number(feedIn.quarter)) ||
        Number(feedIn.year) * 4 + Number(feedIn.quarter) > year * 4 + quarter)) {
        // Never install a future-period price in the active cache.
        feedIn = retained(old?.feedIn, old?.updatedAt);
        if (feedIn && (!Number.isInteger(Number(feedIn.year)) ||
            ![1, 2, 3, 4].includes(Number(feedIn.quarter)) ||
            Number(feedIn.year) * 4 + Number(feedIn.quarter) > year * 4 + quarter)) feedIn = null;
    }
    // A cached current quarter is stronger evidence than an older page response.
    if (feedIn && old?.feedIn && validCt(old.feedIn.valueCt)) {
        const oldKey = Number(old.feedIn.year) * 4 + Number(old.feedIn.quarter);
        const newKey = Number(feedIn.year) * 4 + Number(feedIn.quarter);
        if (oldKey > newKey && oldKey <= year * 4 + quarter) {
            feedIn = retained(old.feedIn, old.updatedAt);
        }
    }
    const grid = active ? { ...active, fallback: false } : retained(old?.grid, old?.updatedAt);
    if (grid && !grid.year) {
        const match = String(grid.sourceUrl || "").match(/ab-(20\d{2})(?:\/|$)/);
        if (match) grid.year = Number(match[1]);
    }
    if (!energy && !grid && !feedIn) throw new Error("Keine gültigen Strompreise verfügbar");

    const sameValues = old && ["energy", "grid", "feedIn"].every(key => {
        const a = old[key], b = { energy, grid, feedIn }[key];
        return (a?.valueCt ?? null) === (b?.valueCt ?? null) &&
            (a?.netCt ?? null) === (b?.netCt ?? null) &&
            (a?.year ?? null) === (b?.year ?? null) &&
            (a?.quarter ?? null) === (b?.quarter ?? null);
    });
    return {
        schema: 1,
        updatedAt: sameValues ? old.updatedAt : now.toISOString(),
        lastCheckedAt: now.toISOString(),
        energy, grid, feedIn,
        gridSchedule: schedule
    };
}

async function main() {
    const sources = JSON.parse(await fs.readFile(SOURCES_FILE, "utf8"));
    let old = null;
    try { old = JSON.parse(await fs.readFile(CACHE_FILE, "utf8")); } catch {}
    const now = new Date();

    // A missing browser must not prevent the independent, date-effective grid tariff.
    let browser = null;
    try {
        const { chromium } = await import("playwright");
        browser = await chromium.launch({ headless: true });
    } catch (error) {
        console.warn("Browser nicht verfügbar; Direktabruf/Reader und Jahrestarif bleiben aktiv:", error.message);
    }

    const gridPromise = loadGridTariffs(sources, now);
    let results;
    try {
        results = await Promise.allSettled([
            readAndParse(browser, sources.energy, text => parseEnergy(text, now), "TIWAG Energiepreis"),
            readAndParse(browser, sources.feedIn, text => parseFeedIn(text, now), "TIWAG PV-Einspeisung")
        ]);
    } finally {
        if (browser) await browser.close().catch(error => console.warn("Browser schließen:", error.message));
    }
    for (const result of results) if (result.status === "rejected") {
        console.warn("Quelle nicht aktuell bestätigt; letzter Wert, sofern vorhanden:", result.reason.message);
    }

    const discovered = await gridPromise;
    const records = new Map((sources.gridTariffs || []).map(row => [row.year, row]));
    for (const row of discovered) records.set(row.year, row);
    const out = buildCache({
        old, sources: { ...sources, gridTariffs: [...records.values()] }, now,
        energyResult: results[0].status === "fulfilled" ? results[0].value : null,
        feedInResult: results[1].status === "fulfilled" ? results[1].value : null
    });

    console.log("Strompreise und Quellenstatus:", JSON.stringify(out, null, 2));
    await fs.mkdir(path.dirname(CACHE_FILE), { recursive: true });
    await fs.writeFile(CACHE_FILE, JSON.stringify(out, null, 2) + "\n", "utf8");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    await main();
}
