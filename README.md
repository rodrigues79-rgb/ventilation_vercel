# Ventilation de cave automatisée

Fonction serverless qui pilote la ventilation (VMC) d'une cave pour l'assécher.
Elle compare l'humidité absolue (g/m³) de la cave à celle de l'air extérieur et ne ventile que lorsque l'air extérieur est plus sec, d'une marge qui dépend de la température.
Chaque décision est enregistrée dans une base et notifiée sur le téléphone.

## Schéma de fonctionnement

```mermaid
flowchart TD
    CRON["cron-job.org<br/>appel toutes les 15 min"] --> FN["Fonction Vercel<br/>ON_OFF_ventilation.js"]
    FN --> LECT["Lectures<br/>cave : capteur Shelly<br/>extérieur : Open-Meteo + Tomorrow.io"]
    LECT --> GEL{"T° ext sous T_MIN_STOP ?"}
    GEL -- oui --> OFF["VMC OFF<br/>(anti-gel)"]
    GEL -- non --> CMP{"T° ext supérieure<br/>à T° cave ?"}
    CMP -- oui --> M1["Marge = H_MARGIN"]
    CMP -- non --> M2["Marge = H_MARGIN × FACTOR_H_MARGIN_COLD"]
    M1 --> HA{"Humidité abs. ext (max des 2 sources)<br/>sous humidité abs. cave × (1 − marge) ?"}
    M2 --> HA
    HA -- oui --> ON["VMC ON (cycle chronométré)"]
    HA -- non --> OFF2["VMC OFF"]
    ON --> LOG["Journal Supabase<br/>+ notification ntfy"]
    OFF --> LOG
    OFF2 --> LOG
```

## Sources de données

