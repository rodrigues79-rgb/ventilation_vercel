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
    const rShelly = await fetch(`https://${SHELLY_SERVER}/device/status?auth_key=${SHELLY_API_KEY}&id=${SHELLY_DEVICE_ID}`);
    const dShelly = await rShelly.json();

    const status = dShelly.data?.device_status;
    const tCave = status?.["temperature:0"]?.tC ?? status?.tmp?.tC;
    const rhCave = status?.["humidity:0"]?.rh ?? status?.hum?.value;
    const haCave = ha(tCave, rhCave);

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

    const shellyParams = new URLSearchParams({
      id: SHELLY_DEVICE_ID_PLUG,
      auth_key: SHELLY_API_KEY,
      channel: '0',
      turn: action,
      ...(action === "on" && { timer: durationSeconds.toString() })
    });
    await fetch(`https://${SHELLY_SERVER}/device/relay/control`, { method: 'POST', body: shellyParams });

    if (action === "on" && MEROSS_KEY) {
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

    const statusEmoji = action === "on" ? "🟢" : "🔴";

    const msg = 
      `🏠 CAVE : ${tCave}°C | ${rhCave}% | ${haCave} g/m³\n` +
      `📉 SEUIL : ${seuilHA} g/m³ (-${marginPercent}%)\n` +
      `--------------------\n` +
      `🌍 EXT 1 : ${tExt1}°C | ${rhExt1}% | ${haExt1} g\n` +
      `🌍 EXT 2 : ${tExt2}°C | ${rhExt2}% | ${haExt2} g\n` +
      `--------------------\n` +
      `ACTION : ${logAction} ${statusEmoji}\n\n`;

    if (NOTIF_CHANNEL) {
      await fetch(`https://ntfy.sh/${NOTIF_CHANNEL}`, {
        method: 'POST',
        headers: { 'Title': 'METEO & VENTILATION', 'Priority': '2' },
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