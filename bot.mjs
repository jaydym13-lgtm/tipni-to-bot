// =========================================================================
// 🤖 TIPNI TO! - TRVALÝ STAVOVÝ BACKEND DAEMON V2.6.0 (bot.mjs)
// =========================================================================
import admin from "firebase-admin";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import process from "process";
import http from "http";

import { PRAVIDLA_LIG } from "./rules.js";

// --- ⚙️ PROSTŘEDÍ A MULTI-LEAGUE KONFIGURACE ---
const SEZONA_ID = process.env.SEZONA_ID || "2026_2027";
const PORT = process.env.PORT || 8080;
const RAPIDAPI_KEY = process.env.RAPIDAPI_KEY || "";
const BOT_SECRET = process.env.BOT_SECRET || "";

// 🗺️ ČÍSELNÍK SOUTĚŽÍ PRO SPORTAPI7 (SOFASCORE DATA ENGINE)
const SOFASCORE_TOURNAMENTS = {
    "Chance Liga": { id: 49, seasonId: 96966, sport: "football", isUnique: false },
    "Premier League": { id: 1, seasonId: 96668, sport: "football", isUnique: false },
    "Tipsport Extraliga": { id: 109, seasonId: 96126, sport: "ice-hockey", isUnique: false },
    "Liga mistrů": { id: 7, seasonId: 96518, sport: "football", isUnique: true },
    "MS v hokeji": { id: 3, seasonId: 81043, sport: "ice-hockey", isUnique: true },
    "MS v hokeji U20": { id: 769, seasonId: 106218, sport: "ice-hockey", isUnique: true },
    "MS ve fotbale": { id: 16, seasonId: 96680, sport: "football", isUnique: true }
};

// Mapování ID pro statická grafická metadata z TheSportsDB (loga a stadiony)
const THESPORTSDB_LEAGUE_IDS = {
    "Chance Liga": "4631",
    "Premier League": "4328",
    "MS ve fotbale": "4429",
    "Tipsport Extraliga": "4923",
    "MS v hokeji": "4976",
    "Liga mistrů": "4480",
    "MS v hokeji U20": "5998"
};

// Seznam lig, které má bot v tomto běhu živě obsluhovat
const SEZNAM_LIG = (process.env.ACTIVE_LEAGUES || "Chance Liga,Premier League,Liga mistrů,MS ve fotbale,Tipsport Extraliga,MS v hokeji,MS v hokeji U20")
    .split(",")
    .map(l => l.trim())
    .filter(Boolean);

// Inicializace Cloudflare R2 Klienta přes AWS S3 SDK
const r2Client = new S3Client({
    region: "auto",
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID || "",
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || ""
    }
});
const BUCKET_NAME = process.env.R2_BUCKET_NAME || "tipni-to-data";

// --- 🔐 INICIALIZACE FIREBASE ADMIN SDK (FIRESTORE & REALTIME DATABASE) ---
admin.initializeApp({
    credential: admin.credential.cert("./service-account.json"),
    databaseURL: "https://tipni-to-default-rtdb.europe-west1.firebasedatabase.app"
});
const db = admin.firestore();
const rtdb = admin.database();

// --- 🧠 IN-MEMORY RAM STATE (Stavová paměť daemona) ---
const RAM_USERS_PROFILES = {}; 
const RAM_USERS_TIPS = {};     
const RAM_CENTRAL_MATCHES = {}; 
const RAM_GROUPS = {}; // 👥 RAM MEZIPAMĚŤ PRO SOUKROMÉ SKUPINY A MINILIGY 

// 📊 RAM MEZIPAMĚŤ KURZŮ (1-X-2)
const RAM_CENTRAL_ODDS = {};

// 🔒 DETERMINISTICKÉ ZÁMKY A PAMĚŤ OTISKŮ (0 zbytečných pulsů a zápisů)
let RAM_IS_SYNCING = false;
const RAM_LAST_DATA_SIGNATURES = {};
const RAM_LAST_SPY_SIGNATURES = {}; 

// 📡 RTDB MAJÁK & ECHO GUARD PAMĚŤ (Ochrana proti nekonečným smyčkám)
const RAM_LAST_SENT_PULSE_TS = {};
const RAM_LAST_PROCESSED_PULSE_TS = {};

async function cinkniRtdbMajakBot(leagueName, typ = "all") {
    try {
        const lKlic = String(leagueName || "").replace(/ /g, "_");
        const ts = Date.now();
        RAM_LAST_SENT_PULSE_TS[lKlic] = ts;
        await rtdb.ref(`system/leagues_pulse/${lKlic}`).set({
            ts: ts,
            source: "bot",
            type: typ,
            league: leagueName
        });
    } catch (err) {
        console.warn(`⚠️ RTDB Maják bot varování pro ${leagueName}:`, err.message);
    }
}

// 🏛️ RAM MEZIPAMĚŤ ŽEBŘÍČKŮ PRO GLOBÁLNÍ SÍŇ SLÁVY
const RAM_LEAGUE_LEADERBOARDS = {};
const RAM_LAST_POINTS_SIGNATURES = {};
const RAM_LEAGUES_META = {}; // ⚡ 0 FIRESTORE READS: Trvalá paměť nastavení a vítězů lig

// 🧮 AUTONOMNÍ VÝPOČET SEZÓNNÍ FORMY TÝMU Z RAM (0 API VOLÁNÍ)
function spoctiSezonniFormuTymu(tym, datumZapasuIso, allMatchesInLeague) {
    const tymNorm = String(tym || '').trim().toLowerCase();
    if (!tymNorm || tymNorm === 'neznámý') return [];

    const refMs = Date.parse(datumZapasuIso) || Date.now();

    const odehrane = Object.values(allMatchesInLeague).filter(z => {
        const dNorm = String(z.domaci || '').trim().toLowerCase();
        const hNorm = String(z.hoste || '').trim().toLowerCase();
        const hralTym = (dNorm === tymNorm || hNorm === tymNorm);
        const jeDohrano = (z.vysledek_domaci !== undefined && z.vysledek_domaci !== null && z.apiStatus === "FINISHED");
        const zMs = Date.parse(z.datum);
        const jeDrive = !isNaN(zMs) && zMs < refMs;
        return hralTym && jeDohrano && jeDrive;
    });

    odehrane.sort((a, b) => (Date.parse(b.datum) || 0) - (Date.parse(a.datum) || 0));
    const poslednich5 = odehrane.slice(0, 5).reverse(); // 👈 Otočeno: vlevo starší -> vpravo nejnovější (poslední odehraný)
    if (poslednich5.length === 0) return [];

    return poslednich5.map(z => {
        const dNorm = String(z.domaci || '').trim().toLowerCase();
        const jeDoma = (dNorm === tymNorm);
        const gDom = parseInt(z.vysledek_domaci, 10);
        const gHos = parseInt(z.vysledek_hoste, 10);
        const gMy = jeDoma ? gDom : gHos;
        const gOni = jeDoma ? gHos : gDom;

        if (gMy > gOni) return 'V';
        if (gMy === gOni) {
            if (z.postup) {
                const vyhralNasPostup = (jeDoma && z.postup === 'domaci') || (!jeDoma && z.postup === 'hoste');
                return vyhralNasPostup ? 'VP' : 'PP';
            }
            return 'R';
        }
        return 'P';
    });
}

// =========================================================================
// 🌐 RAPIDAPI (SPORTAPI7) - KURZOVÝ ENGINE A PŘEKLADOVÁ MAPA ID
// =========================================================================

// 🗺️ RAM MAPA SOFASCORE ID -> { league, matchKey, domaci, hoste }
const RAM_EVENT_MAP = {};
const EVENT_MAP_R2_KEY = `sezony/${SEZONA_ID}/event_map.json`;
const ODDS_R2_KEY = `sezony/${SEZONA_ID}/central_odds.json`;

const PROCESSED_DAYS_R2_KEY = `sezony/${SEZONA_ID}/processed_odds_days.json`;
const RAM_PROCESSED_ODDS_DAYS = new Set();

async function nactiProcessedDaysZR2() {
    try {
        const res = await r2Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: PROCESSED_DAYS_R2_KEY }));
        const str = await res.Body.transformToString();
        const arr = JSON.parse(str);
        if (Array.isArray(arr)) {
            arr.forEach(d => RAM_PROCESSED_ODDS_DAYS.add(d));
            console.log(`🛡️ R2 TREZOR: Načteno ${RAM_PROCESSED_ODDS_DAYS.size} již odbavených dní kurzů.`);
        }
    } catch (e) {}
}

async function ulozProcessedDaysDoR2() {
    try {
        await r2Client.send(new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: PROCESSED_DAYS_R2_KEY,
            Body: JSON.stringify(Array.from(RAM_PROCESSED_ODDS_DAYS)),
            ContentType: "application/json"
        }));
    } catch (e) {
        console.error("❌ R2 TREZOR: Selhalo uložení odbavených dní kurzů:", e.message);
    }
}

function prevedZlomekNaKurz(fraction) {
    if (!fraction || typeof fraction !== 'string') return null;
    const parts = fraction.split('/');
    if (parts.length !== 2) return null;
    const num = parseFloat(parts[0]);
    const den = parseFloat(parts[1]);
    if (isNaN(num) || isNaN(den) || den === 0) return null;
    return parseFloat(((num / den) + 1).toFixed(2));
}

// 📦 NAČTENÍ A ZÁPIS MAPY ID Z/DO R2 (VČETNĚ NORMALIZACE ALIASŮ TÝMŮ)
async function nactiEventMapZR2() {
    try {
        const response = await r2Client.send(new GetObjectCommand({
            Bucket: BUCKET_NAME,
            Key: EVENT_MAP_R2_KEY
        }));
        const strData = await response.Body.transformToString();
        const json = JSON.parse(strData);
        if (json && typeof json === "object") {
            Object.entries(json).forEach(([evId, meta]) => {
                if (meta && typeof meta === "object") {
                    const dNorm = slovnikTymu[meta.domaci] || meta.domaci;
                    const hNorm = slovnikTymu[meta.hoste] || meta.hoste;
                    RAM_EVENT_MAP[evId] = { ...meta, domaci: dNorm, hoste: hNorm };
                }
            });
            console.log(`📦 R2 TREZOR: Načtena mapa ${Object.keys(RAM_EVENT_MAP).length} zápasových ID.`);
        }
    } catch (err) {
        console.log("ℹ️ R2 TREZOR: event_map.json na R2 zatím neexistuje.");
    }
}

async function ulozEventMapDoR2() {
    try {
        await r2Client.send(new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: EVENT_MAP_R2_KEY,
            Body: JSON.stringify(RAM_EVENT_MAP, null, 2),
            ContentType: "application/json"
        }));
        console.log("💾 R2 TREZOR: Mapa zápasových ID úspěšně uložena na R2.");
    } catch (err) {
        console.error("❌ R2 TREZOR: Selhalo uložení event_map.json:", err.message);
    }
}

// 🗺️ 1× MĚSÍČNĚ: STAŽENÍ SOFASCORE UDÁLOSTÍ PRO AUTOMATICKÉ PÁROVÁNÍ ID
async function synchronizujSofaScoreEventMap() {
    if (!RAPIDAPI_KEY) {
        console.warn("⚠️ RAPIDAPI: Chybí RAPIDAPI_KEY pro generování mapy ID!");
        return;
    }

    console.log("🗺️ MAPPER: Spouštím měsíční generování překladové mapy ID...");
    let noveNalezeno = 0;

    for (const [leagueName, cfg] of Object.entries(SOFASCORE_TOURNAMENTS)) {
        try {
            const prefix = cfg.isUnique ? "unique-tournament" : "tournament";
            const url = `https://sportapi7.p.rapidapi.com/api/v1/${prefix}/${cfg.id}/season/${cfg.seasonId}/events/next/0`;
            const res = await fetch(url, {
                headers: {
                    "x-rapidapi-key": RAPIDAPI_KEY,
                    "x-rapidapi-host": "sportapi7.p.rapidapi.com"
                },
                signal: AbortSignal.timeout(9000)
            });

            const remaining = res.headers.get("x-ratelimit-requests-remaining");
            if (remaining !== null) {
                console.log(`📊 SPORTAPI7 [Mapování ${leagueName}]: Zbývá ${remaining} requestů do měsíčního limitu.`);
            }

            if (!res.ok) {
                console.log(`⚠️ MAPPER [${leagueName}]: API status ${res.status}`);
                continue;
            }

            const data = await res.json();
            const events = data?.events || [];

            events.forEach(ev => {
                const eventId = String(ev.id);
                const rawHome = ev.homeTeam?.name || "";
                const rawAway = ev.awayTeam?.name || "";
                const dNorm = slovnikTymu[rawHome] || rawHome;
                const hNorm = slovnikTymu[rawAway] || rawAway;
                const evDateIso = ev.startTimestamp ? new Date(ev.startTimestamp * 1000).toISOString().split("T")[0] : "";
                const matchKey = evDateIso ? `${PL_NORM(dNorm)} vs ${PL_NORM(hNorm)}_${evDateIso}` : `${PL_NORM(dNorm)} vs ${PL_NORM(hNorm)}`;

                RAM_EVENT_MAP[eventId] = {
                    league: leagueName,
                    matchKey: matchKey,
                    domaci: dNorm,
                    hoste: hNorm
                };
                noveNalezeno++;
            });
            console.log(`🗺️ MAPPER [${leagueName}]: Úspěšně načteno ${events.length} zápasů.`);
        } catch (err) {
            console.error(`❌ MAPPER [${leagueName}]: Selhala synchronizace turnaje:`, err.message);
        }
    }

    if (noveNalezeno > 0) {
        await ulozEventMapDoR2();
    }
    console.log(`✅ MAPPER: Dokončeno. V paměti je celkem ${Object.keys(RAM_EVENT_MAP).length} propojených zápasů.`);
}

// Jednorázové stažení denního balíku kurzů pro daný sport z RapidAPI
async function stahniDenniKurzyRapidApi(sport, datumIso) {
    if (!RAPIDAPI_KEY) {
        console.warn("⚠️ RAPIDAPI: Není nastaven RAPIDAPI_KEY v Environment proměnných!");
        return 0;
    }

    const url = `https://sportapi7.p.rapidapi.com/api/v1/sport/${sport}/odds/1/${datumIso}`;

    try {
        const res = await fetch(url, {
            method: "GET",
            headers: {
                "x-rapidapi-key": RAPIDAPI_KEY,
                "x-rapidapi-host": "sportapi7.p.rapidapi.com"
            },
            signal: AbortSignal.timeout(9000)
        });

        const zbyvaDotazu = res.headers.get("x-ratelimit-requests-remaining");
        if (zbyvaDotazu !== null) {
            console.log(`📊 RAPIDAPI: Úspěšný dotaz (${sport} pro ${datumIso}). Zbývá volání do limitu: ${zbyvaDotazu}`);
        }

        if (res.status === 429) {
            console.warn("🛑 RAPIDAPI: Dosažen měsíční Hard Limit (429 Too Many Requests). Pozastavuji stahování.");
            return 0;
        }

        if (!res.ok) {
            console.log(`⚠️ RAPIDAPI: Server vrátil kód ${res.status} pro ${sport}/${datumIso}`);
            return 0;
        }

        const data = await res.json();
        const oddsMap = data?.odds || {};
        let naparovano = 0;

        for (const [eventId, matchOdds] of Object.entries(oddsMap)) {
            if (matchOdds.suspended) continue;

            const choices = matchOdds.choices || [];
            let o1 = null, oX = null, o2 = null;

            choices.forEach(ch => {
                const decimalVal = prevedZlomekNaKurz(ch.fractionalValue || ch.initialFractionalValue);
                if (ch.name === "1") o1 = decimalVal;
                else if (ch.name === "X" || ch.name === "0") oX = decimalVal;
                else if (ch.name === "2") o2 = decimalVal;
            });

            if (o1 && o2) {
                const oddsObj = {
                    "1": o1,
                    "X": oX,
                    "2": o2,
                    bookmaker: "Bet365"
                };

                // Párování přes přeloženou mapu podle jmen týmů a konkrétního data
                const meta = RAM_EVENT_MAP[eventId];
                if (meta && meta.league) {
                    if (!RAM_CENTRAL_ODDS[meta.league]) RAM_CENTRAL_ODDS[meta.league] = {};
                    const datedKey = `${PL_NORM(meta.domaci)} vs ${PL_NORM(meta.hoste)}_${datumIso}`;
                    RAM_CENTRAL_ODDS[meta.league][datedKey] = oddsObj;
                    RAM_CENTRAL_ODDS[meta.league][eventId] = oddsObj;
                } else {
                    SEZNAM_LIG.forEach(leagueName => {
                        if (!RAM_CENTRAL_ODDS[leagueName]) RAM_CENTRAL_ODDS[leagueName] = {};
                        RAM_CENTRAL_ODDS[leagueName][eventId] = oddsObj;
                    });
                }
                naparovano++;
            }
        }
        return naparovano;
    } catch (err) {
        console.error(`❌ RAPIDAPI: Selhalo stažení kurzů (${sport} ${datumIso}):`, err.message);
        return 0;
    }
}

// 📦 PERZISTENCE KURZŮ NA CLOUDFLARE R2
async function nactiKurzyZR2() {
    try {
        const response = await r2Client.send(new GetObjectCommand({
            Bucket: BUCKET_NAME,
            Key: ODDS_R2_KEY
        }));
        const strData = await response.Body.transformToString();
        const json = JSON.parse(strData);
        if (json && typeof json === "object") {
            Object.keys(json).forEach(lKey => {
                if (!RAM_CENTRAL_ODDS[lKey]) RAM_CENTRAL_ODDS[lKey] = {};
                Object.assign(RAM_CENTRAL_ODDS[lKey], json[lKey]);
            });
            console.log("📦 R2 TREZOR: Úspěšně načteny existující kurzy z R2 do RAM.");
        }
    } catch (err) {
        console.log("ℹ️ R2 TREZOR: central_odds.json na R2 zatím neexistuje, začínáme s čistou pamětí.");
    }
}

async function ulozKurzyDoR2() {
    try {
        await r2Client.send(new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: ODDS_R2_KEY,
            Body: JSON.stringify(RAM_CENTRAL_ODDS, null, 2),
            ContentType: "application/json"
        }));
        console.log("💾 R2 TREZOR: Kurzy byly úspěšně uloženy do central_odds.json na R2.");
    } catch (err) {
        console.error("❌ R2 TREZOR: Selhalo uložení kurzů do R2:", err.message);
    }
}

// ⚽ SMART SYNC PLÁNOVAČ: FOTBAL (AKTUÁLNÍ + BUDOUCÍ HERNÍ BLOK)
async function smartSyncKurzu(isForce = false) {
    const nyni = new Date();
    const nowPrague = new Date(nyni.toLocaleString("en-US", { timeZone: "Europe/Prague" }));
    const denVTydnu = nowPrague.getDay(); // 0 = Ne, 1 = Po, 2 = Út, 3 = St, 4 = Čt, 5 = Pá, 6 = So

    let startBloku = new Date(nowPrague);
    let konecBloku = new Date(nowPrague);

    // 1. STŘED TÝDNE (Út, St): Aktuální LM (Út-Čt) + Budoucí víkend (Pá-Po) -> cíl: Pondělí 23:59
    if (denVTydnu === 2 || denVTydnu === 3) {
        const dnyOdUtery = denVTydnu - 2; // Út = 0, St = 1
        startBloku.setDate(nowPrague.getDate() - dnyOdUtery);
        startBloku.setHours(0, 0, 0, 0);

        const dnyDoPondeli = 8 - denVTydnu; // Út = +6, St = +5
        konecBloku.setDate(nowPrague.getDate() + dnyDoPondeli);
        konecBloku.setHours(23, 59, 59, 999);
    }
    // 2. ČTVRTEK: Víkend (Čt-Po) + Budoucí LM (Út-Čt) -> cíl: příští Čtvrtek 23:59 (+7 dní)
    else if (denVTydnu === 4) {
        startBloku.setHours(0, 0, 0, 0);
        konecBloku.setDate(nowPrague.getDate() + 7);
        konecBloku.setHours(23, 59, 59, 999);
    }
    // 3. PONDĚLÍ: Dohrávka/LM (Po-Čt) + Budoucí víkend (Pá-Po) -> cíl: příští Pondělí 23:59 (+7 dní)
    else if (denVTydnu === 1) {
        startBloku.setHours(0, 0, 0, 0);
        konecBloku.setDate(nowPrague.getDate() + 7);
        konecBloku.setHours(23, 59, 59, 999);
    }
    // 4. VÍKEND (Pá, So, Ne): Aktuální víkend (Pá-Po) + Budoucí LM (Út-Čt) -> cíl: Čtvrtek 23:59
    else {
        const dnyOdPatku = (denVTydnu === 5) ? 0 : (denVTydnu === 6 ? 1 : 2); // Pá = 0, So = 1, Ne = 2
        startBloku.setDate(nowPrague.getDate() - dnyOdPatku);
        startBloku.setHours(0, 0, 0, 0);

        const dnyDoCtvrtka = (denVTydnu === 0) ? 4 : (11 - denVTydnu); // Ne = +4, So = +5, Pá = +6
        konecBloku.setDate(nowPrague.getDate() + dnyDoCtvrtka);
        konecBloku.setHours(23, 59, 59, 999);
    }

    const minTargetMs = startBloku.getTime();
    const maxTargetMs = konecBloku.getTime();

    const datumStartStr = startBloku.toLocaleDateString("en-CA", { timeZone: "Europe/Prague" });
    const datumKonecStr = konecBloku.toLocaleDateString("en-CA", { timeZone: "Europe/Prague" });

    console.log(`⚽ FOTBAL SYNC: Kontroluji fotbalový blok (${datumStartStr} až ${datumKonecStr})${isForce ? " [FORCE OVERRIDE]" : ""}...`);

    const dnyKeStazeni = { football: new Set() };

    SEZNAM_LIG.forEach(leagueName => {
        if (leagueName.includes("hokej") || leagueName.includes("Extraliga")) return; // Hokej má vlastní sync
        const zapasy = RAM_CENTRAL_MATCHES[leagueName] || {};
        const sportKlic = "football";

        Object.values(zapasy).forEach(z => {
            if (!z.datum) return;
            const matchMs = Date.parse(z.datum);
            if (isNaN(matchMs)) return;

            if (matchMs >= minTargetMs && matchMs <= maxTargetMs) {
                const matchDate = new Date(matchMs);
                const datumIso = matchDate.toLocaleDateString("en-CA", { timeZone: "Europe/Prague" });
                const datedKey = `${PL_NORM(z.domaci)} vs ${PL_NORM(z.hoste)}_${datumIso}`;
                const uzMaKurz = z.odds || RAM_CENTRAL_ODDS[leagueName]?.[z.id] || RAM_CENTRAL_ODDS[leagueName]?.[datedKey];

                if (!uzMaKurz) {
                    const dayKey = `${sportKlic}_${datumIso}`;
                    if (isForce || !RAM_PROCESSED_ODDS_DAYS.has(dayKey)) {
                        dnyKeStazeni[sportKlic].add(datumIso);
                    }
                }
            }
        });
    });

    const pocetFotbalDnu = dnyKeStazeni.football.size;

    if (pocetFotbalDnu === 0) {
        console.log(`🛡️ FOTBAL SYNC: Všechny fotbalové dny do ${datumKonecStr} mají kurzy nebo již byly z API staženy. Přeskakuji API (0 requestů).`);
        return;
    }

    console.log(`🚀 FOTBAL SYNC: Stahuji kurzy pro ${pocetFotbalDnu} fotbalových dnů (${Array.from(dnyKeStazeni.football).join(", ")})${isForce ? " [FORCE]" : ""}...`);

    let celkemNaparovano = 0;
    for (const datum of dnyKeStazeni.football) {
        const naparovano = await stahniDenniKurzyRapidApi("football", datum);
        celkemNaparovano += naparovano;
        const dayKey = `football_${datum}`;
        if (naparovano > 0) {
            RAM_PROCESSED_ODDS_DAYS.add(dayKey);
        } else if (isForce) {
            RAM_PROCESSED_ODDS_DAYS.delete(dayKey);
            console.log(`ℹ️ RAPIDAPI [football ${datum}]: Kurzy zatím nebyly vypsány (0 napárováno). Den ponechávám odemčený.`);
        }
    }

    await ulozProcessedDaysDoR2();

    if (celkemNaparovano > 0) {
        await ulozKurzyDoR2();
        // ⚽ ČISTÁ PIPELINE: Nahrajeme POUZE rozpis.json (žádné žebříčky ani Síň slávy)
        const fotbaloveLigy = SEZNAM_LIG.filter(l => !l.includes("hokej") && !l.includes("Extraliga"));
        for (const lName of fotbaloveLigy) {
            await aktualizujRozpisProLigu(lName);
        }
    }
}

// 🏒 HOKEJ SMART SYNC: PŘÍSNÁ KONTROLA VÝHRADNĚ PRO TIPSPORT EXTRALIGU (S One-Shot zámkem a force možností)
async function smartSyncKurzuHokej(isForce = false) {
    const nyni = new Date();
    const nowPrague = new Date(nyni.toLocaleString("en-US", { timeZone: "Europe/Prague" }));

    console.log(`🏒 HOKEJ SYNC: Kontroluji zápasy Tipsport Extraligy k datu ${nowPrague.toLocaleDateString("cs-CZ")} ${nowPrague.toLocaleTimeString("cs-CZ")}${isForce ? " [FORCE OVERRIDE]" : ""}...`);

    const dnyKeStazeni = new Set();
    const zapasy = RAM_CENTRAL_MATCHES["Tipsport Extraliga"] || {};

    Object.values(zapasy).forEach(z => {
        if (!z.datum) return;
        const matchMs = Date.parse(z.datum);
        if (isNaN(matchMs)) return;

        // Kontrola: zápasy v minulosti nebo vzdálenější než 7 dní ignorujeme
        if (matchMs < (nyni.getTime() - 2 * 3600 * 1000) || matchMs > (nyni.getTime() + 7 * 24 * 3600 * 1000)) return;

        // Převod data zápasu do časové zóny Praha
        const matchDatePrague = new Date(new Date(matchMs).toLocaleString("en-US", { timeZone: "Europe/Prague" }));
        const mDay = matchDatePrague.getDay(); // 0=Ne, 1=Po, 2=Út, 3=St, 4=Čt, 5=Pá, 6=So
        const mHour = matchDatePrague.getHours();

        const syncDate = new Date(matchDatePrague);

        // 1. Blok: Sobota 12:00 -> pokrývá Ne a Po do 10:00 (a So od 12:00)
        if ((mDay === 6 && mHour >= 12) || mDay === 0 || (mDay === 1 && mHour < 10)) {
            const daysBack = (mDay === 6) ? 0 : (mDay === 0 ? 1 : 2);
            syncDate.setDate(syncDate.getDate() - daysBack);
            syncDate.setHours(12, 0, 0, 0);
        }
        // 2. Blok: Pondělí 10:00 -> pokrývá Út a St do 10:00
        else if ((mDay === 1 && mHour >= 10) || mDay === 2 || (mDay === 3 && mHour < 10)) {
            const daysBack = (mDay === 1) ? 0 : (mDay === 2 ? 1 : 2);
            syncDate.setDate(syncDate.getDate() - daysBack);
            syncDate.setHours(10, 0, 0, 0);
        }
        // 3. Blok: Středa 10:00 -> pokrývá St od 10:00, Čt, Pá a So do 12:00
        else {
            const daysBack = (mDay === 3) ? 0 : (mDay === 4 ? 1 : (mDay === 5 ? 2 : 3));
            syncDate.setDate(syncDate.getDate() - daysBack);
            syncDate.setHours(10, 0, 0, 0);
        }

        const melByUzMitKurz = nowPrague.getTime() >= syncDate.getTime();
        if (!melByUzMitKurz) return;

        const datumIso = new Date(matchMs).toLocaleDateString("en-CA", { timeZone: "Europe/Prague" });
        const datedKey = `${PL_NORM(z.domaci)} vs ${PL_NORM(z.hoste)}_${datumIso}`;
        const uzMaKurz = z.odds || RAM_CENTRAL_ODDS["Tipsport Extraliga"]?.[z.id] || RAM_CENTRAL_ODDS["Tipsport Extraliga"]?.[datedKey];

        if (!uzMaKurz) {
            const dayKey = `ice-hockey_${datumIso}`;
            // 🛡️ ONE-SHOT GUARD: Automat stáhne den jen jednou. Znovu pouze při explicitním force pingu od admina.
            if (isForce || !RAM_PROCESSED_ODDS_DAYS.has(dayKey)) {
                dnyKeStazeni.add(datumIso);
            }
        }
    });

    if (dnyKeStazeni.size === 0) {
        console.log(`🛡️ HOKEJ SYNC: Všechny aktuální zápasy Extraligy mají kurzy nebo již byly z API staženy. Přeskakuji API (0 requestů).`);
        return;
    }

    console.log(`🚀 HOKEJ SYNC: Stahuji kurzy pro ${dnyKeStazeni.size} hokejových dnů (${Array.from(dnyKeStazeni).join(", ")})${isForce ? " [FORCE]" : ""}...`);

    let celkemNaparovano = 0;
    for (const datum of dnyKeStazeni) {
        celkemNaparovano += await stahniDenniKurzyRapidApi("ice-hockey", datum);
        RAM_PROCESSED_ODDS_DAYS.add(`ice-hockey_${datum}`);
    }

    await ulozProcessedDaysDoR2();

    if (celkemNaparovano > 0) {
        await ulozKurzyDoR2();
        // 🏒 ČISTÁ PIPELINE: Nahrajeme POUZE rozpis.json (žádné žebříčky ani Síň slávy)
        await aktualizujRozpisProLigu("Tipsport Extraliga");
    }
}

// 🧮 PŘEDPOČÍTÁNÍ SEZNAMU KOL PRO BLESKOVÝ FRONTEND (0ms LATENCE V MOBILU)
function sestavKolaARozpis(centralMatches, zapasyMapaObohacena, timestampNow) {
    const zapasyArr = Object.values(centralMatches).map(z => ({
        ...z,
        datumMs: Date.parse(z.datum) || 0
    })).sort((a, b) => a.datumMs - b.datumMs);

    const prelozFazi = (stage, kolo, isPlayoff) => {
        const s = String(stage || '').toUpperCase();
        if (s === 'LAST_32') return 'Šestnáctifinále';
        if (s === 'LAST_16') return 'Osmifinále';
        if (s === 'QUARTER_FINALS') return 'Čtvrtfinále';
        if (s === 'SEMI_FINALS') return 'Semifinále';
        if (s === 'THIRD_PLACE') return 'Zápas o 3. místo';
        if (s === 'FINAL') return 'Finále';
        if (isPlayoff) return 'Play-off';
        const k = String(kolo || '').trim();
        return (k && k !== 'Šampionát') ? k : 'Základní skupiny';
    };

    // 1. Kola výsledků (odehrané zápasy v obrácené chronologii)
    const vyhodnocene = zapasyArr.filter(z => 
        z.vysledek_domaci !== undefined && z.vysledek_domaci !== null && z.apiStatus !== 'IN_PLAY' && z.apiStatus !== 'PAUSED'
    );
    const listKolVysledku = vyhodnocene.map(z => prelozFazi(z.stage, z.kolo, z.isPlayoff));
    const unikatniVysledky = [...new Set(listKolVysledku)].filter(k => String(k).trim() !== '');
    const unikatniKolaVysledku = ['Poslední zápasy', ...unikatniVysledky.reverse()];

    // 2. Kola programu (nadcházející zápasy seřazené podle nejbližšího termínu)
    const now = Date.now();
    const budouci = zapasyArr.filter(z => {
        const jeVyhodnoceny = (z.vysledek_domaci !== undefined && z.vysledek_domaci !== null && z.apiStatus !== 'IN_PLAY' && z.apiStatus !== 'PAUSED');
        const obaNeznamy = (z.domaci === 'Neznámý' && z.hoste === 'Neznámý');
        const jeOdlozenBezTerminu = (z.apiStatus === 'POSTPONED' && (!z.datumMs || z.datumMs <= now));
        return !jeVyhodnoceny && !obaNeznamy && !jeOdlozenBezTerminu;
    });

    const kolaProgramuPoradi = [];
    const videno = new Set();
    budouci.forEach(z => {
        const nazev = prelozFazi(z.stage, z.kolo, z.isPlayoff);
        const cisty = String(nazev).trim();
        if (cisty && !videno.has(cisty)) {
            videno.add(cisty);
            kolaProgramuPoradi.push(cisty);
        }
    });
    const unikatniKolaProgramu = ['Nadcházející zápasy', ...kolaProgramuPoradi];

    return {
        zapasyMapa: zapasyMapaObohacena,
        unikatniKolaProgramu: unikatniKolaProgramu,
        unikatniKolaVysledku: unikatniKolaVysledku,
        hasMatches: Object.keys(centralMatches).length > 0,
        aktualizovano: timestampNow
    };
}

// 📦 AUTONOMNÍ ROZPIS PIPELINE: Aktualizuje POUZE rozpis na R2 a pošle puls (0 přepočtů bodů, 0 Síně slávy)
async function aktualizujRozpisProLigu(leagueName) {
    const centralMatches = RAM_CENTRAL_MATCHES[leagueName] || {};
    const timestampNow = new Date().toISOString();
    const isHockey = leagueName.includes("hokej") || leagueName.includes("Extraliga");
    const sportKlic = isHockey ? "ice-hockey" : "football";

    const zapasyMapaObohacena = {};
    Object.entries(centralMatches).forEach(([mId, z]) => {
        const dTrans = z.domaci;
        const hTrans = z.hoste;
        const datumIso = z.datum ? new Date(z.datum).toISOString().split("T")[0] : null;
        const datedKey = datumIso ? `${PL_NORM(dTrans)} vs ${PL_NORM(hTrans)}_${datumIso}` : null;
        // Čisté párování: buď má zápas kurz sám v sobě, nebo v trezoru podle data či ID
        const matchOdds = z.odds || (datedKey ? RAM_CENTRAL_ODDS[leagueName]?.[datedKey] : null) || RAM_CENTRAL_ODDS[leagueName]?.[mId] || null;
        if (matchOdds) {
            z.odds = matchOdds;
        } else {
            delete z.odds;
        }

        const formaDomaci = spoctiSezonniFormuTymu(dTrans, z.datum, centralMatches);
        const formaHoste = spoctiSezonniFormuTymu(hTrans, z.datum, centralMatches);

        const dayKey = datumIso ? `${sportKlic}_${datumIso}` : null;
        const bylDenZpracovan = Boolean(dayKey && RAM_PROCESSED_ODDS_DAYS.has(dayKey));

        zapasyMapaObohacena[mId] = {
            ...z,
            postup: (z.apiStatus === "FINISHED") ? (z.postup || "") : "",
            odds: matchOdds,
            oddsChecked: bylDenZpracovan,
            forma: {
                domaci: formaDomaci,
                hoste: formaHoste
            }
        };
    });

    const rozpisJson = sestavKolaARozpis(centralMatches, zapasyMapaObohacena, timestampNow);

    await uploadToR2(leagueName, "rozpis.json", rozpisJson);

    try {
        const pulsRef = db.collection('ligy').doc(leagueName).collection('stav').doc('puls');
        await pulsRef.set({
            verzeRozpisu: admin.firestore.FieldValue.increment(1),
            aktualizovano: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        await cinkniRtdbMajakBot(leagueName, "rozpis");
        console.log(`📡 PULS ROZPIS [${leagueName}]: Nové kurzy uloženy na R2 -> RTDB maják odeslán.`);
    } catch (pulsErr) {
        console.error(`❌ Selhal zápis pulsu pro ${leagueName}:`, pulsErr);
    }
}

// 🎛️ GLOBÁLNÍ DYNAMICKÁ KONFIGURACE (Ovládaná ze Super Admin panelu přes Firestore)
const RAM_BOT_CONFIG = {
    active: true,
    liveInterval: 1,
    waitInterval: 10
};

// Slovník pro autonomní překlad týmů ze sportovního API
const slovnikTymu = {
    "Czech Republic": "Česko", "Czechia": "Česko", "Mexico": "Mexiko",
    "South Korea": "Jižní Korea", "Korea Republic": "Jižní Korea", "South Africa": "JAR",
    "Bosnia and Herzegovina": "Bosna", "Bosnia": "Bosna", "Bosnia-Herzegovina": "Bosna",
    "Canada": "Kanada", "Qatar": "Katar", "Switzerland": "Švýcarsko",
    "Brazil": "Brazílie", "Haiti": "Haiti", "Morocco": "Maroko", "Scotland": "Skotsko",
    "Australia": "Austrálie", "Panama": "Panama", "Paraguay": "Paraguay", "Turkey": "Turecko", "Türkiye": "Turecko",
    "USA": "USA", "United States": "USA", "Curaçao": "Curaçao", "Curacao": "Curaçao",
    "Ecuador": "Ekvádor", "Germany": "Německo", "Ivory Coast": "Pob. slonoviny", "Côte d'Ivoire": "Pob. slonoviny",
    "Japan": "Japonsko", "Netherlands": "Nizozemsko", "Sweden": "Švédsko", "Tunisia": "Tunisko",
    "Belgium": "Belgie", "Egypt": "Egypt", "Iran": "Írán", "New Zealand": "Nový Zéland",
    "Cape Verde": "Kapverdy", "Cabo Verde": "Kapverdy", "Cape Verde Islands": "Kapverdy",
    "Saudi Arabia": "Saúdská Arábie", "Spain": "Španělsko", "Uruguay": "Uruguay",
    "France": "Francie", "Iraq": "Irák", "Norway": "Norsko", "Senegal": "Senegal",
    "Algeria": "Alžírsko", "Argentina": "Argentina", "Austria": "Rakousko", "Jordan": "Jordánsko",
    "Portugal": "Portugalsko", "Uzbekistan": "Uzbekistán", "Colombia": "Kolumbie",
    "DR Congo": "Kongo", "Congo DR": "Kongo", "Croatia": "Chorvatsko", "England": "Anglie",
    "Ghana": "Ghana",
    // ⚽ CHANCE LIGA - KRÁTKÉ NÁZVY
    "Sparta Prague": "Sparta", "AC Sparta Praha": "Sparta", "Sparta Praha": "Sparta",
    "Slavia Prague": "Slavia", "SK Slavia Praha": "Slavia", "Slavia Praha": "Slavia",
    "Viktoria Plzen": "Plzeň", "FC Viktoria Plzeň": "Plzeň", "Viktoria Plzeň": "Plzeň",
    "Banik Ostrava": "Ostrava", "FC Baník Ostrava": "Ostrava", "Baník Ostrava": "Ostrava",
    "Sigma Olomouc": "Olomouc", "SK Sigma Olomouc": "Olomouc",
    "Slovan Liberec": "Liberec", "FC Slovan Liberec": "Liberec",
    "Mlada Boleslav": "Ml. Boleslav", "FK Mladá Boleslav": "Ml. Boleslav", "Mladá Boleslav": "Ml. Boleslav",
    "Hradec Kralove": "Hr. Králové", "FC Hradec Králové": "Hr. Králové", "Hradec Králové": "Hr. Králové",
    "Slovacko": "Slovácko", "1.FC Slovácko": "Slovácko", "1. FC Slovácko": "Slovácko",
    "Teplice": "Teplice", "FK Teplice": "Teplice",
    "Pardubice": "Pardubice", "FK Pardubice": "Pardubice",
    "Jablonec": "Jablonec", "FK Jablonec": "Jablonec",
    "Zlin": "Zlín", "FC Zlín": "Zlín", "Fastav Zlín": "Zlín",
    "Bohemians 1905": "Bohemians", "Bohemians Praha 1905": "Bohemians",
    "Zbrojovka Brno": "Zbrojovka Brno", "FC Zbrojovka Brno": "Zbrojovka Brno", "FC Brno": "Zbrojovka Brno",
    "Artis Brno": "Artis Brno", "SK Artis Brno": "Artis Brno", "SK Líšeň": "Artis Brno", "SK Lisen": "Artis Brno",
    // 🏴󠁧󠁢󠁥󠁮󠁧󠁿 PREMIER LEAGUE - KRÁTKÉ ČESKÉ NÁZVY
    "Arsenal FC": "Arsenal", "Arsenal": "Arsenal",
    "Aston Villa FC": "Aston Villa", "Aston Villa": "Aston Villa",
    "AFC Bournemouth": "Bournemouth", "Bournemouth": "Bournemouth",
    "Brentford FC": "Brentford", "Brentford": "Brentford",
    "Brighton & Hove Albion FC": "Brighton", "Brighton & Hove Albion": "Brighton", "Brighton and Hove Albion": "Brighton", "Brighton": "Brighton",
    "Chelsea FC": "Chelsea", "Chelsea": "Chelsea",
    "Coventry City FC": "Coventry", "Coventry City": "Coventry", "Coventry": "Coventry",
    "Crystal Palace FC": "Crystal Palace", "Crystal Palace": "Crystal Palace",
    "Everton FC": "Everton", "Everton": "Everton",
    "Fulham FC": "Fulham", "Fulham": "Fulham",
    "Hull City AFC": "Hull", "Hull City": "Hull", "Hull": "Hull",
    "Ipswich Town FC": "Ipswich", "Ipswich Town": "Ipswich", "Ipswich": "Ipswich",
    "Leeds United FC": "Leeds", "Leeds United": "Leeds", "Leeds": "Leeds",
    "Liverpool FC": "Liverpool", "Liverpool": "Liverpool",
    "Manchester City FC": "Man. City", "Manchester City": "Man. City",
    "Manchester United FC": "Man. United", "Manchester United": "Man. United",
    "Newcastle United FC": "Newcastle", "Newcastle United": "Newcastle", "Newcastle": "Newcastle",
    "Nottingham Forest FC": "Nottingham", "Nottingham Forest": "Nottingham", "Nottingham": "Nottingham",
    "Sunderland AFC": "Sunderland", "Sunderland": "Sunderland",
    "Tottenham Hotspur FC": "Tottenham", "Tottenham Hotspur": "Tottenham", "Tottenham": "Tottenham",
    // 🏒 TIPSPORT EXTRALIGA - KRÁTKÉ ČESKÉ NÁZVY S DIAKRITIKOU
    "HC Sparta Praha": "Sparta", "Sparta Praha": "Sparta", "Sparta": "Sparta",
    "HC Dynamo Pardubice": "Pardubice", "Dynamo Pardubice": "Pardubice", "Pardubice": "Pardubice",
    "HC Oceláři Třinec": "Třinec", "Oceláři Třinec": "Třinec", "HC Ocelari Trinec": "Třinec", "Ocelari Trinec": "Třinec", "Trinec": "Třinec", "Třinec": "Třinec",
    "HC Vítkovice Ridera": "Vítkovice", "HC VÍTKOVICE RIDERA": "Vítkovice", "HC Vitkovice Ridera": "Vítkovice", "HC VÍTKOVICE": "Vítkovice", "VITKOVICE": "Vítkovice", "HC Vitkovice": "Vítkovice", "HC Vítkovice": "Vítkovice", "Vitkovice": "Vítkovice", "Vítkovice": "Vítkovice",
    "Bílí Tygři Liberec": "Liberec", "Bili Tygri Liberec": "Liberec", "Liberec": "Liberec",
    "HC Kometa Brno": "Brno", "Kometa Brno": "Brno", "Brno": "Brno",
    "Mountfield HK": "Hr. Králové", "Mountfield Hradec Kralove": "Hr. Králové", "Mountfield Hradec Králové": "Hr. Králové",
    "HC Verva Litvínov": "Litvínov", "HC VERVA Litvínov": "Litvínov", "HC Verva Litvinov": "Litvínov", "Verva Litvinov": "Litvínov", "HC Litvinov": "Litvínov", "HC Litvínov": "Litvínov", "Litvinov": "Litvínov", "Litvínov": "Litvínov",
    "HC Olomouc": "Olomouc", "Olomouc": "Olomouc",
    "BK Mladá Boleslav": "Ml. Boleslav", "BK Mlada Boleslav": "Ml. Boleslav", "Mladá Boleslav": "Ml. Boleslav",
    "HC Škoda Plzeň": "Plzeň", "HC Skoda Plzen": "Plzeň", "Skoda Plzen": "Plzeň", "HC Plzen": "Plzeň", "HC Plzeň": "Plzeň", "Plzen": "Plzeň", "Plzeň": "Plzeň",
    "HC BYD Energie Karlovy Vary": "K. Vary", "BYD Energie Karlovy Vary": "K. Vary", "HC Energie Karlovy Vary": "K. Vary", "Energie Karlovy Vary": "K. Vary", "Karlovy Vary": "K. Vary",
    "HC Rytíři Kladno": "Kladno", "Rytíři Kladno": "Kladno", "Rytiri Kladno": "Kladno", "Kladno": "Kladno",
    "Banes Motor České Budějovice": "Č. Budějovice", "HC Motor České Budějovice": "Č. Budějovice", "Motor České Budějovice": "Č. Budějovice", "Ceske Budejovice": "Č. Budějovice", "České Budějovice": "Č. Budějovice",
    // 🏆 LIGA MISTRŮ (UEFA CHAMPIONS LEAGUE)
    "Real Madrid CF": "Real Madrid", "Real Madrid": "Real Madrid",
    "FC Barcelona": "Barcelona", "Barcelona": "Barcelona",
    "FC Bayern München": "Bayern", "Bayern Munich": "Bayern", "Bayern München": "Bayern", "Bayern": "Bayern",
    "Paris Saint-Germain": "PSG", "Paris Saint Germain": "PSG", "Paris SG": "PSG", "PSG": "PSG",
    "FC Internazionale Milano": "Inter", "Inter Milan": "Inter", "Inter": "Inter",
    "Juventus FC": "Juventus", "Juventus": "Juventus",
    "AC Milan": "AC Milán", "Milan": "AC Milán",
    "Atalanta BC": "Atalanta", "Atalanta": "Atalanta",
    "Bologna FC 1909": "Bologna", "Bologna": "Bologna",
    "Borussia Dortmund": "Dortmund", "Bayer 04 Leverkusen": "Leverkusen", "Bayer Leverkusen": "Leverkusen", "Leverkusen": "Leverkusen",
    "RB Leipzig": "Lipsko", "RasenBallsport Leipzig": "Lipsko", "Stuttgart": "Stuttgart", "VfB Stuttgart": "Stuttgart",
    "Atlético Madrid": "Atlético", "Atletico Madrid": "Atlético", "Club Atlético de Madrid": "Atlético",
    "Girona FC": "Girona", "Girona": "Girona",
    "Sporting CP": "Sporting", "Sporting Lisbon": "Sporting", "Sporting Clube de Portugal": "Sporting",
    "SL Benfica": "Benfica", "Benfica": "Benfica",
    "Feyenoord Rotterdam": "Feyenoord", "Feyenoord": "Feyenoord",
    "PSV Eindhoven": "PSV", "PSV": "PSV",
    "Club Brugge KV": "Bruggy", "Club Brugge": "Bruggy", "Brugge": "Bruggy",
    "Celtic FC": "Celtic", "Celtic": "Celtic",
    "AS Monaco FC": "Monaco", "AS Monaco": "Monaco", "Monaco": "Monaco",
    "Stade Brestois 29": "Brest", "Stade Brestois": "Brest", "Brest": "Brest",
    "LOSC Lille": "Lille", "LOSC": "Lille", "Lille OSC": "Lille", "Lille": "Lille",
    "SK Sturm Graz": "Sturm Graz", "Sturm Graz": "Sturm Graz",
    "FC Salzburg": "Salcburk", "Red Bull Salzburg": "Salcburk", "Salzburg": "Salcburk",
    "GNK Dinamo Zagreb": "Dinamo Záhřeb", "Dinamo Zagreb": "Dinamo Záhřeb",
    "FK Crvena Zvezda": "Crvena Zvezda", "Red Star Belgrade": "Crvena Zvezda",
    "ŠK Slovan Bratislava": "Slovan Bratislava", "Slovan Bratislava": "Slovan Bratislava",
    "BSC Young Boys": "Young Boys", "Young Boys": "Young Boys",
    "FC Shakhtar Donetsk": "Šachtar", "Shakhtar Donetsk": "Šachtar",
    // 🔍 OVĚŘENÉ DVOJICE ZE SOFASCORE API PRO LIGU MISTRŮ
    "FC Porto": "Porto", "Porto": "Porto",
    "Viking FK": "Viking", "Viking": "Viking",
    "SSC Napoli": "Napoli", "Napoli": "Napoli",
    "AS Roma": "Roma", "Roma": "Roma",
    "Sabah FK": "Sabah Baku", "Sabah": "Sabah Baku",
    "RC Lens": "Lens", "Lens": "Lens",
    "Olympique Lyonnais": "Lyon", "Lyon": "Lyon",
    "Royale Union Saint-Gilloise": "Union SG",
    "Olympiacos FC": "Olympiacos",
    "Bodø/Glimt": "Bodø/Glimt", "FK Bodø/Glimt": "Bodø/Glimt",
    // 🏒 MS V HOKEJI U20 (SPORTAPI7 - ID 769 / SEASON 106218)
    "Czechia U20": "Česko U20", "Czech Republic U20": "Česko U20",
    "Norway U20": "Norsko U20",
    "Sweden U20": "Švédsko U20",
    "Finland U20": "Finsko U20",
    "Canada U20": "Kanada U20",
    "Switzerland U20": "Švýcarsko U20",
    "USA U20": "USA U20",
    "Germany U20": "Německo U20",
    "Latvia U20": "Lotyšsko U20",
    "Slovakia U20": "Slovensko U20"
};

const PL_NORM = (str) => String(str || '').toLowerCase().trim();

// =========================================================================
// 🤖 AUTONOMNÍ HRÁČ: BOT TIPNITO (MATEMATICKÝ KURZOVÝ BENCHMARK)
// =========================================================================
const BOT_UID = "bot_tipnito";

function hashMatchSeed(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;
    }
    return Math.abs(hash);
}

// 🧮 Deterministický pravděpodobnostní generátor tipů (100% slepý vůči reálnému výsledku)
function generujSlepyTipBota(matchId, odds, sport, isPlayoff = false) {
    const isHockey = sport === "ice-hockey" || String(sport).includes("Extraliga") || String(sport).includes("hokej");
    
    // Extrakce kurzů Bet365 (s realistickými ligovými fallbacky při absenci kurzu)
    const raw1 = parseFloat(odds?.['1'] || odds?.[1]) || (isHockey ? 2.20 : 2.10);
    const rawX = parseFloat(odds?.['X'] || odds?.['x'] || odds?.[0]) || (isHockey ? 4.10 : 3.25);
    const raw2 = parseFloat(odds?.['2'] || odds?.[2]) || (isHockey ? 2.65 : 3.20);

    const p1 = 1 / raw1;
    const pX = 1 / rawX;
    const p2 = 1 / raw2;
    const sumP = p1 + pX + p2;

    const prob1 = p1 / sumP;
    const probX = pX / sumP;
    const prob2 = p2 / sumP;

    // Deterministický seed fixovaný výhradně na ID zápasu (žádné Math.random())
    const seed = hashMatchSeed(String(matchId) + "_TipniTo_Benchmark_2026") % 100;

    let tipDomaci = 1;
    let tipHoste = 0;
    let tipPostup = "";

    if (isHockey) {
        // 🏒 HOKEJ: Vyšší gólový průměr, remízy v 60 min vyžadují volbu vítěze OT/SO
        if (prob1 >= 0.58 || raw1 <= 1.55) {
            // Výrazný domácí favorit
            const candidates = [[4, 1], [4, 2], [5, 2], [3, 1]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
        } else if (prob2 >= 0.55 || raw2 <= 1.65) {
            // Výrazný hostující favorit
            const candidates = [[1, 4], [2, 4], [2, 5], [1, 3]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
        } else if (prob1 >= 0.44) {
            // Mírný domácí favorit
            const candidates = [[3, 2], [4, 2], [4, 3], [2, 1]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
        } else if (prob2 >= 0.40) {
            // Mírný hostující favorit
            const candidates = [[2, 3], [2, 4], [3, 4], [1, 2]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
        } else {
            // Vyrovnaný duel -> remíza po 60 min
            const candidates = [[2, 2], [3, 3], [2, 2], [1, 1]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
            tipPostup = raw1 <= raw2 ? "domaci" : "hoste";
        }

        if (tipDomaci === tipHoste && !tipPostup) {
            tipPostup = raw1 <= raw2 ? "domaci" : "hoste";
        }
    } else {
        // ⚽ FOTBAL: Precizní ligový rozptyl
        if (prob1 >= 0.65 || raw1 <= 1.45) {
            // Monstrózní domácí favorit (např. City, Real doma)
            const candidates = [[2, 0], [3, 0], [2, 1], [3, 1]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
        } else if (prob2 >= 0.60 || raw2 <= 1.55) {
            // Monstrózní venkovní favorit
            const candidates = [[0, 2], [0, 3], [1, 2], [1, 3]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
        } else if (prob1 >= 0.48 || raw1 <= 1.95) {
            // Běžný domácí favorit
            const candidates = [[2, 1], [2, 0], [1, 0], [3, 1]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
        } else if (prob2 >= 0.42 || raw2 <= 2.15) {
            // Běžný hostující favorit
            const candidates = [[1, 2], [0, 2], [0, 1], [1, 3]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
        } else {
            // Taktická bitva / Vyrovnaný kurz
            const candidates = [[1, 1], [1, 1], [2, 1], [1, 2]];
            const chosen = candidates[seed % candidates.length];
            tipDomaci = chosen[0]; tipHoste = chosen[1];
        }

        if (isPlayoff && tipDomaci === tipHoste) {
            tipPostup = raw1 <= raw2 ? "domaci" : "hoste";
        }
    }

    return {
        tip_domaci: tipDomaci,
        tip_hoste: tipHoste,
        postup: tipPostup,
        matchId: matchId,
        createdAt: new Date().toISOString()
    };
}

// 🛡️ Garance existence systémového účtu bota ve Firestore (0 duplicit)
async function zajistiSystemovehoBotaVeFirestore() {
    try {
        const botDoc = await db.collection("users").doc(BOT_UID).get();
        if (!botDoc.exists) {
            await db.collection("users").doc(BOT_UID).set({
                nickname: "TipniTo",
                email: "bot@tipnito.cz",
                leagues: SEZNAM_LIG,
                isAdmin: false,
                isSuperAdmin: false,
                isBot: true,
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
            console.log("🤖 BOT TIPNITO: Systémový účet úspěšně zaregistrován do Firestore.");
        }
    } catch (e) {
        console.error("❌ BOT TIPNITO: Selhala registrace profilu bota:", e.message);
    }
}

// --- 🧮 VÝPOČET BODŮ ---
const vypocitejBodyZapasuLocal = (tipDomaci, tipHoste, realDomaci, realHoste, tipPostup, realPostup, isPlayoff, isTopMatch = false, leagueName = "DEFAULT") => {
    const tDom = parseInt(tipDomaci); const tHos = parseInt(tipHoste);
    const rDom = parseInt(realDomaci); const rHos = parseInt(realHoste);
    if (isNaN(tDom) || isNaN(tHos) || isNaN(rDom) || isNaN(rHos)) return 0;

    const pravidla = PRAVIDLA_LIG[leagueName] || PRAVIDLA_LIG["DEFAULT"];
    let ziskaneBody = 0;

    if (leagueName === "Tipsport Extraliga" || leagueName === "MS v hokeji U20") {
        const jeTipRemiza = (tDom === tHos);
        const jeRealRemiza = (rDom === rHos);
        const pouzitTop = Boolean(isTopMatch && pravidla.hasTopMatch);
        const bodySpatnyTip = (leagueName === "MS v hokeji U20") ? 0 : -1;
        const trefilPostup = Boolean(tipPostup && realPostup && tipPostup === realPostup);

        if (jeTipRemiza && jeRealRemiza) {
            const jePresnaRemiza = (tDom === rDom && tHos === rHos);
            if (pouzitTop) {
                return jePresnaRemiza 
                    ? (trefilPostup ? 11 : 10)
                    : (trefilPostup ? 8 : 6);
            } else {
                return jePresnaRemiza
                    ? (trefilPostup ? 7 : 6)
                    : (trefilPostup ? 4 : 3);
            }
        } else if (!jeTipRemiza && !jeRealRemiza) {
            const presny = (tDom === rDom && tHos === rHos);
            const spravnaTendence = (tDom > tHos && rDom > rHos) || (tDom < tHos && rDom < rHos);
            if (presny) {
                return pouzitTop ? 10 : 5;
            } else if (spravnaTendence) {
                return pouzitTop ? 4 : 2;
            } else {
                return bodySpatnyTip;
            }
        } else {
            return bodySpatnyTip;
        }
    }

    if (tDom === rDom && tHos === rHos) {
        ziskaneBody = pravidla.presnyVysledek;
        if (isPlayoff && rDom === rHos && realPostup && tipPostup && tipPostup === realPostup) {
            ziskaneBody += pravidla.playoffBonus;
        }
    } else if (rDom === rHos && tDom === tHos) {
        ziskaneBody = pravidla.chytraTendence > 0 ? pravidla.chytraTendence : pravidla.zakladniTendence;
        if (isPlayoff && realPostup && tipPostup && tipPostup === realPostup) {
            ziskaneBody += pravidla.playoffBonus;
        }
    } else {
        const tipRozdil = tDom - tHos; const realRozdil = rDom - rHos;
        const spravnaTendence = (tipRozdil > 0 && realRozdil > 0) || (tipRozdil < 0 && realRozdil < 0);
        if (spravnaTendence) {
            const trefilGoly = (tDom === rDom || tHos === rHos);
            const trefilRozdil = (tipRozdil === realRozdil);
            if ((trefilGoly || trefilRozdil) && pravidla.chytraTendence > 0) {
                ziskaneBody = pravidla.chytraTendence;
            } else {
                ziskaneBody = pravidla.zakladniTendence;
            }
        } else if (pravidla.golUtechy > 0 && (tDom === rDom || tHos === rHos)) {
            ziskaneBody = pravidla.golUtechy;
        }
    }

    if (isTopMatch && pravidla.hasTopMatch && ziskaneBody > 0) {
        ziskaneBody *= (pravidla.topMatchMultiplier || 1);
    }

    return ziskaneBody;
};

// --- 📤 DISTRIBUČNÍ SYSTÉM PRO R2 UPLOAD ---
async function uploadToR2(leagueName, filename, jsonData) {
    const ligaKlic = String(leagueName).replace(/ /g, "_");
    const dynamicPath = `sezony/${SEZONA_ID}/${ligaKlic}/${filename}`;
    const bodyText = JSON.stringify(jsonData, null, 2);

    for (let pokus = 1; pokus <= 2; pokus++) {
        try {
            await r2Client.send(new PutObjectCommand({
                Bucket: BUCKET_NAME,
                Key: dynamicPath,
                Body: bodyText,
                ContentType: "application/json",
                CacheControl: "public, max-age=5, must-revalidate"
            }));
            return;
        } catch (err) {
            if (pokus === 2) {
                console.error(`❌ Chyba distribuce souboru ${filename} (${leagueName}) do R2:`, err.message || err);
            }
        }
    }
}

// ⚡ ATOMICKÁ DÁVKOVÁ FRONTA: Sdružuje požadavky a Síň slávy generuje přesně 1× na konci dávky
const QUEUE_DIRTY_LEAGUES = new Set();
const QUEUE_HISTORY_LEAGUES = new Set();
let isQueueProcessing = false;

function planujRekonstrukciAgregatu(arg1 = false, arg2 = null) {
    let forceWriteHistory = false;
    let targetLeague = null;

    if (typeof arg1 === 'string') {
        targetLeague = arg1;
        forceWriteHistory = Boolean(arg2);
    } else {
        forceWriteHistory = Boolean(arg1);
        targetLeague = typeof arg2 === 'string' ? arg2 : null;
    }

    if (targetLeague) {
        QUEUE_DIRTY_LEAGUES.add(targetLeague);
        if (forceWriteHistory) QUEUE_HISTORY_LEAGUES.add(targetLeague);
    } else {
        SEZNAM_LIG.forEach(l => {
            QUEUE_DIRTY_LEAGUES.add(l);
            if (forceWriteHistory) QUEUE_HISTORY_LEAGUES.add(l);
        });
    }

    spustFrontuPrepoctu();
}

async function spustFrontuPrepoctu() {
    if (isQueueProcessing) return;
    isQueueProcessing = true;

    // Počkáme na vyprázdnění aktuálního Node.js cyklu (posbírá všechny současné změny ze sítě)
    await Promise.resolve();

    try {
        while (QUEUE_DIRTY_LEAGUES.size > 0 || QUEUE_HISTORY_LEAGUES.size > 0) {
            const ligyKPrepoctu = Array.from(QUEUE_DIRTY_LEAGUES);
            const ligyKHistorii = new Set(QUEUE_HISTORY_LEAGUES);
            QUEUE_DIRTY_LEAGUES.clear();
            QUEUE_HISTORY_LEAGUES.clear();

            let anyPointsChanged = false;
            for (const leagueName of ligyKPrepoctu) {
                const writeHistory = ligyKHistorii.has(leagueName);
                const pointsChanged = await rekonstruujAgregatyProLigu(leagueName, writeHistory);
                if (pointsChanged) anyPointsChanged = true;
            }

            // 🏛️ SÍŇ SLÁVY: Vygeneruje se POUZE tehdy, pokud se reálně změnily body v některé lize
            if (anyPointsChanged) {
                await generujHallOfFameR2();
            }
            await aktualizujLiveRadarR2();
        }
    } catch (err) {
        console.error("❌ Chyba ve frontě přepočtu agregátů:", err);
    } finally {
        isQueueProcessing = false;
    }
}

// --- 📡 HYDRATACE A REAKTIVNÍ STREAMY (OPTIMALIZOVÁNO: 1× ČTENÍ MÍSTO 2×) ---
let jeInicializovano = false;

async function hydratujDataZFirestore() {
    console.log("📡 INICIALIZACE: Připojuji reaktivní streamy a provádím 1x čtení dat do RAM...");

    let resolveConfig, resolveUsers, resolveSezony, resolveGroups;
    const configInitPromise = new Promise(r => resolveConfig = r);
    const usersInitPromise = new Promise(r => resolveUsers = r);
    const sezonyInitPromise = new Promise(r => resolveSezony = r);
    const groupsInitPromise = new Promise(r => resolveGroups = r);
    const ligyInitPromises = [];

    // 1. Bot Config (Stream + Initial Snapshot)
    let isFirstConfig = true;
    db.collection("system").doc("bot_config").onSnapshot(doc => {
        if (doc.exists) {
            const data = doc.data() || {};
            RAM_BOT_CONFIG.active = data.active !== undefined ? data.active : true;
            RAM_BOT_CONFIG.liveInterval = parseInt(data.liveInterval) || 1;
            RAM_BOT_CONFIG.waitInterval = parseInt(data.waitInterval) || 10;
        }
        if (isFirstConfig) {
            isFirstConfig = false;
            resolveConfig();
        }
    }, err => {
        console.error("❌ Chyba streamu ovládání bota:", err);
        if (isFirstConfig) { isFirstConfig = false; resolveConfig(); }
    });

    // 2. Metadata lig (Stream + Initial Snapshot)
    SEZNAM_LIG.forEach(leagueName => {
        let isFirstLiga = true;
        const p = new Promise(res => {
            db.collection("ligy").doc(leagueName).onSnapshot(docSnap => {
                if (docSnap.exists) {
                    RAM_LEAGUES_META[leagueName] = docSnap.data() || {};
                }
                if (isFirstLiga) {
                    isFirstLiga = false;
                    res();
                }
            }, err => {
                console.error(`❌ Chyba streamu metadat ligy ${leagueName}:`, err);
                if (isFirstLiga) { isFirstLiga = false; res(); }
            });
        });
        ligyInitPromises.push(p);
    });

    // 3. Uživatelé (Stream + Initial Snapshot bez duplicitního get())
    let isFirstUsers = true;
    db.collection("users").onSnapshot(snapshot => {
        if (isFirstUsers) {
            snapshot.forEach(docSnap => {
                const uid = docSnap.id;
                const data = docSnap.data() || {};
                const maAktivniLigu = data.leagues && SEZNAM_LIG.some(l => data.leagues.includes(l));
                if (maAktivniLigu) {
                    RAM_USERS_PROFILES[uid] = {
                        email: (data.email || "").trim().toLowerCase(),
                        nickname: data.nickname || (data.email || "").split('@')[0],
                        leagues: data.leagues || [],
                        isBot: Boolean(data.isBot)
                    };
                }
            });
            isFirstUsers = false;
            resolveUsers();
            return;
        }
        if (!jeInicializovano) return;
        snapshot.docChanges().forEach(change => {
            const uid = change.doc.id;
            const data = change.doc.data() || {};
            if (change.type === "removed") {
                delete RAM_USERS_PROFILES[uid];
            } else {
                const maAktivniLigu = data.leagues && SEZNAM_LIG.some(l => data.leagues.includes(l));
                if (maAktivniLigu) {
                    RAM_USERS_PROFILES[uid] = {
                        email: (data.email || "").trim().toLowerCase(),
                        nickname: data.nickname || (data.email || "").split('@')[0],
                        leagues: data.leagues || [],
                        isBot: Boolean(data.isBot)
                    };
                } else {
                    delete RAM_USERS_PROFILES[uid];
                }
            }
        });
        planujRekonstrukciAgregatu();
    }, err => {
        console.error("❌ Chyba streamu uživatelů:", err);
        if (isFirstUsers) { isFirstUsers = false; resolveUsers(); }
    });

    // 4. Sezóny a Tipy (collectionGroup stream bez duplicitního get())
    let isFirstSezony = true;
    db.collectionGroup("sezony").onSnapshot(snapshot => {
        if (isFirstSezony) {
            snapshot.forEach(docSnap => {
                if (docSnap.id !== SEZONA_ID) return;
                if (!docSnap.ref.parent || !docSnap.ref.parent.parent) return;
                const uid = docSnap.ref.parent.parent.id;
                const sData = docSnap.data() || {};
                RAM_USERS_TIPS[uid] = sData.souteze || {};
            });
            isFirstSezony = false;
            resolveSezony();
            return;
        }
        if (!jeInicializovano) return;

        const dotceneLigy = new Set();
        snapshot.docChanges().forEach(change => {
            if (change.doc.id !== SEZONA_ID) return;
            if (!change.doc.ref.parent || !change.doc.ref.parent.parent) return;
            const uid = change.doc.ref.parent.parent.id;
            if (change.type === "removed") {
                delete RAM_USERS_TIPS[uid];
            } else {
                const sData = change.doc.data() || {};
                RAM_USERS_TIPS[uid] = sData.souteze || {};

                Object.keys(sData.souteze || {}).forEach(lKlic => {
                    const lName = lKlic.replace(/_/g, " ");
                    if (SEZNAM_LIG.includes(lName)) dotceneLigy.add(lName);
                });
            }
        });

        if (dotceneLigy.size > 0) {
            dotceneLigy.forEach(lName => planujRekonstrukciAgregatu(true, lName));
        }
    }, err => {
        console.error("❌ Chyba streamu sezón:", err);
        if (isFirstSezony) { isFirstSezony = false; resolveSezony(); }
    });

    // 4b. Soukromé skupiny & party přes Realtime Database (0 Firestore reads)
    let isFirstGroups = true;
    rtdb.ref(`skupiny/${SEZONA_ID}`).on("value", (snap) => {
      const allLeaguesGroups = snap.val() || {};
      for (const k in RAM_GROUPS) delete RAM_GROUPS[k];
      Object.values(allLeaguesGroups).forEach(ligaObj => {
        if (ligaObj && typeof ligaObj === "object") {
          Object.entries(ligaObj).forEach(([gId, gData]) => {
            RAM_GROUPS[gId] = { id: gId, ...gData };
          });
        }
      });
      if (isFirstGroups) {
        isFirstGroups = false;
        resolveGroups();
        return;
      }
      if (!jeInicializovano) return;
      planujRekonstrukciAgregatu();
    }, (err) => {
      console.error("❌ Chyba RTDB streamu skupin:", err);
      if (isFirstGroups) { isFirstGroups = false; resolveGroups(); }
    });

    // 5. RTDB Maják - bleskový strážce pulsu s Echo Guardem (0 Firestore reads)
    SEZNAM_LIG.forEach(leagueName => {
        const lKlic = String(leagueName).replace(/ /g, "_");
        let isFirstPuls = true;

        rtdb.ref(`system/leagues_pulse/${lKlic}`).on('value', async (snap) => {
            const data = snap.val();
            if (isFirstPuls) {
                isFirstPuls = false;
                if (data && data.ts) {
                    RAM_LAST_PROCESSED_PULSE_TS[lKlic] = data.ts;
                }
                return;
            }

            if (!jeInicializovano || RAM_IS_SYNCING || !data || !data.ts) return;

            // 🛡️ ECHO GUARD: Pokud signál odeslal sám bot nebo ho již zpracoval, ignorujeme (0 cyklení)
            if (data.source === "bot") return;
            if (RAM_LAST_PROCESSED_PULSE_TS[lKlic] && data.ts <= RAM_LAST_PROCESSED_PULSE_TS[lKlic]) return;

            RAM_LAST_PROCESSED_PULSE_TS[lKlic] = data.ts;
            console.log(`📡 RTDB MAJÁK DETEKCE [${leagueName}]: Změna od ${data.source} (${data.type}) -> stahuji čerstvý rozpis z R2 (0 Firestore reads)...`);

            try {
                const r2Key = `sezony/${SEZONA_ID}/${lKlic}/rozpis.json`;
                const res = await r2Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: r2Key }));
                const strData = await res.Body.transformToString();
                const json = JSON.parse(strData);
                if (json && json.zapasyMapa) {
                    if (!RAM_CENTRAL_MATCHES[leagueName]) RAM_CENTRAL_MATCHES[leagueName] = {};
                    Object.entries(json.zapasyMapa).forEach(([mId, zData]) => {
                        let isoDatum = zData.datum || new Date().toISOString();
                        const jeHotovoNeboPoVykovu = (zData.apiStatus === "FINISHED") || (zData.vysledek_domaci !== undefined && zData.vysledek_domaci !== null) || (new Date(isoDatum) <= new Date());
                        RAM_CENTRAL_MATCHES[leagueName][mId] = {
                            domaci: zData.domaci || "Neznámý",
                            hoste: zData.hoste || "Neznámý",
                            datum: isoDatum,
                            isPlayoff: zData.isPlayoff !== undefined ? zData.isPlayoff : false,
                            isTopMatch: zData.isTopMatch !== undefined ? zData.isTopMatch : false,
                            kolo: zData.kolo || "Šampionát",
                            stage: zData.stage || "",
                            vysledek_domaci: zData.vysledek_domaci !== undefined ? zData.vysledek_domaci : undefined,
                            vysledek_hoste: zData.vysledek_hoste !== undefined ? zData.vysledek_hoste : undefined,
                            apiStatus: zData.apiStatus || "SCHEDULED",
                            postup: zData.postup || "",
                            odds: zData.odds || undefined,
                            spyUploaded: jeHotovoNeboPoVykovu,
                            spyR2Synced: jeHotovoNeboPoVykovu
                        };
                        if (zData.odds) {
                            if (!RAM_CENTRAL_ODDS[leagueName]) RAM_CENTRAL_ODDS[leagueName] = {};
                            RAM_CENTRAL_ODDS[leagueName][mId] = zData.odds;
                        } else if (RAM_CENTRAL_ODDS[leagueName]) {
                            delete RAM_CENTRAL_ODDS[leagueName][mId];
                        }
                    });
                    planujRekonstrukciAgregatu(false, leagueName);
                }
            } catch (e) {
                console.error(`❌ Chyba stažení rozpisu z R2 po RTDB majáku pro ${leagueName}:`, e.message);
            }
        });
    });

    // ⏳ Počkáme, až dorazí první snapshoty ze všech streamů (jediné a čisté 1× čtení!)
    await Promise.all([configInitPromise, usersInitPromise, sezonyInitPromise, groupsInitPromise, ...ligyInitPromises]);
    console.log("👥 První snapshoty načteny do RAM bez duplicitních get() dotazů.");

    // ⚡ R2-FIRST HYDRATACE: Zápasy načítáme bleskově z Cloudflare R2 (0 Firestore čtení)
    for (const leagueName of SEZNAM_LIG) {
        if (!RAM_CENTRAL_MATCHES[leagueName]) RAM_CENTRAL_MATCHES[leagueName] = {};
        const ligaKlic = String(leagueName).replace(/ /g, "_");
        const r2Key = `sezony/${SEZONA_ID}/${ligaKlic}/rozpis.json`;
        let nactenoZR2 = false;

        try {
            const res = await r2Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: r2Key }));
            const strData = await res.Body.transformToString();
            const json = JSON.parse(strData);
            if (json && json.zapasyMapa && typeof json.zapasyMapa === "object" && Object.keys(json.zapasyMapa).length > 0) {
                Object.entries(json.zapasyMapa).forEach(([mId, data]) => {
                    let isoDatum = data.datum || new Date().toISOString();
                    const jeHotovoNeboPoVykovu = (data.apiStatus === "FINISHED") || (data.vysledek_domaci !== undefined && data.vysledek_domaci !== null) || (new Date(isoDatum) <= new Date());
                    RAM_CENTRAL_MATCHES[leagueName][mId] = {
                        domaci: data.domaci || "Neznámý",
                        hoste: data.hoste || "Neznámý",
                        datum: isoDatum,
                        isPlayoff: data.isPlayoff !== undefined ? data.isPlayoff : false,
                        isTopMatch: data.isTopMatch !== undefined ? data.isTopMatch : false,
                        kolo: data.kolo || "Šampionát",
                        stage: data.stage || "",
                        vysledek_domaci: data.vysledek_domaci !== undefined ? data.vysledek_domaci : undefined,
                        vysledek_hoste: data.vysledek_hoste !== undefined ? data.vysledek_hoste : undefined,
                        apiStatus: data.apiStatus || "SCHEDULED",
                        postup: data.postup || "",
                        odds: data.odds || undefined,
                        spyUploaded: jeHotovoNeboPoVykovu,
                        spyR2Synced: jeHotovoNeboPoVykovu
                    };
                });
                console.log(`📦 R2 HYDRATACE [${leagueName}]: Načteno ${Object.keys(json.zapasyMapa).length} zápasů z R2 (0 Firestore čtení).`);
                nactenoZR2 = true;
            }
        } catch (r2Err) {}

        if (!nactenoZR2) {
            console.log(`⚠️ FIRESTORE FALLBACK [${leagueName}]: rozpis.json na R2 zatím neexistuje, stahuji z Firestore...`);
            const zapasySnap = await db.collection("ligy").doc(leagueName).collection("sezony").doc(SEZONA_ID).collection("zapasy").get();
            zapasySnap.forEach(docSnap => {
                const matchId = docSnap.id;
                const data = docSnap.data() || {};
                let isoDatum = new Date().toISOString();
                if (data.datum) {
                    isoDatum = typeof data.datum.toDate === 'function' ? data.datum.toDate().toISOString() : new Date(data.datum).toISOString();
                }
                const jeHotovoNeboPoVykovu = (data.apiStatus === "FINISHED") || (data.vysledek_domaci !== undefined && data.vysledek_domaci !== null) || (new Date(isoDatum) <= new Date());

                RAM_CENTRAL_MATCHES[leagueName][matchId] = {
                    domaci: data.domaci || "Neznámý",
                    hoste: data.hoste || "Neznámý",
                    datum: isoDatum,
                    isPlayoff: data.isPlayoff !== undefined ? data.isPlayoff : false,
                    isTopMatch: data.isTopMatch !== undefined ? data.isTopMatch : false,
                    kolo: data.kolo || "Šampionát",
                    stage: data.stage || "",
                    vysledek_domaci: data.vysledek_domaci !== undefined ? data.vysledek_domaci : undefined,
                    vysledek_hoste: data.vysledek_hoste !== undefined ? data.vysledek_hoste : undefined,
                    apiStatus: data.apiStatus || "SCHEDULED",
                    postup: data.postup || "",
                    odds: data.odds || undefined,
                    spyUploaded: jeHotovoNeboPoVykovu,
                    spyR2Synced: jeHotovoNeboPoVykovu
                };
            });
        }
    }

    // 🧹 AUTOMATICKÁ NORMALIZACE NÁZVŮ TÝMŮ PODLE SLOVNÍKU (zachová matchId i všechny tipy hráčů)
    const opravenaLigySet = new Set();
    for (const leagueName of SEZNAM_LIG) {
        const zapasyMap = RAM_CENTRAL_MATCHES[leagueName] || {};
        let batch = db.batch();
        let batchCount = 0;

        for (const [mId, z] of Object.entries(zapasyMap)) {
            const normDomaci = slovnikTymu[z.domaci] || z.domaci;
            const normHoste = slovnikTymu[z.hoste] || z.hoste;

            if (normDomaci !== z.domaci || normHoste !== z.hoste) {
                console.log(`🏷️ NORMALIZACE TÝMU [${leagueName} - ${z.kolo}]: ${z.domaci} vs ${z.hoste} ➔ ${normDomaci} vs ${normHoste} (ID: ${mId})`);
                z.domaci = normDomaci;
                z.hoste = normHoste;
                opravenaLigySet.add(leagueName);

                const docRef = db.collection("ligy").doc(leagueName).collection("sezony").doc(SEZONA_ID).collection("zapasy").doc(mId);
                batch.set(docRef, { domaci: normDomaci, hoste: normHoste }, { merge: true });
                batchCount++;

                if (batchCount >= 400) {
                    await batch.commit();
                    batch = db.batch();
                    batchCount = 0;
                }
            }
        }
        if (batchCount > 0) {
            await batch.commit();
        }
    }

    console.log("🚀 Všechna data jsou kompletně v RAM. Provádím tichou startovní inicializaci paměti...");
    await rekonstruujAgregatyVsechny(false, true); // isStartup = true (0 falešných pulsů, 0 přepisů Síně slávy)
    jeInicializovano = true;

    if (opravenaLigySet.size > 0) {
        for (const lName of opravenaLigySet) {
            await rekonstruujAgregatyProLigu(lName, true);
        }
        await generujHallOfFameR2();
    }
    console.log("✅ Úvodní inicializace paměti hotova (0 zbytečných pulsů, 0 přepisů Síně slávy). Hlídače jsou aktivní.");
}

function zapniReaktivniSluchatka() {
    // 🛡️ Zpětná kompatibilita: Všechny streamy se zapnuly a načetly rovnou v hydratujDataZFirestore()
}

// --- 📡 GLOBÁLNÍ LIVE RADAR PRO MENU A KATALOG (0 FIRESTORE READS) ---
let RAM_LAST_LIVE_RADAR_STR = "";

async function aktualizujLiveRadarR2() {
    const radarData = {};
    SEZNAM_LIG.forEach(lName => {
        const zapasy = Object.values(RAM_CENTRAL_MATCHES[lName] || {});
        radarData[lName] = zapasy.some(z => z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED");
    });

    const str = JSON.stringify(radarData);
    if (str !== RAM_LAST_LIVE_RADAR_STR) {
        RAM_LAST_LIVE_RADAR_STR = str;
        try {
            await r2Client.send(new PutObjectCommand({
                Bucket: BUCKET_NAME,
                Key: `sezony/${SEZONA_ID}/live_radar.json`,
                Body: str,
                ContentType: "application/json",
                CacheControl: "public, max-age=5, must-revalidate"
            }));
        } catch (e) {
            console.error("❌ Selhalo uložení live_radar.json do R2:", e.message);
        }
    }
}

// 🏛️ GENERÁTOR OFICIÁLNÍHO SOUBORU SÍNĚ SLÁVY NA CLOUDFLARE R2
async function generujHallOfFameR2() {
    const playersMap = {};

    SEZNAM_LIG.forEach(lName => {
        const lb = RAM_LEAGUE_LEADERBOARDS[lName];
        if (!lb || !lb.zebricek) return;

        lb.zebricek.forEach(p => {
            if (!p.uid || !p.tiperCard) return;
            const odehrano = (p.natipovaneVyhodnocene || 0) + (p.nenatipovaneVyhodnocene || 0);
            if (odehrano === 0) return;

            if (!playersMap[p.uid]) {
                playersMap[p.uid] = {
                    uid: p.uid,
                    nickname: p.nickname || 'Hráč',
                    isBot: Boolean(p.isBot),
                    leaguesCards: []
                };
            }
            playersMap[p.uid].leaguesCards.push({
                leagueName: lName,
                tiperCard: p.tiperCard,
                odehranoZapasu: odehrano
            });
        });
    });

    const playersList = Object.values(playersMap).map(p => {
        const count = p.leaguesCards.length;

        // ⚖️ ČISTÝ VÁŽENÝ PRŮMĚR PODLE SKUTEČNÉHO POČTU ODEHRANÝCH ZÁPASŮ (Každý zápas má stejnou hodnotu)
        let totalWeightedOvr = 0;
        let totalAllLeagueMatches = 0;

        p.leaguesCards.forEach(c => {
            const zPocet = Math.max(1, c.odehranoZapasu || c.tiperCard?.backSide?.totalMatches || 1);
            totalWeightedOvr += (c.tiperCard.ovr || 50) * zPocet;
            totalAllLeagueMatches += zPocet;
        });

        const masterOvr = totalAllLeagueMatches > 0 
            ? Math.min(99, Math.max(50, Math.round(totalWeightedOvr / totalAllLeagueMatches))) 
            : 60;

        let bestLeague = p.leaguesCards[0].leagueName;
        let maxOvr = -1;
        let sumPre = 0, sumOdv = 0, sumClu = 0, sumSta = 0, sumFor = 0, sumEfe = 0;
        let maxStreak = 0, sumExacts = 0, sumDraws = 0, maxRound = 0, sumMatches = 0;
        let sumAvgPts = 0;

        p.leaguesCards.forEach(c => {
            const tc = c.tiperCard;
            if ((tc.ovr || 0) > maxOvr) {
                maxOvr = tc.ovr;
                bestLeague = c.leagueName;
            }
            sumPre += (tc.stats?.pre || 60);
            sumOdv += (tc.stats?.odv || 60);
            sumClu += (tc.stats?.clu || 60);
            sumSta += (tc.stats?.sta || 60);
            sumFor += (tc.stats?.for || 60);
            sumEfe += (tc.stats?.efe || 60);

            if ((tc.badges?.streaks || 0) > maxStreak) maxStreak = tc.badges.streaks;
            sumExacts += (tc.badges?.exacts || 0);
            sumDraws += (tc.badges?.draws || 0);
            if ((tc.badges?.maxRound || 0) > maxRound) maxRound = tc.badges.maxRound;
            sumMatches += (tc.backSide?.totalMatches || 0);
            sumAvgPts += parseFloat(tc.backSide?.avgRoundPts || 0) || 0;
        });

        const bestCard = p.leaguesCards.find(c => c.leagueName === bestLeague)?.tiperCard || p.leaguesCards[0].tiperCard;

        let tier = 'bronze';
        if (masterOvr >= 90) tier = 'elite';
        else if (masterOvr >= 80) tier = 'gold';
        else if (masterOvr >= 70) tier = 'silver';

        return {
            uid: p.uid,
            nickname: p.nickname,
            masterOvr,
            tier,
            isBot: Boolean(p.isBot),
            archetype: bestCard.archetype || 'TAK',
            archetypeName: bestCard.archetypeName || 'Taktik',
            specialization: `Specializace: ${bestLeague}`,
            bestLeague,
            leaguesCount: count,
            stats: {
                pre: Math.round(sumPre / count),
                odv: Math.round(sumOdv / count),
                clu: Math.round(sumClu / count),
                sta: Math.round(sumSta / count),
                for: Math.round(sumFor / count),
                efe: Math.round(sumEfe / count)
            },
            badges: {
                exacts: sumExacts,
                streaks: maxStreak,
                draws: sumDraws,
                maxRound: maxRound
            },
            backSide: {
                totalMatches: sumMatches,
                avgRoundPts: `${(sumAvgPts / count).toFixed(1)} b.`,
                favTendency: bestCard.backSide?.favTendency || '–'
            }
        };
    });

    playersList.sort((a, b) => b.masterOvr - a.masterOvr || a.nickname.localeCompare(b.nickname, 'cs'));

    // 🏆 AUTORITATIVNÍ PŘEDVÝPOČET ŽEBŘÍČKŮ JEDNOTLIVÝCH LIG
    const byLeagueMap = {};
    SEZNAM_LIG.forEach(lName => {
        const lb = RAM_LEAGUE_LEADERBOARDS[lName];
        if (!lb || !lb.zebricek) return;

        const leaguePlayers = [];
        lb.zebricek.forEach(p => {
            if (!p.uid || !p.tiperCard) return;
            const odehrano = (p.natipovaneVyhodnocene || 0) + (p.nenatipovaneVyhodnocene || 0);
            if (odehrano === 0) return;

            leaguePlayers.push({
                uid: p.uid,
                nickname: p.nickname || 'Hráč',
                ovr: p.tiperCard.ovr || 60,
                tier: p.tiperCard.tier || 'bronze',
                archetype: p.tiperCard.archetype || 'TAK',
                archetypeName: p.tiperCard.archetypeName || 'Taktik',
                points: p.celkemBodu || 0,
                matches: odehrano
            });
        });

        if (leaguePlayers.length > 0) {
            leaguePlayers.sort((a, b) => b.ovr - a.ovr || b.points - a.points || a.nickname.localeCompare(b.nickname, 'cs'));
            byLeagueMap[lName] = leaguePlayers;
        }
    });

    const hofJson = {
        all: playersList,
        byLeague: byLeagueMap,
        aktualizovano: new Date().toISOString()
    };

    try {
        await r2Client.send(new PutObjectCommand({
            Bucket: BUCKET_NAME,
            Key: `sezony/${SEZONA_ID}/hall_of_fame.json`,
            Body: JSON.stringify(hofJson, null, 2),
            ContentType: "application/json",
            CacheControl: "public, max-age=10, must-revalidate"
        }));
        // 📡 RTDB MAJÁK PRO MOBILNÍ TELEFONY (Okamžitá hydratace Síně slávy v mobilu)
            try {
                await rtdb.ref(`system/hof_pulse`).set({
                    ts: Date.now(),
                    sezonaId: SEZONA_ID
                });
            } catch (rtdbErr) {
                console.warn("RTDB hof_pulse varování:", rtdbErr.message);
            }

            console.log(`🏛️ R2 SÍŇ SLÁVY: Vygenerován oficiální žebříček pro ${playersList.length} hráčů -> RTDB hof_pulse odeslán.`);
        } catch (err) {
            console.error("❌ Selhalo uložení hall_of_fame.json do R2:", err.message);
        }
    }

// --- 🧮 AGREGÁTOR PAMĚTI ---
async function rekonstruujAgregatyVsechny(forceWriteHistory = false, isStartup = false) {
    let anyPointsChanged = false;
    for (const leagueName of SEZNAM_LIG) {
        const pointsChanged = await rekonstruujAgregatyProLigu(leagueName, forceWriteHistory, isStartup);
        if (pointsChanged) anyPointsChanged = true;
    }
    // Při startu bota Síň slávy nepřepisujeme, spustí se jen při reálné změně bodů
    if (!isStartup && anyPointsChanged) {
        await generujHallOfFameR2();
    }
    await aktualizujLiveRadarR2();
}

// =========================================================================
// 🏴󠁧󠁢󠁥󠁮󠁧󠁿 PREMIER LEAGUE 2026/2027 - MATICE KOŠŮ A DERBY RIVALIT
// =========================================================================
const PL_BASKETS = {
    basket1: [
        "man city", "manchester city", "man. city", "mancity",
        "arsenal",
        "liverpool",
        "man united", "manchester united", "man. united", "man utd", "man. utd", "manunited",
        "aston villa", "villa",
        "chelsea"
    ],
    big5: [
        "man city", "manchester city", "man. city",
        "arsenal",
        "liverpool",
        "man united", "manchester united", "man. united", "man utd", "man. utd",
        "chelsea"
    ],
    basket2: [
        "newcastle", "newcastle united", "newcastle utd",
        "brighton", "brighton & hove albion", "brighton and hove albion",
        "tottenham", "tottenham hotspur", "spurs",
        "brentford",
        "crystal palace", "palace",
        "bournemouth", "afc bournemouth",
        "fulham"
    ],
    basket3: [
        "everton",
        "nottingham", "nottingham forest", "forest",
        "sunderland",
        "leeds", "leeds united", "leeds utd",
        "ipswich", "ipswich town",
        "coventry", "coventry city",
        "hull", "hull city"
    ]
};

const PL_DERBY_PAIRINGS = [
    ["arsenal", "tottenham hotspur"], ["arsenal", "tottenham"],
    ["chelsea", "tottenham hotspur"], ["chelsea", "tottenham"],
    ["liverpool", "everton"],
    ["newcastle united", "sunderland"], ["newcastle", "sunderland"],
    ["brighton & hove albion", "crystal palace"], ["brighton", "crystal palace"],
    ["brentford", "fulham"],
    ["chelsea", "fulham"],
    ["chelsea", "brentford"],
    ["leeds united", "hull city"], ["leeds", "hull"]
];

const PL_URCI_KOS = (tym) => {
    const t = PL_NORM(tym);
    if (PL_BASKETS.basket1.some(x => t.includes(x) || x.includes(t))) return 1;
    if (PL_BASKETS.basket2.some(x => t.includes(x) || x.includes(t))) return 2;
    return 3;
};

const RAM_PREV_TOP_MATCH_IDS = {};

// 🤖 AUTONOMNÍ GENERÁTOR TOP ZÁPASŮ
async function autoGenerujTopZapasyProLigu(leagueName, realLeagueData) {
    const pravidla = PRAVIDLA_LIG[leagueName];
    if (!pravidla || !pravidla.hasTopMatch) return;

    if (realLeagueData && realLeagueData.hasTopMatch === false) return;

    const centralMatches = RAM_CENTRAL_MATCHES[leagueName] || {};
    const zapasyPole = Object.entries(centralMatches).map(([id, z]) => ({ ...z, id }));
    if (zapasyPole.length === 0) return;

    const kolaMap = {};
    zapasyPole.forEach(z => {
        const k = String(z.kolo || "Šampionát").trim();
        if (!kolaMap[k]) kolaMap[k] = [];
        kolaMap[k].push(z);
    });

    const seznamKol = Object.keys(kolaMap);
    const totalRounds = seznamKol.length;

    let plnePokryto = true;
    for (const [koloNazev, zapasyVKole] of Object.entries(kolaMap)) {
        const topInRound = zapasyVKole.filter(z => z.isTopMatch);
        if (topInRound.length !== 1) {
            plnePokryto = false;
            break;
        }
    }

    if (plnePokryto) return;

    if (leagueName === "Premier League") {
        console.log(`⚡ BOT DAEMON [${leagueName}]: Generuji neprůstřelný rozpis TOP zápasů (${totalRounds} kol)...`);

        const prevProposalIds = RAM_PREV_TOP_MATCH_IDS[leagueName] || [];
        const bannedMatchIds = new Set();
        if (prevProposalIds.length > 0) {
            const shufflePrev = [...prevProposalIds].sort(() => Math.random() - 0.5);
            const banCount = Math.floor(Math.random() * 2) + 2;
            for (let b = 0; b < Math.min(banCount, shufflePrev.length); b++) {
                bannedMatchIds.add(shufflePrev[b]);
            }
        }

        const seedTeamBonus = {};
        zapasyPole.forEach(m => {
            const d = String(m.domaci || '').trim();
            const h = String(m.hoste || '').trim();
            if (!seedTeamBonus[d]) seedTeamBonus[d] = Math.random() * 45;
            if (!seedTeamBonus[h]) seedTeamBonus[h] = Math.random() * 45;
        });

        const calcMatchBaseScore = (z) => {
            const d = String(z.domaci || '').trim();
            const h = String(z.hoste || '').trim();
            const kosD = PL_URCI_KOS(d);
            const kosH = PL_URCI_KOS(h);

            let score = 0;
            if (kosD === kosH) {
                if (kosD === 1) score += 500;
                else if (kosD === 2) score += 300;
                else score += 150;
            } else if ((kosD === 2 && kosH === 3) || (kosD === 3 && kosH === 2)) {
                score += 40;
            } else {
                score += 10;
            }

            const jeDerby = PL_DERBY_PAIRINGS.some(pair => {
                const p0 = PL_NORM(pair[0]); const p1 = PL_NORM(pair[1]);
                const nd = PL_NORM(d); const nh = PL_NORM(h);
                return (nd.includes(p0) && nh.includes(p1)) || (nd.includes(p1) && nh.includes(p0));
            });
            if (jeDerby) score += 100;

            score += (seedTeamBonus[d] || 0) + (seedTeamBonus[h] || 0);
            return score;
        };

        const runTieredBottleneckPass = () => {
            const vybraneMapa = {};
            const tymCount = {};
            const tymPosledniKolo = {};
            const odehraneDvojice = new Set();
            let totalScore = 0;

            const roundData = seznamKol.map((roundName, rIdx) => {
                const matches = kolaMap[roundName] || [];
                const inBasketMatches = matches.filter(z => PL_URCI_KOS(z.domaci) === PL_URCI_KOS(z.hoste));
                return {
                    roundName,
                    rIdx,
                    strictCount: inBasketMatches.length,
                    allMatches: matches
                };
            });

            const prioritizedRounds = [...roundData].sort((a, b) => {
                if (a.strictCount !== b.strictCount) return a.strictCount - b.strictCount;
                return (b.rIdx - a.rIdx) + (Math.random() * 6 - 3);
            });

            for (const rInfo of prioritizedRounds) {
                const rIdx = rInfo.rIdx;
                const roundName = rInfo.roundName;
                const matches = rInfo.allMatches;
                let vybranyZapas = null;

                for (let tier = 1; tier <= 4; tier++) {
                    let bestMatch = null;
                    let bestVal = -Infinity;

                    for (const z of matches) {
                        if (bannedMatchIds.has(z.id) && tier < 4) continue;

                        const d = String(z.domaci || '').trim();
                        const h = String(z.hoste || '').trim();
                        const kosD = PL_URCI_KOS(d);
                        const kosH = PL_URCI_KOS(h);
                        const dvojiceKlic = [PL_NORM(d), PL_NORM(h)].sort().join(' vs ');

                        const cD = tymCount[d] || 0;
                        const cH = tymCount[h] || 0;

                        if ((kosD === 1 && kosH === 3) || (kosD === 3 && kosH === 1)) continue;
                        if (cD >= 4 || cH >= 4) continue;
                        if (odehraneDvojice.has(dvojiceKlic)) continue;

                        if (tier === 1) {
                            if (kosD !== kosH) continue;
                            if (tymPosledniKolo[d] !== undefined && Math.abs(rIdx - tymPosledniKolo[d]) < 3) continue;
                            if (tymPosledniKolo[h] !== undefined && Math.abs(rIdx - tymPosledniKolo[h]) < 3) continue;
                        } else if (tier === 2) {
                            if (kosD !== kosH) continue;
                            if (tymPosledniKolo[d] !== undefined && Math.abs(rIdx - tymPosledniKolo[d]) < 2) continue;
                            if (tymPosledniKolo[h] !== undefined && Math.abs(rIdx - tymPosledniKolo[h]) < 2) continue;
                        } else if (tier === 3) {
                            if (kosD === 1 || kosH === 1) continue;
                            if (!((kosD === 2 && kosH === 3) || (kosD === 3 && kosH === 2))) continue;
                            if (tymPosledniKolo[d] !== undefined && Math.abs(rIdx - tymPosledniKolo[d]) < 2) continue;
                            if (tymPosledniKolo[h] !== undefined && Math.abs(rIdx - tymPosledniKolo[h]) < 2) continue;
                        } else if (tier === 4) {
                            if (tymPosledniKolo[d] !== undefined && Math.abs(rIdx - tymPosledniKolo[d]) < 1) continue;
                            if (tymPosledniKolo[h] !== undefined && Math.abs(rIdx - tymPosledniKolo[h]) < 1) continue;
                        }

                        let score = calcMatchBaseScore(z);
                        if (kosD === 1 && cD < 4) score += (4 - cD) * 100;
                        if (kosH === 1 && cH < 4) score += (4 - cH) * 100;
                        if (cD < 3) score += (3 - cD) * 50;
                        if (cH < 3) score += (3 - cH) * 50;
                        score += Math.random() * 30;

                        if (score > bestVal) {
                            bestVal = score;
                            bestMatch = z;
                        }
                    }

                    if (bestMatch) {
                        vybranyZapas = bestMatch;
                        break;
                    }
                }

                if (vybranyZapas) {
                    const d = String(vybranyZapas.domaci || '').trim();
                    const h = String(vybranyZapas.hoste || '').trim();
                    const dvojiceKlic = [PL_NORM(d), PL_NORM(h)].sort().join(' vs ');

                    vybraneMapa[roundName] = vybranyZapas.id;
                    tymCount[d] = (tymCount[d] || 0) + 1;
                    tymCount[h] = (tymCount[h] || 0) + 1;
                    tymPosledniKolo[d] = rIdx;
                    tymPosledniKolo[h] = rIdx;
                    odehraneDvojice.add(dvojiceKlic);
                    totalScore += calcMatchBaseScore(vybranyZapas);
                }
            }

            PL_BASKETS.basket1.forEach(b1Tym => {
                const realKey = Object.keys(tymCount).find(k => PL_NORM(k).includes(b1Tym) || b1Tym.includes(PL_NORM(k)));
                const cnt = realKey ? tymCount[realKey] : 0;
                if (cnt === 4) totalScore += 5000;
                else totalScore -= Math.abs(4 - cnt) * 20000;
            });

            Object.values(tymCount).forEach(cnt => {
                if (cnt >= 3 && cnt <= 4) totalScore += 1000;
                else if (cnt < 3) totalScore -= (3 - cnt) * 10000;
                else if (cnt > 4) totalScore -= (cnt - 4) * 30000;
            });

            return { mapa: vybraneMapa, score: totalScore };
        };

        let bestResult = null;
        let maxScore = -Infinity;

        for (let sim = 0; sim < 300; sim++) {
            const res = runTieredBottleneckPass();
            if (res && res.score > maxScore && Object.keys(res.mapa).length === totalRounds) {
                maxScore = res.score;
                bestResult = res;
            }
        }

        if (bestResult && bestResult.mapa) {
            const selectedIds = new Set(Object.values(bestResult.mapa));
            RAM_PREV_TOP_MATCH_IDS[leagueName] = Array.from(selectedIds);

            for (const match of zapasyPole) {
                const statusChceTop = selectedIds.has(match.id);
                if (match.isTopMatch !== statusChceTop) {
                    match.isTopMatch = statusChceTop;
                    if (RAM_CENTRAL_MATCHES[leagueName][match.id]) {
                        RAM_CENTRAL_MATCHES[leagueName][match.id].isTopMatch = statusChceTop;
                    }
                    try {
                        await db.collection("ligy").doc(leagueName)
                            .collection("sezony").doc(SEZONA_ID)
                            .collection("zapasy").doc(match.id)
                            .set({ isTopMatch: statusChceTop }, { merge: true });
                    } catch (e) {
                        console.error(`❌ Selhal zápis TOP zápasu v bot.mjs pro ${match.id}:`, e);
                    }
                }
            }
            console.log(`✅ BOT DAEMON [${leagueName}]: Rozpis TOP zápasů úspěšně nastaven.`);
            return;
        }
    }

    // Generická pojistka pro ostatní ligy
    const DERBY_SLAGRY = [
        "Sparta-Slavia", "Slavia-Sparta", "Plzeň-Sparta", "Sparta-Plzeň", "Slavia-Plzeň", "Plzeň-Slavia"
    ];

    const topUcastTymu = {};
    zapasyPole.forEach(z => {
        if (z.isTopMatch) {
            topUcastTymu[z.domaci] = (topUcastTymu[z.domaci] || 0) + 1;
            topUcastTymu[z.hoste] = (topUcastTymu[z.hoste] || 0) + 1;
        }
    });

    const spocitejSkoreZapasu = (m) => {
        let skore = 100;
        const ucastDom = topUcastTymu[m.domaci] || 0;
        const ucastHos = topUcastTymu[m.hoste] || 0;
        skore -= (ucastDom + ucastHos) * 25;
        const dvojice = `${m.domaci}-${m.hoste}`;
        if (DERBY_SLAGRY.some(d => d.toLowerCase() === dvojice.toLowerCase())) {
            skore += 40;
        }
        return skore;
    };

    for (const [koloNazev, zapasyVKole] of Object.entries(kolaMap)) {
        const topZapasyVKole = zapasyVKole.filter(z => z.isTopMatch);

        if (topZapasyVKole.length > 1) {
            topZapasyVKole.sort((a, b) => spocitejSkoreZapasu(b) - spocitejSkoreZapasu(a));
            const prebyvajici = topZapasyVKole.slice(1);

            for (const zPrebyvajici of prebyvajici) {
                if (zPrebyvajici.isTopMatch) {
                    zPrebyvajici.isTopMatch = false;
                    if (RAM_CENTRAL_MATCHES[leagueName][zPrebyvajici.id]) {
                        RAM_CENTRAL_MATCHES[leagueName][zPrebyvajici.id].isTopMatch = false;
                    }
                    try {
                        await db.collection("ligy").doc(leagueName)
                            .collection("sezony").doc(SEZONA_ID)
                            .collection("zapasy").doc(zPrebyvajici.id)
                            .set({ isTopMatch: false }, { merge: true });
                    } catch (e) {}
                }
            }
            continue;
        }

        if (topZapasyVKole.length === 1) continue;

        const neodehrane = zapasyVKole.filter(z => z.vysledek_domaci === undefined && z.apiStatus !== "IN_PLAY" && z.apiStatus !== "PAUSED");
        if (neodehrane.length === 0) continue;

        let nejlepsiZapas = null;
        let nejvyssiSkore = -Infinity;

        neodehrane.forEach(match => {
            const skore = spocitejSkoreZapasu(match);
            if (skore > nejvyssiSkore) {
                nejvyssiSkore = skore;
                nejlepsiZapas = match;
            }
        });

        if (nejlepsiZapas && !nejlepsiZapas.isTopMatch) {
            nejlepsiZapas.isTopMatch = true;
            if (RAM_CENTRAL_MATCHES[leagueName][nejlepsiZapas.id]) {
                RAM_CENTRAL_MATCHES[leagueName][nejlepsiZapas.id].isTopMatch = true;
            }

            try {
                await db.collection("ligy").doc(leagueName)
                    .collection("sezony").doc(SEZONA_ID)
                    .collection("zapasy").doc(nejlepsiZapas.id)
                    .set({ isTopMatch: true }, { merge: true });
            } catch (e) {
                console.error(`❌ Selhal automatický zápis TOP zápasu pro ${nejlepsiZapas.id}:`, e);
            }
        }
    }
}

// 💡 SPOLEČNÝ ANALYTICKÝ MOZEK RADARU
function spoctiRadarStatistikyBot(centralMatches, uzivateleProfily, uzivateleTipy, leagueName) {
    const ligaKlic = String(leagueName).replace(/ /g, "_");
    const zapasyPole = Object.entries(centralMatches).map(([id, z]) => ({ ...z, id }));
    const odehraneZapasy = zapasyPole.filter(z => 
        z.vysledek_domaci !== undefined && z.vysledek_domaci !== null && 
        z.apiStatus !== "IN_PLAY" && z.apiStatus !== "PAUSED"
    );

    if (odehraneZapasy.length === 0) {
        return {
            totalniVybuchy: [],
            vlciSamotari: [],
            zlatyDul: null,
            stedrostKlubu: [],
            nejcastejsiTip: "–",
            nejcastejsiTipPct: 0,
            nejcastejsiVysledek: "–",
            nejcastejsiVysledekPct: 0,
            uspesnostTendencePct: 0,
            uspesnostPresnePct: 0,
            smolarSezony: null,
            hrdinaSezony: null
        };
    }

    const totalniVybuchy = [];
    const vlciSamotari = [];
    let zlatyDul = null;
    let maxRozdanoBodu = -1;

    const klubyStats = {};
    const cetnostTipu = {};
    const cetnostVysledku = {};
    const smolariMap = {};

    let celkemTipuSez = 0;
    let celkemSpravnychTendenci = 0;
    let celkemPresnychTref = 0;

    // ⏱️ PŘESNÉ CHRONOLOGICKÉ ŘAZENÍ ODEHRANÝCH ZÁPASŮ PODLE DATA A ČASU
    const odehraneZapasyChrono = [...odehraneZapasy].sort((a, b) => (Date.parse(a.datum) || 0) - (Date.parse(b.datum) || 0));

    // 🦸 VÝPOČET NEJDELŠÍ NESTANOVENÉ BODOVÉ ŠŇŮRY PRO KAŽDÉHO HRÁČE
    const streakMap = {};
    Object.keys(uzivateleProfily).forEach(uid => {
        const p = uzivateleProfily[uid];
        if (!p.leagues || !p.leagues.includes(leagueName)) return;

        const uSouteze = uzivateleTipy[uid] || {};
        const uSoutezData = uSouteze[ligaKlic] || {};
        const uTips = uSoutezData.tipy || {};

        let curStreak = 0;
        let curStreakPts = 0;
        let bestStreak = 0;
        let bestStreakPts = 0;

        odehraneZapasyChrono.forEach(zapas => {
            const uTip = uTips[zapas.id];
            if (!uTip || uTip.tip_domaci === undefined || uTip.tip_domaci === null || String(uTip.tip_domaci).trim() === '') {
                curStreak = 0;
                curStreakPts = 0;
                return;
            }

            const tDom = parseInt(uTip.tip_domaci);
            const tHos = parseInt(uTip.tip_hoste);
            const rDom = parseInt(zapas.vysledek_domaci);
            const rHos = parseInt(zapas.vysledek_hoste);

            if (isNaN(tDom) || isNaN(tHos) || isNaN(rDom) || isNaN(rHos)) {
                curStreak = 0;
                curStreakPts = 0;
                return;
            }

            const body = vypocitejBodyZapasuLocal(tDom, tHos, rDom, rHos, uTip.postup, zapas.postup, zapas.isPlayoff, zapas.isTopMatch, leagueName);

            if (body > 0) {
                curStreak++;
                curStreakPts += body;
                if (curStreak > bestStreak || (curStreak === bestStreak && curStreakPts > bestStreakPts)) {
                    bestStreak = curStreak;
                    bestStreakPts = curStreakPts;
                }
            } else {
                curStreak = 0;
                curStreakPts = 0;
            }
        });

        if (bestStreak > 0) {
            streakMap[uid] = { nick: p.nickname, streak: bestStreak, points: bestStreakPts };
        }
    });

    let hrdinaSezony = null;
    const allStreaks = Object.values(streakMap);
    if (allStreaks.length > 0) {
        const maxStreak = Math.max(...allStreaks.map(s => s.streak));
        if (maxStreak > 0) {
            const topStreakUsers = allStreaks.filter(s => s.streak === maxStreak);
            const maxPtsInStreak = Math.max(...topStreakUsers.map(s => s.points));
            const bestHeroes = topStreakUsers.filter(s => s.points === maxPtsInStreak);
            const heroNicks = bestHeroes.map(h => h.nick).join(", ");
            hrdinaSezony = {
                names: heroNicks,
                pocet: maxStreak,
                body: maxPtsInStreak
            };
        }
    }

    odehraneZapasy.forEach(zapas => {
        const rDom = parseInt(zapas.vysledek_domaci);
        const rHos = parseInt(zapas.vysledek_hoste);
        if (isNaN(rDom) || isNaN(rHos)) return;

        const isHockey = leagueName.includes("hokej") || leagueName.includes("Extraliga");

        let vysledekStr = `${rDom} : ${rHos}`;
        if (isHockey && rDom === rHos) {
            if (zapas.postup === 'domaci') vysledekStr = `${rDom + 1} : ${rHos}p`;
            else if (zapas.postup === 'hoste') vysledekStr = `${rDom} : ${rHos + 1}p`;
            else vysledekStr = `${rDom} : ${rHos}p`;
        }
        cetnostVysledku[vysledekStr] = (cetnostVysledku[vysledekStr] || 0) + 1;

        let celkemBoduZapasu = 0;
        let presnychZasahu = 0;
        const hraciSBody = [];
        const hraciSTendenci = [];
        let tipovaloLidi = 0;
        const dNazev = zapas.domaci || "Domácí";
        const hNazev = zapas.hoste || "Hosté";

        if (!klubyStats[dNazev]) klubyStats[dNazev] = { body: 0, zapasu: 0, uspesne: 0, celkemTipu: 0 };
        if (!klubyStats[hNazev]) klubyStats[hNazev] = { body: 0, zapasu: 0, uspesne: 0, celkemTipu: 0 };
        klubyStats[dNazev].zapasu++;
        klubyStats[hNazev].zapasu++;

        Object.keys(uzivateleProfily).forEach(uid => {
            const p = uzivateleProfily[uid];
            if (!p.leagues || !p.leagues.includes(leagueName)) return;

            const uSouteze = uzivateleTipy[uid] || {};
            const uSoutezData = uSouteze[ligaKlic] || { tipy: {} };
            const uTips = uSoutezData.tipy || {};
            const uTip = uTips[zapas.id] || uTips[zapas.matchId];

            if (!uTip || uTip.tip_domaci === undefined || uTip.tip_domaci === null || String(uTip.tip_domaci).trim() === '') return;

            const tDom = parseInt(uTip.tip_domaci);
            const tHos = parseInt(uTip.tip_hoste);
            if (isNaN(tDom) || isNaN(tHos)) return;

            tipovaloLidi++;
            celkemTipuSez++;

            let tipStr = `${tDom} : ${tHos}`;
            if (isHockey && tDom === tHos) {
                if (uTip.postup === 'domaci') tipStr = `${tDom + 1} : ${tHos}p`;
                else if (uTip.postup === 'hoste') tipStr = `${tDom} : ${tHos + 1}p`;
                else tipStr = `${tDom} : ${tHos}p`;
            }
            cetnostTipu[tipStr] = (cetnostTipu[tipStr] || 0) + 1;

            const body = vypocitejBodyZapasuLocal(tDom, tHos, rDom, rHos, uTip.postup, zapas.postup, zapas.isPlayoff, zapas.isTopMatch, leagueName);
            klubyStats[dNazev].celkemTipu++;
            klubyStats[hNazev].celkemTipu++;

            const vyzadujePostup = isHockey || zapas.isPlayoff;
            const jePresny = (tDom === rDom && tHos === rHos && (!vyzadujePostup || rDom !== rHos || uTip.postup === zapas.postup));

            let jeTendence = false;
            if (isHockey && rDom === rHos) {
                jeTendence = (tDom === tHos && Boolean(uTip.postup) && uTip.postup === zapas.postup);
            } else {
                jeTendence = (tDom > tHos && rDom > rHos) || (tDom < tHos && rDom < rHos) || (tDom === tHos && rDom === rHos);
            }

            if (jePresny) celkemPresnychTref++;
            if (jeTendence) celkemSpravnychTendenci++;

            if (body > 0) {
                celkemBoduZapasu += body;
                hraciSBody.push({ uid, nick: p.nickname, body, tip: tipStr });
                // 🐺 Do Vlka samotáře: v hokeji kdokoliv s body > 0 (gól útěchy tu není), ve fotbale vyřazujeme gól útěchy
                const maPlatnouTrefu = isHockey ? (body > 0) : (jeTendence || jePresny);
                if (maPlatnouTrefu) {
                    hraciSTendenci.push({ uid, nick: p.nickname, body, tip: tipStr });
                }
                klubyStats[dNazev].body += body;
                klubyStats[hNazev].body += body;
                klubyStats[dNazev].uspesne++;
                klubyStats[hNazev].uspesne++;
            }

            if (jePresny) {
                presnychZasahu++;
            } else {
                const rozdil = Math.abs(tDom - rDom) + Math.abs(tHos - rHos);
                if (rozdil === 1) {
                    smolariMap[uid] = (smolariMap[uid] || 0) + 1;
                }
            }
        });

        const zapasLabel = `${dNazev} ${vysledekStr} ${hNazev}`;
        const koloLabel = zapas.kolo || "Šampionát";

        if (tipovaloLidi > 0 && hraciSBody.length === 0) {
            totalniVybuchy.push({ zapas: zapasLabel, kolo: koloLabel, datum: zapas.datum });
        }

        if (tipovaloLidi > 1 && hraciSTendenci.length === 1) {
            vlciSamotari.push({ zapas: zapasLabel, kolo: koloLabel, hrac: hraciSTendenci[0].nick, body: hraciSTendenci[0].body, tip: hraciSTendenci[0].tip, datum: zapas.datum });
        }

        if (celkemBoduZapasu > maxRozdanoBodu || (celkemBoduZapasu === maxRozdanoBodu && zlatyDul && presnychZasahu > zlatyDul.presnych)) {
            maxRozdanoBodu = celkemBoduZapasu;
            zlatyDul = { zapas: zapasLabel, kolo: koloLabel, rozdanoBodu: celkemBoduZapasu, presnych: presnychZasahu };
        }
    });

    const stedrostKlubu = Object.entries(klubyStats).map(([tym, d]) => ({
        tym: tym,
        prumerBodu: d.zapasu > 0 ? parseFloat((d.body / d.zapasu).toFixed(1)) : 0,
        uspesnost: d.celkemTipu > 0 ? Math.round((d.uspesne / d.celkemTipu) * 100) : 0,
        celkemBodu: d.body,
        zapasu: d.zapasu
    })).sort((a, b) => {
        if (b.prumerBodu !== a.prumerBodu) return b.prumerBodu - a.prumerBodu;
        return b.uspesnost - a.uspesnost;
    });

    const sortedTipy = Object.entries(cetnostTipu).sort((a, b) => b[1] - a[1]);
    const topTip = sortedTipy[0] ? sortedTipy[0][0] : "–";
    const topTipCount = sortedTipy[0] ? sortedTipy[0][1] : 0;
    const topTipPct = celkemTipuSez > 0 ? Math.round((topTipCount / celkemTipuSez) * 100) : 0;

    const sortedVysledky = Object.entries(cetnostVysledku).sort((a, b) => b[1] - a[1]);
    const topVysledek = sortedVysledky[0] ? sortedVysledky[0][0] : "–";
    const topVysledekCount = sortedVysledky[0] ? sortedVysledky[0][1] : 0;
    const topVysledekPct = odehraneZapasy.length > 0 ? Math.round((topVysledekCount / odehraneZapasy.length) * 100) : 0;

    let maxSmula = 0;
        Object.values(smolariMap).forEach(count => {
            if (count > maxSmula) maxSmula = count;
        });
        const topSmolari = maxSmula > 0
            ? Object.entries(smolariMap)
                .filter(([_, count]) => count === maxSmula)
                .map(([uid]) => uzivateleProfily[uid]?.nickname || 'Hráč')
            : [];

        // ⏱️ PŘÍSNÉ CHRONOLOGICKÉ ŘAZENÍ OD NEJNOVĚJŠÍHO (8. KOLO PŘED 6. KOLEM)
        totalniVybuchy.sort((a, b) => (Date.parse(b.datum) || 0) - (Date.parse(a.datum) || 0));
        vlciSamotari.sort((a, b) => (Date.parse(b.datum) || 0) - (Date.parse(a.datum) || 0));

        return {
            totalniVybuchy: totalniVybuchy,
            vlciSamotari: vlciSamotari,
            zlatyDul: zlatyDul,
            stedrostKlubu: stedrostKlubu,
            nejcastejsiTip: topTip,
            nejcastejsiTipPct: topTipPct,
            nejcastejsiVysledek: topVysledek,
            nejcastejsiVysledekPct: topVysledekPct,
            uspesnostTendencePct: celkemTipuSez > 0 ? Math.round((celkemSpravnychTendenci / celkemTipuSez) * 100) : 0,
            uspesnostPresnePct: celkemTipuSez > 0 ? Math.round((celkemPresnychTref / celkemTipuSez) * 100) : 0,
            smolarSezony: topSmolari.length > 0 ? { names: topSmolari.join(', '), nick: topSmolari[0], pocet: maxSmula } : null,
            hrdinaSezony: hrdinaSezony
        };
}

// 👥 AUTONOMNÍ GENERÁTOR ŽEBŘÍČKŮ SOUKROMÝCH SKUPIN NA CLOUDFLARE R2 (VČETNĚ LOKÁLNÍCH STATISTIK A RADARU)
async function generujSkupinyProLigu(leagueName, zebricekPole, zebricekLivePole, timestampNow, leaderboardJson = null, zebricekMapa = null, kolaZapasyMap = null, dohranaKolaSet = null) {
  const aktivniSkupiny = Object.values(RAM_GROUPS).filter(g => g.liga === leagueName && g.status === "ACTIVE");
  if (aktivniSkupiny.length === 0) return;

  const centralMatches = RAM_CENTRAL_MATCHES[leagueName] || {};
  const ligaKlic = String(leagueName).replace(/ /g, "_");

  for (const grp of aktivniSkupiny) {
    const clenoveSet = new Set(grp.clenove || []);
    const grpZebricek = zebricekPole.filter(p => clenoveSet.has(p.uid));
    const grpZebricekLive = zebricekLivePole.filter(p => clenoveSet.has(p.uid)).map(p => ({ ...p }));

    grpZebricekLive.forEach((pLive, idxLive) => {
      const idxOfficial = grpZebricek.findIndex(pOff => pOff.uid === pLive.uid);
      pLive.poziceDelta = idxOfficial !== -1 ? (idxOfficial - idxLive) : 0;
    });

    const grpMapaPrezdivek = {};
    grpZebricek.forEach(p => {
      if (p.email) grpMapaPrezdivek[p.email] = p.nickname;
      if (p.uid) grpMapaPrezdivek[p.uid] = p.nickname;
    });

    // 1. 🐺 LOKÁLNÍ RADAR PRO SKUPINU (Vlci samotáři, Zlatý důl, Totální výbuchy pouze mezi členy party)
    const grpProfiles = {};
    (grp.clenove || []).forEach(mUid => {
      if (RAM_USERS_PROFILES[mUid]) {
        grpProfiles[mUid] = RAM_USERS_PROFILES[mUid];
      }
    });
    const grpRadar = spoctiRadarStatistikyBot(centralMatches, grpProfiles, RAM_USERS_TIPS, leagueName);
    if (leaderboardJson?.radar?.stedrostKlubu) {
      grpRadar.stedrostKlubu = leaderboardJson.radar.stedrostKlubu;
    }

    // 2. 📊 LOKÁLNÍ REKORDY A STATISTIKY PARTY (Přesné výsledky, TOP zápasy, tendence)
    const computeTop3Grp = (arr, valKey) => {
      const valid = arr.map(p => ({ nickname: p.nickname, val: p[valKey] || 0 })).filter(p => p.val > 0);
      const uniqueVals = [...new Set(valid.map(p => p.val))].sort((a, b) => b - a).slice(0, 3);
      return uniqueVals.map(val => {
        const names = valid.filter(p => p.val === val).map(p => p.nickname).join(', ');
        return { count: val, points: val, names, text: names };
      });
    };

    const grpTop3Presne = computeTop3Grp(grpZebricek, 'presneVysledkyCount');
    const grpTop3PresneTop = computeTop3Grp(grpZebricek, 'presneTopMatchesCount');
    const grpTop3SpravneTendence = computeTop3Grp(grpZebricek, 'spravneTendenceCount');
    const grpTop3PresneLive = computeTop3Grp(grpZebricekLive, 'presneVysledkyCount');
    const grpTop3PresneTopLive = computeTop3Grp(grpZebricekLive, 'presneTopMatchesCount');
    const grpTop3SpravneTendenceLive = computeTop3Grp(grpZebricekLive, 'spravneTendenceCount');

    // ⚡ Rekord za jedno kolo uvnitř party
    const vsechnyKolaZiskyGrp = [];
    const vsechnyKolaZiskyGrpLive = [];
    if (zebricekMapa) {
      grpZebricek.forEach(p => {
        const uData = zebricekMapa[p.uid];
        if (uData?.bodyPoKolech) {
          Object.entries(uData.bodyPoKolech).forEach(([klicKola, pts]) => {
            if (pts > 0) vsechnyKolaZiskyGrp.push({ nickname: p.nickname, points: pts, round: klicKola });
          });
        }
        if (uData?.bodyPoKolechLive) {
          Object.entries(uData.bodyPoKolechLive).forEach(([klicKola, pts]) => {
            if (pts > 0) vsechnyKolaZiskyGrpLive.push({ nickname: p.nickname, points: pts, round: klicKola });
          });
        }
      });
    }
    const computeTopKolaGrp = (list) => {
      const unique = [...new Set(list.map(p => p.points))].sort((a, b) => b - a).slice(0, 3);
      return unique.map(points => {
        const entries = list.filter(p => p.points === points);
        const text = entries.map(e => `${e.nickname} (${e.round})`).join(', ');
        return { points, text };
      });
    };
    const grpTop3Kola = computeTopKolaGrp(vsechnyKolaZiskyGrp);
    const grpTop3KolaLive = computeTopKolaGrp(vsechnyKolaZiskyGrpLive.length > 0 ? vsechnyKolaZiskyGrpLive : vsechnyKolaZiskyGrp);

    // 👑 Tituly Hráč kola uvnitř party
    const grpVyhraVKolePocet = {};
    const grpVyhranaKolaSeznam = {};
    if (dohranaKolaSet && zebricekMapa) {
      dohranaKolaSet.forEach(klicKola => {
        let maxPtsGrp = -Infinity;
        grpZebricek.forEach(p => {
          const pts = zebricekMapa[p.uid]?.bodyPoKolech?.[klicKola];
          if (pts !== undefined && pts > maxPtsGrp && pts > 0) maxPtsGrp = pts;
        });
        if (maxPtsGrp > 0) {
          grpZebricek.forEach(p => {
            if (zebricekMapa[p.uid]?.bodyPoKolech?.[klicKola] === maxPtsGrp) {
              const nick = p.nickname;
              grpVyhraVKolePocet[nick] = (grpVyhraVKolePocet[nick] || 0) + 1;
              if (!grpVyhranaKolaSeznam[nick]) grpVyhranaKolaSeznam[nick] = [];
              grpVyhranaKolaSeznam[nick].push(klicKola);
            }
          });
        }
      });
    }
    const vsechnyHraciKolaGrp = Object.keys(grpVyhraVKolePocet).map(nick => ({
      nickname: nick,
      count: grpVyhraVKolePocet[nick],
      rounds: (grpVyhranaKolaSeznam[nick] || []).join(' & ')
    })).filter(p => p.count > 0);
    const unikatniHraciKolaBadgesGrp = [...new Set(vsechnyHraciKolaGrp.map(p => p.count))].sort((a, b) => b - a).slice(0, 3);
    const grpTop3HraciKola = unikatniHraciKolaBadgesGrp.map(count => {
      const entries = vsechnyHraciKolaGrp.filter(p => p.count === count);
      const names = entries.map(e => `${e.nickname} (${e.rounds})`).join(', ');
      return { count, names };
    });

    // 💎 Perfektní kola členů party
    const grpPerfektniKola = (leaderboardJson?.perfektniKola || []).filter(pk => clenoveSet.has(pk.uid));

    // 📈 Otevřená kola uvnitř party
    const grpOtevrenaKolaStatistiky = (leaderboardJson?.otevrenaKolaSeznam || []).map(klicKola => {
      const zisky = grpZebricek.map(p => ({
        nickname: p.nickname,
        points: zebricekMapa?.[p.uid]?.bodyPoKolech?.[klicKola] || 0
      }));
      const unikatni = [...new Set(zisky.map(p => p.points))].sort((a, b) => b - a).slice(0, 3);
      const top3 = unikatni.map(points => ({
        points,
        names: zisky.filter(p => p.points === points).map(p => p.nickname).join(', ')
      }));
      return { round: klicKola, top3 };
    });

    const grpOtevrenaKolaStatistikyLive = (leaderboardJson?.otevrenaKolaSeznam || []).map(klicKola => {
      const zisky = grpZebricek.map(p => ({
        nickname: p.nickname,
        points: zebricekMapa?.[p.uid]?.bodyPoKolechLive?.[klicKola] !== undefined 
          ? zebricekMapa[p.uid].bodyPoKolechLive[klicKola] 
          : (zebricekMapa?.[p.uid]?.bodyPoKolech?.[klicKola] || 0)
      }));
      const unikatni = [...new Set(zisky.map(p => p.points))].sort((a, b) => b - a).slice(0, 3);
      const top3 = unikatni.map(points => ({
        points,
        names: zisky.filter(p => p.points === points).map(p => p.nickname).join(', ')
      }));
      return { round: klicKola, top3 };
    });

    // 🏆 Souhrny kol upravené pro partu (Hráč kola v partě, TOP zápasy party)
    const grpKolaSouhrn = {};
    if (kolaZapasyMap) {
      Object.keys(kolaZapasyMap).forEach(klicKola => {
        const zapasyVKole = kolaZapasyMap[klicKola] || [];
        const isFinished = dohranaKolaSet?.has(klicKola) || false;

        let maxPts = -Infinity;
        let winners = [];
        grpZebricek.forEach(p => {
          const uData = zebricekMapa?.[p.uid];
          const pts = uData?.bodyPoKolechLive?.[klicKola] !== undefined
            ? uData.bodyPoKolechLive[klicKola]
            : (uData?.bodyPoKolech?.[klicKola] || 0);
          if (pts > maxPts) maxPts = pts;
        });
        if (maxPts > 0) {
          grpZebricek.forEach(p => {
            const uData = zebricekMapa?.[p.uid];
            const pts = uData?.bodyPoKolechLive?.[klicKola] !== undefined
              ? uData.bodyPoKolechLive[klicKola]
              : (uData?.bodyPoKolech?.[klicKola] || 0);
            if (pts === maxPts) winners.push(p.nickname);
          });
        }

        const topMatch = zapasyVKole.find(z => z.isTopMatch);
        let topMatchExactUsers = [];
        if (topMatch && topMatch.vysledek_domaci !== undefined && topMatch.vysledek_domaci !== null) {
          const rD = parseInt(topMatch.vysledek_domaci, 10);
          const rH = parseInt(topMatch.vysledek_hoste, 10);
          grpZebricek.forEach(p => {
            const tip = RAM_USERS_TIPS[p.uid]?.[ligaKlic]?.tipy?.[topMatch.id];
            if (tip && parseInt(tip.tip_domaci, 10) === rD && parseInt(tip.tip_hoste, 10) === rH) {
              topMatchExactUsers.push(p.nickname);
            }
          });
        }

        grpKolaSouhrn[klicKola] = {
          isFinished,
          hracKola: winners.length > 0 ? { names: winners.join(', '), points: maxPts, count: winners.length } : null,
          topMatch: topMatch ? {
            hasTopMatch: true,
            isStarted: topMatch.vysledek_domaci !== undefined || (topMatch.datum && new Date(topMatch.datum) <= new Date()),
            isEvaluated: topMatch.vysledek_domaci !== undefined && topMatch.vysledek_domaci !== null,
            domaci: topMatch.domaci,
            hoste: topMatch.hoste,
            exactCount: topMatchExactUsers.length,
            exactUsers: topMatchExactUsers
          } : null
        };
      });
    }

    const groupJson = {
      skupina: {
        id: grp.id,
        kod: grp.kod || grp.id,
        nazev: grp.nazev,
        liga: grp.liga,
        autorUid: grp.autorUid,
        pocetClenu: grpZebricek.length
      },
      zebricek: grpZebricek,
      zebricekLive: grpZebricekLive,
      mapaPrezdivek: grpMapaPrezdivek,
      isLive: zebricekLivePole.length > 0 && grpZebricekLive.some(p => p.celkemBoduLive !== p.celkemBodu),
      top3Presne: grpTop3Presne,
      top3PresneTop: grpTop3PresneTop,
      top3SpravneTendence: grpTop3SpravneTendence,
      top3PresneLive: grpTop3PresneLive,
      top3PresneTopLive: grpTop3PresneTopLive,
      top3SpravneTendenceLive: grpTop3SpravneTendenceLive,
      top3Kola: grpTop3Kola,
      top3KolaLive: grpTop3KolaLive,
      top3HraciKola: grpTop3HraciKola,
      top3HraciKolaLive: grpTop3HraciKola,
      perfektniKola: grpPerfektniKola,
      otevrenaKolaStatistiky: grpOtevrenaKolaStatistiky,
      otevrenaKolaStatistikyLive: grpOtevrenaKolaStatistikyLive,
      otevrenaKolaSeznam: leaderboardJson?.otevrenaKolaSeznam || [],
      aktivniKoloText: leaderboardJson?.aktivniKoloText || "1",
      kolaSouhrn: grpKolaSouhrn,
      radar: grpRadar,
      aktualizovano: timestampNow
    };

    await uploadToR2(leagueName, `skupiny/${grp.id}.json`, groupJson);
  }
  console.log(`👥 R2 SKUPINY [${leagueName}]: Úspěšně vygenerováno ${aktivniSkupiny.length} žebříčků part (včetně lokálních statistik a radaru).`);
}

// 🛡️ GILOTINA BOTA: Kontrola a tvrdý výmaz neúplných part (<10) po výkopu sezóny
async function zkontrolujGilotinuSkupinBot(leagueName) {
  const ligaMeta = RAM_LEAGUES_META[leagueName] || {};
  let zacatekMs = 0;
  if (ligaMeta.zacatek) {
    const z = ligaMeta.zacatek;
    zacatekMs = z.toDate ? z.toDate().getTime() : (z.seconds ? z.seconds * 1000 : new Date(z).getTime());
  }
  if (!zacatekMs || Date.now() < zacatekMs) return;

  const pendingSkupiny = Object.values(RAM_GROUPS).filter(g => g.liga === leagueName && g.status === "PENDING");
  if (pendingSkupiny.length === 0) return;

  console.log(`🧹 GILOTINA BOTA [${leagueName}]: Kontroluji ${pendingSkupiny.length} čekajících skupin v RTDB...`);
  const ligaKlic = String(leagueName).replace(/ /g, "_");

  for (const grp of pendingSkupiny) {
    const grpRef = rtdb.ref(`skupiny/${SEZONA_ID}/${ligaKlic}/${grp.id}`);
    const clenove = Array.isArray(grp.clenove) ? grp.clenove : [];
    if (clenove.length >= 10) {
      await grpRef.update({
        status: "ACTIVE",
        activatedAt: Date.now(),
        aktualizovano: Date.now()
      });
      console.log(`✅ GILOTINA BOTA: Skupina "${grp.nazev}" (${grp.id}) aktivována (${clenove.length} členů).`);
    } else {
      await grpRef.remove();
      console.log(`🗑️ GILOTINA BOTA: Skupina "${grp.nazev}" (${grp.id}) tvrdě smazána (pouze ${clenove.length} členů).`);
    }
  }
}

async function rekonstruujAgregatyProLigu(leagueName, forceWriteHistory = false, isStartup = false) {
  const ligaKlic = String(leagueName).replace(/ /g, "_");
  const centralMatches = RAM_CENTRAL_MATCHES[leagueName] || {};

  // ⚡ 0 FIRESTORE READS: Čteme metadata z RAM paměti
  const realLeagueData = RAM_LEAGUES_META[leagueName] || null;

  await autoGenerujTopZapasyProLigu(leagueName, realLeagueData);
  await zkontrolujGilotinuSkupinBot(leagueName);

    const zebricekMapa = {};
    const mapaPrezdivek = {};

    const matchesList = Object.values(centralMatches);
    const isLeagueStarted = matchesList.some(z => {
        const startMs = Date.parse(z.datum);
        return (!isNaN(startMs) && startMs <= Date.now()) || z.vysledek_domaci !== undefined || z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED" || z.apiStatus === "FINISHED";
    });

    Object.keys(RAM_USERS_PROFILES).forEach(uid => {
        const p = RAM_USERS_PROFILES[uid];
        if (!p.leagues || !p.leagues.includes(leagueName)) return;

        mapaPrezdivek[p.email] = p.nickname;
        mapaPrezdivek[uid] = p.nickname;
        zebricekMapa[uid] = {
            uid: uid, email: p.email, nickname: p.nickname, isBot: Boolean(p.isBot), celkemBodu: 0, natipovaneVyhodnocene: 0, nenatipovaneVyhodnocene: 0, presneVysledkyCount: 0,
            celkemBoduLive: 0, natipovaneVyhodnoceneLive: 0, nenatipovaneVyhodnoceneLive: 0, presneVysledkyCountLive: 0,
            bodyPoKolech: {}, nejStrelec: '–', vitezMs: '–', nejKanadske: '–', nejviceBoduVKole: 0
        };

        const uSouteze = RAM_USERS_TIPS[uid] || {};
        const uSoutezData = uSouteze[ligaKlic] || { tipy: {}, bonusy: {} };

        if (isLeagueStarted) {
            zebricekMapa[uid].vitezMs = uSoutezData.bonusy?.vitez || '–';
            zebricekMapa[uid].nejStrelec = uSoutezData.bonusy?.strelec || '–';
            zebricekMapa[uid].nejKanadske = uSoutezData.bonusy?.kanadske || '–';
        } else {
            zebricekMapa[uid].vitezMs = '🔒 SKRYTO DO STARTU';
            zebricekMapa[uid].nejStrelec = '🔒 SKRYTO DO STARTU';
            zebricekMapa[uid].nejKanadske = '🔒 SKRYTO DO STARTU';
        }
    });

    if (realLeagueData && (realLeagueData.vitez || realLeagueData.strelec || realLeagueData.kanadske)) {
        const pravidlaLigi = PRAVIDLA_LIG[leagueName] || PRAVIDLA_LIG["DEFAULT"];
        Object.keys(zebricekMapa).forEach(uKey => {
            if (realLeagueData.vitez && zebricekMapa[uKey].vitezMs && zebricekMapa[uKey].vitezMs.toLowerCase() === realLeagueData.vitez.toLowerCase()) {
                zebricekMapa[uKey].celkemBodu += pravidlaLigi.bonusVitez || 0; 
                zebricekMapa[uKey].celkemBoduLive += pravidlaLigi.bonusVitez || 0;
            }
            if (realLeagueData.strelec && zebricekMapa[uKey].nejStrelec && zebricekMapa[uKey].nejStrelec.toLowerCase() === realLeagueData.strelec.toLowerCase()) {
                zebricekMapa[uKey].celkemBodu += pravidlaLigi.bonusStrelec || 0; 
                zebricekMapa[uKey].celkemBoduLive += pravidlaLigi.bonusStrelec || 0;
            }
            if (realLeagueData.kanadske && zebricekMapa[uKey].nejKanadske && zebricekMapa[uKey].nejKanadske.toLowerCase() === realLeagueData.kanadske.toLowerCase()) {
                zebricekMapa[uKey].celkemBodu += pravidlaLigi.bonusKanadskeBodovani || 0; 
                zebricekMapa[uKey].celkemBoduLive += pravidlaLigi.bonusKanadskeBodovani || 0;
            }
        });
    }

    let aktivniKolo = "1";
    const zapasySerazene = Object.values(centralMatches).sort((a, b) => new Date(a.datum) - new Date(b.datum));
    const liveNeboBudouci = zapasySerazene.find(z => z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED" || new Date(z.datum) > new Date());
    if (liveNeboBudouci && liveNeboBudouci.kolo) {
        aktivniKolo = String(liveNeboBudouci.kolo).trim();
    } else if (zapasySerazene.length > 0) {
        aktivniKolo = String(zapasySerazene[zapasySerazene.length - 1].kolo || "1").trim();
    }

    let maxMoznychBoduZapasu = 0;
    const pravidlaLigi = PRAVIDLA_LIG[leagueName] || PRAVIDLA_LIG["DEFAULT"];
    Object.values(centralMatches).forEach(zapas => {
        const jeVyhodnoceny = (zapas.vysledek_domaci !== undefined && zapas.apiStatus !== "IN_PLAY" && zapas.apiStatus !== "PAUSED");
        const jeBežícíLive = (zapas.apiStatus === "IN_PLAY" || zapas.apiStatus === "PAUSED");
        if (jeVyhodnoceny || jeBežícíLive) {
            let maxB = pravidlaLigi.presnyVysledek;
            if (zapas.isPlayoff && zapas.vysledek_domaci === zapas.vysledek_hoste) maxB += pravidlaLigi.playoffBonus;
            if (zapas.isTopMatch && pravidlaLigi.hasTopMatch) maxB *= pravidlaLigi.topMatchMultiplier;
            maxMoznychBoduZapasu += maxB;
        }
    });

    Object.keys(zebricekMapa).forEach(uKey => {
        zebricekMapa[uKey].bodyPoKolechLive = {};
        zebricekMapa[uKey].bodyZapasuCelkem = 0;
        zebricekMapa[uKey].bodyZapasuCelkemLive = 0;
    });

    Object.keys(centralMatches).forEach(matchId => {
        const zapas = centralMatches[matchId];
        const jeVyhodnoceny = (zapas.vysledek_domaci !== undefined && zapas.apiStatus !== "IN_PLAY" && zapas.apiStatus !== "PAUSED");
        const jeBežícíLive = (zapas.apiStatus === "IN_PLAY" || zapas.apiStatus === "PAUSED");
        const jeLiveNeboVyhodnoceny = (zapas.vysledek_domaci !== undefined) || jeBežícíLive;

        const vDomaci = zapas.vysledek_domaci !== undefined && zapas.vysledek_domaci !== null ? zapas.vysledek_domaci : 0;
        const vHoste = zapas.vysledek_hoste !== undefined && zapas.vysledek_hoste !== null ? zapas.vysledek_hoste : 0;

        Object.keys(RAM_USERS_PROFILES).forEach(uid => {
            if (!zebricekMapa[uid]) return;

            const uSouteze = RAM_USERS_TIPS[uid] || {};
            const uSoutezData = uSouteze[ligaKlic] || { tipy: {} };
            const uTip = uSoutezData.tipy ? uSoutezData.tipy[matchId] : null;

            if (jeVyhodnoceny) {
                let bodyZapasu = 0;
                if (uTip) {
                    bodyZapasu = vypocitejBodyZapasuLocal(uTip.tip_domaci, uTip.tip_hoste, zapas.vysledek_domaci, zapas.vysledek_hoste, uTip.postup, zapas.postup, zapas.isPlayoff, zapas.isTopMatch, leagueName);
                    zebricekMapa[uid].celkemBodu += bodyZapasu; zebricekMapa[uid].natipovaneVyhodnocene++;
                    
                    const tD = parseInt(uTip.tip_domaci); const tH = parseInt(uTip.tip_hoste);
                    const rD = parseInt(zapas.vysledek_domaci); const rH = parseInt(zapas.vysledek_hoste);
                    
                    const jePresny = tD === rD && tH === rH && (!zapas.isPlayoff || rD !== rH || uTip.postup === zapas.postup);
                    const jeTendence = (tD > tH && rD > rH) || (tD < tH && rD < rH) || (tD === tH && rD === rH);

                    if (jePresny) {
                        zebricekMapa[uid].presneVysledkyCount++;
                        if (zapas.isTopMatch) zebricekMapa[uid].presneTopMatchesCount = (zebricekMapa[uid].presneTopMatchesCount || 0) + 1;
                    }
                    if (jeTendence) {
                        zebricekMapa[uid].spravneTendenceCount = (zebricekMapa[uid].spravneTendenceCount || 0) + 1;
                    }
                } else {
                    bodyZapasu = pravidlaLigi.penaltyNenatipovano || 0;
                    zebricekMapa[uid].celkemBodu += bodyZapasu;
                    zebricekMapa[uid].nenatipovaneVyhodnocene++;
                }
                zebricekMapa[uid].bodyZapasuCelkem += bodyZapasu;
                if (zapas.kolo) {
                    const klicKola = String(zapas.kolo).trim();
                    if (zebricekMapa[uid].bodyPoKolech[klicKola] === undefined) zebricekMapa[uid].bodyPoKolech[klicKola] = 0;
                    zebricekMapa[uid].bodyPoKolech[klicKola] += bodyZapasu;
                }
            }

            if (jeLiveNeboVyhodnoceny) {
                let bodyZapasuLive = 0;
                if (uTip) {
                    const realnyPostupLive = (zapas.apiStatus === "FINISHED") ? (zapas.postup || "") : "";
                    bodyZapasuLive = vypocitejBodyZapasuLocal(uTip.tip_domaci, uTip.tip_hoste, vDomaci, vHoste, uTip.postup, realnyPostupLive, zapas.isPlayoff, zapas.isTopMatch, leagueName);
                    zebricekMapa[uid].celkemBoduLive += bodyZapasuLive; zebricekMapa[uid].natipovaneVyhodnoceneLive++;
                    
                    const tD = parseInt(uTip.tip_domaci); const tH = parseInt(uTip.tip_hoste);
                    const rDLive = parseInt(vDomaci); const rHLive = parseInt(vHoste);

                    const jePresnyLive = tD === rDLive && tH === rHLive && (!zapas.isPlayoff || rDLive !== rHLive || uTip.postup === realnyPostupLive);
                    const jeTendenceLive = (tD > tH && rDLive > rHLive) || (tD < tH && rDLive < rHLive) || (tD === tH && rDLive === rHLive);

                    if (jePresnyLive) {
                        zebricekMapa[uid].presneVysledkyCountLive++;
                        if (zapas.isTopMatch) zebricekMapa[uid].presneTopMatchesCountLive = (zebricekMapa[uid].presneTopMatchesCountLive || 0) + 1;
                    }
                    if (jeTendenceLive) {
                        zebricekMapa[uid].spravneTendenceCountLive = (zebricekMapa[uid].spravneTendenceCountLive || 0) + 1;
                    }
                } else {
                    bodyZapasuLive = pravidlaLigi.penaltyNenatipovano || 0;
                    zebricekMapa[uid].celkemBoduLive += bodyZapasuLive;
                    zebricekMapa[uid].nenatipovaneVyhodnoceneLive++;
                }
                zebricekMapa[uid].bodyZapasuCelkemLive += bodyZapasuLive;
                if (zapas.kolo) {
                    const klicKola = String(zapas.kolo).trim();
                    if (zebricekMapa[uid].bodyPoKolechLive[klicKola] === undefined) zebricekMapa[uid].bodyPoKolechLive[klicKola] = 0;
                    zebricekMapa[uid].bodyPoKolechLive[klicKola] += bodyZapasuLive;
                }
            }
        });
    });

    const kolaZapasyMap = {};
    Object.entries(centralMatches).forEach(([mId, z]) => {
        if (z.kolo) {
            const k = String(z.kolo).trim();
            if (!kolaZapasyMap[k]) kolaZapasyMap[k] = [];
            kolaZapasyMap[k].push({ ...z, id: mId, matchId: mId });
        }
    });

    const dohranaKolaSet = new Set();
    const otevrenaKolaSet = new Set();

    const STANDARD_ZAPASU_LIGY = {
        "Tipsport Extraliga": 7,
        "Chance Liga": 8,
        "Premier League": 10
    };
    const ocekavanyPocetZapasu = STANDARD_ZAPASU_LIGY[leagueName] || 0;

    Object.keys(kolaZapasyMap).forEach(klicKola => {
        const zapasyVKole = kolaZapasyMap[klicKola];
        const maPlnyPocet = ocekavanyPocetZapasu === 0 || zapasyVKole.length >= ocekavanyPocetZapasu;
        const bezOdlozenych = zapasyVKole.every(z => z.apiStatus !== "POSTPONED");
        const vsechnyOdehrane = zapasyVKole.length > 0 && zapasyVKole.every(z => z.vysledek_domaci !== undefined && z.vysledek_domaci !== null && z.apiStatus !== "IN_PLAY" && z.apiStatus !== "PAUSED");

        const vsetkoDohrano = maPlnyPocet && bezOdlozenych && vsechnyOdehrane;
        if (vsetkoDohrano) {
            dohranaKolaSet.add(klicKola);
        } else {
            const jeRozehrano = zapasyVKole.some(z => z.vysledek_domaci !== undefined || z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED" || (z.datum && new Date(z.datum) <= new Date()));
            if (jeRozehrano) {
                otevrenaKolaSet.add(klicKola);
            }
        }
    });

    const perfektniKolaSeznam = [];

    // 📊 VÝPOČET NATIPOVANÝCH A NENATIPOVANÝCH KOL ZE SKUTEČNĚ DOHRANÝCH KOL (7 ZÁPASŮ NA KOLO)
    Object.keys(zebricekMapa).forEach(uid => {
        let natipovanaKola = 0;
        let nenatipovanaKola = 0;

        const uSouteze = RAM_USERS_TIPS[uid] || {};
        const uSoutezData = uSouteze[ligaKlic] || {};
        const uTips = uSoutezData.tipy || {};

        dohranaKolaSet.forEach(klicKola => {
            const zapasyVKole = kolaZapasyMap[klicKola] || [];
            if (zapasyVKole.length === 0) return;

            const maNatipovano = zapasyVKole.some(z => {
                const t = uTips[z.id || z.matchId];
                return t && t.tip_domaci !== undefined && t.tip_domaci !== null && String(t.tip_domaci).trim() !== '';
            });

            if (maNatipovano) {
                natipovanaKola++;
            } else {
                nenatipovanaKola++;
            }
        });

        zebricekMapa[uid].natipovanaKola = natipovanaKola;
        zebricekMapa[uid].nenatipovanaKola = nenatipovanaKola;
    });

    if (pravidlaLigi.roundBonus && pravidlaLigi.roundBonus > 0) {
        dohranaKolaSet.forEach(klicKola => {
            const zapasyVKole = kolaZapasyMap[klicKola];
            Object.keys(RAM_USERS_PROFILES).forEach(uid => {
                if (!zebricekMapa[uid]) return;

                const uSouteze = RAM_USERS_TIPS[uid] || {};
                const uSoutezData = uSouteze[ligaKlic] || { tipy: {} };
                const uTips = uSoutezData.tipy || {};
                let maVsechnySpravne = true;

                for (const zap of zapasyVKole) {
                    const tip = uTips[zap.id || zap.matchId];
                    if (!tip) { maVsechnySpravne = false; break; }
                    const tipRozdil = parseInt(tip.tip_domaci) - parseInt(tip.tip_hoste);
                    const realRozdil = parseInt(zap.vysledek_domaci) - parseInt(zap.vysledek_hoste);
                    const spravna = (tipRozdil > 0 && realRozdil > 0) || (tipRozdil < 0 && realRozdil < 0) || (tipRozdil === 0 && realRozdil === 0);
                    if (!spravna) { maVsechnySpravne = false; break; }
                }

                if (maVsechnySpravne) {
                    zebricekMapa[uid].celkemBodu += pravidlaLigi.roundBonus;
                    zebricekMapa[uid].celkemBoduLive += pravidlaLigi.roundBonus;
                    if (zebricekMapa[uid].bodyPoKolech[klicKola] !== undefined) zebricekMapa[uid].bodyPoKolech[klicKola] += pravidlaLigi.roundBonus;
                    if (zebricekMapa[uid].bodyPoKolechLive[klicKola] !== undefined) zebricekMapa[uid].bodyPoKolechLive[klicKola] += pravidlaLigi.roundBonus;
                    
                    perfektniKolaSeznam.push({ uid: uid, nickname: zebricekMapa[uid].nickname, round: klicKola });
                }
            });
        });
    }

    Object.keys(zebricekMapa).forEach(uid => {
        const entries = Object.entries(zebricekMapa[uid].bodyPoKolech || {});
        let maxPts = entries.length > 0 ? -Infinity : 0;
        let maxKolo = '–';
        entries.forEach(([klicKola, pts]) => {
            if (pts > maxPts) {
                maxPts = pts;
                maxKolo = klicKola;
            }
        });
        if (maxPts === -Infinity) maxPts = 0;
        zebricekMapa[uid].nejviceBoduVKole = maxPts;
        zebricekMapa[uid].nejviceBoduVKoleNazev = maxKolo;

        const entriesLive = Object.entries(zebricekMapa[uid].bodyPoKolechLive || {});
        let maxPtsLive = entriesLive.length > 0 ? -Infinity : 0;
        let maxKoloLive = '–';
        entriesLive.forEach(([klicKola, pts]) => {
            if (pts > maxPtsLive) {
                maxPtsLive = pts;
                maxKoloLive = klicKola;
            }
        });
        if (maxPtsLive === -Infinity) maxPtsLive = 0;
        zebricekMapa[uid].nejviceBoduVKoleLive = maxPtsLive;
        zebricekMapa[uid].nejviceBoduVKoleNazevLive = maxKoloLive;
    });

    const vyhraVKolePocet = {};
    const vyhranaKolaSeznam = {};

    dohranaKolaSet.forEach(klicKola => {
        let maxPts = -Infinity;
        Object.keys(zebricekMapa).forEach(uid => {
            const pts = zebricekMapa[uid].bodyPoKolech?.[klicKola];
            if (pts !== undefined && pts > maxPts && pts > 0) maxPts = pts;
        });
        if (maxPts > 0) {
            Object.keys(zebricekMapa).forEach(uid => {
                if (zebricekMapa[uid].bodyPoKolech?.[klicKola] === maxPts) {
                    const nick = zebricekMapa[uid].nickname;
                    vyhraVKolePocet[nick] = (vyhraVKolePocet[nick] || 0) + 1;
                    if (!vyhranaKolaSeznam[nick]) vyhranaKolaSeznam[nick] = [];
                    vyhranaKolaSeznam[nick].push(klicKola);
                }
            });
        }
    });

    const vyhraVKolePocetLive = { ...vyhraVKolePocet };
    const vyhranaKolaSeznamLive = { ...vyhranaKolaSeznam };

    const vsechnyHraciKola = Object.keys(vyhraVKolePocet).map(nick => ({
        nickname: nick,
        count: vyhraVKolePocet[nick],
        rounds: (vyhranaKolaSeznam[nick] || []).join(' & ')
    })).filter(p => p.count > 0);
    const unikatniHraciKolaBadges = [...new Set(vsechnyHraciKola.map(p => p.count))].sort((a, b) => b - a).slice(0, 3);
    const top3HraciKola = unikatniHraciKolaBadges.map(count => {
        const entries = vsechnyHraciKola.filter(p => p.count === count);
        const formattedArr = entries.map(e => `${e.nickname} (${e.rounds})`);
        return { count, names: formattedArr.join(', ') };
    });

    const top3HraciKolaLive = [...top3HraciKola];

    const vsechnyPresne = Object.keys(zebricekMapa).map(uid => ({
        nickname: zebricekMapa[uid].nickname,
        count: zebricekMapa[uid].presneVysledkyCount
    })).filter(p => p.count > 0);
    const unikatniPresneBadges = [...new Set(vsechnyPresne.map(p => p.count))].sort((a, b) => b - a).slice(0, 3);
    const top3Presne = unikatniPresneBadges.map(count => {
        const nicks = vsechnyPresne.filter(p => p.count === count).map(p => p.nickname);
        return { count, names: nicks.join(', ') };
    });

    const vsechnyPresneTop = Object.keys(zebricekMapa).map(uid => ({
        nickname: zebricekMapa[uid].nickname,
        count: zebricekMapa[uid].presneTopMatchesCount || 0
    })).filter(p => p.count > 0);
    const unikatniPresneTopBadges = [...new Set(vsechnyPresneTop.map(p => p.count))].sort((a, b) => b - a).slice(0, 3);
    const top3PresneTop = unikatniPresneTopBadges.map(count => {
        const nicks = vsechnyPresneTop.filter(p => p.count === count).map(p => p.nickname);
        return { count, names: nicks.join(', ') };
    });

    const vsechnyKolaZisky = [];
    Object.keys(zebricekMapa).forEach(uid => {
        const nickname = zebricekMapa[uid].nickname;
        Object.keys(zebricekMapa[uid].bodyPoKolech).forEach(klicKola => {
            const pts = zebricekMapa[uid].bodyPoKolech[klicKola];
            if (pts > 0) {
                vsechnyKolaZisky.push({ nickname, points: pts, round: klicKola });
            }
        });
    });

    const unikatniKolaZisky = [...new Set(vsechnyKolaZisky.map(p => p.points))].sort((a, b) => b - a).slice(0, 3);
    const top3Kola = unikatniKolaZisky.map(points => {
        const entries = vsechnyKolaZisky.filter(p => p.points === points);
        const formattedArr = entries.map(e => `${e.nickname} (${e.round})`);
        return { points, text: formattedArr.join(', ') };
    });

    const vsechnyPresneLive = Object.keys(zebricekMapa).map(uid => ({
        nickname: zebricekMapa[uid].nickname,
        count: zebricekMapa[uid].presneVysledkyCountLive
    })).filter(p => p.count > 0);
    const unikatniPresneBadgesLive = [...new Set(vsechnyPresneLive.map(p => p.count))].sort((a, b) => b - a).slice(0, 3);
    const top3PresneLive = unikatniPresneBadgesLive.map(count => {
        const nicks = vsechnyPresneLive.filter(p => p.count === count).map(p => p.nickname);
        return { count, names: nicks.join(', ') };
    });

    const vsechnyPresneTopLive = Object.keys(zebricekMapa).map(uid => ({
        nickname: zebricekMapa[uid].nickname,
        count: zebricekMapa[uid].presneTopMatchesCountLive || 0
    })).filter(p => p.count > 0);
    const unikatniPresneTopBadgesLive = [...new Set(vsechnyPresneTopLive.map(p => p.count))].sort((a, b) => b - a).slice(0, 3);
    const top3PresneTopLive = unikatniPresneTopBadgesLive.map(count => {
        const nicks = vsechnyPresneTopLive.filter(p => p.count === count).map(p => p.nickname);
        return { count, names: nicks.join(', ') };
    });

    const vsechnyTendence = Object.keys(zebricekMapa).map(uid => ({
        nickname: zebricekMapa[uid].nickname,
        count: zebricekMapa[uid].spravneTendenceCount || 0
    })).filter(p => p.count > 0);
    const unikatniTendenceBadges = [...new Set(vsechnyTendence.map(p => p.count))].sort((a, b) => b - a).slice(0, 3);
    const top3SpravneTendence = unikatniTendenceBadges.map(count => {
        const nicks = vsechnyTendence.filter(p => p.count === count).map(p => p.nickname);
        return { count, names: nicks.join(', ') };
    });

    const vsechnyTendenceLive = Object.keys(zebricekMapa).map(uid => ({
        nickname: zebricekMapa[uid].nickname,
        count: zebricekMapa[uid].spravneTendenceCountLive || 0
    })).filter(p => p.count > 0);
    const unikatniTendenceBadgesLive = [...new Set(vsechnyTendenceLive.map(p => p.count))].sort((a, b) => b - a).slice(0, 3);
    const top3SpravneTendenceLive = unikatniTendenceBadgesLive.map(count => {
        const nicks = vsechnyTendenceLive.filter(p => p.count === count).map(p => p.nickname);
        return { count, names: nicks.join(', ') };
    });

    const vsechnyKolaZiskyLive = [];
    Object.keys(zebricekMapa).forEach(uid => {
        const nickname = zebricekMapa[uid].nickname;
        Object.keys(zebricekMapa[uid].bodyPoKolechLive).forEach(klicKola => {
            const pts = zebricekMapa[uid].bodyPoKolechLive[klicKola];
            if (pts > 0) {
                vsechnyKolaZiskyLive.push({ nickname, points: pts, round: klicKola });
            }
        });
    });
    const unikatniKolaZiskyLive = [...new Set(vsechnyKolaZiskyLive.map(p => p.points))].sort((a, b) => b - a).slice(0, 3);
    const top3KolaLive = unikatniKolaZiskyLive.map(points => {
        const entries = vsechnyKolaZiskyLive.filter(p => p.points === points);
        const formattedArr = entries.map(e => `${e.nickname} (${e.round})`);
        return { points, text: formattedArr.join(', ') };
    });

    const otevrenaKolaArr = Array.from(otevrenaKolaSet).sort((a, b) => {
        const numA = parseInt(String(a).replace(/[^0-9]/g, '')) || 0;
        const numB = parseInt(String(b).replace(/[^0-9]/g, '')) || 0;
        return numA - numB;
    });

    const otevrenaKolaStatistiky = otevrenaKolaArr.map(klicKola => {
        const vsechnyZiskyVKole = Object.keys(zebricekMapa).map(uid => {
            const stats = zebricekMapa[uid];
            const pts = stats.bodyPoKolech[klicKola] !== undefined ? stats.bodyPoKolech[klicKola] : 0;
            return { nickname: stats.nickname, points: pts };
        });

        const unikatniPts = [...new Set(vsechnyZiskyVKole.map(p => p.points))].sort((a, b) => b - a).slice(0, 3);
        const top3 = unikatniPts.map(points => {
            const nicks = vsechnyZiskyVKole.filter(p => p.points === points).map(p => p.nickname);
            return { points, names: nicks.join(', ') };
        });

        return {
            round: klicKola,
            top3: top3
        };
    });

    const otevrenaKolaStatistikyLive = otevrenaKolaArr.map(klicKola => {
        const vsechnyZiskyVKole = Object.keys(zebricekMapa).map(uid => {
            const stats = zebricekMapa[uid];
            const pts = stats.bodyPoKolechLive?.[klicKola] !== undefined ? stats.bodyPoKolechLive[klicKola] : (stats.bodyPoKolech[klicKola] || 0);
            return { nickname: stats.nickname, points: pts };
        });

        const unikatniPts = [...new Set(vsechnyZiskyVKole.map(p => p.points))].sort((a, b) => b - a).slice(0, 3);
        const top3 = unikatniPts.map(points => {
            const nicks = vsechnyZiskyVKole.filter(p => p.points === points).map(p => p.nickname);
            return { points, names: nicks.join(', ') };
        });

        return {
            round: klicKola,
            top3: top3
        };
    });

    const zebricekPole = Object.keys(zebricekMapa).map(uid => {
        const pOtevrenaKola = otevrenaKolaArr.map(klicKola => ({
            round: klicKola,
            points: zebricekMapa[uid].bodyPoKolech[klicKola] !== undefined ? zebricekMapa[uid].bodyPoKolech[klicKola] : 0
        }));

        return {
            uid: zebricekMapa[uid].uid, email: zebricekMapa[uid].email, nickname: zebricekMapa[uid].nickname,
            isBot: Boolean(zebricekMapa[uid].isBot),
            celkemBodu: zebricekMapa[uid].celkemBodu, natipovaneVyhodnocene: zebricekMapa[uid].natipovaneVyhodnocene,
            nenatipovaneVyhodnocene: zebricekMapa[uid].nenatipovaneVyhodnocene, presneVysledkyCount: zebricekMapa[uid].presneVysledkyCount,
            presneTopMatchesCount: zebricekMapa[uid].presneTopMatchesCount || 0,
            spravneTendenceCount: zebricekMapa[uid].spravneTendenceCount || 0,
            vyhranaKolaCount: vyhraVKolePocet[zebricekMapa[uid].nickname] || 0,
            perfektniKolaCount: (perfektniKolaSeznam.filter(pk => pk.uid === uid) || []).length,
            nejviceBoduVKole: zebricekMapa[uid].nejviceBoduVKole, nejviceBoduVKoleNazev: zebricekMapa[uid].nejviceBoduVKoleNazev || '–',
            vitezMs: zebricekMapa[uid].vitezMs, nejStrelec: zebricekMapa[uid].nejStrelec, nejKanadske: zebricekMapa[uid].nejKanadske,
            bodyKoloAktualni: zebricekMapa[uid].bodyPoKolech[aktivniKolo] || 0,
            otevrenaKola: pOtevrenaKola,
            natipovanaKola: zebricekMapa[uid].natipovanaKola || 0,
            nenatipovanaKola: zebricekMapa[uid].nenatipovanaKola || 0,
            efektivitaProcento: maxMoznychBoduZapasu > 0 ? (zebricekMapa[uid].bodyZapasuCelkem / maxMoznychBoduZapasu) * 100 : 0
        };
    }).sort((a, b) => {
        if (b.celkemBodu !== a.celkemBodu) return b.celkemBodu - a.celkemBodu;
        return b.presneVysledkyCount - a.presneVysledkyCount;
    });

    const zebricekLivePole = Object.keys(zebricekMapa).map(uid => {
        const pOtevrenaKolaLive = otevrenaKolaArr.map(klicKola => ({
            round: klicKola,
            points: zebricekMapa[uid].bodyPoKolechLive?.[klicKola] !== undefined ? zebricekMapa[uid].bodyPoKolechLive[klicKola] : (zebricekMapa[uid].bodyPoKolech[klicKola] || 0)
        }));

        return {
            uid: zebricekMapa[uid].uid, email: zebricekMapa[uid].email, nickname: zebricekMapa[uid].nickname,
            isBot: Boolean(zebricekMapa[uid].isBot),
            celkemBodu: zebricekMapa[uid].celkemBoduLive, natipovaneVyhodnocene: zebricekMapa[uid].natipovaneVyhodnoceneLive,
            nenatipovaneVyhodnocene: zebricekMapa[uid].nenatipovaneVyhodnoceneLive, presneVysledkyCount: zebricekMapa[uid].presneVysledkyCountLive,
            presneTopMatchesCount: zebricekMapa[uid].presneTopMatchesCountLive || 0,
            spravneTendenceCount: zebricekMapa[uid].spravneTendenceCountLive || 0,
            vyhranaKolaCount: vyhraVKolePocetLive[zebricekMapa[uid].nickname] || 0,
            perfektniKolaCount: (perfektniKolaSeznam.filter(pk => pk.uid === uid) || []).length,
            nejviceBoduVKole: zebricekMapa[uid].nejviceBoduVKoleLive || zebricekMapa[uid].nejviceBoduVKole || 0, nejviceBoduVKoleNazev: zebricekMapa[uid].nejviceBoduVKoleNazevLive || zebricekMapa[uid].nejviceBoduVKoleNazev || '–',
            vitezMs: zebricekMapa[uid].vitezMs, nejStrelec: zebricekMapa[uid].nejStrelec, nejKanadske: zebricekMapa[uid].nejKanadske,
            bodyKoloAktualni: zebricekMapa[uid].bodyPoKolechLive?.[aktivniKolo] !== undefined ? zebricekMapa[uid].bodyPoKolechLive[aktivniKolo] : (zebricekMapa[uid].bodyPoKolech[aktivniKolo] || 0),
            otevrenaKola: pOtevrenaKolaLive,
            natipovanaKola: zebricekMapa[uid].natipovanaKola || 0,
            nenatipovanaKola: zebricekMapa[uid].nenatipovanaKola || 0,
            efektivitaProcento: maxMoznychBoduZapasu > 0 ? (zebricekMapa[uid].bodyZapasuCelkemLive / maxMoznychBoduZapasu) * 100 : 0
        };
    }).sort((a, b) => {
        if (b.celkemBodu !== a.celkemBodu) return b.celkemBodu - a.celkemBodu;
        return b.presneVysledkyCount - a.presneVysledkyCount;
    });

    zebricekLivePole.forEach(p => {
        const uid = p.uid;
        if (zebricekMapa[uid] && zebricekMapa[uid].bodyPoKolechLive) {
            p.bodyKoloAktualni = zebricekMapa[uid].bodyPoKolechLive[aktivniKolo] !== undefined ? zebricekMapa[uid].bodyPoKolechLive[aktivniKolo] : (zebricekMapa[uid].bodyPoKolech[aktivniKolo] || 0);
        }
    });

    zebricekLivePole.forEach((pLive, idxLive) => {
        const idxOfficial = zebricekPole.findIndex(pOff => pOff.uid === pLive.uid);
        pLive.poziceDelta = idxOfficial !== -1 ? (idxOfficial - idxLive) : 0;
    });

    const liveMatchIds = Object.keys(centralMatches).filter(id => {
        const z = centralMatches[id];
        return z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED";
    });

    const timestampNow = new Date().toISOString();
    const radarStats = spoctiRadarStatistikyBot(centralMatches, RAM_USERS_PROFILES, RAM_USERS_TIPS, leagueName);

    // 👑 BLESKOVÝ SOUHRN KOL PRO BANNER (HRÁČ KOLA, TOP ZÁPAS & NEJVÍC PŘESNÝCH)
    const kolaSouhrn = {};
    Object.keys(kolaZapasyMap).forEach(klicKola => {
        const zapasyVKole = kolaZapasyMap[klicKola] || [];
        const isLiveOrStartedRound = zapasyVKole.some(z => z.vysledek_domaci !== undefined || z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED" || (z.datum && new Date(z.datum) <= new Date()));

        let maxPtsRound = -Infinity;
        Object.keys(zebricekMapa).forEach(uid => {
            const pts = zebricekMapa[uid].bodyPoKolechLive?.[klicKola] !== undefined
                ? zebricekMapa[uid].bodyPoKolechLive[klicKola]
                : (zebricekMapa[uid].bodyPoKolech?.[klicKola] || 0);
            if (pts > maxPtsRound) maxPtsRound = pts;
        });

        let hraciKolaObj = null;
        if (isLiveOrStartedRound && maxPtsRound > 0) {
            const winners = [];
            Object.keys(zebricekMapa).forEach(uid => {
                const pts = zebricekMapa[uid].bodyPoKolechLive?.[klicKola] !== undefined
                    ? zebricekMapa[uid].bodyPoKolechLive[klicKola]
                    : (zebricekMapa[uid].bodyPoKolech?.[klicKola] || 0);
                if (pts === maxPtsRound) {
                    winners.push(zebricekMapa[uid].nickname);
                }
            });
            hraciKolaObj = {
                names: winners.join(', '),
                points: maxPtsRound,
                count: winners.length
            };
        }

        // 🎯 VÝPOČET NEJVĚTŠÍHO POČTU PŘESNÝCH VÝSLEDKŮ V KOLE (PRO LIGU MISTRŮ)
        let nejvicPresnychObj = null;
        if (isLiveOrStartedRound) {
            const exactCounts = {};
            let maxExactRound = 0;

            Object.keys(RAM_USERS_PROFILES).forEach(uid => {
                const p = RAM_USERS_PROFILES[uid];
                if (!p.leagues || !p.leagues.includes(leagueName)) return;

                const uSouteze = RAM_USERS_TIPS[uid] || {};
                const uTips = (uSouteze[ligaKlic] && uSouteze[ligaKlic].tipy) ? uSouteze[ligaKlic].tipy : {};
                let userExact = 0;

                zapasyVKole.forEach(zap => {
                    const vDom = zap.vysledek_domaci;
                    const vHos = zap.vysledek_hoste;
                    if (vDom !== undefined && vDom !== null && vHos !== undefined && vHos !== null) {
                        const uTip = uTips[zap.id];
                        if (uTip && uTip.tip_domaci !== undefined && uTip.tip_domaci !== null && String(uTip.tip_domaci).trim() !== '') {
                            const tD = parseInt(uTip.tip_domaci);
                            const tH = parseInt(uTip.tip_hoste);
                            const rD = parseInt(vDom);
                            const rH = parseInt(vHos);
                            const isExact = (tD === rD && tH === rH && (!zap.isPlayoff || rD !== rH || uTip.postup === zap.postup));
                            if (isExact) userExact++;
                        }
                    }
                });

                exactCounts[uid] = userExact;
                if (userExact > maxExactRound) maxExactRound = userExact;
            });

            if (maxExactRound > 0) {
                const exactWinners = [];
                Object.keys(exactCounts).forEach(uid => {
                    if (exactCounts[uid] === maxExactRound) {
                        exactWinners.push(RAM_USERS_PROFILES[uid]?.nickname || zebricekMapa[uid]?.nickname || 'Hráč');
                    }
                });
                nejvicPresnychObj = {
                    names: exactWinners.join(', '),
                    count: maxExactRound
                };
            }
        }

        let topMatchObj = null;
        if (pravidlaLigi.hasTopMatch) {
            const topMatch = zapasyVKole.find(z => z.isTopMatch);
            if (topMatch) {
                const isTopStarted = (topMatch.vysledek_domaci !== undefined && topMatch.vysledek_domaci !== null) ||
                                     topMatch.apiStatus === "IN_PLAY" || topMatch.apiStatus === "PAUSED" ||
                                     (topMatch.datum && new Date(topMatch.datum) <= new Date());
                
                const exactUsers = [];
                if (isTopStarted && topMatch.vysledek_domaci !== undefined && topMatch.vysledek_domaci !== null) {
                    const rD = parseInt(topMatch.vysledek_domaci);
                    const rH = parseInt(topMatch.vysledek_hoste);

                    Object.keys(RAM_USERS_PROFILES).forEach(uid => {
                        const p = RAM_USERS_PROFILES[uid];
                        if (!p.leagues || !p.leagues.includes(leagueName)) return;

                        const uSouteze = RAM_USERS_TIPS[uid] || {};
                        const uTips = (uSouteze[ligaKlic] && uSouteze[ligaKlic].tipy) ? uSouteze[ligaKlic].tipy : {};
                        const uTip = uTips[topMatch.id];

                        if (uTip && uTip.tip_domaci !== undefined && uTip.tip_domaci !== null && String(uTip.tip_domaci).trim() !== '') {
                            const tD = parseInt(uTip.tip_domaci);
                            const tH = parseInt(uTip.tip_hoste);
                            const isExact = (tD === rD && tH === rH && (!topMatch.isPlayoff || rD !== rH || uTip.postup === topMatch.postup));
                            if (isExact) {
                                exactUsers.push(p.nickname);
                            }
                        }
                    });
                }

                topMatchObj = {
                    hasTopMatch: true,
                    isStarted: isTopStarted,
                    isEvaluated: topMatch.vysledek_domaci !== undefined && topMatch.vysledek_domaci !== null,
                    domaci: topMatch.domaci,
                    hoste: topMatch.hoste,
                    exactCount: exactUsers.length,
                    exactUsers: exactUsers
                };
            }
        }

        kolaSouhrn[klicKola] = {
            isFinished: dohranaKolaSet.has(klicKola),
            hracKola: hraciKolaObj,
            topMatch: topMatchObj,
            nejvicPresnych: nejvicPresnychObj
        };
    });

    // 🃏 TIPÉRSKÉ KARTY: ANALYTICKÝ MODEL REALITA VS. MAXIMUM (0–99)
    const odehraneZapasyChronoBot = Object.entries(centralMatches)
        .map(([id, z]) => ({ ...z, id, matchId: id }))
        .filter(z => z.vysledek_domaci !== undefined && z.vysledek_domaci !== null && z.apiStatus !== "IN_PLAY" && z.apiStatus !== "PAUSED")
        .sort((a, b) => (Date.parse(a.datum) || 0) - (Date.parse(b.datum) || 0));

    // 🧠 PŘEDPOČET LIGOVÉHO KONSENZU PRO ODVAHU (ODV)
    const zapasyConsensusBot = {};
    Object.keys(centralMatches).forEach(mId => {
        let c1 = 0, cX = 0, c2 = 0, cTot = 0;
        Object.keys(RAM_USERS_PROFILES).forEach(u => {
            const t = RAM_USERS_TIPS[u]?.[ligaKlic]?.tipy?.[mId];
            if (t && t.tip_domaci !== undefined && t.tip_domaci !== null && String(t.tip_domaci).trim() !== '') {
                const d = parseInt(t.tip_domaci, 10);
                const h = parseInt(t.tip_hoste, 10);
                if (!isNaN(d) && !isNaN(h)) {
                    cTot++;
                    if (d > h) c1++;
                    else if (d === h) cX++;
                    else c2++;
                }
            }
        });
        zapasyConsensusBot[mId] = {
            p1: cTot > 0 ? (c1 / cTot) : 0.33,
            pX: cTot > 0 ? (cX / cTot) : 0.33,
            p2: cTot > 0 ? (c2 / cTot) : 0.33,
            total: cTot
        };
    });

    // 📅 KOLA A HISTORIE PRO FORMU A STABILITU
    const serazenaKolaKliceBot = Object.keys(kolaZapasyMap).sort((a, b) => {
        const numA = parseInt(String(a).replace(/[^0-9]/g, ''), 10) || 0;
        const numB = parseInt(String(b).replace(/[^0-9]/g, ''), 10) || 0;
        return numA - numB;
    });
    const odehranaKolaKliceBot = serazenaKolaKliceBot.filter(k => 
        (kolaZapasyMap[k] || []).some(z => z.vysledek_domaci !== undefined || z.apiStatus === "IN_PLAY")
    );
    const posl3KolaBot = odehranaKolaKliceBot.slice(-3);
    const posl5KolaBot = odehranaKolaKliceBot.slice(-5);

    const getLeagueTotalsBot = (isLive) => {
        const ptsArr = Object.values(zebricekMapa)
            .filter(u => (isLive ? u.natipovaneVyhodnoceneLive : u.natipovaneVyhodnocene) > 0)
            .map(u => isLive ? u.celkemBoduLive : u.celkemBodu);
        if (ptsArr.length === 0) return { min: 0, max: 0, avg: 0 };
        return {
            min: Math.min(...ptsArr),
            max: Math.max(...ptsArr),
            avg: ptsArr.reduce((a, b) => a + b, 0) / ptsArr.length
        };
    };

    const getLeagueLast5AvgBot = (isLive) => {
        if (posl5KolaBot.length === 0) return 0;
        let sum = 0, count = 0;
        Object.values(zebricekMapa).forEach(u => {
            const bMap = isLive ? (u.bodyPoKolechLive || {}) : (u.bodyPoKolech || {});
            let uPts = 0;
            posl5KolaBot.forEach(k => { uPts += (bMap[k] || 0); });
            sum += uPts;
            count++;
        });
        return count > 0 ? (sum / count) : 0;
    };

    const spoctiTiperKartuBot = (uid, isLiveMode = false) => {
        const stats = zebricekMapa[uid] || {};
        const uSouteze = RAM_USERS_TIPS[uid] || {};
        const uSoutezData = uSouteze[ligaKlic] || {};
        const uTips = uSoutezData.tipy || {};

        const odehrano = isLiveMode ? (stats.natipovaneVyhodnoceneLive || 0) : (stats.natipovaneVyhodnocene || 0);
        const nenatipovano = isLiveMode ? (stats.nenatipovaneVyhodnoceneLive || 0) : (stats.nenatipovaneVyhodnocene || 0);
        const presne = isLiveMode ? (stats.presneVysledkyCountLive || 0) : (stats.presneVysledkyCount || 0);
        const vyhranaKola = isLiveMode ? (vyhraVKolePocetLive[stats.nickname] || 0) : (vyhraVKolePocet[stats.nickname] || 0);
        const bodyKola = isLiveMode ? (stats.bodyPoKolechLive || {}) : (stats.bodyPoKolech || {});
        const maxRound = isLiveMode ? (stats.nejviceBoduVKoleLive || stats.nejviceBoduVKole || 0) : (stats.nejviceBoduVKole || 0);
        const bodyZiskane = isLiveMode ? (stats.celkemBoduLive || 0) : (stats.celkemBodu || 0);

        if (odehrano === 0) {
            return {
                ovr: 0,
                tier: 'bronze',
                archetype: '–',
                archetypeName: 'Nekalibrováno',
                stats: { pre: 0, odv: 0, clu: 0, sta: 0, for: 0, efe: 0 },
                badges: { streaks: 0, exacts: 0, draws: 0, maxRound: 0, roundWins: 0, perfektniKola: 0 },
                backSide: { totalMatches: 0, avgRoundPts: '0.0 b.', percentile: '–', favTendency: '–' }
            };
        }

        // --- 1. EFE (Efektivita): Relativní ligový metr (Lídr ~94, Průměr ~70, Dno ~50) ---
        const lTotals = getLeagueTotalsBot(isLiveMode);
        let statEfe = 70;
        if (lTotals.max > lTotals.min) {
            if (bodyZiskane >= lTotals.avg) {
                const spread = Math.max(1, lTotals.max - lTotals.avg);
                statEfe = Math.round(70 + ((bodyZiskane - lTotals.avg) / spread) * 24);
            } else {
                const spread = Math.max(1, lTotals.avg - lTotals.min);
                statEfe = Math.round(50 + ((bodyZiskane - lTotals.min) / spread) * 20);
            }
        }
        statEfe = Math.min(99, Math.max(35, statEfe));

        // --- PERCENTIL HRÁČE V ŽEBŘÍČKU (PRO PSYCHIKU I RUB KARTY) ---
        const allUsersList = Object.values(zebricekMapa);
        const totalLeaguePlayers = allUsersList.length;
        const worsePlayersCount = allUsersList.filter(p => (isLiveMode ? (p.celkemBoduLive || 0) : (p.celkemBodu || 0)) < bodyZiskane).length;
        const percentileVal = totalLeaguePlayers > 1 ? Math.min(99, Math.max(1, Math.round((worsePlayersCount / (totalLeaguePlayers - 1)) * 100))) : 50;

        // --- 2. PŘE (Přesnost): Přísné vážení (Přesný výsledek je král) ---
        let exactCount = 0;
        let pureTendCount = 0;
        let smartTendCount = 0;
        let odvahaCount = 0;
        let odvahaTotal = 0;
        let tip1Count = 0, tipXCount = 0, tip2Count = 0;

        let topMatchesCount = 0;
        let topMatchesPoints = 0;

        Object.entries(centralMatches).forEach(([mId, z]) => {
            const tip = uTips[mId];
            if (!tip || tip.tip_domaci === undefined || tip.tip_domaci === null || String(tip.tip_domaci).trim() === '') return;

            const tD = parseInt(tip.tip_domaci, 10);
            const tH = parseInt(tip.tip_hoste, 10);
            if (isNaN(tD) || isNaN(tH)) return;

            // Odvaha: Tip na remízu (tD === tH), outsidera (kurz >= 2.90) nebo volba proti proudu (< 22 % ligy)
            odvahaTotal++;
            const consensus = zapasyConsensusBot[mId] || { p1: 0.33, pX: 0.33, p2: 0.33 };
            const oddsDom = z?.odds?.['1'] || z?.odds?.[1] || 0;
            const oddsHost = z?.odds?.['2'] || z?.odds?.[2] || 0;

            const isContrarian = (tD > tH && consensus.p1 < 0.22) || (tD === tH && consensus.pX < 0.22) || (tD < tH && consensus.p2 < 0.22);
            const isUnderdog = (tD > tH && oddsDom >= 2.9) || (tH > tD && oddsHost >= 2.9);
            const isDraw = (tD === tH);

            if (isDraw || isContrarian || isUnderdog) odvahaCount++;

            const jeDohranoNeboLive = (z.vysledek_domaci !== undefined && z.vysledek_domaci !== null) || z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED";
            if (!jeDohranoNeboLive) return;

            // 🎯 PREFEROVANÁ TENDENCE: Počítá se výhradně ze zápasů, které jsou odehrané nebo právě běží LIVE
            if (tD > tH) tip1Count++;
            else if (tD === tH) tipXCount++;
            else tip2Count++;

            const rD = parseInt(z.vysledek_domaci !== undefined ? z.vysledek_domaci : 0, 10);
            const rH = parseInt(z.vysledek_hoste !== undefined ? z.vysledek_hoste : 0, 10);

            const effPostup = (z.apiStatus === "FINISHED") ? (z.postup || "") : "";
            const isExact = (tD === rD && tH === rH && (!z.isPlayoff || rD !== rH || tip.postup === effPostup));
            const tipDiff = tD - tH;
            const realDiff = rD - rH;
            const isTend = (tipDiff > 0 && realDiff > 0) || (tipDiff < 0 && realDiff < 0) || (tipDiff === 0 && realDiff === 0);
            const isSmartTend = isTend && (tipDiff === realDiff || tD === rD || tH === rH);

            if (isExact) {
                exactCount++;
            } else if (isSmartTend) {
                smartTendCount++;
            } else if (isTend) {
                pureTendCount++;
            }

            // Psychika: Pouze skutečné TOP zápasy (šlágr kola 🔥)
            if (z.isTopMatch) {
                topMatchesCount++;
                const ptsZ = vypocitejBodyZapasuLocal(tD, tH, rD, rH, tip.postup, z.postup, z.isPlayoff, z.isTopMatch, leagueName);
                if (ptsZ > 0) topMatchesPoints += ptsZ;
            }
        });

        // Přesnost: Přesné trefy tvoří základ až do 38 b., tendence jen dokreslují styl do 18 b.
        const exactRatio = odehrano > 0 ? (exactCount / odehrano) : 0;
        const smartRatio = odehrano > 0 ? (smartTendCount / odehrano) : 0;
        const pureRatio = odehrano > 0 ? (pureTendCount / odehrano) : 0;
        const exactPart = Math.min(38, (exactRatio / 0.28) * 38);
        const tendPart = Math.min(18, ((smartRatio * 0.7 + pureRatio * 0.4) / 0.45) * 18);
        const statPre = Math.min(99, Math.max(45, Math.round(44 + exactPart + tendPart)));

        // --- 3. ODV (Odvaha): Zdravý a dynamický ligový rozptyl (cca 42 až 92+) ---
        const ratioOdv = odvahaTotal > 0 ? (odvahaCount / odvahaTotal) : 0;
        const statOdv = Math.min(99, Math.max(40, Math.round(42 + (ratioOdv / 0.45) * 45)));

        // --- 4. CLU (Psychika): 55 % váha postavení v tabulce (tlak lídrů vs. dno) + 45 % TOP zápasy 🔥 ---
        const tableBaseClu = 48 + (percentileVal / 100) * 40; // 21. místo (~20 %) = ~56, TOP 3 (~90 %) = ~84
        let statClu = Math.round(tableBaseClu);
        if (topMatchesCount > 0) {
            const avgPtsInTop = topMatchesPoints / topMatchesCount;
            const topPerfClu = Math.min(95, Math.max(45, 50 + (avgPtsInTop / 6) * 42));
            statClu = Math.min(99, Math.max(45, Math.round(tableBaseClu * 0.55 + topPerfClu * 0.45)));
        }

        // --- 5. FOR (Forma): Posledních 5 odehraných kol vůči průměru ligy (hladký a stabilní vývoj) ---
        let userLast5Pts = 0;
        posl5KolaBot.forEach(k => { userLast5Pts += (bodyKola[k] || 0); });
        const leagueAvg5 = getLeagueLast5AvgBot(isLiveMode);
        let statFor = 70;
        if (leagueAvg5 > 0) {
            const ratioFor = userLast5Pts / leagueAvg5;
            if (ratioFor >= 1.0) {
                statFor = Math.round(70 + Math.min(25, (ratioFor - 1.0) * 35));
            } else {
                statFor = Math.round(70 - Math.min(25, (1.0 - ratioFor) * 30));
            }
        }
        statFor = Math.min(99, Math.max(45, statFor));

        // --- 6. STA (Stabilita): Nízký rozptyl + bodový průměr vůči lize ---
        const ptsKola5 = posl5KolaBot.map(k => bodyKola[k] !== undefined ? bodyKola[k] : 0);
        let statSta = 70;
        if (ptsKola5.length > 0) {
            const mean5 = ptsKola5.reduce((a, b) => a + b, 0) / ptsKola5.length;
            const variance5 = ptsKola5.reduce((a, b) => a + Math.pow(b - mean5, 2), 0) / ptsKola5.length;
            const sd5 = Math.sqrt(variance5);
            const cv5 = mean5 > 0 ? (sd5 / mean5) : 1.5;

            const leagueAvgRound = lTotals.avg / Math.max(1, odehranaKolaKliceBot.length);
            const meanRatio = leagueAvgRound > 0 ? (mean5 / leagueAvgRound) : 1.0;

            const cvPenalty = Math.min(30, cv5 * 25);
            const performanceBonus = Math.min(20, Math.max(-20, (meanRatio - 1.0) * 25));
            const missedPenalty = nenatipovano * 3;

            statSta = Math.min(99, Math.max(40, Math.round(75 - cvPenalty + performanceBonus - missedPenalty)));
        }

        // --- SÉRIE & REMÍZY ---
        let curStreak = 0;
        let maxStreak = 0;
        let trefeneRemizy = 0;
        odehraneZapasyChronoBot.forEach(z => {
            const uTip = uTips[z.id || z.matchId];
            if (!uTip || uTip.tip_domaci === undefined || uTip.tip_domaci === null || String(uTip.tip_domaci).trim() === '') {
                curStreak = 0;
                return;
            }
            const tD = parseInt(uTip.tip_domaci, 10);
            const tH = parseInt(uTip.tip_hoste, 10);
            const rD = parseInt(z.vysledek_domaci, 10);
            const rH = parseInt(z.vysledek_hoste, 10);
            if (isNaN(tD) || isNaN(tH) || isNaN(rD) || isNaN(rH)) {
                curStreak = 0;
                return;
            }

            if (tD === tH && rD === rH) {
                trefeneRemizy++;
            }

            const b = vypocitejBodyZapasuLocal(tD, tH, rD, rH, uTip.postup, z.postup, z.isPlayoff, z.isTopMatch, leagueName);
            if (b > 0) {
                curStreak++;
                if (curStreak > maxStreak) maxStreak = curStreak;
            } else {
                curStreak = 0;
            }
        });

        // --- VYVÁŽENÝ CELKOVÝ RATING (OVR): Dlouhodobé atributy dominují, forma nepřetáčí žebříček za víkend ---
        const ovr = Math.min(99, Math.max(50, Math.round(
            statPre * 0.30 +
            statEfe * 0.25 +
            statSta * 0.15 +
            statClu * 0.10 +
            statFor * 0.10 +
            statOdv * 0.10
        )));

        let tier = 'bronze';
        if (ovr >= 90) tier = 'elite';
        else if (ovr >= 80) tier = 'gold';
        else if (ovr >= 70) tier = 'silver';

        // HERNÍ ARCHETYP (podle dominantního atributu)
        const attrMap = [
            { code: 'ODS', name: 'Odstřelovač', val: statPre },
            { code: 'STR', name: 'Stroj na body', val: statEfe },
            { code: 'PRE', name: 'Predátor', val: statFor },
            { code: 'CLU', name: 'Klíčový hráč', val: statClu },
            { code: 'TAK', name: 'Taktik', val: statSta },
            { code: 'HAZ', name: 'Odvážlivec', val: statOdv }
        ];
        attrMap.sort((a, b) => b.val - a.val);
        const dominant = attrMap[0].val > 0 ? attrMap[0] : { code: '–', name: 'Nekalibrováno' };

        const totalTend = tip1Count + tipXCount + tip2Count;
        let favTendency = '–';
        if (totalTend > 0) {
            const raw = [
                { key: '1', count: tip1Count, exact: (tip1Count / totalTend) * 100 },
                { key: 'X', count: tipXCount, exact: (tipXCount / totalTend) * 100 },
                { key: '2', count: tip2Count, exact: (tip2Count / totalTend) * 100 }
            ];

            raw.forEach(item => {
                item.floor = Math.floor(item.exact);
                item.rem = item.exact - item.floor;
            });

            const sumFloor = raw.reduce((sum, item) => sum + item.floor, 0);
            const deficit = 100 - sumFloor;

            // Seřazení podle největšího zbytku (při shodě podle vyššího počtu tipů)
            const sortedByRem = [...raw].sort((a, b) => (b.rem - a.rem) || (b.count - a.count));
            for (let i = 0; i < deficit; i++) {
                sortedByRem[i].floor += 1;
            }

            const pMap = {};
            raw.forEach(item => { pMap[item.key] = item.floor; });
            favTendency = `1: ${pMap['1']} % | X: ${pMap['X']} % | 2: ${pMap['2']} %`;
        }

        // --- VÝPOČET PRO RUB KARTY: PRŮMĚR NA KOLO ---
        const numRoundsBot = Math.max(1, odehranaKolaKliceBot.length);
        const avgRoundPts = (bodyZiskane / numRoundsBot).toFixed(1);

        return {
            ovr: ovr,
            tier: tier,
            archetype: dominant.code,
            archetypeName: dominant.name,
            stats: {
                pre: statPre,
                odv: statOdv,
                clu: statClu,
                sta: statSta,
                for: statFor,
                efe: statEfe
            },
            badges: {
                streaks: maxStreak,
                exacts: presne,
                draws: trefeneRemizy,
                maxRound: maxRound,
                roundWins: vyhranaKola,
                perfektniKola: (perfektniKolaSeznam.filter(pk => pk.uid === uid) || []).length
            },
            backSide: {
                totalMatches: odehrano,
                avgRoundPts: `${avgRoundPts} b.`,
                percentile: `Lepší než ${percentileVal} % tipérů`,
                favTendency: favTendency
            }
        };
    };

    // 🎴 Obohacení žebříčků v bot.mjs o karty tipéra
    zebricekPole.forEach(p => {
        p.tiperCard = spoctiTiperKartuBot(p.uid, false);
    });
    zebricekLivePole.forEach(p => {
        p.tiperCard = spoctiTiperKartuBot(p.uid, true);
    });

    const leaderboardJson = {
        zebricek: zebricekPole, 
        zebricekLive: zebricekLivePole, 
        isLive: liveMatchIds.length > 0, 
        mapaPrezdivek: mapaPrezdivek,
        top3Presne: top3Presne,
        top3PresneTop: top3PresneTop,
        top3SpravneTendence: top3SpravneTendence,
        top3SpravneTendenceLive: top3SpravneTendenceLive,
        top3HraciKola: top3HraciKola,
        top3HraciKolaLive: top3HraciKolaLive,
        perfektniKola: perfektniKolaSeznam,
        top3Kola: top3Kola,
        top3PresneLive: top3PresneLive,
        top3PresneTopLive: top3PresneTopLive,
        top3KolaLive: top3KolaLive,
        otevrenaKolaStatistiky: otevrenaKolaStatistiky,
        otevrenaKolaStatistikyLive: otevrenaKolaStatistikyLive,
        otevrenaKolaSeznam: otevrenaKolaArr,
        aktivniKoloText: aktivniKolo,
        kolaSouhrn: kolaSouhrn,
        radar: radarStats,
        aktualizovano: timestampNow
    };

    const pocetZapasu = Object.keys(centralMatches).length;
    const hasMatches = pocetZapasu > 0;

    // 🧠 OBOHACENÍ ROZPISU: Přibalení sezónní formy (V/R/P) a kurzů Bet365 k zápasům
    const zapasyMapaObohacena = {};
    Object.entries(centralMatches).forEach(([mId, z]) => {
        const dTrans = z.domaci;
        const hTrans = z.hoste;
        const datumIso = z.datum ? new Date(z.datum).toISOString().split("T")[0] : null;
        const datedKey = datumIso ? `${PL_NORM(dTrans)} vs ${PL_NORM(hTrans)}_${datumIso}` : null;
        // Čisté párování: buď má zápas kurz sám v sobě, nebo v trezoru podle data či ID
        const matchOdds = z.odds || (datedKey ? RAM_CENTRAL_ODDS[leagueName]?.[datedKey] : null) || RAM_CENTRAL_ODDS[leagueName]?.[mId] || null;
        if (matchOdds) {
            z.odds = matchOdds;
        } else {
            delete z.odds;
        }

        const formaDomaci = spoctiSezonniFormuTymu(dTrans, z.datum, centralMatches);
        const formaHoste = spoctiSezonniFormuTymu(hTrans, z.datum, centralMatches);

        // 🎯 KONTROLA: Byl den tohoto zápasu reálně poslán ke stažení do RapidAPI?
        const isHockey = leagueName.includes("hokej") || leagueName.includes("Extraliga");
        const sportKlic = isHockey ? "ice-hockey" : "football";
        const dayKey = datumIso ? `${sportKlic}_${datumIso}` : null;
        const bylDenZpracovan = Boolean(dayKey && RAM_PROCESSED_ODDS_DAYS.has(dayKey));

        zapasyMapaObohacena[mId] = {
            ...z,
            postup: (z.apiStatus === "FINISHED") ? (z.postup || "") : "",
            odds: matchOdds,
            oddsChecked: bylDenZpracovan,
            forma: {
                domaci: formaDomaci,
                hoste: formaHoste
            }
        };
    });

    const rozpisJson = sestavKolaARozpis(centralMatches, zapasyMapaObohacena, timestampNow);

    // 🛡️ KONTROLA OTISKU: Čistý a stabilní otisk z reálných herních dat (včetně kurzů 1-X-2)
    const cistaDataZapasu = Object.entries(centralMatches).map(([id, z]) => 
        `${id}:${z.datum}_${z.vysledek_domaci}_${z.vysledek_hoste}_${z.apiStatus}_${z.isTopMatch}_${z.postup}`
    ).sort().join('|');

    RAM_LEAGUE_LEADERBOARDS[leagueName] = leaderboardJson;

    const cisteBodyTabulky = zebricekPole.map(p => 
        `${p.uid}:${p.celkemBodu}_${p.presneVysledkyCount}_${p.spravneTendenceCount}_${p.celkemBoduLive}`
    ).sort().join('|');

    // 👥 OTISK PARTIČEK: Sleduje změny členů a stavů skupin pro bleskové propsání
    const cistaDataSkupin = Object.values(RAM_GROUPS)
        .filter(g => g.liga === leagueName)
        .map(g => `${g.id}:${(g.clenove || []).slice().sort().join(',')}:${g.status}`)
        .sort().join('|');

    // 🛡️ ČISTÝ PODPIS LIGY: Zápasy, body i partičky (kurzy sem nepatří!)
    const aktualniOtisk = `${cistaDataZapasu}#${cisteBodyTabulky}#${cistaDataSkupin}#${liveMatchIds.length > 0}`;

    const dataSeZmenila = (RAM_LAST_DATA_SIGNATURES[leagueName] !== aktualniOtisk);
    const bodySeZmenily = (RAM_LAST_POINTS_SIGNATURES[leagueName] !== cisteBodyTabulky);

    RAM_LAST_DATA_SIGNATURES[leagueName] = aktualniOtisk;
    RAM_LAST_POINTS_SIGNATURES[leagueName] = cisteBodyTabulky;

    // 🛡️ TICHÝ START: Při probuzení bota pouze naplníme RAM paměť bez pulsu a bez přepisování R2
    if (isStartup) {
        return false;
    }

    if (dataSeZmenila || forceWriteHistory) {
        await uploadToR2(leagueName, "leaderboard.json", leaderboardJson);
        await uploadToR2(leagueName, "rozpis.json", rozpisJson);
        await rekonstruujPoharProLigu(leagueName, zebricekPole, centralMatches);
        await generujSkupinyProLigu(leagueName, zebricekPole, zebricekLivePole, timestampNow, leaderboardJson, zebricekMapa, kolaZapasyMap, dohranaKolaSet);

        try {
            const pulsRef = db.collection('ligy').doc(leagueName).collection('stav').doc('puls');
            await pulsRef.set({
                verzeRozpisu: admin.firestore.FieldValue.increment(1),
                verzeZebricku: admin.firestore.FieldValue.increment(1),
                aktualizovano: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
            await cinkniRtdbMajakBot(leagueName, "all");
            console.log(`📡 PULS SYNC [${leagueName}]: R2 aktualizováno -> RTDB maják odeslán.`);
        } catch (pulsErr) {
            console.error(`❌ Selhal zápis pulsu pro ${leagueName}:`, pulsErr);
        }
    }

    if (forceWriteHistory) {
        const uploadTasks = [];

        for (const uid of Object.keys(RAM_USERS_PROFILES)) {
            const uSouteze = RAM_USERS_TIPS[uid] || {};
            const hracovyTipyVsechny = (uSouteze[ligaKlic] && uSouteze[ligaKlic].tipy) ? uSouteze[ligaKlic].tipy : {};
            const hracovyTipyOdemcene = {};

            Object.keys(hracovyTipyVsechny).forEach(mId => {
                const zapas = centralMatches[mId];
                const jeOdemceny = zapas && (new Date(zapas.datum) <= new Date() || zapas.vysledek_domaci !== undefined || zapas.apiStatus === "IN_PLAY" || zapas.apiStatus === "FINISHED");
                if (jeOdemceny) {
                    hracovyTipyOdemcene[mId] = hracovyTipyVsechny[mId];
                }
            });

            const historieJson = { mapaTipu: hracovyTipyOdemcene, vytvoreno: timestampNow };
            uploadTasks.push(() => uploadToR2(leagueName, `historie_hrace_${uid}.json`, historieJson));
        }

        Object.keys(centralMatches).forEach(mId => {
            const zapas = centralMatches[mId];
            const jeOdemceny = zapas && (new Date(zapas.datum) <= new Date() || zapas.vysledek_domaci !== undefined || zapas.apiStatus === "IN_PLAY" || zapas.apiStatus === "FINISHED");
            if (!jeOdemceny) return;

            const tipyProZapasPole = [];
            Object.keys(RAM_USERS_PROFILES).forEach(uid => {
                const p = RAM_USERS_PROFILES[uid];
                if (!p.leagues || !p.leagues.includes(leagueName)) return;

                const uSouteze = RAM_USERS_TIPS[uid] || {};
                const uTips = (uSouteze[ligaKlic] && uSouteze[ligaKlic].tipy) ? uSouteze[ligaKlic].tipy : {};
                const uTip = uTips[mId];

                if (uTip && uTip.tip_domaci !== undefined && uTip.tip_domaci !== null && String(uTip.tip_domaci).trim() !== '') {
                    tipyProZapasPole.push({
                        uid: uid,
                        userEmail: p.email,
                        nickname: p.nickname,
                        tip_domaci: parseInt(uTip.tip_domaci),
                        tip_hoste: parseInt(uTip.tip_hoste),
                        postup: uTip.postup || ''
                    });
                }
            });

            // 🕵️ DETEKCE ZMĚN TIPŮ: Porovnáme obsahový otisk tipů pro tento zápas
            const spySignature = tipyProZapasPole.map(t => `${t.uid}:${t.tip_domaci}_${t.tip_hoste}_${t.postup}`).sort().join('|');
            const jeZmenaVipech = (RAM_LAST_SPY_SIGNATURES[mId] !== spySignature);

            if (jeZmenaVipech) {
                RAM_LAST_SPY_SIGNATURES[mId] = spySignature;
                const spyJson = { tipy: tipyProZapasPole, aktualizovano: timestampNow };
                uploadTasks.push(async () => {
                    await uploadToR2(leagueName, `spy_zapas_${mId}.json`, spyJson);
                });
            }
        });

        // 🚀 DÁVKOVÝ ZÁPIS PO 5 BEZ SÍŤOVÉHO ZAHLACENÍ A BEZ SETTIMEOUT
        const CHUNK_SIZE = 5;
        for (let i = 0; i < uploadTasks.length; i += CHUNK_SIZE) {
            await Promise.all(uploadTasks.slice(i, i + CHUNK_SIZE).map(fn => fn()));
        }
    }

    try {
        const nyniMs = Date.now();
        let ligaBeziLive = false;
        let minBudouciMs = Infinity;
        let pristiZapasIso = null;

        Object.values(centralMatches).forEach(z => {
            const isFinished = z.apiStatus === "FINISHED" || (z.vysledek_domaci !== undefined && z.vysledek_domaci !== null && z.apiStatus !== "IN_PLAY" && z.apiStatus !== "PAUSED");
            const isPostponed = z.apiStatus === "POSTPONED";
            const startMs = Date.parse(z.datum);

            if (!isFinished && !isPostponed) {
                if (z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED") {
                    ligaBeziLive = true;
                } else if (!isNaN(startMs) && startMs > nyniMs && startMs < minBudouciMs) {
                    minBudouciMs = startMs;
                    pristiZapasIso = z.datum;
                }
            }
        });

        await db.collection("ligy").doc(leagueName).collection("stav").doc("radar").set({
            beziLive: ligaBeziLive,
            pristiZapasUtc: pristiZapasIso || null,
            aktualizovano: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
    } catch (radarErr) {
        console.error(`❌ Selhal autonomní zápis radaru pro ${leagueName}:`, radarErr);
    }

    return Boolean(bodySeZmenily);
}

let isHeartbeatRunning = false;
// ⚡ Bleskový stahovač live streamu z RapidAPI SportAPI7
async function fetchSportApiLive(sport) {
    if (!RAPIDAPI_KEY) return [];
    const url = `https://sportapi7.p.rapidapi.com/api/v1/sport/${sport}/events/live`;
    try {
        const res = await fetch(url, {
            headers: {
                "x-rapidapi-key": RAPIDAPI_KEY,
                "x-rapidapi-host": "sportapi7.p.rapidapi.com"
            },
            signal: AbortSignal.timeout(9000)
        });
        const remaining = res.headers.get("x-ratelimit-requests-remaining");
        if (remaining !== null) {
            console.log(`📊 SPORTAPI7 [${sport} live]: Zbývá ${remaining} requestů do limitu.`);
        }

        if (!res.ok) return [];
        const data = await res.json();
        return data.events || [];
    } catch (e) {
        console.error(`❌ SportAPI7 live (${sport}) selhalo:`, e.message);
        return [];
    }
}

// ⏱️ FORMÁTOVAČ PŘESNÉHO HERNÍHO ČASU A PERIOD PRO 62px BOXÍK
let RAM_LAST_LIVE_TICKS_STR = "";

function urciLiveCasZapasu(ev, isHockey) {
    if (!ev) return "LIVE";
    const statusObj = ev.status || {};
    const desc = String(statusObj.description || "").trim().toUpperCase();
    const statusType = String(statusObj.type || "").trim().toLowerCase();

    // 1. HOKEJ (Třetiny 1-20', 21-40', 41-60', OT 61-65' - NIKDY 0'!)
    if (isHockey) {
        const hScore = ev.homeScore || {};
        const aScore = ev.awayScore || {};

        const hasP1 = hScore.period1 !== undefined || aScore.period1 !== undefined;
        const hasP2 = hScore.period2 !== undefined || aScore.period2 !== undefined;
        const hasP3 = hScore.period3 !== undefined || aScore.period3 !== undefined;

        // Vytáhneme běžící minutu v třetině (00:01 až 01:00 je 1. minuta -> vždy + 1)
        let periodMin = null;
        if (typeof ev.time?.minute === "number") {
            periodMin = ev.time.minute + 1;
        } else if (typeof ev.time?.played === "number") {
            periodMin = Math.floor(ev.time.played / 60) + 1;
        }

        // 🛡️ DETEKCE PŘESTÁVKY
        const jePauza = (desc.includes("PAUSE") || desc.includes("INTERMISSION") || statusType === "paused") && !desc.includes("PERIOD");

        if (jePauza) {
            if ((hasP1 && !hasP2) || (periodMin !== null && periodMin <= 25)) return "1. PŘEST.";
            if ((hasP2 && !hasP3) || (periodMin !== null && periodMin > 25 && periodMin <= 45)) return "2. PŘEST.";
            if (hasP3 || (periodMin !== null && periodMin > 45)) return "PŘED OT";
            return "PŘEST.";
        }

        if (desc.includes("PENALT") || desc.includes("SHOOTOUT") || desc === "AP" || desc === "SO" || statusType === "penalties") {
            return "NÁJEZDY";
        }

        if (desc.includes("OVERTIME") || desc.includes("OT") || desc === "AOT" || statusType === "overtime") {
            let otMin = 61;
            if (typeof ev.time?.minute === "number") {
                otMin = ev.time.minute >= 60 ? (ev.time.minute + 1) : (60 + ev.time.minute + 1);
            } else if (periodMin !== null) {
                otMin = periodMin >= 60 ? periodMin : (60 + periodMin);
            }
            otMin = Math.min(65, Math.max(61, otMin));
            return `OT • ${otMin}'`;
        }

        if (periodMin !== null) {
            let totalMin = periodMin;
            if (desc.includes("2ND")) {
                totalMin = periodMin <= 20 ? (20 + periodMin) : periodMin;
                totalMin = Math.min(40, Math.max(21, totalMin));
            } else if (desc.includes("3RD")) {
                totalMin = periodMin <= 20 ? (40 + periodMin) : periodMin;
                totalMin = Math.min(60, Math.max(41, totalMin));
            } else {
                totalMin = Math.min(20, Math.max(1, totalMin));
            }
            return `${totalMin}'`;
        }
        return "LIVE";
    }

    // 2. FOTBAL (1-45', 46-90' - NIKDY 0'!)
    if (desc === "HALFTIME" || desc === "HT" || desc.includes("HALF-TIME") || desc.includes("HALFTIME") || statusType === "halftime") {
        return "POLOČAS";
    }
    if (desc.includes("PENALT") || desc === "AP" || statusType === "penalties") {
        return "PENALTY";
    }
    if (desc.includes("EXTRA") || desc === "AOT" || statusType === "extratime") {
        return "PRODLOUŽENÍ";
    }

    let min = null;
    if (typeof ev.time?.minute === "number") {
        min = ev.time.minute <= 0 ? 1 : ev.time.minute;
    } else if (typeof ev.time?.played === "number") {
        min = Math.floor(ev.time.played / 60) + 1;
    } else if (ev.time?.currentPeriodStartTimestamp) {
        const elapsedSec = Math.floor((Date.now() - (ev.time.currentPeriodStartTimestamp * 1000)) / 1000);
        if (elapsedSec >= 0) {
            const elapsedMin = Math.floor(elapsedSec / 60) + 1;
            min = desc.includes("2ND") ? (45 + elapsedMin) : elapsedMin;
        }
    }

    if (min !== null) {
        if (desc.includes("2ND") && min === 45) min = 46;
        if (desc.includes("1ST") && min > 45) return `45+${min - 45}'`;
        if (desc.includes("2ND") && min > 90) return `90+${min - 90}'`;
        return `${Math.max(1, min)}'`;
    }

    return "LIVE";
}

// 🔍 Robustní párovací asistent týmů z live SofaScore feedu (S PŘÍSNÝM ČASOVÝM ZÁMKEM A BEZ OBRACENÍ POŘADATELSTVÍ)
function najdiLiveZapasVeFeedu(staryZapas, liveEventsList) {
    const nasDom = PL_NORM(staryZapas.domaci);
    const nasHos = PL_NORM(staryZapas.hoste);
    const nasDatumMs = Date.parse(staryZapas.datum || "");

    return liveEventsList.find(ev => {
        // 1. ČASOVÝ MANTINEL: Zápas v naší DB a zápas v API se musí hrát ve stejném okně (tolerance max 14 hodin)
        if (ev.startTimestamp && !isNaN(nasDatumMs)) {
            const apiDatumMs = ev.startTimestamp * 1000;
            const rozdilHodin = Math.abs(apiDatumMs - nasDatumMs) / (1000 * 60 * 60);
            if (rozdilHodin > 14) return false;
        }

        const rawH = ev.homeTeam?.name || "";
        const rawA = ev.awayTeam?.name || "";
        const normH = PL_NORM(slovnikTymu[rawH] || rawH);
        const normA = PL_NORM(slovnikTymu[rawA] || rawA);
        // 🛡️ ODDĚLENÍ U20 OD DOSPĚLÉ REPREZENTACE (zabrání shodě "česko u20".includes("česko"))
        const jeApiU20 = normH.includes("u20") || normA.includes("u20");
        const jeNasU20 = nasDom.includes("u20") || nasHos.includes("u20");
        if (jeApiU20 !== jeNasU20) return false;

        // 2. PŘÍSNÉ POŘADATELSTVÍ: Domácí musí být domácí a hosté hosté (žádné prohazování inverted!)
        const direct = (normH === nasDom || normH.includes(nasDom) || nasDom.includes(normH)) &&
                       (normA === nasHos || normA.includes(nasHos) || nasHos.includes(normA));
        return direct;
    });
}

// =========================================================================
// 🚀 LIVE ENGINE: SPORTAPI7 SOFASCORE STREAM (FOTBAL + HOKEJ)
// =========================================================================
async function providniApiHeartbeat() {
    if (isHeartbeatRunning) return;
    isHeartbeatRunning = true;

    try {
        if (!RAM_BOT_CONFIG.active) return;
        if (!RAPIDAPI_KEY) {
            console.warn("⚠️ SPORTAPI7 LIVE: Chybí RAPIDAPI_KEY!");
            return;
        }

        const nyni = new Date();
        const nyniMs = nyni.getTime();

        let celkovyObsahujeAktivniZapas = false;
        const zmeneneLigySet = new Set();

        let maAktivniFotbal = false;
        let maAktivniHokej = false;

        for (const leagueName of SEZNAM_LIG) {
            const centralZapasy = RAM_CENTRAL_MATCHES[leagueName] || {};
            const zapasyPole = Object.values(centralZapasy);

            // Zmrazení tipů přesně v T-0 výkopu (ignoruje odložené zápasy)
            for (const [mId, stary] of Object.entries(centralZapasy)) {
                if (stary.apiStatus === "FINISHED" || stary.apiStatus === "POSTPONED" || stary.spyUploaded) continue;

                const startMs = Date.parse(stary.datum);
                const isPastKickoff = !isNaN(startMs) && (nyniMs >= startMs);

                // Záchrana: Pokud je výkop více než 3,5 hodiny v minulosti a nemá skóre, je odložený
                if (!isNaN(startMs) && (nyniMs - startMs > 3.5 * 60 * 60 * 1000) && stary.vysledek_domaci === undefined && stary.apiStatus !== "IN_PLAY") {
                    stary.apiStatus = "POSTPONED";
                    zmeneneLigySet.add(leagueName);
                    continue;
                }

                // 🤖 AUTOMATICKÝ TIP BOTA V ČASE T-1 MINUTA PŘED VÝKOPEM (Okno 0 až 4 minuty před startem)
                const zbyvaDoVykopuMs = startMs - nyniMs;
                const isT1Window = !isNaN(startMs) && zbyvaDoVykopuMs > 0 && zbyvaDoVykopuMs <= (4 * 60 * 1000);

                if (isT1Window) {
                    const ligaKlic = String(leagueName).replace(/ /g, "_");
                    const botTipy = RAM_USERS_TIPS[BOT_UID]?.[ligaKlic]?.tipy || {};
                    if (!botTipy[mId]) {
                        const sport = (leagueName.includes("hokej") || leagueName.includes("Extraliga")) ? "ice-hockey" : "football";
                        const novyTip = generujSlepyTipBota(mId, stary.odds, sport, stary.isPlayoff);

                        if (!RAM_USERS_TIPS[BOT_UID]) RAM_USERS_TIPS[BOT_UID] = {};
                        if (!RAM_USERS_TIPS[BOT_UID][ligaKlic]) RAM_USERS_TIPS[BOT_UID][ligaKlic] = { tipy: {} };
                        RAM_USERS_TIPS[BOT_UID][ligaKlic].tipy[mId] = novyTip;

                        db.collection("users").doc(BOT_UID).collection("sezony").doc(SEZONA_ID).set({
                            souteze: {
                                [ligaKlic]: {
                                    tipy: {
                                        [mId]: novyTip
                                    }
                                }
                            }
                        }, { merge: true }).catch(e => console.error("❌ BOT T-1 write error:", e.message));

                        console.log(`🤖 BOT TIPNITO [T-1 ${leagueName}]: ${stary.domaci} vs ${stary.hoste} ➔ ${novyTip.tip_domaci}:${novyTip.tip_hoste} ${novyTip.postup ? `(${novyTip.postup})` : ''}`);
                    }
                }

                if (isPastKickoff) {
                    console.log(`🔒 LOCK T-0 [${leagueName}]: Výkop zápasu ${stary.domaci} – ${stary.hoste}. Zmrazuji tipy!`);
                    stary.spyUploaded = true;
                    zmeneneLigySet.add(leagueName);
                }
            }

            // Kontrola aktivního zápasu – ignoruje odložené zápasy
            const maLiveZapas = zapasyPole.some(z => {
                const isFinished = z.apiStatus === "FINISHED" || (z.vysledek_domaci !== undefined && z.vysledek_domaci !== null && z.apiStatus !== "IN_PLAY" && z.apiStatus !== "PAUSED");
                if (isFinished || z.apiStatus === "POSTPONED") return false;
                const startMs = Date.parse(z.datum);
                if (isNaN(startMs)) return false;
                const rozdilMinut = (startMs - nyniMs) / (1000 * 60);
                return z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED" || (rozdilMinut <= 0 && rozdilMinut >= -210);
            });

            if (maLiveZapas) {
                celkovyObsahujeAktivniZapas = true;
                if (leagueName.includes("hokej") || leagueName.includes("Extraliga")) {
                    maAktivniHokej = true;
                } else {
                    maAktivniFotbal = true;
                }
            }
        }

        // Podmíněné stahování: Dotazujeme POUZE sport, který právě reálně běží
        let liveFootballEvents = [];
        let liveHockeyEvents = [];

        if (maAktivniFotbal) {
            liveFootballEvents = await fetchSportApiLive("football");
        }
        if (maAktivniHokej) {
            liveHockeyEvents = await fetchSportApiLive("ice-hockey");
        }

        const activeLiveTicks = {};

        for (const leagueName of SEZNAM_LIG) {
            const centralZapasy = RAM_CENTRAL_MATCHES[leagueName] || {};
            const isHockey = leagueName.includes("hokej") || leagueName.includes("Extraliga");
            const livePool = isHockey ? liveHockeyEvents : liveFootballEvents;

            const poolHasEvents = Array.isArray(livePool) && livePool.length > 0;
                const maNeukoncenyLiveZapas = Object.values(centralZapasy).some(z => z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED");

                // Pokud v live feedu nic není a zároveň nemáme v této lize rozehraný zápas, přeskočíme
                if (!poolHasEvents && !maNeukoncenyLiveZapas) continue;

                let lastEventsCache = null; // Stáhne /events/last/0 maximálně 1× pro celou ligu v tomto cyklu

                for (const [matchId, stary] of Object.entries(centralZapasy)) {
                // ⏱️ 5MINUTOVÁ OCHRANNÁ LHŮTA (GRACE PERIOD):
                // Pokud zápas skončil před více než 5 minutami, je definitivně uzavřen a ignorujeme ho.
                if (stary.apiStatus === "FINISHED") {
                    const finishedAgo = stary.finishedAt ? (nyniMs - stary.finishedAt) : Infinity;
                    if (finishedAgo > 5 * 60 * 1000) {
                        continue;
                    }
                    // Během 5 minut po skončení zápas ještě necháváme projít k live feedu pro případ VAR / odvolaného gólu
                }

                    const liveItem = poolHasEvents ? najdiLiveZapasVeFeedu(stary, livePool) : null;
                    if (!liveItem) {
                        // 🔍 VARIANTA B: Zápas byl IN_PLAY, ale v live feedu už není -> ověříme skončené zápasy ligy
                        if (stary.apiStatus === "IN_PLAY" || stary.apiStatus === "PAUSED") {
                            const cfg = SOFASCORE_TOURNAMENTS[leagueName];
                            if (cfg) {
                                if (lastEventsCache === null) {
                                    try {
                                        console.log(`🔎 POHOTOVOST [${leagueName}]: Zápas zmizel z live feedu. Stahuji čerstvě dohrané zápasy ligy (/events/last/0)...`);
                                        lastEventsCache = await fetchSportApiTournamentEvents(leagueName, cfg, "last", false);
                                    } catch (err) {
                                        console.error(`❌ Selhalo stažení ukončených zápasů pro ${leagueName}:`, err.message);
                                        lastEventsCache = [];
                                    }
                                }

                                const finishedEvent = najdiLiveZapasVeFeedu(stary, lastEventsCache);
                                if (finishedEvent) {
                                    const statusObj = finishedEvent.status || {};
                                    const statusType = String(statusObj.type || "").toLowerCase();
                                    const statusDesc = String(statusObj.description || "").toUpperCase();
                                    const isFinished = statusType === "finished" || ["FT", "AOT", "AP", "ENDED"].includes(statusDesc);

                                    if (isFinished) {
                                        const rawH = finishedEvent.homeTeam?.name || "";
                                        const normH = PL_NORM(slovnikTymu[rawH] || rawH);
                                        const nasDom = PL_NORM(stary.domaci);
                                        const isInverted = !(normH === nasDom || normH.includes(nasDom) || nasDom.includes(normH));

                                        const hScore = isInverted ? finishedEvent.awayScore : finishedEvent.homeScore;
                                        const aScore = isInverted ? finishedEvent.homeScore : finishedEvent.awayScore;

                                        let gDom = hScore?.current ?? stary.vysledek_domaci ?? 0;
                                        let gHos = aScore?.current ?? stary.vysledek_hoste ?? 0;
                                        let novyPostup = "";

                                        if (isHockey) {
                                            const p1D = hScore?.period1 || 0; const p2D = hScore?.period2 || 0; const p3D = hScore?.period3 || 0;
                                            const p1H = aScore?.period1 || 0; const p2H = aScore?.period2 || 0; const p3H = aScore?.period3 || 0;
                                            const regDom = p1D + p2D + p3D;
                                            const regHos = p1H + p2H + p3H;

                                            if (regDom === regHos && (hScore?.current !== aScore?.current || hScore?.overtime !== undefined || hScore?.penalties !== undefined || finishedEvent.winnerCode)) {
                                                gDom = regDom;
                                                gHos = regHos;
                                                const wCode = finishedEvent.winnerCode;
                                                if (wCode === 1) novyPostup = isInverted ? "hoste" : "domaci";
                                                else if (wCode === 2) novyPostup = isInverted ? "domaci" : "hoste";
                                                else {
                                                    const pD = hScore?.penalties ?? 0; const pH = aScore?.penalties ?? 0;
                                                    const otD = hScore?.overtime ?? 0; const otH = aScore?.overtime ?? 0;
                                                    const cD = hScore?.current ?? 0; const cH = aScore?.current ?? 0;
                                                    if (cD > cH || otD > otH || pD > pH) novyPostup = "domaci";
                                                    else if (cH > cD || otH > otD || pH > pD) novyPostup = "hoste";
                                                }
                                            }
                                        }

                                        console.log(`✅ ZÁPAS DOHRÁN [${leagueName}]: ${stary.domaci} ${gDom}:${gHos} ${stary.hoste} (FINISHED)`);
                                        stary.apiStatus = "FINISHED";
                                    stary.finishedAt = nyniMs;
                                    stary.vysledek_domaci = gDom;
                                    stary.vysledek_hoste = gHos;
                                    stary.postup = novyPostup;
                                    zmeneneLigySet.add(leagueName);

                                        db.collection("ligy").doc(leagueName)
                                            .collection("sezony").doc(SEZONA_ID)
                                            .collection("zapasy").doc(matchId)
                                            .set({ apiStatus: "FINISHED", vysledek_domaci: gDom, vysledek_hoste: gHos, postup: novyPostup }, { merge: true })
                                            .catch(e => console.error(`❌ Firestore Sync Error:`, e.message));

                                        continue;
                                    }
                                }
                            }
                        }

                        // 🧹 AUTOMATICKÝ ÚKLID DUCHŮ: Pokud zápas v DB svítí jako IN_PLAY, ale v API neběží a má výkop v budoucnu (> 12 h), vrátíme ho do SCHEDULED!
                        const matchStartMs = Date.parse(stary.datum || "");
                        const isFutureMatch = !isNaN(matchStartMs) && (matchStartMs - nyniMs > 12 * 60 * 60 * 1000);
                        if (stary.apiStatus === "IN_PLAY" && isFutureMatch) {
                            console.log(`🧹 ČISTÍM FALEŠNÝ LIVE ZÁPAS [${leagueName}]: ${stary.domaci} vs ${stary.hoste} (${stary.kolo}) vracím do SCHEDULED.`);
                            stary.apiStatus = "SCHEDULED";
                            delete stary.vysledek_domaci;
                            delete stary.vysledek_hoste;
                            delete stary.postup;
                            zmeneneLigySet.add(leagueName);

                            db.collection("ligy").doc(leagueName)
                              .collection("sezony").doc(SEZONA_ID)
                              .collection("zapasy").doc(matchId)
                              .update({
                                  apiStatus: "SCHEDULED",
                                  vysledek_domaci: admin.firestore.FieldValue.delete(),
                                  vysledek_hoste: admin.firestore.FieldValue.delete(),
                                  postup: admin.firestore.FieldValue.delete()
                              }).catch(() => {});
                        }
                        continue;
                    }

                const statusObj = liveItem.status || {};
                const statusType = String(statusObj.type || "").toLowerCase();
                const statusDesc = String(statusObj.description || "").toUpperCase();

                const isFinished = statusType === "finished" || ["FT", "AOT", "AP", "ENDED"].includes(statusDesc);

                let golyDomaci = stary.vysledek_domaci !== undefined ? stary.vysledek_domaci : 0;
                let golyHoste = stary.vysledek_hoste !== undefined ? stary.vysledek_hoste : 0;
                let novyPostup = "";

                const rawH = liveItem.homeTeam?.name || "";
                const normH = PL_NORM(slovnikTymu[rawH] || rawH);
                const nasDom = PL_NORM(stary.domaci);
                const isInverted = !(normH === nasDom || normH.includes(nasDom) || nasDom.includes(normH));

                const hScore = isInverted ? liveItem.awayScore : liveItem.homeScore;
                const aScore = isInverted ? liveItem.homeScore : liveItem.awayScore;

                if (hScore && aScore && hScore.current !== undefined && aScore.current !== undefined) {
                    if (isHockey && isFinished) {
                        const p1D = (hScore.period1 || 0); const p2D = (hScore.period2 || 0); const p3D = (hScore.period3 || 0);
                        const p1H = (aScore.period1 || 0); const p2H = (aScore.period2 || 0); const p3H = (aScore.period3 || 0);
                        const regDom = p1D + p2D + p3D;
                        const regHos = p1H + p2H + p3H;

                        // Hokejová remíza v 60 min: Zaznamenáme stav 60 minut a z finálního skóre vyhodnotíme vítěze OT/SO
                        if (regDom === regHos && (hScore.current !== aScore.current || hScore.overtime !== undefined || hScore.penalties !== undefined || liveItem.winnerCode)) {
                            golyDomaci = regDom;
                            golyHoste = regHos;
                            const wCode = liveItem.winnerCode;
                            if (wCode === 1) novyPostup = isInverted ? "hoste" : "domaci";
                            else if (wCode === 2) novyPostup = isInverted ? "domaci" : "hoste";
                            else {
                                const pD = hScore?.penalties ?? 0; const pH = aScore?.penalties ?? 0;
                                const otD = hScore?.overtime ?? 0; const otH = aScore?.overtime ?? 0;
                                const cD = hScore?.current ?? 0; const cH = aScore?.current ?? 0;
                                if (cD > cH || otD > otH || pD > pH) novyPostup = "domaci";
                                else if (cH > cD || otH > otD || pH > pD) novyPostup = "hoste";
                            }
                        } else {
                            golyDomaci = hScore.current;
                            golyHoste = aScore.current;
                            novyPostup = "";
                        }
                    } else {
                        golyDomaci = hScore.current;
                        golyHoste = aScore.current;
                        novyPostup = "";
                    }
                }

                let novyStatus = isFinished ? "FINISHED" : "IN_PLAY";
                if (!isFinished) {
                    novyPostup = "";
                }

                const skoreSeZmenilo = (stary.vysledek_domaci !== golyDomaci) || (stary.vysledek_hoste !== golyHoste);
                const statusSeZmenil = (stary.apiStatus !== novyStatus);
                const postupSeZmenil = (stary.postup !== novyPostup);

                if (skoreSeZmenilo || statusSeZmenil || postupSeZmenil) {
                    if (stary.apiStatus === "FINISHED" && novyStatus === "IN_PLAY") {
                        console.log(`🚨 VAR / ODVOLANÝ GÓL [${leagueName}]: Zápas ${stary.domaci} vs ${stary.hoste} se vrací do LIVE (${golyDomaci}:${golyHoste})!`);
                    } else {
                        console.log(`📡 SPORTAPI7 LIVE [${leagueName}]: ${stary.domaci} ${golyDomaci} : ${golyHoste} ${stary.hoste} (${novyStatus})`);
                    }
                    stary.apiStatus = novyStatus;
                    stary.vysledek_domaci = golyDomaci;
                    stary.vysledek_hoste = golyHoste;
                    stary.postup = novyPostup;

                    if (novyStatus === "FINISHED") {
                        if (!stary.finishedAt) stary.finishedAt = nyniMs;
                    } else {
                        delete stary.finishedAt;
                    }

                    zmeneneLigySet.add(leagueName);

                    db.collection("ligy").doc(leagueName)
                      .collection("sezony").doc(SEZONA_ID)
                      .collection("zapasy").doc(matchId)
                      .set({ apiStatus: novyStatus, vysledek_domaci: golyDomaci, vysledek_hoste: golyHoste, postup: novyPostup }, { merge: true })
                      .catch(e => console.error(`❌ Firestore Sync Error:`, e.message));
                }

                if (stary.apiStatus === "IN_PLAY" || stary.apiStatus === "PAUSED") {
                    activeLiveTicks[matchId] = urciLiveCasZapasu(liveItem, isHockey);
                }
            }
        }

        // 📡 ODESLÁNÍ AKTUÁLNÍCH MINUT DO RTDB (0 FIRESTORE READS, 0 KČ)
        const currentTicksStr = JSON.stringify(activeLiveTicks);
        if (currentTicksStr !== RAM_LAST_LIVE_TICKS_STR) {
            RAM_LAST_LIVE_TICKS_STR = currentTicksStr;
            await rtdb.ref("live_ticks").set(activeLiveTicks).catch(e => console.error("❌ RTDB live_ticks error:", e.message));
        }

        if (zmeneneLigySet.size > 0) {
            for (const lName of zmeneneLigySet) {
                await rekonstruujAgregatyProLigu(lName, true);
            }
            await generujHallOfFameR2();
        }

        if (celkovyObsahujeAktivniZapas) {
            console.log(`[${nyni.toLocaleTimeString('cs-CZ')}] 🚀 STATUS: Zápasy aktivně běží.`);
        }
        await aktualizujLiveRadarR2();
    } catch (err) {
        console.error(`❌ Kritická chyba v Heartbeat:`, err);
    } finally {
        isHeartbeatRunning = false;
    }
}

// 🩺 GENERÁLNÍ KONSOLIDÁTOR VŠECH LIG: Sloučí tipy, vymaže zrcadlové zápasy a vygeneruje auditní report
async function opravitVsechnyLigyKonsolidace() {
    console.log("=========================================================================");
    console.log("🩺 REPAIR ENGINE: Zahajuji generální očistu všech soutěží od duplikátů...");
    console.log("=========================================================================");

    const ligyKOciste = ["Chance Liga", "Premier League", "Tipsport Extraliga", "Liga mistrů"];

    const auditReport = {
        casAuditu: new Date().toISOString(),
        celkemSmazanoZmetku: 0,
        celkemSloucenoTipu: 0,
        pocetKonfliktu: 0,
        ligy: {}
    };

    for (const leagueName of ligyKOciste) {
        const ligaKlic = String(leagueName).replace(/ /g, "_");
        const zapasyLigy = RAM_CENTRAL_MATCHES[leagueName] || {};
        const zapasyArr = Object.entries(zapasyLigy).map(([id, z]) => ({ ...z, id }));

        const kolaMap = {};
        zapasyArr.forEach(z => {
            const k = String(z.kolo || "Šampionát").trim();
            if (!kolaMap[k]) kolaMap[k] = [];
            kolaMap[k].push(z);
        });

        const smazatIds = new Set();
        let batchFirestore = db.batch();
        let batchPocet = 0;
        let sloucenoTipuLigy = 0;
        const ligoveKolize = [];

        for (const [koloNazev, zapasyVKole] of Object.entries(kolaMap)) {
            const tymyVKole = new Map();

            for (const zapas of zapasyVKole) {
                const dNorm = PL_NORM(slovnikTymu[zapas.domaci] || zapas.domaci);
                const hNorm = PL_NORM(slovnikTymu[zapas.hoste] || zapas.hoste);

                let kolizniZapas = null;
                for (const [tNorm, existujiciZ] of tymyVKole.entries()) {
                    if (existujiciZ.id === zapas.id) continue;
                    if (tNorm === dNorm || tNorm === hNorm || tNorm.includes(dNorm) || dNorm.includes(tNorm) || tNorm.includes(hNorm) || hNorm.includes(tNorm)) {
                        kolizniZapas = existujiciZ;
                        break;
                    }
                }

                if (kolizniZapas && kolizniZapas.id !== zapas.id) {
                    console.log(`⚠️ DETEKOVÁNA KOLIZE [${leagueName} - ${koloNazev}]: [${zapas.domaci} vs ${zapas.hoste}] koliduje s [${kolizniZapas.domaci} vs ${kolizniZapas.hoste}]`);

                    let countKolizni = 0;
                    let countZapas = 0;
                    Object.keys(RAM_USERS_PROFILES).forEach(u => {
                        const t = RAM_USERS_TIPS[u]?.[ligaKlic]?.tipy || {};
                        if (t[kolizniZapas.id]) countKolizni++;
                        if (t[zapas.id]) countZapas++;
                    });

                    let spravnyZapas = kolizniZapas;
                    let zmetekZapas = zapas;

                    if (kolizniZapas.apiStatus === "POSTPONED" && zapas.apiStatus !== "POSTPONED") {
                        spravnyZapas = zapas;
                        zmetekZapas = kolizniZapas;
                    } else if (countZapas > countKolizni) {
                        spravnyZapas = zapas;
                        zmetekZapas = kolizniZapas;
                    }

                    const kolizeZaznam = {
                        kolo: koloNazev,
                        spravnyZapas: { id: spravnyZapas.id, zapas: `${spravnyZapas.domaci} vs ${spravnyZapas.hoste}` },
                        smazanyZmetek: { id: zmetekZapas.id, zapas: `${zmetekZapas.domaci} vs ${zmetekZapas.hoste}` },
                        hraci: []
                    };

                    for (const uid of Object.keys(RAM_USERS_PROFILES)) {
                        const p = RAM_USERS_PROFILES[uid];
                        const uSouteze = RAM_USERS_TIPS[uid] || {};
                        const uTips = uSouteze[ligaKlic]?.tipy || {};
                        const tipNaZmetku = uTips[zmetekZapas.id];
                        const tipNaSpravnem = uTips[spravnyZapas.id];

                        if (!tipNaZmetku && !tipNaSpravnem) continue;

                        const userSezonaRef = db.collection("users").doc(uid).collection("sezony").doc(SEZONA_ID);

                        if (tipNaZmetku && !tipNaSpravnem) {
                            if (!RAM_USERS_TIPS[uid][ligaKlic]) RAM_USERS_TIPS[uid][ligaKlic] = { tipy: {} };
                            RAM_USERS_TIPS[uid][ligaKlic].tipy[spravnyZapas.id] = {
                                ...tipNaZmetku,
                                matchId: spravnyZapas.id
                            };
                            delete RAM_USERS_TIPS[uid][ligaKlic].tipy[zmetekZapas.id];

                            batchFirestore.set(userSezonaRef, {
                                souteze: {
                                    [ligaKlic]: {
                                        tipy: {
                                            [spravnyZapas.id]: {
                                                ...tipNaZmetku,
                                                matchId: spravnyZapas.id
                                            },
                                            [zmetekZapas.id]: admin.firestore.FieldValue.delete()
                                        }
                                    }
                                }
                            }, { merge: true });
                            batchPocet++;
                            sloucenoTipuLigy++;

                            kolizeZaznam.hraci.push({
                                uid,
                                nickname: p.nickname || "Hráč",
                                stav: "SLOUCENO_BEZ_KONFLIKTU",
                                tipPuvodni: null,
                                tipZmetek: `${tipNaZmetku.tip_domaci}:${tipNaZmetku.tip_hoste}${tipNaZmetku.postup ? ` (${tipNaZmetku.postup})` : ''}`,
                                vyslednyTip: `${tipNaZmetku.tip_domaci}:${tipNaZmetku.tip_hoste}${tipNaZmetku.postup ? ` (${tipNaZmetku.postup})` : ''}`,
                                poznamka: "Tip byl pouze na duplikátu, úspěšně přenesen na správný zápas."
                            });
                        } else if (tipNaZmetku && tipNaSpravnem) {
                            const tDSpravny = parseInt(tipNaSpravnem.tip_domaci, 10);
                            const tHSpravny = parseInt(tipNaSpravnem.tip_hoste, 10);
                            const tDZmetek = parseInt(tipNaZmetku.tip_domaci, 10);
                            const tHZmetek = parseInt(tipNaZmetku.tip_hoste, 10);

                            const jeShodny = (tDSpravny === tDZmetek && tHSpravny === tHZmetek && (tipNaSpravnem.postup || '') === (tipNaZmetku.postup || ''));

                            batchFirestore.set(userSezonaRef, {
                                souteze: {
                                    [ligaKlic]: {
                                        tipy: {
                                            [zmetekZapas.id]: admin.firestore.FieldValue.delete()
                                        }
                                    }
                                }
                            }, { merge: true });
                            batchPocet++;
                            delete RAM_USERS_TIPS[uid][ligaKlic].tipy[zmetekZapas.id];

                            if (jeShodny) {
                                kolizeZaznam.hraci.push({
                                    uid,
                                    nickname: p.nickname || "Hráč",
                                    stav: "SHODNE_TIPY",
                                    tipPuvodni: `${tDSpravny}:${tHSpravny}`,
                                    tipZmetek: `${tDZmetek}:${tHZmetek}`,
                                    vyslednyTip: `${tDSpravny}:${tHSpravny}`,
                                    poznamka: "Hráč měl identický tip na obou zápasech. Duplikát vymazán."
                                });
                            } else {
                                auditReport.pocetKonfliktu++;
                                const timeSpravny = Date.parse(tipNaSpravnem.createdAt || 0) || 0;
                                const timeZmetek = Date.parse(tipNaZmetku.createdAt || 0) || 0;
                                const pouzitZmetek = timeZmetek > timeSpravny;

                                let vyslednyObj = tipNaSpravnem;
                                let poznamka = `Ponechán tip ze správného zápasu (${tDSpravny}:${tHSpravny}).`;

                                if (pouzitZmetek) {
                                    vyslednyObj = { ...tipNaZmetku, matchId: spravnyZapas.id };
                                    RAM_USERS_TIPS[uid][ligaKlic].tipy[spravnyZapas.id] = vyslednyObj;
                                    batchFirestore.set(userSezonaRef, {
                                        souteze: {
                                            [ligaKlic]: {
                                                tipy: {
                                                    [spravnyZapas.id]: vyslednyObj
                                                }
                                            }
                                        }
                                    }, { merge: true });
                                    poznamka = `Ponechán novější tip ze zmetka (${tDZmetek}:${tHZmetek}).`;
                                }

                                kolizeZaznam.hraci.push({
                                    uid,
                                    nickname: p.nickname || "Hráč",
                                    stav: "⚠️ KONFLIKT_ODLISNE_TIPY",
                                    tipPuvodni: `${tDSpravny}:${tHSpravny}`,
                                    tipZmetek: `${tDZmetek}:${tHZmetek}`,
                                    vyslednyTip: `${vyslednyObj.tip_domaci}:${vyslednyObj.tip_hoste}`,
                                    poznamka: poznamka
                                });
                            }
                        }
                    }

                    ligoveKolize.push(kolizeZaznam);
                    smazatIds.add(zmetekZapas.id);
                } else {
                    tymyVKole.set(dNorm, zapas);
                    tymyVKole.set(hNorm, zapas);
                }
            }
        }

        for (const id of smazatIds) {
            console.log(`🗑️ MAŽU DUPLIKÁT [${leagueName}]: ${id} (${zapasyLigy[id]?.domaci} vs ${zapasyLigy[id]?.hoste})`);
            delete RAM_CENTRAL_MATCHES[leagueName][id];
            const docRef = db.collection("ligy").doc(leagueName).collection("sezony").doc(SEZONA_ID).collection("zapasy").doc(id);
            batchFirestore.delete(docRef);
            batchPocet++;

            if (batchPocet >= 400) {
                await batchFirestore.commit();
                batchFirestore = db.batch();
                batchPocet = 0;
            }
        }

        if (batchPocet > 0) {
            await batchFirestore.commit();
        }

        auditReport.celkemSmazanoZmetku += smazatIds.size;
        auditReport.celkemSloucenoTipu += sloucenoTipuLigy;
        auditReport.ligy[leagueName] = {
            smazanoZmetku: smazatIds.size,
            sloucenoTipu: sloucenoTipuLigy,
            kolize: ligoveKolize
        };

        console.log(`💾 REPAIR DOKONČEN [${leagueName}]: Smazáno ${smazatIds.size} zmetků, sloučeno ${sloucenoTipuLigy} tipů.`);
        if (smazatIds.size > 0 || sloucenoTipuLigy > 0) {
            await rekonstruujAgregatyProLigu(leagueName, true);
        }
    }

    await generujHallOfFameR2();
    await aktualizujLiveRadarR2();
    console.log("🏁 GENERÁLNÍ OČISTA VŠECH LIG DOKONČENA.");
    return auditReport;
}

// 🔄 KOMPLETNÍ RESTORER ODEHRANÝCH KOL: Vrátí správná kola (1-4 v PL, 1-8 v Chance), data i pořadatelství týmů
async function narovnatOtoceneZapasu() {
    console.log("=========================================================================");
    console.log("🔄 RESTORER ENGINE: Vracím odehraným zápasům skutečná kola, data i stadiony...");
    console.log("=========================================================================");

    const ligyKOprave = ["Chance Liga", "Premier League", "Tipsport Extraliga", "Liga mistrů"];

    for (const leagueName of ligyKOprave) {
        const cfg = SOFASCORE_TOURNAMENTS[leagueName];
        if (!cfg) continue;

        console.log(`\n--- 🔄 KONTROLA A OBNOVA: ${leagueName} ---`);

        const apiLastEvents = await fetchSportApiTournamentEvents(leagueName, cfg, "last", true);
        const centralZapasy = RAM_CENTRAL_MATCHES[leagueName] || {};

        let batch = db.batch();
        let batchCount = 0;
        let opravenoLigy = 0;

        for (const ev of apiLastEvents) {
            if (!ev || !ev.homeTeam || !ev.awayTeam) continue;

            const rawH = ev.homeTeam.name || "";
            const rawA = ev.awayTeam.name || "";
            const apiDom = slovnikTymu[rawH] || rawH;
            const apiHos = slovnikTymu[rawA] || rawA;

            const apiRoundNum = ev.roundInfo?.round;
            const spravneKolo = apiRoundNum ? `${apiRoundNum}. kolo` : (ev.roundInfo?.name || "1. kolo");
            const spravneDatum = ev.startTimestamp ? new Date(ev.startTimestamp * 1000).toISOString() : null;

            const normApiD = PL_NORM(apiDom);
            const normApiH = PL_NORM(apiHos);

            // Najdeme odpovídající odehraný zápas v DB podle dvojice týmů
            const dbEntry = Object.entries(centralZapasy).find(([mId, z]) => {
                const zD = PL_NORM(slovnikTymu[z.domaci] || z.domaci);
                const zH = PL_NORM(slovnikTymu[z.hoste] || z.hoste);
                return (zD === normApiD && zH === normApiH) || (zD === normApiH && zH === normApiD);
            });

            if (!dbEntry) continue;

            const [mId, dbZapas] = dbEntry;
            const normDbD = PL_NORM(slovnikTymu[dbZapas.domaci] || dbZapas.domaci);
            const normDbH = PL_NORM(slovnikTymu[dbZapas.hoste] || dbZapas.hoste);

            const potrebujeTymy = (normDbD !== normApiD || normDbH !== normApiH);
            const potrebujeKolo = (dbZapas.kolo !== spravneKolo);
            const potrebujeDatum = Boolean(spravneDatum && dbZapas.datum !== spravneDatum);

            if (potrebujeTymy || potrebujeKolo || potrebujeDatum) {
                console.log(`🔧 OBNOVUJI [${leagueName}]: ${dbZapas.domaci} vs ${dbZapas.hoste} (${dbZapas.kolo}) ➔ ${apiDom} vs ${apiHos} (${spravneKolo})`);

                // 1. Změna v RAM
                dbZapas.domaci = apiDom;
                dbZapas.hoste = apiHos;
                dbZapas.kolo = spravneKolo;
                if (spravneDatum) dbZapas.datum = spravneDatum;

                // 2. Zápis do Firestore (pouze metadata zápasu, 0 zásah do tipů!)
                const docRef = db.collection("ligy").doc(leagueName)
                    .collection("sezony").doc(SEZONA_ID)
                    .collection("zapasy").doc(mId);

                const updatePayload = {
                    domaci: apiDom,
                    hoste: apiHos,
                    kolo: spravneKolo
                };
                if (spravneDatum) updatePayload.datum = spravneDatum;

                batch.update(docRef, updatePayload);
                batchCount++;
                opravenoLigy++;

                if (batchCount >= 400) {
                    await batch.commit();
                    batch = db.batch();
                    batchCount = 0;
                }
            }
        }

        if (batchCount > 0) {
            await batch.commit();
        }

        console.log(`✅ ${leagueName}: Kompletně obnoveno ${opravenoLigy} zápasů do správných kol.`);

        // 3. Po návratu do správných kol přepočítáme oficiální agregáty
        if (opravenoLigy > 0) {
            await rekonstruujAgregatyProLigu(leagueName, true);
        }
    }

    await generujHallOfFameR2();
    await aktualizujLiveRadarR2();
    console.log("\n=========================================================================");
    console.log("🏁 VŠECHNA ODEHRANÁ KOLA (1-4 v PL, 1-8 v Chance) JSOU ZPÁTKY NA SVÝCH MÍSTECH.");
    console.log("=========================================================================");
}

// 📡 Pomocný stahovač zápasů z turnajového feedu SportAPI7 (podpora stránkování 0, 1, 2...)
async function fetchSportApiTournamentEvents(leagueName, cfg, type = "next", isDeep = false) {
    if (!RAPIDAPI_KEY) return [];
    const prefix = cfg.isUnique ? "unique-tournament" : "tournament";
    const allEvents = [];
    let page = 0;
    let hasMore = true;

    while (hasMore) {
        const url = `https://sportapi7.p.rapidapi.com/api/v1/${prefix}/${cfg.id}/season/${cfg.seasonId}/events/${type}/${page}`;
        try {
            const res = await fetch(url, {
                headers: {
                    "x-rapidapi-key": RAPIDAPI_KEY,
                    "x-rapidapi-host": "sportapi7.p.rapidapi.com"
                },
                signal: AbortSignal.timeout(9000)
            });

            const remaining = res.headers.get("x-ratelimit-requests-remaining");
            if (remaining !== null) {
                console.log(`📊 SPORTAPI7 [Kalendář ${leagueName} (${type}, str. ${page})]: Zbývá ${remaining} requestů do limitu.`);
            }

            if (!res.ok) {
                console.warn(`⚠️ KALENDÁŘ [${leagueName} - ${type} str. ${page}]: API status ${res.status}`);
                break;
            }

            const data = await res.json();
            const events = data.events || [];
            allEvents.push(...events);

            // Pokud neběží hloubkový audit (běžný den) NEBO stránka vrátila méně než 30 zápasů (konec sezóny), končíme
            if (!isDeep || events.length < 30) {
                hasMore = false;
            } else {
                page++;
            }
        } catch (err) {
            console.error(`❌ KALENDÁŘ [${leagueName} - ${type} str. ${page}]: Selhal dotaz:`, err.message);
            break;
        }
    }
    return allEvents;
}

// 📅 KALENDÁŘ: Synchronizuje rozpis zápasů všech lig přes SportAPI7 (běžný vs. hloubkový audit)
async function synchronizujRozpisyVsechLig(isDeep = false) {
    console.log("=========================================================================");
    console.log(`📅 SERVISNÍ KALENDÁŘ: Spouštím synchronizaci rozpisů přes SportAPI7 (${isDeep ? "HLOUBKOVÝ AUDIT CELÉ SEZÓNY" : "BĚŽNÁ DENNÍ KONTROLA STR. 0"})...`);
    console.log("=========================================================================");

    if (!RAPIDAPI_KEY) {
        console.warn("⚠️ KALENDÁŘ: Chybí RAPIDAPI_KEY pro stažení rozpisů!");
        return;
    }

    RAM_IS_SYNCING = true;

    try {
        for (const leagueName of SEZNAM_LIG) {
            const cfg = SOFASCORE_TOURNAMENTS[leagueName];
            if (!cfg) {
                console.warn(`⚠️ KALENDÁŘ [${leagueName}]: Chybí konfigurace v SOFASCORE_TOURNAMENTS!`);
                continue;
            }

            try {
                let ligaZmenena = false;

                // Stahujeme nadcházející zápasy: při běžné kontrole 1 stránku (30 zápasů), při deep=true všechny stránky do konce sezóny
                const nextEvents = await fetchSportApiTournamentEvents(leagueName, cfg, "next", isDeep);
                console.log(`🔎 KALENDÁŘ [${leagueName}]: Načteno celkem ${nextEvents.length} nadcházejících zápasů.`);

                // Filtrujeme příchozí zápasy pro LM: Pouze ligová fáze (od září 2026) a jarní Play-off 2027
                let itemsToProcess = nextEvents;
                if (leagueName === "Liga mistrů") {
                    itemsToProcess = nextEvents.filter(ev => {
                        const matchMs = (ev.startTimestamp || 0) * 1000;
                        const roundName = String(ev.roundInfo?.name || "").toLowerCase();
                        const isQualifying = roundName.includes("qualif") || roundName.includes("prelim");
                        const isBeforeSept2026 = matchMs > 0 && matchMs < Date.parse("2026-09-01T00:00:00Z");
                        return !isQualifying && !isBeforeSept2026;
                    });
                }

                let batch = db.batch();
                let batchOpCount = 0;

                const claimedMatchIds = new Set();

                for (const item of itemsToProcess) {
                    const rawDomaci = item.homeTeam?.name || "Neznámý";
                    const rawHoste = item.awayTeam?.name || "Neznámý";
                    const domaci = slovnikTymu[rawDomaci] || rawDomaci;
                    const hoste = slovnikTymu[rawHoste] || rawHoste;
                    let u20Stage = "";
                    let u20Kolo = "";
                    let u20IsPlayoff = false;
                    if (leagueName === "MS v hokeji U20") {
                        const rNameLower = String(item.roundInfo?.name || "").toLowerCase();
                        const tNameLower = String(item.tournament?.name || "").toLowerCase();
                        const combinedInfo = `${rNameLower} ${tNameLower}`;

                        // 🚫 Zápasy o udržení / umístění se v tipovačce netipují
                        if (
                            combinedInfo.includes("relegat") ||
                            combinedInfo.includes("playout") ||
                            combinedInfo.includes("play-out") ||
                            combinedInfo.includes("placement")
                        ) {
                            console.log(`⏭️ KALENDÁŘ [MS v hokeji U20]: Přeskakuji zápas o udržení/umístění: ${domaci} vs ${hoste} (${item.id}).`);
                            continue;
                        }

                        if (rNameLower.includes("quarter")) {
                            u20Stage = "QUARTER_FINALS";
                            u20Kolo = "Čtvrtfinále";
                            u20IsPlayoff = true;
                        } else if (rNameLower.includes("semi")) {
                            u20Stage = "SEMI_FINALS";
                            u20Kolo = "Semifinále";
                            u20IsPlayoff = true;
                        } else if (rNameLower.includes("3rd") || rNameLower.includes("third") || rNameLower.includes("bronze")) {
                            u20Stage = "THIRD_PLACE";
                            u20Kolo = "Zápas o 3. místo";
                            u20IsPlayoff = true;
                        } else if (rNameLower.includes("final") || rNameLower.includes("gold")) {
                            u20Stage = "FINAL";
                            u20Kolo = "Finále";
                            u20IsPlayoff = true;
                        } else if (combinedInfo.includes("playoff") || combinedInfo.includes("knockout")) {
                            u20Kolo = "Play-off";
                            u20IsPlayoff = true;
                        }
                    }

                    const rawRound = item.roundInfo?.round || item.roundInfo?.name || "";
                    const itemRoundNum = u20IsPlayoff ? null : (parseInt(String(rawRound).replace(/[^0-9]/g, ""), 10) || null);
                    const itemMs = item.startTimestamp ? (item.startTimestamp * 1000) : 0;

                    const statusObj = item.status || {};
                    const statusDesc = String(statusObj.description || "").toUpperCase();
                    const statusType = String(statusObj.type || "").toLowerCase();
                    const itemJeOdlozen = ["POSTPONED", "PST", "CANCELLED", "SUSPENDED", "ABANDONED"].includes(statusDesc) || statusType === "canceled" || statusType === "postponed";

                    const curDomNorm = PL_NORM(domaci);
                    const curHosNorm = PL_NORM(hoste);

                    // 🛡️ FILTR ODLOŽENÝCH DUPLIKÁTŮ (SWAPŮ):
                    // Pokud API posílá odložený zápas, ale v tomtéž kole existuje platný rozehraný/naplánovaný zápas těchto týmů, odložený ignorujeme a smažeme!
                    if (itemJeOdlozen) {
                        const existujeAktivniZapas = Object.entries(RAM_CENTRAL_MATCHES[leagueName] || {}).some(([mId, z]) => {
                            if (mId === String(item.id)) return false;
                            const zD = PL_NORM(slovnikTymu[z.domaci] || z.domaci);
                            const zH = PL_NORM(slovnikTymu[z.hoste] || z.hoste);
                            const stejneTymy = (zD === curDomNorm && zH === curHosNorm) || (zD === curHosNorm && zH === curDomNorm);
                            const zRound = parseInt(String(z.kolo || "").replace(/[^0-9]/g, ""), 10) || null;
                            const stejneKolo = (zRound && itemRoundNum && zRound === itemRoundNum);
                            const jeAktivni = z.apiStatus !== "POSTPONED";
                            return stejneTymy && stejneKolo && jeAktivni;
                        });

                        if (existujeAktivniZapas) {
                            console.log(`🛡️ KALENDÁŘ [${leagueName}]: Ignoruji odložený duplikát ${domaci} vs ${hoste} (${item.id}), protože v kole již existuje platný zápas.`);
                            // Pokud tento odložený zápas ještě straší v DB, rovnou ho smažeme
                            if (RAM_CENTRAL_MATCHES[leagueName]?.[String(item.id)]) {
                                delete RAM_CENTRAL_MATCHES[leagueName][String(item.id)];
                                db.collection("ligy").doc(leagueName).collection("sezony").doc(SEZONA_ID).collection("zapasy").doc(String(item.id)).delete().catch(() => {});
                                ligaZmenena = true;
                            }
                            continue;
                        }
                    }

                    // 🛡️ PÁROVÁNÍ ZÁPASŮ (SUBSTRING MATCH + KONTROLA KOLIZE V KOLE):
                    const existingEntry = Object.entries(RAM_CENTRAL_MATCHES[leagueName] || {}).find(([mId, z]) => {
                        if (claimedMatchIds.has(mId)) return false;
                        if (mId === String(item.id)) return true;
                        if (leagueName === "MS v hokeji U20" && Boolean(z.isPlayoff) !== u20IsPlayoff) return false;

                        const zDomNorm = PL_NORM(slovnikTymu[z.domaci] || z.domaci);
                        const zHosNorm = PL_NORM(slovnikTymu[z.hoste] || z.hoste);

                        const shodaDom = (zDomNorm === curDomNorm) || zDomNorm.includes(curDomNorm) || curDomNorm.includes(zDomNorm);
                        const shodaHos = (zHosNorm === curHosNorm) || zHosNorm.includes(curHosNorm) || curHosNorm.includes(zHosNorm);
                        const jeShodaTymu = shodaDom && shodaHos;

                        const swapDom = (zDomNorm === curHosNorm) || zDomNorm.includes(curHosNorm) || curHosNorm.includes(zDomNorm);
                        const swapHos = (zHosNorm === curDomNorm) || zHosNorm.includes(curDomNorm) || curDomNorm.includes(zHosNorm);
                        const jeSwapTymu = swapDom && swapHos;

                        const zRoundNum = parseInt(String(z.kolo || "").replace(/[^0-9]/g, ""), 10);
                        const zMs = Date.parse(z.datum);
                        const isSameRound = Boolean(zRoundNum && itemRoundNum && zRoundNum === itemRoundNum);
                        const isCloseDate = Boolean(zMs && itemMs && Math.abs(zMs - itemMs) < 4 * 24 * 60 * 60 * 1000);

                        if ((jeShodaTymu || jeSwapTymu) && (isSameRound || isCloseDate)) return true;

                        // 🔒 ŽELEZNÉ PRAVIDLO: Jeden tým nemůže hrát v jednom kole dva různé zápasy
                        if (isSameRound && (shodaDom || shodaHos || swapDom || swapHos)) {
                            console.log(`🛡️ IMPORTER KOLIZE [${leagueName} - ${itemRoundNum}. kolo]: Detekován duplikát pro tým v kole (${domaci} vs ${hoste}). Páruji na existující zápas ${z.domaci} vs ${z.hoste} (${mId}).`);
                            return true;
                        }

                        return false;
                    });

                    const matchId = existingEntry ? existingEntry[0] : String(item.id);
                    claimedMatchIds.add(matchId);

                    const roundNum = item.roundInfo?.round || 1;
                    const isPlayoff = u20IsPlayoff || Boolean(item.roundInfo?.name && item.roundInfo.name.toLowerCase().includes("playoff"));

                    const matchIsoDate = item.startTimestamp
                        ? new Date(item.startTimestamp * 1000).toISOString()
                        : new Date().toISOString();

                    let spravneKolo = u20IsPlayoff ? u20Kolo : (isPlayoff ? "Play-off" : `${roundNum}. kolo`);

                    // 🏆 Specifické ošetření pro Ligu mistrů: Jarní část 2027 dostane název Play-off, podzimní kola zůstanou 1.–8. kolo
                    if (leagueName === "Liga mistrů") {
                        const mMs = item.startTimestamp ? (item.startTimestamp * 1000) : 0;
                        const matchDate = new Date(mMs);
                        const isSpringPlayoff = (matchDate.getFullYear() >= 2027 && matchDate.getMonth() >= 1) || isPlayoff;
                        spravneKolo = isSpringPlayoff ? "Play-off" : `${roundNum}. kolo`;
                    }

                    const stary = RAM_CENTRAL_MATCHES[leagueName]?.[matchId] || {};

                    const isPostponed = itemJeOdlozen;
                    const isFinishedApi = statusType === "finished" || ["FT", "AOT", "AP", "ENDED"].includes(statusDesc);
                    const hasScoreApi = item.homeScore?.current !== undefined && item.homeScore?.current !== null && item.awayScore?.current !== undefined && item.awayScore?.current !== null;

                    const matchPayload = {
                        domaci: domaci,
                        hoste: hoste,
                        datum: matchIsoDate,
                        kolo: spravneKolo,
                        isPlayoff: isPlayoff || false
                    };
                    if (u20Stage) {
                        matchPayload.stage = u20Stage;
                    }

                    const uzJeUzavrenyVDB = (stary.apiStatus === "FINISHED") || (stary.vysledek_domaci !== undefined && stary.vysledek_domaci !== null && stary.apiStatus !== "IN_PLAY" && stary.apiStatus !== "PAUSED");

                    if (!uzJeUzavrenyVDB && isFinishedApi && hasScoreApi) {
                        let gDom = item.homeScore.current;
                        let gHos = item.awayScore.current;
                        let novyPostup = "";

                        const isHockey = leagueName.includes("hokej") || leagueName.includes("Extraliga");
                        if (isHockey) {
                            const p1D = (item.homeScore?.period1 || 0); const p2D = (item.homeScore?.period2 || 0); const p3D = (item.homeScore?.period3 || 0);
                            const p1H = (item.awayScore?.period1 || 0); const p2H = (item.awayScore?.period2 || 0); const p3H = (item.awayScore?.period3 || 0);
                            const regDom = p1D + p2D + p3D;
                            const regHos = p1H + p2H + p3H;
                            if (regDom === regHos && (gDom !== gHos || item.homeScore?.overtime !== undefined || item.homeScore?.penalties !== undefined || item.winnerCode)) {
                                gDom = regDom;
                                gHos = regHos;
                                const wCode = item.winnerCode;
                                if (wCode === 1) novyPostup = "domaci";
                                else if (wCode === 2) novyPostup = "hoste";
                                else {
                                    const pD = item.homeScore?.penalties ?? 0; const pH = item.awayScore?.penalties ?? 0;
                                    const otD = item.homeScore?.overtime ?? 0; const otH = item.awayScore?.overtime ?? 0;
                                    const cD = item.homeScore?.current ?? 0; const cH = item.awayScore?.current ?? 0;
                                    if (cD > cH || otD > otH || pD > pH) novyPostup = "domaci";
                                    else if (cH > cD || otH > otD || pH > pD) novyPostup = "hoste";
                                }
                            }
                        }
                        matchPayload.apiStatus = "FINISHED";
                        matchPayload.vysledek_domaci = gDom;
                        matchPayload.vysledek_hoste = gHos;
                        if (novyPostup) matchPayload.postup = novyPostup;
                        console.log(`🛡️ KALENDÁŘ [${leagueName}]: Synchronizován výsledek pro ${domaci} ${gDom}:${gHos} ${hoste} (FINISHED)`);
                    } else if (isPostponed) {
                        matchPayload.apiStatus = "POSTPONED";
                        if (stary.manuallyPostponed) matchPayload.manuallyPostponed = true;
                    } else if (stary.manuallyPostponed || stary.apiStatus === "POSTPONED") {
                        // 🛡️ CHYTRÝ ZÁMEK: Zkontrolujeme, zda API přineslo prokazatelně nový termín nebo prohozené týmy
                        const staryMs = Date.parse(stary.datum || "");
                        const novyMs = item.startTimestamp ? (item.startTimestamp * 1000) : Date.parse(matchPayload.datum || "");
                        const jeNovyTermin = !isNaN(staryMs) && !isNaN(novyMs) && Math.abs(staryMs - novyMs) > 60 * 60 * 1000;
                        const jeSwapTymu = (PL_NORM(stary.domaci) === curHosNorm && PL_NORM(stary.hoste) === curDomNorm);

                        if (stary.manuallyPostponed && !jeNovyTermin && !jeSwapTymu) {
                            matchPayload.apiStatus = "POSTPONED";
                            matchPayload.manuallyPostponed = true;
                            matchPayload.datum = stary.datum; // Zachováme stávající termín
                        } else {
                            matchPayload.apiStatus = isPostponed ? "POSTPONED" : "SCHEDULED";
                            matchPayload.manuallyPostponed = false;
                        }
                    }

                    if (stary.isTopMatch) matchPayload.isTopMatch = true;

                    // Ověření shody s pamětí
                    const jeBezezmeny = (
                        stary.domaci === matchPayload.domaci &&
                        stary.hoste === matchPayload.hoste &&
                        stary.datum === matchPayload.datum &&
                        stary.kolo === matchPayload.kolo &&
                        stary.isPlayoff === matchPayload.isPlayoff &&
                        stary.isTopMatch === (matchPayload.isTopMatch || false) &&
                        stary.vysledek_domaci === matchPayload.vysledek_domaci &&
                        stary.vysledek_hoste === matchPayload.vysledek_hoste &&
                        stary.apiStatus === (matchPayload.apiStatus || stary.apiStatus || "SCHEDULED") &&
                        (stary.stage || "") === (matchPayload.stage || "") &&
                        stary.postup === (matchPayload.postup || stary.postup || "")
                    );

                    if (!jeBezezmeny) {
                        ligaZmenena = true;
                        if (!RAM_CENTRAL_MATCHES[leagueName]) RAM_CENTRAL_MATCHES[leagueName] = {};
                        RAM_CENTRAL_MATCHES[leagueName][matchId] = {
                            ...stary,
                            ...matchPayload
                        };

                        const docRef = db.collection("ligy").doc(leagueName).collection("sezony").doc(SEZONA_ID).collection("zapasy").doc(matchId);
                        batch.set(docRef, matchPayload, { merge: true });
                        batchOpCount++;
                        if (batchOpCount >= 450) {
                            await batch.commit();
                            batch = db.batch();
                            batchOpCount = 0;
                        }
                    }
                }

                if (batchOpCount > 0) {
                    await batch.commit();
                    console.log(`💾 KALENDÁŘ DELTA [${leagueName}]: Uloženo ${batchOpCount} upravených zápasů do Firestore.`);
                } else {
                    console.log(`🛡️ KALENDÁŘ DELTA [${leagueName}]: Všechny zápasy jsou aktuální (0 Firestore zápisů).`);
                }

                if (ligaZmenena) {
                    await rekonstruujAgregatyProLigu(leagueName, true);
                }
            } catch (e) {
                console.error(`❌ Chyba kalendáře pro ${leagueName}:`, e);
            }
        }
    } finally {
        RAM_IS_SYNCING = false;
    }
    console.log("✅ Hloubková synchronizace kalendářů dokončena.");
}

// 🛡️ JEDNORÁZOVÁ PUMPA LOG TÝMŮ: Stáhne odznaky z TheSportsDB a uloží na Cloudflare R2 (podle sportu)
async function synchronizujLogaTymu() {
    console.log("=========================================================================");
    console.log("🛡️ LOGA TÝMŮ: Spouštím kontrolu a stahování oficiálních odznaků podle sportu...");
    console.log("=========================================================================");

    const dbKey = process.env.THESPORTSDB_KEY;
    if (!dbKey) {
        console.warn("⚠️ LOGA: Chybí THESPORTSDB_KEY v proměnných!");
        return;
    }

    const browserHeaders = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*"
    };

    for (const leagueName of SEZNAM_LIG) {
        const theSportsDbLeagueId = THESPORTSDB_LEAGUE_IDS[leagueName];
        if (!theSportsDbLeagueId) continue;

        const isHockey = leagueName.includes("hokej") || leagueName.includes("Extraliga");
        const sportKlic = isHockey ? "ice-hockey" : "football";

        try {
            const url = `https://www.thesportsdb.com/api/v1/json/${dbKey}/search_all_teams.php?id=${theSportsDbLeagueId}`;
            console.log(`🔎 LOGA [${leagueName} (${sportKlic})]: Dotazuji TheSportsDB API (League ID: ${theSportsDbLeagueId})...`);
            
            const res = await fetch(url, { headers: browserHeaders, signal: AbortSignal.timeout(9000) });
            if (!res.ok) {
                console.warn(`⚠️ LOGA [${leagueName}]: API status ${res.status}`);
                continue;
            }

            const data = await res.json();
            const teams = data?.teams || [];
            console.log(`🔎 LOGA [${leagueName}]: Načteno ${teams.length} týmů.`);

            for (const team of teams) {
                let rawName = (team.strTeam || "").replace(/ Prague/g, " Praha");
                if (leagueName === "MS v hokeji U20") {
                    rawName = rawName.replace(/\s+Ice Hockey$/i, "").trim();
                }
                const domaci = slovnikTymu[rawName] || rawName;
                const badgeUrl = team.strBadge || team.strTeamBadge;
                if (!domaci || !badgeUrl) continue;

                const tymSlug = String(domaci).trim().toLowerCase().replace(/ /g, "_");
                const r2Key = `teams/${sportKlic}/${tymSlug}.png`;

                let exists = false;
                try {
                    await r2Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: r2Key }));
                    exists = true;
                } catch (e) {}

                if (!exists) {
                    const imgRes = await fetch(badgeUrl, { headers: browserHeaders, signal: AbortSignal.timeout(9000) });
                    if (imgRes.ok) {
                        const arrayBuffer = await imgRes.arrayBuffer();
                        await r2Client.send(new PutObjectCommand({
                            Bucket: BUCKET_NAME,
                            Key: r2Key,
                            Body: Buffer.from(arrayBuffer),
                            ContentType: "image/png",
                            CacheControl: "public, max-age=31536000, immutable"
                        }));
                        console.log(`✅ LOGA [${sportKlic}]: Uloženo logo pro ${domaci} -> ${r2Key}`);
                    }
                } else {
                    console.log(`🛡️ LOGA [${sportKlic}]: ${domaci} už na R2 existuje.`);
                }
            }
        } catch (err) {
            console.error(`❌ LOGA [${leagueName}]: Selhalo stažení log:`, err.message);
        }
    }
    console.log("🏁 LOGA: Synchronizace týmových log dokončena.");
}

// --- 🌐 LIFECYCLE INITIALIZATION BOOTSTRAP ---
async function startEnterpriseApplication() {
    console.log("=========================================================================");
    console.log("👑 CLOUD-NATIVE DAEMON: Inicializuji životní cyklus trvalého mozku...");
    console.log("=========================================================================");

    // 1. Nejprve načteme mapu ID a existující kurzy z R2 do RAM
    await nactiEventMapZR2();
    if (Object.keys(RAM_EVENT_MAP).length === 0) {
        console.log("🗺️ INICIALIZACE: event_map.json na R2 chybí, stahuji a ukládám novou mapu...");
        await synchronizujSofaScoreEventMap();
    }
   await nactiKurzyZR2();
    await nactiProcessedDaysZR2();
    await zajistiSystemovehoBotaVeFirestore();

    // 2. Teprve s plnou kurzovou pamětí provedeme startovní hydrataci a generování rozpisů
    await hydratujDataZFirestore();
    zapniReaktivniSluchatka();
    // ⏱️ SMYČKA 1: 60s kontrola live výsledků (1 dotaz za minutu výhradně během hry)
    console.log("⏱️ AUTONOMNÍ ENGINE: Spouštím 60s smyčku pro live výsledky...");
    setInterval(() => {
        providniApiHeartbeat().catch(err => console.error("❌ Chyba interního Heartbeatu:", err));
    }, 60000);

    // 🗺️ SMYČKA 3: Měsíční mapování ID (1. den v měsíci ve 02:00 ráno)
    setInterval(() => {
        const d = new Date();
        const denVMesici = d.getDate(); // 1 = první den v měsíci
        const hodina = d.getHours();
        const minuta = d.getMinutes();

        if (denVMesici === 1 && hodina === 2 && minuta < 5) {
            console.log("⏰ ČASOVÝ TRIGGER: Spouštím měsíční generování mapy ID...");
            synchronizujSofaScoreEventMap().catch(err => console.error("❌ Chyba měsíčního mapování:", err));
        }
    }, 5 * 60 * 1000);

    // 🌐 OTEVŘENÍ SÍTĚ AŽ PO 100% NAČTENÍ DAT DO RAM (Garantuje, že /sync-odds nemine načtené zápasy)
    http.createServer((req, res) => {
        const url = req.url || "/";
        const urlObj = new URL(url, `http://${req.headers.host || 'localhost'}`);
        const pathname = urlObj.pathname;

        // 🌐 BROWSER PROBES: Headless API neobsluhuje ikony ani roboty -> RFC 204 No Content bez šumu v logách
        if (pathname === "/favicon.ico" || pathname === "/robots.txt") {
            res.writeHead(204);
            res.end();
            return;
        }

        // 🔒 AUTORIZACE POŽADAVKŮ: Ochrana privátních endpointů tokenem (hlavička x-bot-secret nebo ?key=...)
        const incomingSecret = req.headers["x-bot-secret"] || urlObj.searchParams.get("key");
        const isPublicRoute = (pathname === "/");

        if (!isPublicRoute && BOT_SECRET && incomingSecret !== BOT_SECRET) {
            console.warn(`🛑 NEOPRÁVNĚNÝ PŘÍSTUP [${req.method} ${pathname}]: Chybí nebo nesouhlasí x-bot-secret!`);
            res.writeHead(401, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Unauthorized: Chybějící nebo neplatný bezpečnostní token.");
            return;
        }

        if (pathname === "/cron") {
            // 🛡️ Tichý Keep-Alive signál: Pouze zresetuje usínací časovač Renderu (0 API dotazů)
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("OK - Keep-alive aktivní.");
            return;
        }

        if (url === "/sync-fixtures" || url.startsWith("/sync-fixtures")) {
            const isDeep = url.includes("deep=true");
            const isRepair = url.includes("repair=true");

            if (isRepair) {
                console.log("🩺 SERVISNÍ PING: Spouštím generální konsolidaci VŠECH lig s auditním reportem...");
                (async () => {
                    try {
                        const auditReport = await opravitVsechnyLigyKonsolidace();
                        const datumIso = new Date().toISOString().split("T")[0];
                        const filename = `audit_konsolidace_${datumIso}.json`;
                        res.writeHead(200, {
                            "Content-Type": "application/json; charset=utf-8",
                            "Content-Disposition": `attachment; filename="${filename}"`
                        });
                        res.end(JSON.stringify(auditReport, null, 2));
                    } catch (err) {
                        console.error("❌ Chyba konsolidace:", err);
                        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
                        res.end(`Chyba při konsolidaci: ${err.message}`);
                    }
                })();
                return;
            }

            console.log(`📅 SERVISNÍ PING (/sync-fixtures, deep=${isDeep}): Spouštím kontrolu kalendářů...`);
            synchronizujRozpisyVsechLig(isDeep).catch(err => console.error("❌ Chyba rozpisů:", err));
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(`OK - Synchronizace rozpisů zahájena (${isDeep ? "hloubková celá sezóna" : "běžná"}).`);
            return;
        }

        if (url === "/fix-history" || url.startsWith("/fix-history")) {
            console.log("🔄 SERVISNÍ PING: Spouštím narovnání otočených týmů...");
            narovnatOtoceneZapasu().catch(err => console.error("❌ Chyba narovnání:", err));
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("OK - Narovnání týmů zahájeno. Sleduj logy na Renderu.");
            return;
        }

        if (url === "/sync-team-logos" || url.startsWith("/sync-team-logos")) {
            console.log(`🛡️ SERVISNÍ PING (/sync-team-logos): Spouštím kontrolu log týmů...`);
            synchronizujLogaTymu().catch(err => console.error("❌ Chyba log týmů:", err));
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("OK - Synchronizace log týmů zahájena.");
            return;
        }

        if (url === "/sync-league-graphics" || url.startsWith("/sync-league-graphics")) {
            console.log(`🏆 SERVISNÍ PING (/sync-league-graphics): Spouštím synchronizaci trofejí a stadionů...`);
            synchronizujGrafikuLig().catch(err => console.error("❌ Chyba grafiky:", err));
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("OK - Synchronizace trofejí a stadionů zahájena.");
            return;
        }

        // 🏒 HOKEJ MUSÍ BÝT PRVNÍ: Jinak ho spolkne fotbalový prefix "/sync-odds"!
        if (url === "/sync-odds-hockey" || url.startsWith("/sync-odds-hockey")) {
            const isForce = urlObj.searchParams.get("force") === "true";
            console.log(`🏒 SERVISNÍ PING (/sync-odds-hockey${isForce ? "?force=true" : ""}): Spouštím Smart Sync hokejových kurzů...`);
            smartSyncKurzuHokej(isForce).catch(err => console.error("❌ Chyba synchronizace hokejových kurzů:", err));
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(`OK - Smart Sync hokejových kurzů spuštěn${isForce ? " (vynucený re-sync)" : ""}.`);
            return;
        }

        // ⚽ FOTBAL: Zpracuje se pouze čistý "/sync-odds"
        if (url === "/sync-odds" || url.startsWith("/sync-odds?") || url.startsWith("/sync-odds/")) {
            const isForce = urlObj.searchParams.get("force") === "true";
            console.log(`📊 SERVISNÍ PING (/sync-odds${isForce ? "?force=true" : ""}): Spouštím Smart Sync fotbalových kurzů...`);
            smartSyncKurzu(isForce).catch(err => console.error("❌ Chyba synchronizace fotbalových kurzů:", err));
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(`OK - Smart Sync fotbalových kurzů spuštěn${isForce ? " (vynucený re-sync)" : ""}.`);
            return;
        }

        // ⚡ SERVISNÍ PING PRO OKAMŽITÉ PŘEGENEROVÁNÍ ŽEBŘÍČKŮ, ROZPISŮ A KOL NA R2
        if (url === "/force-rozpis" || url.startsWith("/force-rozpis")) {
            console.log("⚡ SERVISNÍ PING (/force-rozpis): Přegenerovávám kompletní žebříčky, rozpisy a natipovaná kola pro všechny ligy...");
            (async () => {
                try {
                    // 🧹 GENERÁLNÍ OČISTA: Vymažeme staré nedatované klíče z centrální RAM mezipaměti
                    Object.keys(RAM_CENTRAL_ODDS).forEach(lKey => {
                        Object.keys(RAM_CENTRAL_ODDS[lKey] || {}).forEach(k => {
                            if (k.includes(" vs ") && !k.includes("_")) {
                                delete RAM_CENTRAL_ODDS[lKey][k];
                            }
                        });
                    });
                    await ulozKurzyDoR2();
                    console.log("🧹 OČISTA: Staré nedatované klíče kurzů smazány z RAM i R2.");

                    for (const lName of SEZNAM_LIG) {
                        await rekonstruujAgregatyProLigu(lName, true);
                    }
                    await generujHallOfFameR2();
                    console.log("✅ FORCE ROZPIS: Kompletní žebříčky, vyčištěné rozpisy a natipovaná kola úspěšně nahrány na R2.");
                } catch (e) {
                    console.error("❌ FORCE ROZPIS chyba:", e);
                }
            })();
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("OK - Kompletní přepočet žebříčků, rozpisů a natipovaných kol pro všechny ligy spuštěn.");
            return;
        }

        // 🤖 BACKFILL ENDPOINT: Čistý dynamický model (žádné natvrdo zapsané názvy týmů ani hráčů)
        if (url === "/backfill-bot" || url.startsWith("/backfill-bot")) {
            console.log("🤖 SERVISNÍ PING (/backfill-bot): Zahajuji dynamické dopočtení zápasů a tržních bonusů pro bota TipniTo...");
            (async () => {
                try {
                    await zajistiSystemovehoBotaVeFirestore();

                    // 🧮 AUTONOMNÍ ANALÝZA TRHU: Spočítá vítěze z kurzů rozpisu a střelce z komunitního konsenzu
                    const spoctiDynamickeBonusyBota = (lName) => {
                        const lKlic = String(lName).replace(/ /g, "_");
                        const matches = Object.values(RAM_CENTRAL_MATCHES[lName] || {});
                        
                        // 1. Výpočet favorita ligy podle síly kurzů v celé sezóně
                        const tymSilaMap = {};
                        matches.forEach(m => {
                            const o1 = parseFloat(m.odds?.['1'] || m.odds?.[1]);
                            const o2 = parseFloat(m.odds?.['2'] || m.odds?.[2]);
                            if (o1 && m.domaci) tymSilaMap[m.domaci] = (tymSilaMap[m.domaci] || 0) + (1 / o1);
                            if (o2 && m.hoste) tymSilaMap[m.hoste] = (tymSilaMap[m.hoste] || 0) + (1 / o2);
                        });

                        let topTym = "";
                        let maxSila = -1;
                        Object.entries(tymSilaMap).forEach(([tym, sila]) => {
                            if (sila > maxSila) { maxSila = sila; topTym = tym; }
                        });

                        // 2. Analýza komunitního konsenzu pro střelce a kanadské bodování
                        const strelecCounts = {};
                        const kanadskeCounts = {};

                        Object.entries(RAM_USERS_TIPS || {}).forEach(([uUid, uData]) => {
                            if (uUid === BOT_UID) return;
                            const b = uData?.[lKlic]?.bonusy;
                            if (!b) return;

                            if (b.strelec && typeof b.strelec === 'string' && b.strelec.trim()) {
                                const s = b.strelec.trim();
                                strelecCounts[s] = (strelecCounts[s] || 0) + 1;
                            }
                            if (b.kanadske && typeof b.kanadske === 'string' && b.kanadske.trim()) {
                                const k = b.kanadske.trim();
                                kanadskeCounts[k] = (kanadskeCounts[k] || 0) + 1;
                            }
                        });

                        const najdiNejcastejsi = (countsObj) => {
                            let best = "";
                            let maxC = -1;
                            Object.entries(countsObj).forEach(([val, c]) => {
                                if (c > maxC) { maxC = c; best = val; }
                            });
                            return best;
                        };

                        const topStrelec = najdiNejcastejsi(strelecCounts);
                        const topKanadske = najdiNejcastejsi(kanadskeCounts);

                        const resBonus = {};
                        if (topTym) resBonus.vitez = topTym;
                        if (topStrelec) resBonus.strelec = topStrelec;
                        if (topKanadske && (lName.includes("hokej") || lName.includes("Extraliga"))) resBonus.kanadske = topKanadske;

                        return Object.keys(resBonus).length > 0 ? resBonus : null;
                    };

                    let celkemZapsanoTipu = 0;
                    for (const leagueName of SEZNAM_LIG) {
                        const ligaKlic = String(leagueName).replace(/ /g, "_");
                        const centralMatches = RAM_CENTRAL_MATCHES[leagueName] || {};
                        const sport = (leagueName.includes("hokej") || leagueName.includes("Extraliga")) ? "ice-hockey" : "football";

                        if (!RAM_USERS_TIPS[BOT_UID]) RAM_USERS_TIPS[BOT_UID] = {};
                        if (!RAM_USERS_TIPS[BOT_UID][ligaKlic]) RAM_USERS_TIPS[BOT_UID][ligaKlic] = { tipy: {}, bonusy: {} };

                        const staryTipy = RAM_USERS_TIPS[BOT_UID][ligaKlic].tipy || {};
                        const noveTipyObj = {};

                        Object.entries(centralMatches).forEach(([mId, z]) => {
                            if (!staryTipy[mId]) {
                                const t = generujSlepyTipBota(mId, z.odds, sport, z.isPlayoff);
                                staryTipy[mId] = t;
                                noveTipyObj[mId] = t;
                                celkemZapsanoTipu++;
                            }
                        });

                        const dynamickeBonusy = spoctiDynamickeBonusyBota(leagueName);
                        if (dynamickeBonusy) {
                            RAM_USERS_TIPS[BOT_UID][ligaKlic].bonusy = dynamickeBonusy;
                        }

                        const updatePayload = {};
                        if (Object.keys(noveTipyObj).length > 0) updatePayload.tipy = noveTipyObj;
                        if (dynamickeBonusy) updatePayload.bonusy = dynamickeBonusy;

                        if (Object.keys(updatePayload).length > 0) {
                            await db.collection("users").doc(BOT_UID).collection("sezony").doc(SEZONA_ID).set({
                                souteze: {
                                    [ligaKlic]: updatePayload
                                }
                            }, { merge: true });
                            console.log(`🤖 DYNAMICKÝ ENGINE [${leagueName}]: Zapsáno ${Object.keys(noveTipyObj).length} tipů a vypočtené bonusy:`, dynamickeBonusy);
                        }
                    }

                    // Okamžitý přepočet žebříčků a Síně slávy na R2
                    for (const lName of SEZNAM_LIG) {
                        await rekonstruujAgregatyProLigu(lName, true);
                    }
                    await generujHallOfFameR2();
                    console.log(`🏁 DYNAMICKÝ BACKFILL DOKONČEN: Celkem ${celkemZapsanoTipu} tipů + matematické bonusy pro všechny soutěže.`);
                } catch (e) {
                    console.error("❌ DYNAMICKÝ BACKFILL CHYBA:", e);
                }
            })();

            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("OK - Dynamický výpočet historie a bonusů bota spuštěn (0 hardcoded hodnot).");
            return;
        }

        // ⚡ RECALCULATE ENDPOINT: Cílený přepočet konkrétní ligy (nebo all) na vyžádání
        if (url === "/recalculate" || url.startsWith("/recalculate")) {
            const leagueParam = urlObj.searchParams.get("league");
            const targetLeague = (leagueParam && leagueParam.toLowerCase() !== "all") ? leagueParam : null;

            console.log(`⚡ SERVISNÍ PING (/recalculate): Požadavek na přepočet [${targetLeague || "VŠECHNY LIGY"}]...`);
            // 🧹 RESET PAMĚTI ŠPEHA: Vynutí kontrolu a zpětné dopsání všech chybějících tipů na R2
            const ligyKResetu = targetLeague ? [targetLeague] : SEZNAM_LIG;
            ligyKResetu.forEach(lName => {
                const zMap = RAM_CENTRAL_MATCHES[lName] || {};
                Object.keys(zMap).forEach(mId => delete RAM_LAST_SPY_SIGNATURES[mId]);
            });

            planujRekonstrukciAgregatu(true, targetLeague);

            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(`OK - Přepočet pro [${targetLeague || "všechny ligy"}] byl zařazen do fronty bota.`);
            return;
        }

        if (url === "/sync-event-map" || url.startsWith("/sync-event-map")) {
            console.log(`🗺️ SERVISNÍ PING (/sync-event-map): Spouštím měsíční generování mapy ID...`);
            synchronizujSofaScoreEventMap().catch(err => console.error("❌ Chyba mapování:", err));
            res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("OK - Mapování ID zahájeno.");
            return;
        }

        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("OK - Health Check v pořádku, backend mozek běží.");
    }).listen(PORT, () => {
        console.log(`🌐 HEALTH CHECK PROBE: Síťový port ${PORT} bezpečně otevřen pro Render.`);
    });
}

// 🏆 PUMPA TROFEJÍ A STADIONŮ: Stáhne oficiální trofeje i arény a uloží na Cloudflare R2
async function synchronizujGrafikuLig() {
    console.log("=========================================================================");
    console.log("🏆 GRAFIKA LIG: Stahuji oficiální trofeje a podklady stadionů...");
    console.log("=========================================================================");

    const dbKey = process.env.THESPORTSDB_KEY;
    if (!dbKey) return;

    const browserHeaders = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)",
        "Accept": "application/json, text/plain, */*"
    };

    const leagueKeys = {
        "Premier League": { slug: "premier_league", stadiumFallback: "https://www.thesportsdb.com/images/media/league/fanart/1b0s1515779038.jpg" },
        "Chance Liga": { slug: "chance_liga", stadiumFallback: "https://www.thesportsdb.com/images/media/team/stadium/vqrsuw1420577995.jpg" },
        "Tipsport Extraliga": { slug: "extraliga", stadiumFallback: "https://www.thesportsdb.com/images/media/team/stadium/9e78ea1578330554.jpg" },
        "MS v hokeji": { slug: "ms_hokej", stadiumFallback: "https://www.thesportsdb.com/images/media/league/fanart/uwrytu1431627961.jpg" },
        "MS ve fotbale": { slug: "ms_fotbal", stadiumFallback: "https://www.thesportsdb.com/images/media/league/fanart/wvrwxx1431627993.jpg" },
        "Liga mistrů": { slug: "liga_mistru", stadiumFallback: "https://images.unsplash.com/photo-1508098682722-e99c43a406b2?q=80&w=1600&auto=format&fit=crop" },
        "MS v hokeji U20": { slug: "ms_hokej_u20", stadiumFallback: "" }
    };

    for (const [leagueName, cfg] of Object.entries(leagueKeys)) {
        const theSportsDbLeagueId = THESPORTSDB_LEAGUE_IDS[leagueName];
        if (!theSportsDbLeagueId) continue;

        try {
            const url = `https://www.thesportsdb.com/api/v1/json/${dbKey}/lookupleague.php?id=${theSportsDbLeagueId}`;
            const res = await fetch(url, { headers: browserHeaders, signal: AbortSignal.timeout(9000) });
            if (!res.ok) {
                console.warn(`⚠️ GRAFIKA [${leagueName}]: TheSportsDB vrátil HTTP ${res.status} (ID: ${theSportsDbLeagueId}).`);
            }
            const data = res.ok ? await res.json() : null;
            const leagueObj = data?.leagues?.[0];
            if (!leagueObj) {
                console.warn(`⚠️ GRAFIKA [${leagueName}]: Chybí leagueObj v odpovědi (ID: ${theSportsDbLeagueId}).`);
            } else {
                console.log(`🔎 GRAFIKA [${leagueName}]: Načteno z API (badge=${Boolean(leagueObj.strBadge || leagueObj.strLogo)}, trophy=${Boolean(leagueObj.strTrophy)}, fanart=${Boolean(leagueObj.strFanart1 || leagueObj.strPoster)}).`);
            }

            // 1. Uložení trofeje s ochranou proti přepsání
            const trophyUrl = leagueObj?.strTrophy;
            if (trophyUrl) {
                const r2TrophyKey = `leagues/trophies/${cfg.slug}.png`;
                let exists = false;
                try {
                    await r2Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: r2TrophyKey }));
                    exists = true;
                } catch (e) {}

                if (!exists) {
                    const imgRes = await fetch(trophyUrl, { headers: browserHeaders, signal: AbortSignal.timeout(9000) });
                    if (imgRes.ok) {
                        const buf = await imgRes.arrayBuffer();
                        await r2Client.send(new PutObjectCommand({
                            Bucket: BUCKET_NAME,
                            Key: r2TrophyKey,
                            Body: Buffer.from(buf),
                            ContentType: "image/png",
                            CacheControl: "public, max-age=31536000, immutable"
                        }));
                        console.log(`✅ TROFEJ: ${leagueName} -> ${r2TrophyKey}`);
                    }
                } else {
                    console.log(`🛡️ TROFEJ: ${leagueName} už na R2 existuje, nepřepisuji.`);
                }
            }

            // 1b. Uložení loga soutěže (Badge) s ochranou proti nechtěnému přepsání
            const badgeUrl = leagueObj?.strBadge || leagueObj?.strLogo;
            if (badgeUrl) {
                const r2BadgeKey = `leagues/logos/${cfg.slug}.png`;
                let exists = false;
                try {
                    await r2Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: r2BadgeKey }));
                    exists = true;
                } catch (e) {}

                if (!exists) {
                    const bRes = await fetch(badgeUrl, { headers: browserHeaders, signal: AbortSignal.timeout(9000) });
                    if (bRes.ok) {
                        const bBuf = await bRes.arrayBuffer();
                        await r2Client.send(new PutObjectCommand({
                            Bucket: BUCKET_NAME,
                            Key: r2BadgeKey,
                            Body: Buffer.from(bBuf),
                            ContentType: "image/png",
                            CacheControl: "public, max-age=31536000, immutable"
                        }));
                        console.log(`✅ LOGO: ${leagueName} -> ${r2BadgeKey}`);
                    }
                } else {
                    console.log(`🛡️ LOGO: ${leagueName} už na R2 existuje, nepřepisuji.`);
                }
            }

            // 2. Uložení fotky stadionu s ochranou proti přepsání
            const stadiumUrl = leagueObj?.strFanart1 || leagueObj?.strPoster || cfg.stadiumFallback;
            if (stadiumUrl) {
                const r2StadiumKey = `leagues/stadiums/${cfg.slug}.webp`;
                let exists = false;
                try {
                    await r2Client.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: r2StadiumKey }));
                    exists = true;
                } catch (e) {}

                if (!exists) {
                    const sRes = await fetch(stadiumUrl, { headers: browserHeaders, signal: AbortSignal.timeout(9000) });
                    if (sRes.ok) {
                        const sBuf = await sRes.arrayBuffer();
                        await r2Client.send(new PutObjectCommand({
                            Bucket: BUCKET_NAME,
                            Key: r2StadiumKey,
                            Body: Buffer.from(sBuf),
                            ContentType: "image/webp",
                            CacheControl: "public, max-age=31536000, immutable"
                        }));
                        console.log(`🏟️ STADION: ${leagueName} -> ${r2StadiumKey}`);
                    }
                } else {
                    console.log(`🛡️ STADION: ${leagueName} už na R2 existuje, nepřepisuji.`);
                }
            }
        } catch (err) {
            console.error(`❌ GRAFIKA [${leagueName}]: Selhalo stažení:`, err.message);
        }
    }
    console.log("🏁 GRAFIKA: Synchronizace trofejí i stadionů dokončena.");
}

startEnterpriseApplication();

// =========================================================================
// 🏆 TIPNI CUP - POHÁROVÁ ARÉNA & ELASTICKÉ PLAY-OFF ENGINE (V4)
// =========================================================================

// ⚖️ Pomocná kritéria pro Play-off duely (při remíze rozhoduje vyšší pozice v Aréně)
function vyhodnotVitezePlayoffDuelu(p1, p2) {
    if (p1.totalPts > p2.totalPts) return p1.uid;
    if (p2.totalPts > p1.totalPts) return p2.uid;

    if ((p1.totalExact || 0) > (p2.totalExact || 0)) return p1.uid;
    if ((p2.totalExact || 0) > (p1.totalExact || 0)) return p2.uid;

    if ((p1.totalTopExact || 0) > (p2.totalTopExact || 0)) return p1.uid;
    if ((p2.totalTopExact || 0) > (p1.totalTopExact || 0)) return p2.uid;

    if ((p1.totalTend || 0) > (p2.totalTend || 0)) return p1.uid;
    if ((p2.totalTend || 0) > (p1.totalTend || 0)) return p2.uid;

    const seed1 = p1.seed || 999;
    const seed2 = p2.seed || 999;
    return seed1 <= seed2 ? p1.uid : p2.uid;
}

// 🔢 UNIVERZÁLNÍ VÝPOČET 3 POSTUPOVÝCH PÁSEM PRO LIBOVOLNÝ POČET HRÁČŮ (N)
function spoctiPoharovaPasma(N) {
    // Malé ligy do 10 lidí (výjimka na 2 pásma: TOP 6 má volno do ČF, zbývající hrají předkolo)
    if (N <= 10) {
        const dByes = Math.min(Math.max(2, N - 4), 6);
        const pk = N - dByes;
        return {
            isTwoTier: true,
            targetM: 8,
            doubleByesCount: dByes,
            singleByesCount: 0,
            predkoloCount: pk,
            numPredkolo1Duels: Math.floor(pk / 2),
            numPredkolo2Duels: 0
        };
    }

    // 🎯 DYNAMICKÝ CÍL: Ligy do 21 hráčů (Premier League s 20 lidmi) cílí na Čtvrtfinále (M = 8),
    // větší ligy od 22 hráčů (Chance Liga s 25 lidmi) cílí na plné Osmifinále (M = 16).
    let M = 16;
    if (N <= 21) M = 8;
    else if (N <= 32) M = 16;
    else M = 32;

    const minD = Math.max(2, 2 * M - N + 1);
    const maxD = Math.floor((4 * M - N - 1) / 3);

    // Pokud je rozsah platný, vybereme vyvážený počet Double Byes (ideální střed rozptylu s garancí TOP 2)
    if (minD <= maxD) {
        const idealD = Math.floor((5 * M - 2 * N) / 3);
        const D = Math.max(minD, Math.min(maxD, idealD));
        const W1 = N - 2 * M + D;
        const P1 = 2 * W1;
        const S = 4 * M - 3 * D - N;

        return {
            isTwoTier: false,
            targetM: M,
            doubleByesCount: D,
            singleByesCount: S,
            predkoloCount: P1,
            numPredkolo1Duels: W1,
            numPredkolo2Duels: M - D
        };
    }

    // Fallback na 2 pásma (pokud N neumožňuje 3 plnohodnotná patra)
    const dByes = Math.max(2, 2 * M - N);
    const pk = 2 * (N - M);
    return {
        isTwoTier: true,
        targetM: M,
        doubleByesCount: dByes,
        singleByesCount: 0,
        predkoloCount: pk,
        numPredkolo1Duels: Math.floor(pk / 2),
        numPredkolo2Duels: 0
    };
}

// 🗓️ Elastický generátor kalendáře Play-off (cílí na Grand Finále ve 30. kole)
function spoctiRozvrhPlayoff(targetM, hasP1, hasP2) {
    if (targetM === 8) {
        return {
            final: 30,
            sf: [28, 29],
            qf: [25, 26],
            predkolo2: hasP2 ? [22, 23] : null,
            predkolo1: hasP1 ? [20, 21] : null,
            of: null,
            r32: null
        };
    }
    if (targetM === 16) {
        return {
            final: 30,
            sf: [28, 29],
            qf: [26, 27],
            of: [24, 25],
            predkolo2: hasP2 ? [22, 23] : null,
            predkolo1: hasP1 ? [20, 21] : null,
            r32: null
        };
    }
    return {
        final: 30,
        sf: [28, 29],
        qf: [26, 27],
        of: [24, 25],
        r32: [22, 23],
        predkolo2: hasP2 ? [20, 21] : null,
        predkolo1: hasP1 ? [18, 19] : null
    };
}

// 🛡️ Přísný detektor oficiálně ukončeného a vyhodnoceného zápasu pro Tipni Cup
function jeZapasDohranyProPohar(zap) {
    const maSkore = zap.vysledek_domaci !== undefined && zap.vysledek_domaci !== null &&
                    zap.vysledek_hoste !== undefined && zap.vysledek_hoste !== null;
    if (!maSkore) return false;
    if (zap.apiStatus === "FINISHED") return true;
    return zap.apiStatus !== "IN_PLAY" && zap.apiStatus !== "PAUSED" &&
           zap.apiStatus !== "POSTPONED" && zap.apiStatus !== "SCHEDULED";
}

// 🇨🇿 České skloňování počtu duelů a hráčů
function sklonujPocet(n, jeden, dvaAzCtyri, petAVice) {
    if (n === 1) return `${n} ${jeden}`;
    if (n >= 2 && n <= 4) return `${n} ${dvaAzCtyri}`;
    return `${n} ${petAVice}`;
}

// ⏱️ Uzávěrka fáze Poháru: 24 hodin před výkopem dalšího kola (započítá i včasné dohrávky)
const POHAR_DEADLINE_MS = 24 * 60 * 60 * 1000;
const STANDARD_ZAPASU_POHAR = {
    "Chance Liga": 8,
    "Premier League": 10
};

function ziskejUzaverkuKolaPohar(matchesList, nextRoundNum) {
    if (!nextRoundNum) return null;
    const nextMatches = matchesList.filter(z => {
        const kNum = parseInt(String(z.kolo || '').replace(/[^0-9]/g, ''), 10);
        return kNum === nextRoundNum && z.apiStatus !== "POSTPONED";
    });
    const kickoffTimes = nextMatches
        .map(z => Date.parse(z.datum))
        .filter(ms => !isNaN(ms) && ms > 0);
    if (kickoffTimes.length === 0) return null;
    return Math.min(...kickoffTimes) - POHAR_DEADLINE_MS;
}

// 💎 Bonus za celé kolo dle rules.js (jen pro plné, oficiálně dohrané kolo bez odložených zápasů)
function spoctiBonusZaKoloPohar(uTips, roundMatches, leagueName) {
    const pravidla = PRAVIDLA_LIG[leagueName] || PRAVIDLA_LIG["DEFAULT"];
    if (!pravidla.roundBonus || pravidla.roundBonus <= 0) return 0;

    const ocekavanyPocet = STANDARD_ZAPASU_POHAR[leagueName] || 0;
    const maPlnyPocet = roundMatches.length > 0 && (ocekavanyPocet === 0 || roundMatches.length >= ocekavanyPocet);
    const vseDohrano = roundMatches.every(jeZapasDohranyProPohar);
    if (!maPlnyPocet || !vseDohrano) return 0;

    for (const zap of roundMatches) {
        const tip = uTips[zap.id || zap.matchId];
        if (!tip ||
            tip.tip_domaci === undefined || tip.tip_domaci === null || String(tip.tip_domaci).trim() === '' ||
            tip.tip_hoste === undefined || tip.tip_hoste === null || String(tip.tip_hoste).trim() === '') {
            return 0;
        }
        const tD = parseInt(tip.tip_domaci, 10);
        const tH = parseInt(tip.tip_hoste, 10);
        const rD = parseInt(zap.vysledek_domaci, 10);
        const rH = parseInt(zap.vysledek_hoste, 10);
        if (isNaN(tD) || isNaN(tH) || isNaN(rD) || isNaN(rH)) return 0;

        const tipRozdil = tD - tH;
        const realRozdil = rD - rH;
        const spravna = (tipRozdil > 0 && realRozdil > 0) || (tipRozdil < 0 && realRozdil < 0) || (tipRozdil === 0 && realRozdil === 0);
        if (!spravna) return 0;
    }
    return pravidla.roundBonus;
}

// 🏆 HLAVNÍ AUTONOMNÍ REKONSTRUKTÉR TIPNI CUPU
async function rekonstruujPoharProLigu(leagueName, zebricekPole, centralMatches) {
    // Pohár běží výhradně pro dlouhé ligové fotbalové soutěže
    if (leagueName.includes("Extraliga") || leagueName.includes("hokej") || leagueName.includes("Liga mistrů")) return;
    if (!zebricekPole || zebricekPole.length === 0) return;

    const lockRoundNum = 9;       // 1.–9. kolo: Ligový start (nasazení se zamyká po 9. kole)
    const arenaStartRound = 10;   // 10.–17. kolo: Pohárová aréna (přesně 8 kol ligové fáze od nuly)
    const arenaEndRound = 17;

    const ligaKlic = String(leagueName).replace(/ /g, "_");
    const pravidlaLigy = PRAVIDLA_LIG[leagueName] || PRAVIDLA_LIG["DEFAULT"];
    const matchesList = Object.entries(centralMatches || {}).map(([id, z]) => ({ ...z, id, matchId: id }));

    // Načtení zámků Poháru z RAM (s fallbackem na Firestore)
    let lData = RAM_LEAGUES_META[leagueName];
    if (!lData) {
        const leagueDocSnap = await db.collection("ligy").doc(leagueName).get().catch(() => null);
        lData = leagueDocSnap && leagueDocSnap.exists ? leagueDocSnap.data() : {};
        RAM_LEAGUES_META[leagueName] = lData;
    }
    const cupLock = lData.cupLock ? { ...lData.cupLock } : {};
    const cupLockPatch = {};

    const ulozCupLockPatch = async () => {
        if (Object.keys(cupLockPatch).length === 0) return;
        RAM_LEAGUES_META[leagueName] = { ...(RAM_LEAGUES_META[leagueName] || {}), cupLock };
        await db.collection("ligy").doc(leagueName)
            .set({ cupLock: cupLockPatch }, { merge: true })
            .catch(e => console.error(`❌ Chyba zápisu cupLock pro ${leagueName}:`, e));
    };

    // Kontrola uzavření 9. kola pro zamčení soupisky a startovního nasazení (Seeds)
    const lockMatches = matchesList.filter(z => parseInt(String(z.kolo || '').replace(/[^0-9]/g, ''), 10) === lockRoundNum);
    const lockAllFinished = lockMatches.length > 0 && lockMatches.every(jeZapasDohranyProPohar);
    const lockHasLive = lockMatches.some(z => z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED");
    const lockDeadlineMs = ziskejUzaverkuKolaPohar(matchesList, arenaStartRound);
    const lockFinished = lockMatches.length > 0 && !lockHasLive && (
        lockAllFinished || (lockDeadlineMs !== null && Date.now() >= lockDeadlineMs)
    );

    if (lockFinished && !cupLock.seeds && zebricekPole.length > 0) {
        console.log(`🔒 CUP LOCK TRIGGER [${leagueName}]: 9. kolo uzavřeno! Zamykám nasazení ze základní ligy pro Pohárovou arénu.`);
        const seeds = {};
        zebricekPole.forEach((p, idx) => {
            seeds[p.uid] = idx + 1;
        });
        cupLock.status = "ARENA";
        cupLock.lockedAtRound = lockRoundNum;
        cupLock.lockedAt = new Date().toISOString();
        cupLock.seeds = seeds;

        cupLockPatch.status = cupLock.status;
        cupLockPatch.lockedAtRound = cupLock.lockedAtRound;
        cupLockPatch.lockedAt = cupLock.lockedAt;
        cupLockPatch.seeds = seeds;
    }

    const isLocked = Boolean(cupLock.seeds);

    // Zápasy patřící do Pohárové arény (výhradně 10.–17. kolo)
    const arenaMatches = matchesList.filter(z => {
        const kNum = parseInt(String(z.kolo || "").replace(/[^0-9]/g, ""), 10);
        return !isNaN(kNum) && kNum >= arenaStartRound && kNum <= arenaEndRound;
    });

    const arenaMatchesByNum = {};
    arenaMatches.forEach(zap => {
        const kNum = parseInt(String(zap.kolo || "").replace(/[^0-9]/g, ""), 10);
        if (!arenaMatchesByNum[kNum]) arenaMatchesByNum[kNum] = [];
        arenaMatchesByNum[kNum].push(zap);
    });

    // 🏟️ POHÁROVÁ ARÉNA: Pokud už je definitivně uzavřená a zamčená, čteme ji beze změny
    let arenaIsFinalLocked = Boolean(Array.isArray(cupLock.arenaFinal) && cupLock.arenaFinal.length >= 4);
    let arenaList = [];

    if (arenaIsFinalLocked) {
        arenaList = cupLock.arenaFinal.map(p => ({ ...p }));
    } else {
        arenaList = zebricekPole.map((p, idx) => {
            let pts = 0, exact = 0, topExact = 0, tend = 0;
            const seed = isLocked ? (cupLock.seeds[p.uid] || (idx + 1)) : (idx + 1);
            const roundPtsMap = {};

            if (isLocked && arenaMatches.length > 0) {
                const uSouteze = RAM_USERS_TIPS[p.uid] || {};
                const uTips = (uSouteze[ligaKlic] && uSouteze[ligaKlic].tipy) ? uSouteze[ligaKlic].tipy : {};

                Object.entries(arenaMatchesByNum).forEach(([kKey, rMatches]) => {
                    rMatches.forEach(zap => {
                        // 🛡️ Započítají se jen oficiálně ukončené zápasy (žádné live body ani odložené mimo termín)
                        if (!jeZapasDohranyProPohar(zap)) return;

                        const uTip = uTips[zap.id || zap.matchId];
                        const hasTip = Boolean(
                            uTip &&
                            uTip.tip_domaci !== undefined && uTip.tip_domaci !== null && String(uTip.tip_domaci).trim() !== '' &&
                            uTip.tip_hoste !== undefined && uTip.tip_hoste !== null && String(uTip.tip_hoste).trim() !== ''
                        );

                        if (hasTip) {
                            const b = vypocitejBodyZapasuLocal(uTip.tip_domaci, uTip.tip_hoste, zap.vysledek_domaci, zap.vysledek_hoste, uTip.postup, zap.postup, zap.isPlayoff, zap.isTopMatch, leagueName);
                            pts += b;
                            roundPtsMap[kKey] = (roundPtsMap[kKey] || 0) + b;

                            const tD = parseInt(uTip.tip_domaci, 10);
                            const tH = parseInt(uTip.tip_hoste, 10);
                            const rD = parseInt(zap.vysledek_domaci, 10);
                            const rH = parseInt(zap.vysledek_hoste, 10);
                            if (tD === rD && tH === rH) {
                                exact++;
                                if (zap.isTopMatch) topExact++;
                            }
                            if ((tD > tH && rD > rH) || (tD < tH && rD < rH) || (tD === tH && rD === rH)) {
                                tend++;
                            }
                        } else {
                            const penalty = pravidlaLigy.penaltyNenatipovano || 0;
                            pts += penalty;
                            roundPtsMap[kKey] = (roundPtsMap[kKey] || 0) + penalty;
                        }
                    });

                    // 💎 Bonus za celé kolo dle rules.js (např. +5 b. v Chance Lize; 0 b. v Premier League)
                    const rBonus = spoctiBonusZaKoloPohar(uTips, rMatches, leagueName);
                    if (rBonus > 0) {
                        pts += rBonus;
                        roundPtsMap[kKey] = (roundPtsMap[kKey] || 0) + rBonus;
                    }
                });
            } else {
                // V náhledu (před 10. kolem) zrcadlíme aktuální ligové body jako orientační formu
                pts = p.celkemBodu || 0;
                exact = p.presneVysledkyCount || 0;
                topExact = p.presneTopMatchesCount || 0;
                tend = p.spravneTendenceCount || 0;
            }

            const bestRoundPts = Object.keys(roundPtsMap).length > 0 ? Math.max(...Object.values(roundPtsMap)) : 0;

            return {
                uid: p.uid,
                nick: p.nickname || p.nick || "Anonym",
                seed: seed,
                pts: pts,
                exact: exact,
                topExact: topExact,
                tend: tend,
                bestRoundPts: bestRoundPts
            };
        });

        // ⚖️ 5STUPŇOVÉ DETERMINISTICKÉ ŘAZENÍ ARÉNY:
        // 1. Body v Aréně ➔ 2. Přesné výsledky ➔ 3. Přesné TOP ➔ 4. Tendence ➔ 5. Nejlepší kolo ➔ 6. Seed po 9. kole
        arenaList.sort((a, b) => {
            if (b.pts !== a.pts) return b.pts - a.pts;
            if (b.exact !== a.exact) return b.exact - a.exact;
            if (b.topExact !== a.topExact) return b.topExact - a.topExact;
            if (b.tend !== a.tend) return b.tend - a.tend;
            if ((b.bestRoundPts || 0) !== (a.bestRoundPts || 0)) return (b.bestRoundPts || 0) - (a.bestRoundPts || 0);
            return a.seed - b.seed;
        });
    }

    const N = arenaList.length;
    if (N < 4) {
        await ulozCupLockPatch();
        return;
    }

    // 🔢 Výpočet 3 postupových pásem a harmonogramu Play-off
    const pasma = spoctiPoharovaPasma(N);
    const schedule = spoctiRozvrhPlayoff(pasma.targetM, pasma.numPredkolo1Duels > 0, pasma.numPredkolo2Duels > 0);
    const firstPlayoffRound = schedule.predkolo1?.[0] || schedule.predkolo2?.[0] || schedule.of?.[0] || schedule.qf?.[0] || null;

    // Kontrola uzavření Pohárové arény (17. kolo dohráno, případné odložené do 24 h před 1. fází Play-off)
    const arenaDeadlineMs = ziskejUzaverkuKolaPohar(matchesList, firstPlayoffRound);
    const arenaAllFinished = arenaMatches.length > 0 && arenaMatches.every(jeZapasDohranyProPohar);
    const arenaHasLive = arenaMatches.some(z => z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED");
    const r17Matches = matchesList.filter(z => parseInt(String(z.kolo || '').replace(/[^0-9]/g, ''), 10) === arenaEndRound);
    const r17NoActiveRemaining = r17Matches.length > 0 && r17Matches.every(z => z.apiStatus === "POSTPONED" || jeZapasDohranyProPohar(z));
    const r17HasAnyFinished = r17Matches.some(jeZapasDohranyProPohar);

    if (!arenaIsFinalLocked && isLocked && arenaMatches.length > 0 && !arenaHasLive &&
        (arenaAllFinished || (r17NoActiveRemaining && arenaDeadlineMs !== null && Date.now() >= arenaDeadlineMs))) {
        const sanitizedArena = arenaList.map(p => ({
            uid: p.uid || '',
            nick: p.nick || 'Anonym',
            seed: p.seed ?? 999,
            pts: p.pts ?? 0,
            exact: p.exact ?? 0,
            topExact: p.topExact ?? 0,
            tend: p.tend ?? 0,
            bestRoundPts: p.bestRoundPts ?? 0
        }));
        cupLock.arenaFinal = sanitizedArena;
        cupLock.arenaFinalLockedAt = new Date().toISOString();
        cupLock.status = "PLAYOFF";

        cupLockPatch.arenaFinal = sanitizedArena;
        cupLockPatch.arenaFinalLockedAt = cupLock.arenaFinalLockedAt;
        cupLockPatch.status = "PLAYOFF";

        arenaIsFinalLocked = true;
        console.log(`🔒 CUP ARENA LOCK [${leagueName}]: Pohárová aréna definitivně uzavřena (${sanitizedArena.length} hráčů).`);
    }

    let playoffData = null;
    if (arenaIsFinalLocked || (isLocked && r17NoActiveRemaining && r17HasAnyFinished)) {
        const poResult = sestavElastickePlayoff(
            leagueName,
            arenaList,
            pasma,
            matchesList,
            cupLock.stageLocks || {},
            arenaIsFinalLocked
        );
        playoffData = poResult.playoffData;

        if (Object.keys(poResult.newStageLocks).length > 0) {
            if (!cupLock.stageLocks) cupLock.stageLocks = {};
            Object.assign(cupLock.stageLocks, poResult.newStageLocks);
            cupLockPatch.stageLocks = { ...(cupLockPatch.stageLocks || {}), ...poResult.newStageLocks };
        }
    }

    await ulozCupLockPatch();

    const cupJson = {
        leagueName: leagueName,
        status: playoffData ? "PLAYOFF" : (isLocked ? "ARENA" : "PREVIEW"),
        arenaFinalLocked: arenaIsFinalLocked,
        totalPlayers: N,
        qualificationEndRound: lockRoundNum,
        arenaStartRound: arenaStartRound,
        arenaEndRound: arenaEndRound,
        byesCount: pasma.doubleByesCount,
        doubleByesCount: pasma.doubleByesCount,
        singleByesCount: pasma.singleByesCount,
        predkoloCount: pasma.predkoloCount,
        targetStageSize: pasma.targetM,
        arena: arenaList,
        playoff: playoffData,
        aktualizovano: new Date().toISOString()
    };

    await uploadToR2(leagueName, "cup.json", cupJson);
}

// 🌳 ELASTICKÝ BRACKET GENERÁTOR S KRÁLOVSKÝMI VOLNY A GRAND SLAM SEEDINGEM
function sestavElastickePlayoff(leagueName, arenaList, pasma, matchesList, existingStageLocks = {}, canLockStages = true) {
    const ligaKlic = String(leagueName).replace(/ /g, '_');
    const pravidlaLigy = PRAVIDLA_LIG[leagueName] || PRAVIDLA_LIG["DEFAULT"];
    const penaltyNenatipovano = pravidlaLigy.penaltyNenatipovano || 0;
    const N = arenaList.length;
    const hasP1 = pasma.numPredkolo1Duels > 0;
    const hasP2 = pasma.numPredkolo2Duels > 0;
    const schedule = spoctiRozvrhPlayoff(pasma.targetM, hasP1, hasP2);
    const newStageLocks = {};

    const getPlayerRoundStats = (uid, roundNum) => {
        const roundMatches = roundNum
            ? matchesList.filter(z => parseInt(String(z.kolo || '').replace(/[^0-9]/g, ''), 10) === roundNum)
            : [];

        const hasLive = roundMatches.some(z => z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED");
        const hasEvaluated = roundMatches.some(jeZapasDohranyProPohar);
        const isStarted = hasEvaluated || hasLive;

        if (!uid) {
            return { pts: 0, livePts: 0, roundBonus: 0, exact: 0, topExact: 0, tend: 0, isStarted, hasLive };
        }

        const uSouteze = RAM_USERS_TIPS[uid] || {};
        const uTips = uSouteze[ligaKlic]?.tipy || {};
        let pts = 0, livePts = 0, exact = 0, topExact = 0, tend = 0;

        roundMatches.forEach(zap => {
            const isEvaluated = jeZapasDohranyProPohar(zap);
            const isLive = (zap.apiStatus === "IN_PLAY" || zap.apiStatus === "PAUSED");
            if (!isEvaluated && !isLive) return;

            const uTip = uTips[zap.id || zap.matchId];
            const hasTip = Boolean(
                uTip &&
                uTip.tip_domaci !== undefined && uTip.tip_domaci !== null && String(uTip.tip_domaci).trim() !== '' &&
                uTip.tip_hoste !== undefined && uTip.tip_hoste !== null && String(uTip.tip_hoste).trim() !== ''
            );

            if (isEvaluated) {
                if (hasTip) {
                    pts += vypocitejBodyZapasuLocal(uTip.tip_domaci, uTip.tip_hoste, zap.vysledek_domaci, zap.vysledek_hoste, uTip.postup, zap.postup, zap.isPlayoff, zap.isTopMatch, leagueName);
                    const td = parseInt(uTip.tip_domaci, 10);
                    const th = parseInt(uTip.tip_hoste, 10);
                    const rd = parseInt(zap.vysledek_domaci, 10);
                    const rh = parseInt(zap.vysledek_hoste, 10);
                    if (td === rd && th === rh) {
                        exact++;
                        if (zap.isTopMatch) topExact++;
                    }
                    if ((td > th && rd > rh) || (td < th && rd < rh) || (td === th && rd === rh)) tend++;
                } else {
                    pts += penaltyNenatipovano;
                }
            }

            if (isLive) {
                if (hasTip) {
                    const liveDom = (zap.vysledek_domaci !== undefined && zap.vysledek_domaci !== null) ? zap.vysledek_domaci : 0;
                    const liveHos = (zap.vysledek_hoste !== undefined && zap.vysledek_hoste !== null) ? zap.vysledek_hoste : 0;
                    livePts += vypocitejBodyZapasuLocal(uTip.tip_domaci, uTip.tip_hoste, liveDom, liveHos, uTip.postup, "", zap.isPlayoff, zap.isTopMatch, leagueName);
                } else {
                    livePts += penaltyNenatipovano;
                }
            }
        });

        // 💎 Bonus za celé kolo dle rules.js (jen při plném počtu dohraných zápasů bez odložených)
        const roundBonus = spoctiBonusZaKoloPohar(uTips, roundMatches, leagueName);
        pts += roundBonus;

        return { pts, livePts, roundBonus, exact, topExact, tend, isStarted, hasLive };
    };

    const serializePlayerLock = (p) => ({
        uid: p.uid ?? null,
        nick: p.nick || 'Čeká',
        seed: p.seed ?? null,
        arenaRank: p.arenaRank ?? null,
        leg1: p.leg1 ?? null,
        leg2: p.leg2 ?? null,
        leg1Bonus: p.leg1Bonus ?? 0,
        leg2Bonus: p.leg2Bonus ?? 0,
        leg1Live: 0,
        leg2Live: 0,
        totalPts: p.totalPts ?? 0,
        totalLivePts: p.totalPts ?? 0,
        hasLive: false,
        totalExact: p.totalExact ?? 0,
        totalTopExact: p.totalTopExact ?? 0,
        totalTend: p.totalTend ?? 0
    });

    const buildDuel = (p1SeedObj, p2SeedObj, roundL1, roundL2, duelTitle, isSingle, isFinished, r1Complete) => {
        const emptyStats = { pts: 0, livePts: 0, roundBonus: 0, exact: 0, topExact: 0, tend: 0, isStarted: false, hasLive: false };
        const p1L1 = getPlayerRoundStats(p1SeedObj?.uid, roundL1);
        const p1L2 = isSingle ? emptyStats : getPlayerRoundStats(p1SeedObj?.uid, roundL2);
        const p2L1 = getPlayerRoundStats(p2SeedObj?.uid, roundL1);
        const p2L2 = isSingle ? emptyStats : getPlayerRoundStats(p2SeedObj?.uid, roundL2);

        const p1TotalPts = (p1L1.pts || 0) + (p1L2.pts || 0);
        const p2TotalPts = (p2L1.pts || 0) + (p2L2.pts || 0);
        const p1HasLive = Boolean(p1SeedObj?.uid && (p1L1.hasLive || (!isSingle && p1L2.hasLive)));
        const p2HasLive = Boolean(p2SeedObj?.uid && (p2L1.hasLive || (!isSingle && p2L2.hasLive)));

        const p1Obj = {
            uid: p1SeedObj?.uid || null,
            nick: p1SeedObj?.nick || 'Čeká',
            seed: p1SeedObj?.arenaRank || p1SeedObj?.seed || null,
            arenaRank: p1SeedObj?.arenaRank || p1SeedObj?.seed || null,
            leg1: (p1SeedObj?.uid && p1L1.isStarted) ? p1L1.pts : null,
            leg2: (!isSingle && p1SeedObj?.uid && p1L2.isStarted) ? p1L2.pts : null,
            leg1Bonus: p1SeedObj?.uid ? p1L1.roundBonus : 0,
            leg2Bonus: (!isSingle && p1SeedObj?.uid) ? p1L2.roundBonus : 0,
            leg1Live: (p1SeedObj?.uid && p1L1.hasLive) ? p1L1.livePts : 0,
            leg2Live: (!isSingle && p1SeedObj?.uid && p1L2.hasLive) ? p1L2.livePts : 0,
            totalPts: p1TotalPts,
            totalLivePts: p1TotalPts + (p1SeedObj?.uid ? (p1L1.livePts + p1L2.livePts) : 0),
            hasLive: p1HasLive,
            totalExact: p1L1.exact + p1L2.exact,
            totalTopExact: p1L1.topExact + p1L2.topExact,
            totalTend: p1L1.tend + p1L2.tend
        };
        const p2Obj = {
            uid: p2SeedObj?.uid || null,
            nick: p2SeedObj?.nick || 'Čeká',
            seed: p2SeedObj?.arenaRank || p2SeedObj?.seed || null,
            arenaRank: p2SeedObj?.arenaRank || p2SeedObj?.seed || null,
            leg1: (p2SeedObj?.uid && p2L1.isStarted) ? p2L1.pts : null,
            leg2: (!isSingle && p2SeedObj?.uid && p2L2.isStarted) ? p2L2.pts : null,
            leg1Bonus: p2SeedObj?.uid ? p2L1.roundBonus : 0,
            leg2Bonus: (!isSingle && p2SeedObj?.uid) ? p2L2.roundBonus : 0,
            leg1Live: (p2SeedObj?.uid && p2L1.hasLive) ? p2L1.livePts : 0,
            leg2Live: (!isSingle && p2SeedObj?.uid && p2L2.hasLive) ? p2L2.livePts : 0,
            totalPts: p2TotalPts,
            totalLivePts: p2TotalPts + (p2SeedObj?.uid ? (p2L1.livePts + p2L2.livePts) : 0),
            hasLive: p2HasLive,
            totalExact: p2L1.exact + p2L2.exact,
            totalTopExact: p2L1.topExact + p2L2.topExact,
            totalTend: p2L1.tend + p2L2.tend
        };

        const winnerUid = (isFinished && p1Obj.uid && p2Obj.uid) ? vyhodnotVitezePlayoffDuelu(p1Obj, p2Obj) : null;
        const duelHasLive = Boolean(p1HasLive || p2HasLive);
        const hasStarted = Boolean(p1L1.isStarted || p2L1.isStarted || (!isSingle && (p1L2.isStarted || p2L2.isStarted)));

        let statusText = 'ČEKÁ';
        if (isFinished) {
            statusText = 'DOHRÁNO ✓';
        } else if (duelHasLive) {
            statusText = 'LIVE 🔴';
        } else if (!isSingle && (p1L2.isStarted || p2L2.isStarted || r1Complete)) {
            statusText = 'ODVETA ⏳';
        } else if (hasStarted) {
            statusText = isSingle ? 'PROBÍHÁ ⏳' : '1. KOLO ⏳';
        }

        return {
            title: duelTitle,
            statusText: statusText,
            isFinished: isFinished,
            hasLive: duelHasLive,
            isSingleMatch: isSingle,
            leg1Round: roundL1,
            leg2Round: roundL2,
            p1: p1Obj,
            p2: p2Obj,
            winnerUid: winnerUid,
            winner: winnerUid === p1Obj.uid ? p1Obj : (winnerUid === p2Obj.uid ? p2Obj : null)
        };
    };

    const buildStage = (stageKey, duelSpecs, roundL1, roundL2, isSingle, nextRoundNum, metaInfo, allowLock) => {
        const lockedStage = existingStageLocks[stageKey];
        if (lockedStage && Array.isArray(lockedStage.duels) && lockedStage.duels.length === duelSpecs.length) {
            const lockedDuels = lockedStage.duels.map((ld, idx) => ({
                title: duelSpecs[idx].title,
                statusText: 'DOHRÁNO ✓',
                isFinished: true,
                hasLive: false,
                isSingleMatch: isSingle,
                leg1Round: roundL1,
                leg2Round: roundL2,
                p1: { ...ld.p1, leg1Live: 0, leg2Live: 0, totalLivePts: ld.p1?.totalPts ?? 0, hasLive: false },
                p2: { ...ld.p2, leg1Live: 0, leg2Live: 0, totalLivePts: ld.p2?.totalPts ?? 0, hasLive: false },
                winnerUid: ld.winnerUid ?? null,
                winner: ld.winner ? { ...ld.winner } : null
            }));

            return {
                stageObj: {
                    stageKey,
                    shortName: metaInfo.shortName,
                    name: metaInfo.name,
                    info: metaInfo.info,
                    isFinal: Boolean(metaInfo.isFinal),
                    isFinished: true,
                    isLocked: true,
                    hasLive: false,
                    duels: lockedDuels
                },
                duels: lockedDuels,
                isLocked: true
            };
        }

        const r1Matches = roundL1
            ? matchesList.filter(z => parseInt(String(z.kolo || '').replace(/[^0-9]/g, ''), 10) === roundL1)
            : [];
        const r2Matches = (!isSingle && roundL2)
            ? matchesList.filter(z => parseInt(String(z.kolo || '').replace(/[^0-9]/g, ''), 10) === roundL2)
            : [];

        const stageHasMatches = r1Matches.length > 0 && (isSingle || r2Matches.length > 0);
        const r1Complete = r1Matches.length > 0 && r1Matches.every(jeZapasDohranyProPohar);
        const r2Complete = isSingle ? true : (r2Matches.length > 0 && r2Matches.every(jeZapasDohranyProPohar));
        const stageHasLive = r1Matches.some(z => z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED") ||
                             r2Matches.some(z => z.apiStatus === "IN_PLAY" || z.apiStatus === "PAUSED");
        const allPlayersKnown = duelSpecs.length > 0 && duelSpecs.every(spec => Boolean(spec.p1?.uid && spec.p2?.uid));
        const deadlineMs = ziskejUzaverkuKolaPohar(matchesList, nextRoundNum);
        const isPastDeadline = Boolean(deadlineMs !== null && Date.now() >= deadlineMs);

        const stageReadyToClose = Boolean(
            allowLock && stageHasMatches && allPlayersKnown && !stageHasLive &&
            ((r1Complete && r2Complete) || isPastDeadline)
        );

        const duels = duelSpecs.map(spec =>
            buildDuel(spec.p1, spec.p2, roundL1, roundL2, spec.title, isSingle, stageReadyToClose, r1Complete)
        );

        if (stageReadyToClose) {
            newStageLocks[stageKey] = {
                lockedAt: new Date().toISOString(),
                duels: duels.map(d => ({
                    winnerUid: d.winnerUid ?? null,
                    winner: d.winner ? serializePlayerLock(d.winner) : null,
                    p1: serializePlayerLock(d.p1),
                    p2: serializePlayerLock(d.p2)
                }))
            };
            console.log(`🔒 CUP STAGE LOCK [${leagueName} • ${stageKey}]: Fáze uzavřena a postupující uloženi.`);
        }

        return {
            stageObj: {
                stageKey,
                shortName: metaInfo.shortName,
                name: metaInfo.name,
                info: metaInfo.info,
                isFinal: Boolean(metaInfo.isFinal),
                isFinished: stageReadyToClose,
                isLocked: stageReadyToClose,
                hasLive: duels.some(d => d.hasLive),
                duels: duels
            },
            duels,
            isLocked: stageReadyToClose
        };
    };

    const fullSeeding = arenaList.map((p, idx) => ({ ...p, arenaRank: idx + 1 }));
    const rounds = [];

    // 🥊 FÁZE 1: 1. PŘEDKOLO (pouze pro Tier 3, hrají hned)
    let p1Winners = [];
    let p1StageLocked = true;
    if (hasP1 && schedule.predkolo1) {
        const t3Start = pasma.doubleByesCount + pasma.singleByesCount;
        const p1Specs = [];
        for (let i = 0; i < pasma.numPredkolo1Duels; i++) {
            p1Specs.push({
                p1: fullSeeding[t3Start + i] || null,
                p2: fullSeeding[N - 1 - i] || null,
                title: `1. Předkolo • Duel ${i + 1}`
            });
        }
        const nextAfterP1 = schedule.predkolo2?.[0] || schedule.r32?.[0] || schedule.of?.[0] || schedule.qf?.[0] || null;
        const p1Stage = buildStage(
            'predkolo1',
            p1Specs,
            schedule.predkolo1[0],
            schedule.predkolo1[1],
            false,
            nextAfterP1,
            {
                shortName: '1. PŘEDKOLO',
                name: `🥊 1. PŘEDKOLO (${schedule.predkolo1[0]}. & ${schedule.predkolo1[1]}. KOLO)`,
                info: `${sklonujPocet(pasma.numPredkolo1Duels, 'duel', 'duely', 'duelů')} na odvety (${sklonujPocet(pasma.predkoloCount, 'hráč', 'hráči', 'hráčů')} ze dna Arény)`,
                isFinal: false
            },
            canLockStages
        );
        p1Winners = p1Stage.duels.map(d => d.winner).filter(Boolean);
        p1StageLocked = p1Stage.isLocked;
        rounds.push(p1Stage.stageObj);
    }

    // ⭐ FÁZE 2: 2. PŘEDKOLO (Tier 2 Single Bye + postupující z 1. předkola)
    let p2Winners = [];
    let p2StageLocked = true;
    if (hasP2 && schedule.predkolo2) {
        const t2Players = fullSeeding.slice(pasma.doubleByesCount, pasma.doubleByesCount + pasma.singleByesCount);
        const p2Field = [...t2Players, ...p1Winners].sort((a, b) => (a.arenaRank || a.seed || 999) - (b.arenaRank || b.seed || 999));
        const numP2 = pasma.numPredkolo2Duels;
        const totalP2Slots = numP2 * 2;
        const p2Specs = [];
        for (let i = 0; i < numP2; i++) {
            p2Specs.push({
                p1: p2Field[i] || null,
                p2: p2Field[totalP2Slots - 1 - i] || null,
                title: `2. Předkolo • Duel ${i + 1}`
            });
        }
        const nextAfterP2 = schedule.r32?.[0] || schedule.of?.[0] || schedule.qf?.[0] || null;
        const p2Stage = buildStage(
            'predkolo2',
            p2Specs,
            schedule.predkolo2[0],
            schedule.predkolo2[1],
            false,
            nextAfterP2,
            {
                shortName: '2. PŘEDKOLO',
                name: `⭐ 2. PŘEDKOLO (${schedule.predkolo2[0]}. & ${schedule.predkolo2[1]}. KOLO)`,
                info: `${sklonujPocet(numP2, 'duel', 'duely', 'duelů')} na odvety (${sklonujPocet(totalP2Slots, 'hráč', 'hráči', 'hráčů')} • zapojení Pohárového volna)`,
                isFinal: false
            },
            canLockStages && p1StageLocked
        );
        p2Winners = p2Stage.duels.map(d => d.winner).filter(Boolean);
        p2StageLocked = p2Stage.isLocked;
        rounds.push(p2Stage.stageObj);
    }

    // 👑 FÁZE 3: HLAVNÍ FÁZE (Tier 1 Double Bye + vítězové předkol)
    const doubleByesPlayers = fullSeeding.slice(0, pasma.doubleByesCount);
    const mainField = [...doubleByesPlayers, ...(hasP2 ? p2Winners : (hasP1 ? p1Winners : []))]
        .sort((a, b) => (a.arenaRank || a.seed || 999) - (b.arenaRank || b.seed || 999));
    const canLockMain = canLockStages && (hasP2 ? p2StageLocked : p1StageLocked);

    // ŠESTNÁCTIFINÁLE (pro M = 32)
    let r32Duels = [];
    let r32StageLocked = true;
    if (pasma.targetM === 32 && schedule.r32) {
        const r32Specs = [];
        for (let i = 0; i < 16; i++) {
            r32Specs.push({
                p1: mainField[i] || null,
                p2: mainField[31 - i] || null,
                title: `1/16 finále • Duel ${i + 1}`
            });
        }
        const r32Stage = buildStage(
            'r32',
            r32Specs,
            schedule.r32[0],
            schedule.r32[1],
            false,
            schedule.of?.[0] || null,
            {
                shortName: 'ŠESTNÁCTIFINÁLE',
                name: `🏆 ŠESTNÁCTIFINÁLE (${schedule.r32[0]}. & ${schedule.r32[1]}. KOLO)`,
                info: "16 duelů na odvety (32 hráčů)",
                isFinal: false
            },
            canLockMain
        );
        r32Duels = r32Stage.duels;
        r32StageLocked = r32Stage.isLocked;
        rounds.push(r32Stage.stageObj);
    }

    // OSMIFINÁLE (pro M >= 16)
    let ofDuels = [];
    let ofStageLocked = true;
    if (pasma.targetM >= 16 && schedule.of) {
        const ofField = pasma.targetM === 32 ? r32Duels.map(d => d.winner) : mainField;
        const pairings16 = [
            [0, 15], [7, 8], [3, 12], [4, 11],
            [1, 14], [6, 9], [2, 13], [5, 10]
        ];
        const ofSpecs = pairings16.map((pair, idx) => ({
            p1: ofField[pair[0]] || null,
            p2: ofField[pair[1]] || null,
            title: `Osmifinále • Duel ${idx + 1}`
        }));
        const ofStage = buildStage(
            'of',
            ofSpecs,
            schedule.of[0],
            schedule.of[1],
            false,
            schedule.qf?.[0] || null,
            {
                shortName: 'OSMIFINÁLE',
                name: `🏆 OSMIFINÁLE (${schedule.of[0]}. & ${schedule.of[1]}. KOLO)`,
                info: "8 duelů na odvety (16 hráčů)",
                isFinal: false
            },
            pasma.targetM === 32 ? (canLockMain && r32StageLocked) : canLockMain
        );
        ofDuels = ofStage.duels;
        ofStageLocked = ofStage.isLocked;
        rounds.push(ofStage.stageObj);
    }

    // ČTVRTFINÁLE (TOP 8)
    let qfDuels = [];
    let qfStageLocked = true;
    if (schedule.qf) {
        const qfField = pasma.targetM >= 16 ? ofDuels.map(d => d.winner) : mainField;
        const qfSpecs = [];
        // 🎾 GRAND SLAM PÁROVÁNÍ PRO M = 8: 1. a 2. král z Arény se mohou potkat až ve finále
        if (pasma.targetM === 8) {
            const pairings8 = [[0, 7], [3, 4], [1, 6], [2, 5]];
            pairings8.forEach((pair, idx) => {
                qfSpecs.push({
                    p1: qfField[pair[0]] || null,
                    p2: qfField[pair[1]] || null,
                    title: `Čtvrtfinále • Duel ${idx + 1}`
                });
            });
        } else {
            for (let i = 0; i < 4; i++) {
                qfSpecs.push({
                    p1: qfField[i * 2] || null,
                    p2: qfField[i * 2 + 1] || null,
                    title: `Čtvrtfinále • Duel ${i + 1}`
                });
            }
        }
        const qfStage = buildStage(
            'qf',
            qfSpecs,
            schedule.qf[0],
            schedule.qf[1],
            false,
            schedule.sf?.[0] || null,
            {
                shortName: 'ČTVRTFINÁLE',
                name: `👑 ČTVRTFINÁLE (${schedule.qf[0]}. & ${schedule.qf[1]}. KOLO)`,
                info: "4 duely na odvety (TOP 8)",
                isFinal: false
            },
            pasma.targetM >= 16 ? (canLockMain && ofStageLocked) : canLockMain
        );
        qfDuels = qfStage.duels;
        qfStageLocked = qfStage.isLocked;
        rounds.push(qfStage.stageObj);
    }

    // SEMIFINÁLE (TOP 4)
    let sfDuels = [];
    let sfStageLocked = true;
    if (schedule.sf) {
        const sfField = qfDuels.map(d => d.winner);
        const sfSpecs = [
            { p1: sfField[0] || null, p2: sfField[1] || null, title: "Semifinále • Duel 1" },
            { p1: sfField[2] || null, p2: sfField[3] || null, title: "Semifinále • Duel 2" }
        ];
        const sfStage = buildStage(
            'sf',
            sfSpecs,
            schedule.sf[0],
            schedule.sf[1],
            false,
            schedule.final || null,
            {
                shortName: 'SEMIFINÁLE',
                name: `🔥 SEMIFINÁLE (${schedule.sf[0]}. & ${schedule.sf[1]}. KOLO)`,
                info: "2 duely na odvety (TOP 4)",
                isFinal: false
            },
            canLockMain && qfStageLocked
        );
        sfDuels = sfStage.duels;
        sfStageLocked = sfStage.isLocked;
        rounds.push(sfStage.stageObj);
    }

    // FINÁLE (30. KOLO - 1 zápas ALL-IN)
    const finalSpecs = [
        { p1: sfDuels[0]?.winner || null, p2: sfDuels[1]?.winner || null, title: "Finále" }
    ];
    const finalStage = buildStage(
        'final',
        finalSpecs,
        schedule.final,
        null,
        true,
        null,
        {
            shortName: 'FINÁLE',
            name: `🏆 FINÁLE (${schedule.final}. KOLO)`,
            info: "Finálová bitva o Pohár • 1 zápas (ALL-IN)",
            isFinal: true
        },
        canLockMain && sfStageLocked
    );
    rounds.push(finalStage.stageObj);

    return {
        playoffData: {
            byesCount: pasma.doubleByesCount,
            doubleByesCount: pasma.doubleByesCount,
            singleByesCount: pasma.singleByesCount,
            targetSize: pasma.targetM,
            rounds: rounds
        },
        newStageLocks
    };
}
