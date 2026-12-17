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
async function shellyPost(server, authKey, path, payload) {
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
    return { ok: r.ok, httpStatus: r.status, body };
  } catch (err) {
    return { ok: false, httpStatus: 0, body: null, networkError: err.message };
  } finally {
    clearTimeout(timeoutId);
  }
}

// Résumé court d'un échec Shelly, pour les logs et les notifications
function shellyError(result) {
  if (result.networkError) return `réseau: ${result.networkError}`;
  const code = result.body?.error;
  const msg = result.body?.data?.messages;
  return [`HTTP ${result.httpStatus}`, code, Array.isArray(msg) ? msg.join(" ") : msg].filter(Boolean).join(" ");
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
  if (device.online === 0 || device.online === false) return { error: "appareil hors ligne (online=0)", device };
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

export default async function handler(req, res) {
  const {
    TOMORROW_API_KEY: TW_KEY, 
    NOTIF_CHANNEL, 
    SHELLY_API_KEY, 
    SHELLY_SERVER, 
    SHELLY_DEVICE_ID,
    SHELLY_DEVICE_ID_PLUG,
    MEROSS_KEY,
    H_MARGIN,             
    CYCLE_DURATION_ON, 
    LABEL_POSITION_EXT2,
  } = process.env;

  const lat = "48.909344";
  const lon = "2.241415";

  const marginPercent = parseFloat(H_MARGIN || "0.01") * 100;
  const marginFactor = 1 - parseFloat(H_MARGIN || "0.01");
  const durationSeconds = parseInt(CYCLE_DURATION_ON || "15") * 60;

  // Wake-up ping Render (fire & forget, avec timeout)
  const wakeController = new AbortController();
  setTimeout(() => wakeController.abort(), 1000);
  fetch(`https://meeros-api.onrender.com/health`, { signal: wakeController.signal }).catch(() => {});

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

    // Diagnostic si la lecture de la cave est impossible
    let alerte = null;
    if (shellyStatus.error) {
      alerte = `Lecture cave impossible : ${shellyStatus.error}`;
    } else if (tCave == null || rhCave == null) {
      alerte = `Lecture cave incomplète : champs température/humidité introuvables (clés status : ${Object.keys(status || {}).join(", ") || "aucune"})`;
    }
    if (alerte) console.error(alerte);

    const seuilHA = Math.round((haCave * marginFactor) * 100) / 100;

    // Décision : AND sur les sources disponibles, au moins une requise
    const source1OK = haExt1 > 0;
    const source2OK = haExt2 > 0;
    const actionValide = source1OK && source2OK
      ? (haExt1 < seuilHA) && (haExt2 < seuilHA)  // les deux dispo
      : source1OK ? (haExt1 < seuilHA)              // Open-Meteo seul
      : source2OK ? (haExt2 < seuilHA)              // Tomorrow.io seul
      : false;                                       // aucune source → off

    const action = actionValide ? "on" : "off";
    let logAction = action === "on" ? `VMC ON (${CYCLE_DURATION_ON} m)` : "VMC OFF";

    const relay = await setShellySwitch(SHELLY_SERVER, SHELLY_API_KEY, SHELLY_DEVICE_ID_PLUG, action === "on", durationSeconds);
    let relayEchec = false;
    if (!relay.ok) {
      relayEchec = true;
      console.error(`Commande relais impossible : ${relay.error}`);
      logAction += ` (ÉCHEC commande relais : ${relay.error})`;
    }
    if (alerte) logAction += ` [${alerte}]`;

    // Le brassage Meross n'est lancé que si le relais a bien reçu l'ordre
    if (action === "on" && MEROSS_KEY && !relayEchec) {
      try {
        const merossUrl = `https://meeros-api.onrender.com/allumer?key=${MEROSS_KEY}`;
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        await fetch(merossUrl, { signal: controller.signal })
          .then(() => console.log("Signal Meross transmis"))
          .catch(err => console.log("Signal Meross envoyé"));
        clearTimeout(timeoutId);
        logAction += ` + Brassage ${LABEL_POSITION_EXT2} (8 m)`;
      } catch (merossError) {
        console.error("Erreur Meross:", merossError.message);
      }
    }

    const statusEmoji = relayEchec ? "⚠️" : action === "on" ? "🟢" : "🔴";

    const msg = 
      `🏠 CAVE : ${tCave}°C | ${rhCave}% | ${haCave} g/m³\n` +
      `📉 SEUIL : ${seuilHA} g/m³ (-${marginPercent}%)\n` +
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