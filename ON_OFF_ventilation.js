async function logToSupabase(payload) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_KEY;

  if (!url || !key) {
    console.error("Supabase config missing (URL or KEY)");
    return;
  }

  try {
    const response = await fetch(`${url}/rest/v1/logs_ventilation`, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error("Supabase storage error:", errorText);
    }
  } catch (err) {
    console.error("Network error logging to Supabase:", err);
  }
}

// --- Shelly Cloud Control API v2 (la v1 est dépréciée) ---
// Limite imposée par Shelly : 1 requête par seconde
let lastShellyCall = 0;
async function shellyPostOnce(server, authKey, path, payload) {
  const wait = lastShellyCall + 1100 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastShellyCall = Date.now();

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch(`https://${server}${path}?auth_key=${encodeURIComponent(authKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const text = await r.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* corps non JSON */ }
    // En-têtes de limitation éventuels (Retry-After, X-RateLimit-*), utiles pour comprendre un 429
    const limites = [];
    r.headers.forEach((v, k) => { if (/^(retry-after|x-?ratelimit)/i.test(k)) limites.push(`${k}=${v}`); });
    return { ok: r.ok, httpStatus: r.status, body, limites };
  } catch (err) {
    return { ok: false, httpStatus: 0, body: null, networkError: err.message };
  } finally {
    clearTimeout(timeoutId);
  }
}

// Un seul nouvel essai après une pause en cas de 429 (commandes idempotentes : on/off avec minuterie)
async function shellyPost(server, authKey, path, payload) {
  let result = await shellyPostOnce(server, authKey, path, payload);
  if (result.httpStatus === 429) {
    const retryAfter = parseInt((result.limites || []).find(l => l.startsWith("retry-after="))?.split("=")[1]);
    const pauseMs = Math.min(Math.max((retryAfter || 0) * 1000, 2500), 4000);
    await new Promise(r => setTimeout(r, pauseMs));
    const premier = result;
    result = await shellyPostOnce(server, authKey, path, payload);
    result.nouvelEssai = true;
    if (!result.ok && !result.limites?.length) result.limites = premier.limites;
  }
  return result;
}

// Résumé court d'un échec Shelly, pour les logs et les notifications
function shellyError(result) {
  if (result.networkError) return `réseau: ${result.networkError}`;
  const code = result.body?.error;
  const msg = result.body?.data?.messages;
  const detail = [`HTTP ${result.httpStatus}`, code, Array.isArray(msg) ? msg.join(" ") : msg].filter(Boolean).join(" ");
  const limites = result.limites?.length ? ` [${result.limites.join(", ")}]` : "";
  return `${detail}${limites}${result.nouvelEssai ? " (après nouvel essai)" : ""}`;
}

// Statut d'un appareil (v2 : POST /v2/devices/api/get)
async function getShellyStatus(server, authKey, deviceId) {
  const result = await shellyPost(server, authKey, "/v2/devices/api/get", {
    ids: [deviceId],
    select: ["status"]
  });
  if (!result.ok) return { error: shellyError(result) };

  const body = result.body;
  const device = Array.isArray(body) ? body[0]
    : Array.isArray(body?.data) ? body.data[0]
    : body?.data ?? body;
  if (!device) return { error: "réponse vide" };
  if (device.online === 0 || device.online === false) {
    // Capteur sur piles en veille : pas une erreur si une dernière mesure est disponible
    if (!device.status) return { error: "appareil hors ligne (online=0), aucune mesure disponible", device };
    return { device, horsLigne: true };
  }
  if (!device.status) return { error: "pas de champ status dans la réponse", device };
  return { device };
}

// Commande du relais (v2 : POST /v2/devices/api/set/switch)
async function setShellySwitch(server, authKey, deviceId, on, timerSeconds) {
  const payload = { id: deviceId, channel: 0, on };
  if (on && timerSeconds) payload.toggle_after = timerSeconds;
  const result = await shellyPost(server, authKey, "/v2/devices/api/set/switch", payload);
  return result.ok ? { ok: true } : { ok: false, error: shellyError(result) };
}

// --- Règles de gestion selon la température ---
// Réglables par variables d'environnement Vercel (valeurs par défaut ci-dessous si absentes ou invalides) :
//  - T_MIN_STOP : sous cette température extérieure (°C), la ventilation reste à l'arrêt (antigel)
//  - FACTOR_H_MARGIN_COLD : quand l'extérieur est plus froid que la cave, la marge H_MARGIN est
//    multipliée par ce facteur (on ventile moins souvent pour limiter le refroidissement de la cave)
const T_MIN_STOP_DEFAUT = 2;
const FACTOR_H_MARGIN_COLD_DEFAUT = 4;

// Lit un nombre dans une variable d'environnement (virgule ou point), sinon la valeur par défaut
function nombreEnv(valeur, defaut) {
  const n = parseFloat(String(valeur ?? "").replace(",", "."));
  return Number.isFinite(n) ? n : defaut;
}

// --- Heure du dernier relevé de la cave (affichée à l'heure de Paris) ---
// Au-delà de ce délai (en heures), la date est ajoutée à l'heure
const SEUIL_RELEVE_ANCIEN_H = 3;

// Cherche l'horodatage de la dernière mesure dans la réponse Shelly (plusieurs champs possibles)
function dateDernierReleve(device) {
  const st = device?.status;
  const enMs = (s) => {
    if (typeof s !== "string") return NaN;
    return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s.replace(" ", "T") : `${s.replace(" ", "T")}Z`);
  };
  const candidats = [
    enMs(st?._updated),
    enMs(device?._updated),
    typeof st?.sys?.unixtime === "number" ? st.sys.unixtime * 1000 : NaN,
    typeof st?.ts === "number" ? st.ts * 1000 : NaN,
  ];
  const now = Date.now();
  const ms = candidats.find(v => Number.isFinite(v) && v > now - 30 * 86400000 && v < now + 3600000);
  return ms ?? null;
}

// "14:32" si le relevé est récent, "18/12 14:32" s'il est vraiment ancien
function libelleReleve(ms) {
  if (ms == null) return null;
  const fmt = (opts) => new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", ...opts }).format(new Date(ms));
  const heure = fmt({ hour: "2-digit", minute: "2-digit" });
  return Date.now() - ms > SEUIL_RELEVE_ANCIEN_H * 3600000 ? `${fmt({ day: "2-digit", month: "2-digit" })} ${heure}` : heure;
}

export default async function handler(req, res) {
  const {
    TOMORROW_API_KEY: TW_KEY, 
    NOTIF_CHANNEL, 
    SHELLY_API_KEY, 
    SHELLY_SERVER, 
    SHELLY_DEVICE_ID,
    SHELLY_DEVICE_ID_PLUG,
    H_MARGIN,             
    CYCLE_DURATION_ON,
    T_MIN_STOP,
    FACTOR_H_MARGIN_COLD,
  } = process.env;

  const lat = "48.909344";
  const lon = "2.241415";

  const baseMargin = parseFloat(H_MARGIN || "0.01");
  const tMinStop = nombreEnv(T_MIN_STOP, T_MIN_STOP_DEFAUT);
  const facteurMargeFroid = nombreEnv(FACTOR_H_MARGIN_COLD, FACTOR_H_MARGIN_COLD_DEFAUT);
  const durationSeconds = parseInt(CYCLE_DURATION_ON || "15") * 60;

  if (!TW_KEY || !SHELLY_API_KEY) {
    return res.status(500).json({ error: "Configuration manquante" });
  }

  function ha(t, rh) {
    if (t == null || rh == null) return 0;
    return Math.round((217.0 * 6.112 * Math.exp((17.67 * t) / (t + 243.5)) * (rh / 100.0)) / (t + 273.15) * 100) / 100;
  }

  try {
    // Source 1 : Open-Meteo (optionnelle)
    let tExt1 = null, rhExt1 = null, haExt1 = 0;
    try {
      const rOpen = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m&timezone=Europe%2FParis`);
      const dOpen = await rOpen.json();
      tExt1 = dOpen?.current?.temperature_2m;
      rhExt1 = dOpen?.current?.relative_humidity_2m;
      haExt1 = ha(tExt1, rhExt1);
    } catch {
      console.log("Open-Meteo indisponible, source ignorée");
    }

    // Source 2 : Tomorrow.io (optionnelle)
    let tExt2 = null, rhExt2 = null, haExt2 = 0;
    try {
      const rTW = await fetch(`https://api.tomorrow.io/v4/weather/realtime?location=${lat},${lon}&apikey=${TW_KEY}&units=metric`);
      const dTW = await rTW.json();
      tExt2 = dTW?.data?.values?.temperature;
      rhExt2 = dTW?.data?.values?.humidity;
      haExt2 = ha(tExt2, rhExt2);
    } catch {
      console.log("Tomorrow.io indisponible, source ignorée");
    }

    // Shelly (obligatoire)
    const shellyStatus = await getShellyStatus(SHELLY_SERVER, SHELLY_API_KEY, SHELLY_DEVICE_ID);
    const status = shellyStatus.device?.status;
    const tCave = status?.["temperature:0"]?.tC ?? status?.tmp?.tC;
    const rhCave = status?.["humidity:0"]?.rh ?? status?.hum?.value;
    const haCave = ha(tCave, rhCave);
    const mesureEnVeille = Boolean(shellyStatus.horsLigne);
    const releve = libelleReleve(dateDernierReleve(shellyStatus.device));
    console.log("Horodatage cave", JSON.stringify({ updated: status?._updated, unixtime: status?.sys?.unixtime, ts: status?.ts }));

    // Diagnostic si la lecture de la cave est impossible
    let alerte = null;
    if (shellyStatus.error) {
      alerte = `Lecture cave impossible : ${shellyStatus.error}`;
    } else if (tCave == null || rhCave == null) {
      alerte = `Lecture cave incomplète : champs température/humidité introuvables (clés status : ${Object.keys(status || {}).join(", ") || "aucune"})`;
    }
    if (alerte) console.error(alerte);

    const source1OK = haExt1 > 0;
    const source2OK = haExt2 > 0;
    if (!source1OK && !source2OK) alerte = (alerte ? `${alerte} ; ` : "") + "Aucune source météo disponible";

    // Température extérieure retenue : la plus basse des sources disponibles (principe de prudence)
    const tempsExt = [source1OK ? tExt1 : null, source2OK ? tExt2 : null].filter(t => typeof t === "number");
    const tExtRetenue = tempsExt.length ? Math.min(...tempsExt) : null;

    // Règles selon la température
    //  1) Ext < T_MIN_STOP : ventilation toujours OFF (antigel)
    //  2) Ext > cave : marge de base H_MARGIN (on ventile au maximum, ça réchauffe la cave)
    //  3) Ext <= cave : marge H_MARGIN x FACTOR_H_MARGIN_COLD (on ventile moins, pour ne pas refroidir la cave)
    const gel = tExtRetenue !== null && tExtRetenue < tMinStop;
    const extPlusChaude = tExtRetenue !== null && typeof tCave === "number" && tExtRetenue > tCave;
    const margin = extPlusChaude ? baseMargin : baseMargin * facteurMargeFroid;
    const marginPercent = Math.round(margin * 1000) / 10;
    const seuilHA = Math.round((haCave * (1 - margin)) * 100) / 100;

    const regle = tExtRetenue === null ? "pas de température extérieure"
      : gel ? `GEL : ext ${tExtRetenue}°C < ${tMinStop}°C → OFF`
      : extPlusChaude ? `ext ${tExtRetenue}°C > cave : marge de base`
      : `ext ${tExtRetenue}°C ≤ cave : marge x${facteurMargeFroid}`;

    // Décision : AND sur les sources disponibles (= humidité max sous le seuil), au moins une requise
    const actionValide = gel ? false                  // gel → off
      : source1OK && source2OK
      ? (haExt1 < seuilHA) && (haExt2 < seuilHA)  // les deux dispo
      : source1OK ? (haExt1 < seuilHA)              // Open-Meteo seul
      : source2OK ? (haExt2 < seuilHA)              // Tomorrow.io seul
      : false;                                       // aucune source → off

    const action = actionValide ? "on" : "off";
    let logAction = action === "on" ? `VMC ON (${CYCLE_DURATION_ON} m)` : "VMC OFF";
    if (gel) logAction = `VMC OFF (gel : ext ${tExtRetenue}°C < ${tMinStop}°C)`;

    const relay = await setShellySwitch(SHELLY_SERVER, SHELLY_API_KEY, SHELLY_DEVICE_ID_PLUG, action === "on", durationSeconds);
    let relayEchec = false;
    if (!relay.ok) {
      relayEchec = true;
      console.error(`Commande relais impossible : ${relay.error}`);
      logAction += ` (ÉCHEC commande relais : ${relay.error})`;
    }
    if (alerte) logAction += ` [${alerte}]`;

    const statusEmoji = relayEchec ? "⚠️" : action === "on" ? "🟢" : "🔴";

    const msg = 
      `🏠 CAVE : ${tCave}°C | ${rhCave}% (${releve ?? "heure inconnue"}) | ${haCave} g/m³\n` +
      `🕒 Dernier relevé : ${releve ?? "inconnu"}${mesureEnVeille ? " (capteur en veille)" : ""}\n` +
      `📉 SEUIL : ${seuilHA} g/m³ (-${marginPercent}%)\n` +
      `🌡️ RÈGLE : ${regle}\n` +
      `--------------------\n` +
      `🌍 EXT 1 : ${tExt1}°C | ${rhExt1}% | ${haExt1} g\n` +
      `🌍 EXT 2 : ${tExt2}°C | ${rhExt2}% | ${haExt2} g\n` +
      `--------------------\n` +
      `ACTION : ${logAction} ${statusEmoji}\n\n`;

    if (NOTIF_CHANNEL) {
      const anomalie = Boolean(alerte) || relayEchec;
      await fetch(`https://ntfy.sh/${NOTIF_CHANNEL}`, {
        method: 'POST',
        headers: {
          'Title': anomalie ? 'ALERTE VENTILATION' : 'METEO & VENTILATION',
          'Priority': anomalie ? '4' : '2'
        },
        body: msg
      });
    }

    await logToSupabase({
      action,
      action_details: `${logAction} ${statusEmoji}`,
      t_cave: tCave,
      rh_cave: rhCave,
      ha_cave: haCave,
      t_ext_1: tExt1,
      rh_ext_1: rhExt1,
      ha_ext_1: haExt1,
      t_ext_2: tExt2,
      rh_ext_2: rhExt2,
      ha_ext_2: haExt2,
      seuil_ha: seuilHA
    });

    res.json({ action, cave: { tCave, rhCave, haCave }, threshold: seuilHA });

  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}