- **Capteur de la cave** : température et humidité, lues via la [Shelly Cloud Control API v2](https://shelly-api-docs.shelly.cloud/cloud-control-api/communication-v2).
- **Météo extérieure** : [Open-Meteo](https://open-meteo.com/) et [Tomorrow.io](https://www.tomorrow.io/).
- **Relais de la VMC** : commandé via la Shelly Cloud Control API v2 (cycle chronométré, durée réglable).

## Règles de gestion

### 1. Seuil d'humidité et marge

La ventilation est lancée seulement si l'humidité absolue extérieure est inférieure à un seuil :

```
seuil = humidité absolue de la cave × (1 − marge)
```

La marge de base est la variable `H_MARGIN`, exprimée en **fraction** (par exemple `0.02` = 2 %). Elle est multipliée selon la température (voir ci-dessous).
L'humidité absolue (g/m³) est calculée à partir de la température et de l'humidité relative.

### 2. Règles selon la température

| Situation | Règle | Raison |
| --- | --- | --- |
| Température extérieure **< `T_MIN_STOP`** (2 °C par défaut) | Ventilation **toujours OFF** | Éviter le gel de la cave |
| Extérieur **plus chaud** que la cave | Marge = `H_MARGIN` | Ventiler au maximum : l'air extérieur réchauffe la cave |
| Extérieur **plus froid ou égal** à la cave | Marge = `H_MARGIN` × `FACTOR_H_MARGIN_COLD` (4 par défaut) | Ventiler moins souvent pour limiter le refroidissement de la cave |

Exemple avec `H_MARGIN = 0.02`, `FACTOR_H_MARGIN_COLD = 5` et `T_MIN_STOP = 3` : arrêt total sous 3 °C, marge de 2 % quand l'extérieur est plus chaud que la cave, et de 10 % quand il est plus froid.
Quand les deux sources météo sont disponibles, la température extérieure retenue est **la plus basse des deux** (même principe de prudence que pour l'humidité).

### 3. Météo extérieure : pourquoi deux sources

Deux services météo indépendants sont interrogés. On retient **le taux d'humidité absolue le plus élevé des deux** : les deux doivent être sous le seuil pour autoriser la ventilation. En prenant le maximum d'humidité extérieure des deux météos, on évite de ventiler quand la météo extérieure est incertaine et que l'humidité est potentiellement forte.

- Si **une seule source** répond, elle est utilisée seule.
- Si **aucune** ne répond, la ventilation reste à l'arrêt.

### 4. Pourquoi des API météo plutôt qu'un capteur extérieur

Ce choix donne un système plus simple (moins de capteurs à installer, alimenter et entretenir) et plus résilient : deux sources indépendantes tolèrent la panne de l'une, et il n'y a aucun capteur exposé aux intempéries.

## Sécurité et arrêt du ventilateur

L'actionneur du ventilateur dispose d'une **temporisation locale** qui provoque son arrêt automatique avant le prochain appel ON du cron.
Le système est donc normalement à l'arrêt entre deux cycles. La commande OFF distante envoyée à chaque appel constitue une **sécurité supplémentaire**.

## Alertes

Une notification prioritaire (« ALERTE VENTILATION ») n'est envoyée que lorsque le fonctionnement est bloqué :

- la lecture de la cave est impossible (aucune mesure disponible) ;
- la commande du relais de la VMC échoue ;
- aucune source météo extérieure ne répond.

Un capteur de cave sur piles « en veille » (hors ligne côté cloud Shelly) dont la dernière mesure est connue n'est **pas** une erreur : la décision est prise avec cette mesure et la notification indique seulement « capteur en veille ».

## Heure du dernier relevé

La notification affiche l'heure de la dernière mesure de la cave à côté de l'humidité, et sur une ligne « Dernier relevé ». Quand le relevé a plus de 3 heures (`SEUIL_RELEVE_ANCIEN_H`), la date est ajoutée (par exemple `18/12 14:32`). Les heures sont celles de Paris.

## Hébergement actuel

| Élément | Service |
| --- | --- |
| Fonction de ventilation (`ON_OFF_ventilation.js`) | [Vercel](https://vercel.com/) |
| Journal des décisions (table `logs_ventilation`) | [Supabase](https://supabase.com/) |
| Notifications | [ntfy.sh](https://ntfy.sh/) |

## Déclenchement

La fonction est appelée automatiquement, environ toutes les 15 minutes, par [cron-job.org](https://cron-job.org/en/). Le planning se gère dans la console cron-job.org.

## Configuration

Variables d'environnement à définir sur Vercel :

| Variable | Rôle |
| --- | --- |
| `SHELLY_API_KEY`, `SHELLY_SERVER` | Clé d'autorisation et serveur du cloud Shelly (nom d'hôte seul, sans `https://`) |
| `SHELLY_DEVICE_ID` | Capteur de température et d'humidité de la cave |
| `SHELLY_DEVICE_ID_PLUG` | Prise qui commande la VMC |
| `TOMORROW_API_KEY` | Clé Tomorrow.io |
| `H_MARGIN` | Marge de base sur l'humidité absolue, en fraction (`0.02` = 2 % ; ne pas écrire `2`, ce serait 200 %). Défaut : `0.01` |
| `T_MIN_STOP` | Température extérieure (°C) en dessous de laquelle la ventilation reste à l'arrêt (antigel). Défaut : `2` |
| `FACTOR_H_MARGIN_COLD` | Facteur appliqué à `H_MARGIN` quand l'extérieur est plus froid que la cave. Défaut : `4` |
| `CYCLE_DURATION_ON` | Durée d'un cycle de ventilation, en minutes. Doit rester inférieure à l'intervalle du cron (15 min) : avec `14`, il ne reste qu'1 minute d'arrêt entre deux cycles. Défaut : `15` |
| `NOTIF_CHANNEL` | Canal ntfy.sh |
| `SUPABASE_URL`, `SUPABASE_KEY` | Journal des décisions |

`T_MIN_STOP` et `FACTOR_H_MARGIN_COLD` sont optionnelles : si elles sont absentes ou invalides, le code utilise ses valeurs par défaut (2 °C et × 4). Un changement de variable ne s'applique qu'à partir du prochain déploiement Vercel.
