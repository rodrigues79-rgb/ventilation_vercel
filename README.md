# Ventilation de cave automatisée

Fonction serverless qui pilote la ventilation (VMC) d'une cave pour l'assécher.
Elle compare l'humidité absolue (g/m³) de la cave à celle de l'air extérieur et ne ventile que lorsque l'air extérieur est plus sec, d'une marge configurable.
Chaque décision est enregistrée dans une base et notifiée sur le téléphone.

## Sources de données

- **Capteur de la cave** : température et humidité, lues via la [Shelly Cloud Control API v2](https://shelly-api-docs.shelly.cloud/cloud-control-api/communication-v2).
- **Météo extérieure** : [Open-Meteo](https://open-meteo.com/) et [Tomorrow.io](https://www.tomorrow.io/). Si une source est indisponible, l'autre est utilisée seule ; si les deux le sont, la ventilation reste à l'arrêt.
- **Relais de la VMC** : commandé via la Shelly Cloud Control API v2 (cycle chronométré, durée réglable).
- **Brassage de l'air (Meross)** : déclenché par une API dédiée, hébergée sur Render.

## Hébergement actuel

| Élément | Service |
| --- | --- |
| Fonction de ventilation (`ON_OFF_ventilation.js`) | [Vercel](https://vercel.com/) |
| API Meross (brassage) | [Render](https://render.com/) |
| Journal des décisions (table `logs_ventilation`) | [Supabase](https://supabase.com/) |
| Notifications | [ntfy.sh](https://ntfy.sh/) |

## Déclenchement

La fonction est appelée automatiquement, environ toutes les 15 minutes, par [cron-job.org](https://cron-job.org/en/). Le planning se gère dans la console cron-job.org.

## Configuration

Variables d'environnement à définir sur Vercel :

| Variable | Rôle |
| --- | --- |
| `SHELLY_API_KEY`, `SHELLY_SERVER` | Clé et serveur du cloud Shelly |
| `SHELLY_DEVICE_ID` | Capteur de température et d'humidité de la cave |
| `SHELLY_DEVICE_ID_PLUG` | Prise qui commande la VMC |
| `TOMORROW_API_KEY` | Clé Tomorrow.io |
| `H_MARGIN` | Marge sur l'humidité absolue (0,01 = 1 %) |
| `CYCLE_DURATION_ON` | Durée d'un cycle de ventilation, en minutes |
| `MEROSS_KEY`, `LABEL_POSITION_EXT2` | Brassage Meross (clé et libellé) |
| `NOTIF_CHANNEL` | Canal ntfy.sh |
| `SUPABASE_URL`, `SUPABASE_KEY` | Journal des décisions |
